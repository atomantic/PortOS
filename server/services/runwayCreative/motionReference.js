/**
 * One Runway Creative video that borrows a clip's motion and takes identity from stills.
 *
 * The tool call is built only from what the connected workspace advertises: `generate_video` with a single
 * `referenceVideo` and a `referenceImages` list. A model may also list a plural `referenceVideos`; it is never
 * sent. A combination that the model, the tool schema or the estimator does not accept is refused by name, and
 * nothing is dropped to make a request fit. Every paid call is preceded by a quote for its exact arguments.
 */
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { RUNWAY_IMAGE_REFERENCE_MAX_COUNT, RUNWAY_IMAGE_REFERENCE_MIME_TYPES, RUNWAY_VIDEO_REFERENCE_MAX_BYTES } from '../../lib/runwayCreativeValidation.js';
import {
  ESTIMATE_TOOLS, UNSUPPORTED_DETAIL, UNSUPPORTED_DETAIL_REASON, audioField, canUploadFile, catalogState, eligible, estimateSchema, generationArgs,
  listModels, readModelDetail, readStructured, referenceKey, requireTool, supportsCall, videoControls,
} from './catalog.js';
import { creativeError } from './client.js';
import { withRunwayReason } from './failureReason.js';
import { payload, submissionOutcome, taskIdFrom, withClient } from './media.js';

const TOOL = 'generate_video';
const UPLOAD_RATIONALE = 'Upload the rehearsal clip the operator selected as a Runway motion reference.';
// Stand-ins for staged files. They reach the estimator only; a paid call always carries the uploaded URLs.
const VIDEO_PLACEHOLDER = 'https://media.runwayml.com/reference.mp4';
const IMAGE_PLACEHOLDER = 'https://media.runwayml.com/reference.png';
// The preview's quote carries this in place of the operator's prompt, so a dry run shares no script text.
const QUOTE_PROMPT = 'Price check for one video with a motion reference and image references.';

const incompatible = (message) => creativeError(message, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE', 400);
const isNumeric = (field) => field?.type === 'number' || field?.type === 'integer';
const pick = (props, names, test) => names.find((name) => test(props?.[name]));
const isString = (field) => field?.type === 'string';

/** `{ urlKey, secondsKey, min, max, maxBytes }` for the tool's single reference video, or null when it takes none. */
function videoInput(tools, tool, model) {
  const field = tool?.inputSchema?.properties?.referenceVideo;
  if (field?.type !== 'object' || model.settings.referenceVideo === false) return null;
  const urlKey = pick(field.properties, ['url', 'uri'], isString);
  const secondsKey = pick(field.properties, ['durationSeconds', 'duration'], isNumeric);
  if (!urlKey) return null;
  const limit = model.settings.referenceVideo?.duration;
  const seconds = secondsKey ? field.properties[secondsKey] : null;
  const finite = (values, fallback) => values.filter(Number.isFinite).concat(fallback);
  return {
    urlKey, secondsKey,
    min: Math.max(...finite([seconds?.minimum, limit?.min], 0)),
    max: Math.min(...finite([seconds?.maximum, limit?.max], 360)),
    maxBytes: Math.min(RUNWAY_VIDEO_REFERENCE_MAX_BYTES, tools.find((item) => item.name === 'init_upload')?.inputSchema?.properties?.fileSize?.maximum ?? Infinity),
  };
}

/** `{ key, tagged, min, max, mimeTypes }` for the tool's reference images, or null when it takes none. */
function imageInput(tools, tool, model) {
  const key = referenceKey(tool);
  if (!key || model.settings.referenceImages === undefined) return null;
  const field = tool.inputSchema.properties.referenceImages;
  const limit = model.settings.referenceImages === true ? {} : model.settings.referenceImages;
  return {
    key, tagged: isString(field.items.properties.tag), min: Math.max(field.minItems ?? 0, limit.min ?? 0),
    max: Math.min(RUNWAY_IMAGE_REFERENCE_MAX_COUNT, field.maxItems ?? Infinity, limit.max ?? Infinity),
    mimeTypes: RUNWAY_IMAGE_REFERENCE_MIME_TYPES.filter((type) => canUploadFile(tools, type)),
  };
}

function motionArgs(shape, { model, prompt, duration, ratio, resolution, audio }, video, images) {
  const { ratio: _defaultRatio, resolution: _defaultResolution, ...base } = generationArgs('video', model, prompt);
  return {
    ...base, duration, ...(ratio ? { ratio } : {}), ...(resolution ? { resolution } : {}),
    // Said either way when the model offers it, so a silent request is not left to the provider's default.
    ...(shape.controls.audio ? { [audioField(shape.tool)]: audio === true } : {}),
    referenceVideo: { [shape.video.urlKey]: video.url, ...(shape.video.secondsKey ? { [shape.video.secondsKey]: video.durationSeconds } : {}) },
    ...(images.length ? { referenceImages: images.map(({ url, tag }) => ({ [shape.images.key]: url, ...(shape.images.tagged ? { tag } : {}) })) } : {}),
  };
}

/** The estimator call for exactly these arguments, or null. Only an undeclared `rationale`, which prices nothing, is left off. */
function estimateCall(tools, args) {
  for (const tool of tools.filter((item) => ESTIMATE_TOOLS.has(item.name))) {
    const { rationale, ...priced } = args;
    const body = Object.hasOwn(tool.inputSchema?.properties ?? {}, 'rationale') ? { ...priced, rationale } : priced;
    if (supportsCall(tool, body)) return { name: tool.name, body };
  }
  return null;
}

const sample = (count) => Array.from({ length: count }, (_, index) => ({ url: IMAGE_PLACEHOLDER, tag: `ref_${index + 1}` }));

/** The model's motion-reference controls, or `{ reason }` saying which part of the combination is missing. */
function motionShape(tools, model) {
  const tool = tools.find((item) => item.name === TOOL);
  const video = videoInput(tools, tool, model);
  if (!video || video.min > video.max || !canUploadFile(tools, 'video/mp4')) return { reason: 'Runway does not accept an MP4 motion reference for this model.' };
  const images = imageInput(tools, tool, model);
  if (!images?.mimeTypes.length || images.max < Math.max(1, images.min)) return { reason: 'This model does not accept reference images beside a motion reference.' };
  const shape = { tool, video, images, controls: videoControls(tools, tool, model) };
  const { controls } = shape;
  const length = controls.resolutions.find((item) => item.durations.length)?.durations[0] ?? controls.durations[0];
  if (!length) return { reason: 'Runway did not list a clip length PortOS can request for this model.' };
  const probe = { model: model.id, prompt: QUOTE_PROMPT, duration: length, ratio: controls.ratios[0], resolution: controls.resolutions.find((item) => item.durations.length)?.value };
  for (const count of [Math.max(1, images.min), images.max]) {
    const args = motionArgs(shape, probe, { url: VIDEO_PLACEHOLDER, durationSeconds: Math.max(video.min, 1) }, sample(count));
    if (!supportsCall(tool, args)) return { reason: 'Runway’s video tool does not accept a motion reference and images together.' };
    if (!estimateCall(tools, args)) return { reason: 'Runway cannot quote a motion reference with images, so PortOS does not offer it.' };
  }
  return shape;
}

const promptLimitOf = (shape, model) => Math.min(8000, model.settings.promptText?.maxLength ?? Infinity,
  shape.tool.inputSchema?.properties?.promptText?.maxLength ?? Infinity);

const presentShape = (shape, model) => ({
  id: model.id, label: model.name, promptLimit: promptLimitOf(shape, model),
  video: { min: shape.video.min, max: shape.video.max, maxBytes: shape.video.maxBytes },
  images: { min: shape.images.min, max: shape.images.max, mimeTypes: shape.images.mimeTypes, tagged: shape.images.tagged },
  durations: shape.controls.durations, ratios: shape.controls.ratios, resolutions: shape.controls.resolutions, audio: shape.controls.audio,
});

// Only a model that generates from text and reads video can borrow motion; an edit-only model rewrites its source instead.
const readsVideo = (row) => eligible(row, 'video') && row.inputs.includes('video');

/** The models this workspace can use now, and why each other video-reading model is not offered. Shares nothing and costs nothing. */
export function inspectMotionReference() {
  return withClient(async (client) => {
    const tools = await client.listTools();
    requireTool(tools, 'get_task', { id: 'discovery-only' });
    const result = await listModels(client, tools, { modality: 'video' });
    const status = catalogState(result);
    if (status !== 'ready') return { status, models: [], unavailable: [] };
    const entries = await mapWithConcurrency(result.models.filter(readsVideo), 8, async (row) => {
      let model;
      try { model = await readModelDetail(client, tools, row); }
      catch (error) {
        if (error?.code !== UNSUPPORTED_DETAIL) throw error;
        return { unavailable: { id: row.id, label: row.name, reason: UNSUPPORTED_DETAIL_REASON } };
      }
      const shape = readsVideo(model) ? motionShape(tools, model) : { reason: 'This model is not available to this workspace.' };
      return shape.reason ? { unavailable: { id: row.id, label: row.name, reason: shape.reason } } : { model: presentShape(shape, model) };
    });
    return { status, models: entries.flatMap((entry) => entry.model ?? []), unavailable: entries.flatMap((entry) => entry.unavailable ?? []) };
  });
}

// The request carries its prompt both ways: naming images by tag, or by position for a tool without tags.
const promptFor = (shape, request) => (shape.images.tagged ? request.prompts.tagged : request.prompts.plain);

function assertRequest(shape, model, request) {
  const { video, images, controls } = shape;
  const label = model.name;
  const { length } = promptFor(shape, request);
  if (length > promptLimitOf(shape, model)) throw incompatible(`${label} accepts at most ${promptLimitOf(shape, model)} prompt characters; this request has ${length} with its additions.`);
  const seconds = request.video.durationSeconds;
  if (!(seconds >= video.min && seconds <= video.max)) throw incompatible(`${label} takes a motion reference of ${video.min}–${video.max} seconds; this take is ${seconds} seconds.`);
  if (request.video.size > video.maxBytes) throw incompatible(`This take is larger than the ${Math.floor(video.maxBytes / 1024 / 1024)} MiB Runway accepts.`);
  if (request.images.length < images.min || request.images.length > images.max) {
    throw incompatible(`${label} takes ${images.min}–${images.max} reference images beside a motion reference; ${request.images.length} are selected.`);
  }
  const unsupported = request.images.find((item) => !images.mimeTypes.includes(item.mimeType));
  if (unsupported) throw incompatible(`Runway cannot stage ${unsupported.filename} for this model.`);
  const lengths = request.resolution ? controls.resolutions.find((item) => item.value === request.resolution)?.durations : controls.durations;
  if (!lengths?.includes(request.duration)) throw incompatible(`${label} does not offer ${request.duration} seconds${request.resolution ? ` at ${request.resolution}` : ''}.`);
  if (request.ratio ? !controls.ratios.includes(request.ratio) : controls.ratios.length) throw incompatible(`Choose one of ${label}’s aspect ratios: ${controls.ratios.join(', ')}.`);
  if (request.audio && !controls.audio) throw incompatible(`${label} does not offer generated audio.`);
}

async function verifiedShape(client, request) {
  const tools = await client.listTools();
  requireTool(tools, 'get_task', { id: 'discovery-only' });
  const result = await listModels(client, tools, { modality: 'video', query: request.model });
  if (catalogState(result) !== 'ready') {
    throw creativeError('Runway could not confirm current access to this model. Refresh models before generating.', 'RUNWAY_CREATIVE_CATALOG_UNVERIFIED');
  }
  const row = result.models.find((entry) => entry.id === request.model);
  const model = row && readsVideo(row) ? await readModelDetail(client, tools, row) : null;
  if (!model || !readsVideo(model)) throw incompatible('Runway no longer offers this model for a motion reference. Refresh models.');
  const shape = motionShape(tools, model);
  if (shape.reason) throw incompatible(shape.reason);
  assertRequest(shape, model, request);
  return { tools, shape, model };
}

/** Workspace credits for exactly these arguments; null when Runway declines to price them. */
async function quote(client, tools, args) {
  const call = estimateCall(tools, args);
  if (!call) return null;
  const result = await client.call(call.name, call.body).catch((error) => {
    if (error?.code === 'RUNWAY_CREATIVE_RECONNECT') throw error;
    return null;
  });
  const parsed = result && readStructured(result, estimateSchema);
  return parsed?.success ? parsed.data.credits : null;
}

/**
 * Check one request against the live workspace and price it. Uploads nothing: the quote names placeholder files and
 * a stand-in prompt. `request` is `{ model, prompts: { tagged, plain }, duration, ratio, resolution, audio, video: { durationSeconds, size },
 * images: [{ filename, mimeType, tag }] }`.
 */
export function previewMotionReference(request) {
  return withClient(async (client) => {
    const { tools, shape, model } = await verifiedShape(client, request);
    const args = motionArgs(shape, { ...request, prompt: QUOTE_PROMPT }, { url: VIDEO_PLACEHOLDER, durationSeconds: request.video.durationSeconds },
      request.images.map(({ tag }) => ({ url: IMAGE_PLACEHOLDER, tag })));
    return { credits: await quote(client, tools, args), label: model.name, tagged: shape.images.tagged };
  });
}

/**
 * Stage the files privately, quote the exact call, and generate once. A missing or different quote stops before any
 * charge. `beforeCharge` runs immediately before the paid call: a failure after it may have been billed.
 */
export function submitMotionReference(request, { expectedCredits, beforeCharge, owner }) {
  return withClient(async (client) => {
    const { tools, shape } = await verifiedShape(client, request);
    const { uploadCreativeImages, uploadCreativeReference } = await import('./referenceUpload.js');
    const video = await uploadCreativeReference(client, request.video, shape.video, payload, UPLOAD_RATIONALE);
    const urls = await uploadCreativeImages(client, request.images, payload);
    const args = motionArgs(shape, { ...request, prompt: promptFor(shape, request) }, video, request.images.map(({ tag }, index) => ({ url: urls[index], tag })));
    if (!supportsCall(shape.tool, args)) throw creativeError('Runway did not accept the uploaded reference shape. No generation was started.');
    const credits = await quote(client, tools, args);
    if (credits !== expectedCredits) {
      throw creativeError(credits === null ? 'Runway did not quote this exact request. No generation was started.'
        : `Runway now quotes ${credits} credits instead of ${expectedCredits}. No generation was started; preview again.`, 'RUNWAY_CREATIVE_QUOTE_CHANGED', 409);
    }
    await beforeCharge();
    const { chargeRunwayCreative } = await import('./credits.js');
    const reply = await chargeRunwayCreative(
      { kind: 'video', model: request.model, credits, owner },
      () => client.call(TOOL, args),
      (value) => submissionOutcome('video', payload(value)),
    );
    const id = taskIdFrom(payload(reply));
    if (!id) throw creativeError(withRunwayReason('Runway did not return a task ID. Check your Runway task history before submitting again.', reply));
    return { id };
  });
}
