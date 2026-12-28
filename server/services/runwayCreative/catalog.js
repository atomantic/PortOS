/** Validate Creative workspace model capabilities against the single-output Media Gen request. */
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import {
  RUNWAY_CREATIVE_UPLOAD_FILENAMES, RUNWAY_IMAGE_REFERENCE_MAX_COUNT, RUNWAY_IMAGE_REFERENCE_MIME_TYPES, RUNWAY_SEED_AUDIO_MODELS,
  RUNWAY_VIDEO_AUDIO_SECONDS, RUNWAY_VIDEO_REFERENCE_MAX_BYTES, runwayCreativeModelIdSchema, runwayCreativeRatioSchema,
} from '../../lib/runwayCreativeValidation.js';
import { z } from '../../lib/schema/index.js';
import { CREATIVE_ESTIMATE_TOOLS, creativeError } from './client.js';

const generationTools = { image: 'generate_image', video: 'generate_video', audio: 'generate_speech' };
/** Dedicated audio tools: each is a separate, explicit choice and never a fallback for another. */
export const CREATIVE_AUDIO_TOOLS = Object.freeze({ speech: 'generate_speech', effects: 'generate_sound_effect', music: 'generate_music' });
const AUDIO_TOOL_NAMES = Object.values(CREATIVE_AUDIO_TOOLS);
const AUDIO_SOURCE_BY_TOOL = { generate_sound_effect: 'effects', generate_music: 'music' };
const rationale = 'The user explicitly requested one generation in PortOS Media Gen.';
const identifier = z.string().max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const modelRow = z.object({
  id: runwayCreativeModelIdSchema,
  name: z.string().trim().min(1).max(160),
  modality: z.enum(['image', 'video', 'audio', '3d']),
  tool: identifier,
  operations: z.array(identifier).max(32),
  inputs: z.array(identifier).max(32).optional(),
  availability: z.enum(['available', 'plan_required', 'unavailable', 'unknown']),
});
const availability = {
  availabilityFreshness: z.enum(['fresh', 'recent', 'unknown']),
  availabilityKnown: z.boolean(),
};
const catalogSchema = z.object({ ...availability, models: z.array(modelRow).max(500) });
const numericRange = z.object({
  values: z.array(z.number()).optional(), min: z.number().optional(), max: z.number().optional(),
});
const numberLimit = z.union([z.literal(true), numericRange]);
const stringLimit = z.union([z.literal(true), z.object({
  values: z.array(z.string()).optional(), textToVideo: z.array(z.string()).optional(),
})]);
const countRange = z.object({ min: z.number().int().min(0).optional(), max: z.number().int().min(0).optional() });
const settings = z.object({
  promptText: z.union([z.literal(true), z.object({ maxLength: z.number().int().positive() })]).optional(),
  text: z.union([z.literal(true), z.object({ maxLength: z.number().int().positive() })]).optional(),
  seedAudio: z.literal(true).optional(),
  count: numberLimit.optional(),
  duration: z.union([z.literal(true), numericRange.extend({ byResolution: z.record(z.string(), numericRange).optional() })]).optional(),
  ratio: stringLimit.optional(),
  resolution: stringLimit.optional(),
  referenceImages: z.union([z.literal(true), countRange]).optional(),
  // Read by motionReference.js, which checks its shape against the live tool.
  referenceVideo: z.unknown().optional(),
  // Optional frame and audio controls; presence (true or an object) means the model advertises them.
  startFrame: z.union([z.boolean(), z.object({}).passthrough()]).optional(),
  endFrame: z.union([z.boolean(), z.object({}).passthrough()]).optional(),
  // Seedance reports the string `optional`; any other string parses but never implies support.
  generateAudio: z.union([z.boolean(), z.string().max(64), z.object({}).passthrough()]).optional(),
  audio: z.union([z.boolean(), z.string().max(64), z.object({}).passthrough()]).optional(),
});
// Identity, availability and freshness are validated first; `settings` stays raw so one unsupported
// capability shape is isolated to its model instead of failing identity or freshness checks.
const detailSchema = z.object({ ...availability, model: modelRow.extend({ settings: z.unknown().optional() }) });
export const UNSUPPORTED_DETAIL = 'RUNWAY_CREATIVE_MODEL_DETAIL_UNSUPPORTED';
export const UNSUPPORTED_DETAIL_REASON = 'Runway reported capabilities PortOS cannot represent for this model.';

export const catalogState = (result) => {
  if (result.availabilityFreshness === 'recent') return 'stale';
  return result.availabilityKnown && result.availabilityFreshness === 'fresh' ? 'ready' : 'unavailable';
};

export function readStructured(result, schema) {
  if (result.structuredContent !== undefined) return schema.safeParse(result.structuredContent);
  for (const block of result.content ?? []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    try { return schema.safeParse(JSON.parse(block.text)); }
    catch { /* Ignore prose and accept only the modeled JSON result. */ }
  }
  return schema.safeParse(undefined);
}

export function supportsCall(tool, args) {
  const schema = tool?.inputSchema;
  const props = schema?.properties;
  const required = schema?.required ?? [];
  return schema?.type === 'object' && !!props && Array.isArray(required)
    && required.every(key => Object.hasOwn(args, key))
    && Object.entries(args).every(([key, value]) => {
      if (!Object.hasOwn(props, key)) return false;
      const field = props[key];
      const type = typeof value;
      if (Array.isArray(value)) return field?.type === 'array'
        && (field.minItems ?? 0) <= value.length && (field.maxItems ?? Infinity) >= value.length
        && value.every(item => field.items?.type === 'object' && supportsCall({ inputSchema: field.items }, item));
      if (type === 'object') return field?.additionalProperties === false && supportsCall({ inputSchema: field }, value);
      return field && (field.type === undefined || field.type === type || (field.type === 'integer' && Number.isInteger(value)))
        && (field.enum === undefined || (Array.isArray(field.enum) && field.enum.includes(value)))
        && (!Object.hasOwn(field, 'const') || field.const === value)
        && (type !== 'number' || ((field.minimum ?? -Infinity) <= value && value <= (field.maximum ?? Infinity)))
        && (type !== 'string' || ((field.minLength ?? 0) <= value.length && value.length <= (field.maxLength ?? Infinity)));
    });
}

export function requireTool(tools, name, args) {
  if (!supportsCall(tools.find(tool => tool.name === name), args)) {
    throw creativeError('Runway did not advertise the expected Creative model or task lookup tools.');
  }
}

export async function listModels(client, tools, args = {}) {
  requireTool(tools, 'list_models', args);
  const parsed = readStructured(await client.call('list_models', args), catalogSchema);
  if (!parsed.success) throw creativeError('Runway returned an invalid Creative model catalog.');
  return parsed.data;
}

export const eligible = (row, kind) => Object.hasOwn(generationTools, kind)
  && row.modality === kind && (kind === 'audio' ? AUDIO_TOOL_NAMES.includes(row.tool) : row.tool === generationTools[kind]) && row.availability === 'available'
  && row.operations.includes('generate') && row.inputs?.includes('text')
  && (kind !== 'audio' || RUNWAY_SEED_AUDIO_MODELS.includes(row.id) || row.tool in AUDIO_SOURCE_BY_TOOL);

const acceptsNumber = (limit, value) => limit === true || !!limit
  && (limit.values !== undefined || limit.min !== undefined || limit.max !== undefined)
  && (limit.values?.includes(value) ?? true) && (limit.min ?? -Infinity) <= value && value <= (limit.max ?? Infinity);
const acceptsString = (limit, value) => limit === true || !!limit && (limit.values !== undefined || limit.textToVideo !== undefined)
  && (limit.values?.includes(value) ?? true) && (limit.textToVideo?.includes(value) ?? true);

function acceptsDuration(limit, duration, resolution) {
  if (limit === true) return true;
  if (!limit) return false;
  const { byResolution = {}, ...general } = limit;
  if (resolution && Object.hasOwn(byResolution, resolution)) return acceptsNumber(byResolution[resolution], duration);
  const applicable = resolution ? [] : Object.values(byResolution);
  if (Object.keys(general).length) applicable.push(general);
  return applicable.length > 0 && applicable.every(bounds => acceptsNumber(bounds, duration));
}

// Image-to-video ignores the text-to-video ratio list: only an explicit `values` list names usable ratios.
const acceptsFrameRatio = (limit, value) => limit === true
  || !!limit && (limit.values?.includes(value) ?? limit.textToVideo === undefined);

function acceptsSettings(row, args, frames = false) {
  const limits = row.settings;
  if (row.modality === 'audio') {
    const max = Math.min(row.id === 'seed-audio-1.0' ? 2048 : Infinity, limits.text?.maxLength ?? Infinity);
    return args.text.length <= max && (!args.seedAudio || acceptsVideoReference(row));
  }
  if (args.promptText.length > (limits.promptText?.maxLength ?? Infinity)) return false;
  if (row.modality === 'image') return (limits.count === undefined || acceptsNumber(limits.count, args.count))
    && (args.ratio === undefined || acceptsString(limits.ratio, args.ratio));
  return acceptsDuration(limits.duration, args.duration, args.resolution)
    && (frames ? acceptsFrameRatio(limits.ratio, args.ratio) : acceptsString(limits.ratio, args.ratio))
    && (args.resolution === undefined || acceptsString(limits.resolution, args.resolution));
}

const acceptsVideoReference = row => row.id === 'seed-audio-1.5'
  && row.inputs?.includes('video') && row.settings.seedAudio === true;

const DURATION_FIELDS = ['duration', 'durationSeconds'];
const INSTRUMENTAL_FIELDS = ['instrumental', 'forceInstrumental', 'force_instrumental'];
const VIDEO_FIELDS = ['referenceVideo', 'video'];
const numeric = type => type === 'number' || type === 'integer';
const fieldOf = (tool, names, test = numeric) => names.find(name => test(tool?.inputSchema?.properties?.[name]?.type));
const isBoolean = type => type === 'boolean';
const effectsVideoField = tool => fieldOf(tool, VIDEO_FIELDS, type => type === 'object');
/** The reference-video schema node for the tool: Seed Audio nests it, sound effects take it at the top level. */
const referenceNode = tool => tool?.name === CREATIVE_AUDIO_TOOLS.effects
  ? tool.inputSchema?.properties?.[effectsVideoField(tool)]
  : tool?.inputSchema?.properties?.seedAudio?.properties?.referenceVideo;

function referenceLimits(speechTool) {
  const seconds = referenceNode(speechTool)?.properties?.durationSeconds;
  if (!numeric(seconds?.type)) return null;
  const min = Math.max(RUNWAY_VIDEO_AUDIO_SECONDS.min, seconds.minimum ?? 0);
  const max = Math.min(RUNWAY_VIDEO_AUDIO_SECONDS.max, seconds.maximum ?? Infinity);
  return min <= max ? { min, max } : null;
}

const uploadReference = { url: 'https://media.runwayml.com/reference.mp4', durationSeconds: RUNWAY_VIDEO_AUDIO_SECONDS.min };
// Stands in for a provider asset URL until the operator's still is uploaded; never sent to a paid tool.
const imagePlaceholder = 'https://media.runwayml.com/reference.png';
export function canUploadFile(tools, mimeType, fileSize = 1) {
  const find = name => tools.find(tool => tool.name === name);
  const filename = RUNWAY_CREATIVE_UPLOAD_FILENAMES[mimeType];
  return supportsCall(find('init_upload'), { filename, fileSize, mimeType, rationale })
    && supportsCall(find('complete_upload'), {
      uploadId: 'discovery-only', filename, mimeType, rationale, parts: [{ partNumber: 1, etag: 'discovery-only' }],
    });
}
const canUpload = (tools, speech, row, limits, fileSize) => supportsCall(speech, generationArgs('audio', row.id, 'PortOS model discovery', { ...uploadReference, durationSeconds: limits.min }, speech))
  && canUploadFile(tools, 'video/mp4', fileSize);

/** Whole seconds the model's duration field accepts, used only to probe a schema without a generation. */
function probeSeconds(tool) {
  const field = tool?.inputSchema?.properties?.[fieldOf(tool, DURATION_FIELDS)];
  return Math.min(Math.max(5, Math.ceil(field?.minimum ?? 0)), field?.maximum ?? Infinity);
}
const audioDurationLimits = tool => {
  const field = tool?.inputSchema?.properties?.[fieldOf(tool, DURATION_FIELDS)];
  return field ? { min: Math.ceil(field.minimum ?? 1), max: field.maximum ?? 360 } : null;
};
const wavAdvertised = tool => tool?.inputSchema?.properties?.format?.enum?.includes?.('wav') === true;

/**
 * Request body for one audio tool. Sound effects always carry preserveSpeech: false when the tool declares it and
 * ask for WAV when offered; music is instrumental and never carries picture.
 */
function audioArgs(tool, model, text, reference, seconds) {
  const name = tool?.name ?? CREATIVE_AUDIO_TOOLS.speech;
  if (name === CREATIVE_AUDIO_TOOLS.speech) return { model, text, rationale, ...(reference ? { seedAudio: { referenceVideo: reference } } : {}) };
  const duration = fieldOf(tool, DURATION_FIELDS);
  const base = { model, text, rationale, ...(duration && seconds !== undefined ? { [duration]: seconds } : {}) };
  if (name === CREATIVE_AUDIO_TOOLS.music) {
    const instrumental = fieldOf(tool, INSTRUMENTAL_FIELDS, isBoolean);
    return { ...base, ...(instrumental ? { [instrumental]: true } : {}) };
  }
  const video = effectsVideoField(tool);
  const speech = fieldOf(tool, ['preserveSpeech'], isBoolean);
  return { ...base, ...(speech ? { [speech]: false } : {}), ...(wavAdvertised(tool) ? { format: 'wav' } : {}),
    ...(reference && video ? { [video]: reference } : {}) };
}

/** The advertised reference item key: the tool takes `referenceImages: [{ uri }]` or `[{ url }]`, nothing else. */
export function referenceKey(tool) {
  const field = tool?.inputSchema?.properties?.referenceImages;
  const item = field?.type === 'array' && field.items?.type === 'object' ? field.items.properties : null;
  return item ? ['uri', 'url'].find(key => item[key]?.type === 'string') ?? null : null;
}
const referenceArgs = (key, urls) => urls.map(url => ({ [key]: url }));

/**
 * Still controls come from both the live tool schema and the model detail: a ratio is
 * offered only when the model lists it and the shared tool accepts it, and references
 * only when the model takes image input and Runway can stage each supported file type.
 */
function stillControls(tools, tool, model) {
  const base = generationArgs('image', model.id, 'PortOS model discovery');
  const advertised = model.settings.ratio;
  const listed = advertised === true ? tool?.inputSchema?.properties?.ratio?.enum : advertised?.values;
  const ratios = [...new Set(Array.isArray(listed) ? listed : [])].filter(ratio => runwayCreativeRatioSchema.safeParse(ratio).success
    && acceptsString(advertised, ratio) && supportsCall(tool, { ...base, ratio }));
  const key = model.inputs?.includes('image') ? referenceKey(tool) : null;
  const field = tool?.inputSchema?.properties?.referenceImages;
  const limit = model.settings.referenceImages === true ? {} : model.settings.referenceImages;
  const min = Math.max(1, field?.minItems ?? 1, limit?.min ?? 1);
  const max = Math.min(RUNWAY_IMAGE_REFERENCE_MAX_COUNT, field?.maxItems ?? Infinity, limit?.max ?? Infinity);
  const mimeTypes = key && min <= max ? RUNWAY_IMAGE_REFERENCE_MIME_TYPES.filter(type => canUploadFile(tools, type)) : [];
  const references = mimeTypes.length && supportsCall(tool, { ...base, referenceImages: referenceArgs(key, Array(min).fill(imagePlaceholder)) })
    && supportsCall(tool, { ...base, referenceImages: referenceArgs(key, Array(max).fill(imagePlaceholder)) })
    ? { min, max, mimeTypes, key } : null;
  return { ...(ratios.length ? { ratios } : {}), ...(references ? { references } : {}) };
}

const MAX_VIDEO_SECONDS = 30;
const RESOLUTION = /^[1-9]\d{2,3}p$/;
const uniqueStrings = list => [...new Set(Array.isArray(list) ? list.filter(item => typeof item === 'string') : [])];
const advertised = value => value === true || (typeof value === 'object' && value !== null);
// Only `true`, an object or the confirmed `optional` string expose the toggle; the tool schema must still accept the boolean.
const audioAdvertised = value => value === 'optional' || advertised(value);

/** A frame is sent as a bare URL string or as `{ uri }`/`{ url }`, whichever the live tool schema declares. */
function frameValue(tool, name, url) {
  const field = tool?.inputSchema?.properties?.[name];
  if (field?.type === 'string') return url;
  const item = field?.type === 'object' ? field.properties : null;
  const key = item ? ['uri', 'url'].find(entry => item[entry]?.type === 'string') : null;
  return key ? { [key]: url } : undefined;
}
export const audioField = tool => ['generateAudio', 'audio'].find(name => tool?.inputSchema?.properties?.[name]?.type === 'boolean');

/**
 * Video controls come from the live generate_video schema and the model detail together.
 * Ratios, resolutions and durations are offered only when both agree; start/end frames
 * only when the model takes image input, the tool declares them and Runway can stage the file type.
 */
export function videoControls(tools, tool, model) {
  const limits = model.settings;
  const props = tool?.inputSchema?.properties ?? {};
  const base = generationArgs('video', model.id, 'PortOS model discovery');
  const listed = (limit, fallback) => uniqueStrings(limit === true ? fallback : limit?.values);
  const ratioPool = listed(limits.ratio, props.ratio?.enum).filter(ratio => runwayCreativeRatioSchema.safeParse(ratio).success);
  const usable = ratio => supportsCall(tool, { ...base, ratio });
  const ratios = ratioPool.filter(ratio => acceptsString(limits.ratio, ratio) && usable(ratio));
  const frameRatios = ratioPool.filter(ratio => acceptsFrameRatio(limits.ratio, ratio) && usable(ratio));
  const durationsAt = resolution => Array.from({ length: MAX_VIDEO_SECONDS }, (_, index) => index + 1)
    .filter(seconds => acceptsDuration(limits.duration, seconds, resolution)
      && supportsCall(tool, { ...base, duration: seconds, ...(resolution ? { resolution } : {}) }));
  const resolutions = listed(limits.resolution, props.resolution?.enum)
    .filter(value => RESOLUTION.test(value) && acceptsString(limits.resolution, value) && supportsCall(tool, { ...base, resolution: value }))
    .map(value => ({ value, durations: durationsAt(value) }));
  const start = model.inputs?.includes('image') && limits.startFrame !== false && frameValue(tool, 'startFrame', imagePlaceholder);
  const mimeTypes = start ? RUNWAY_IMAGE_REFERENCE_MIME_TYPES.filter(type => canUploadFile(tools, type)) : [];
  const withStart = { ...base, startFrame: start };
  const startable = mimeTypes.length > 0 && frameRatios.length > 0 && supportsCall(tool, withStart);
  const end = startable && advertised(limits.endFrame) && frameValue(tool, 'endFrame', imagePlaceholder);
  const audio = audioField(tool);
  return {
    ratios, durations: durationsAt(base.resolution), resolutions,
    frames: startable ? { end: !!end && supportsCall(tool, { ...withStart, endFrame: end }), ratios: frameRatios, mimeTypes } : null,
    audio: !!audio && audioAdvertised(limits.generateAudio ?? limits.audio) && supportsCall(tool, { ...base, [audio]: true }),
  };
}

function modelDefaults(kind, model) {
  if (kind !== 'video') return {};
  return { duration: 5, ratio: '16:9', ...(model === 'seedance-2.5' ? { resolution: '720p' } : {}) };
}

export function generationArgs(kind, model, promptText, reference, audioTool, seconds) {
  if (kind === 'audio') return audioArgs(audioTool, model, promptText, reference, seconds);
  return {
    model, promptText, rationale,
    ...(kind === 'video' ? modelDefaults(kind, model) : { count: 1 }),
  };
}

/** One model's current capabilities, or a refusal when Runway cannot confirm them. */
export async function readModelDetail(client, tools, row) {
  const lookup = { model: row.id };
  requireTool(tools, 'get_model', lookup);
  const detail = readStructured(await client.call('get_model', lookup), detailSchema);
  if (!detail.success || detail.data.model.id !== row.id) {
    throw creativeError('Runway returned invalid Creative model capabilities.');
  }
  if (catalogState(detail.data) !== 'ready') {
    throw creativeError('Runway could not confirm current access to this model. Refresh models before generating.', 'RUNWAY_CREATIVE_CATALOG_UNVERIFIED');
  }
  const capabilities = settings.default({}).safeParse(detail.data.model.settings);
  if (!capabilities.success) throw creativeError(UNSUPPORTED_DETAIL_REASON, UNSUPPORTED_DETAIL);
  return { ...detail.data.model, settings: capabilities.data };
}

async function verifyModel(client, tools, row, args, frames = false) {
  const model = await readModelDetail(client, tools, row);
  return eligible(model, row.modality) && acceptsSettings(model, args, frames) ? model : null;
}

export async function discoverCreativeModels(client) {
  const tools = await client.listTools();
  requireTool(tools, 'get_task', { id: 'discovery-only' });
  const result = await listModels(client, tools);
  const status = catalogState(result);
  const models = { image: [], video: [], audio: [] };
  const rows = result.models.filter(row => row.modality !== '3d');
  // List rows advertise the operation and inputs, but only details describe video lengths and ratios.
  const candidates = status === 'ready' ? rows.filter(row => eligible(row, row.modality)) : [];
  let lookupError;
  const supported = await mapWithConcurrency(candidates, 8, async row => {
    if (lookupError) return false;
    const rowTool = tools.find(tool => tool.name === row.tool);
    const args = generationArgs(row.modality, row.id, 'PortOS model discovery', undefined, rowTool, probeSeconds(rowTool));
    if (!supportsCall(rowTool, args)) return false;
    try { return await verifyModel(client, tools, row, args); }
    catch (error) {
      if (error?.code === UNSUPPORTED_DETAIL) return { unavailableReason: UNSUPPORTED_DETAIL_REASON };
      lookupError ??= error;
      return false;
    }
  });
  if (lookupError) throw lookupError;
  const choices = new Map(candidates.map((row, index) => [row, supported[index]]));
  const entries = rows.map(row => {
    const choice = choices.get(row);
    const detail = choice?.unavailableReason ? null : choice;
    const canSubmit = !!detail;
    if (canSubmit) {
      const speech = tools.find(tool => tool.name === row.tool);
      const source = AUDIO_SOURCE_BY_TOOL[row.tool];
      // A picture-synced effects pass needs both the video field and an explicit speech toggle, so speech can be excluded.
      const syncable = source === 'effects' && !!effectsVideoField(speech) && !!fieldOf(speech, ['preserveSpeech'], isBoolean);
      const limits = row.modality === 'audio' && (source ? syncable : acceptsVideoReference(detail)) ? referenceLimits(speech) : null;
      const taskReference = !source && limits && supportsCall(speech, generationArgs('audio', row.id, 'PortOS model discovery', { taskId: 'discovery-only' }, speech));
      const localUpload = limits && canUpload(tools, speech, row, limits);
      const maxBytes = Math.min(RUNWAY_VIDEO_REFERENCE_MAX_BYTES, tools.find(item => item.name === 'init_upload')?.inputSchema?.properties?.fileSize?.maximum ?? Infinity);
      const videoReference = taskReference || localUpload ? { ...limits, ...(localUpload ? { localUpload: true, maxBytes } : {}),
        ...(!taskReference ? { taskUnavailable: true } : {}) } : null;
      const still = row.modality === 'image' ? stillControls(tools, tools.find(tool => tool.name === row.tool), detail) : {};
      const clip = row.modality === 'video' ? videoControls(tools, speech, detail) : {};
      const defaults = modelDefaults(row.modality, row.id);
      models[row.modality].push({ id: row.id, label: row.name, ...(Object.keys(defaults).length ? { defaults } : {}),
        ...(still.ratios ? { ratios: still.ratios } : {}),
        ...(clip.ratios?.length ? { ratios: clip.ratios } : {}), ...(clip.durations?.length ? { durations: clip.durations } : {}),
        ...(clip.resolutions?.length ? { resolutions: clip.resolutions } : {}), ...(clip.frames ? { frames: clip.frames } : {}),
        ...(clip.audio ? { audio: true } : {}),
        ...(still.references ? { references: { min: still.references.min, max: still.references.max, mimeTypes: still.references.mimeTypes } } : {}),
        ...(row.modality === 'audio' ? {
        promptLimit: Math.min(row.id === 'seed-audio-1.0' ? 2048 : 8000, detail.settings.text?.maxLength ?? Infinity, speech?.inputSchema?.properties?.text?.maxLength ?? Infinity),
        ...(videoReference ? { videoReference } : {}),
        ...(source ? { source, seconds: audioDurationLimits(speech), wav: wavAdvertised(speech),
          ...(source === 'music' ? { instrumental: !!fieldOf(speech, INSTRUMENTAL_FIELDS, isBoolean) } : {}) } : {}),
      } : {}) });
    }
    return { ...row, canSubmit, ...(choice?.unavailableReason ? { unavailableReason: choice.unavailableReason } : {}) };
  });
  return { models, catalog: { status, entries } };
}

const STILL_MISMATCH = 'This model does not accept that aspect ratio or reference set. Refresh models to see its current controls.';
const CLIP_MISMATCH = 'This model does not accept that duration, resolution, aspect ratio, audio or frame combination. Refresh models to see its current controls.';
const wantsReference = (file, uploaded, task) => !!(file || uploaded || task);
const incompatible = (message = 'This model cannot run the current PortOS request. Refresh models or choose another model.') => creativeError(
  message, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE', 400,
);

export async function verifyCreativeSubmission(client, { kind, model, prompt, audioTool, audioSeconds, referenceTaskId, referenceFile, uploadedReference, ratio, referenceImages = [], duration, resolution, audio, startFrame, endFrame }) {
  const tools = await client.listTools();
  requireTool(tools, 'get_task', { id: 'discovery-only' });
  const result = await listModels(client, tools, { modality: kind, query: model });
  if (catalogState(result) !== 'ready') {
    throw creativeError('Runway could not confirm current access to this model. Refresh models before generating.', 'RUNWAY_CREATIVE_CATALOG_UNVERIFIED');
  }
  const row = result.models.find(entry => entry.id === model && entry.modality === kind);
  const tool = tools.find(item => item.name === row?.tool);
  // An explicitly named audio tool is never swapped for another, and a request that names none is speech.
  const wantedAudio = kind === 'audio' ? audioTool ?? CREATIVE_AUDIO_TOOLS.speech : null;
  const wrongTool = kind === 'audio' && !!row && (row.tool !== wantedAudio || !AUDIO_TOOL_NAMES.includes(wantedAudio)
    || (wantedAudio === CREATIVE_AUDIO_TOOLS.music && (wantsReference(referenceFile, uploadedReference, referenceTaskId)))
    || (wantedAudio === CREATIVE_AUDIO_TOOLS.effects && referenceTaskId));
  if (wrongTool) throw incompatible('Runway did not confirm this model for the requested audio tool. Refresh models.');
  const wantsUpload = !!(referenceFile || uploadedReference);
  const wantsVideo = wantsUpload || referenceTaskId;
  const videoReference = wantsVideo ? referenceLimits(tool) : null;
  const key = referenceImages.length ? referenceKey(tool) : null;
  const audioName = audio ? audioField(tool) : undefined;
  const frames = kind === 'video' && startFrame ? { start: frameValue(tool, 'startFrame', imagePlaceholder),
    end: endFrame ? frameValue(tool, 'endFrame', imagePlaceholder) : undefined } : null;
  const clip = kind === 'video' && (duration !== undefined || resolution || audio || startFrame || ratio);
  const args = {
    ...generationArgs(kind, model, prompt, wantsUpload && videoReference
      ? { ...uploadReference, durationSeconds: referenceFile?.durationSeconds ?? videoReference.min }
      : referenceTaskId ? { taskId: referenceTaskId } : null, tool, audioSeconds),
    ...(ratio ? { ratio } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(resolution ? { resolution } : {}),
    ...(audioName ? { [audioName]: true } : {}),
    ...(frames?.start !== undefined ? { startFrame: frames.start } : {}),
    ...(frames?.end !== undefined ? { endFrame: frames.end } : {}),
    ...(key ? { referenceImages: referenceArgs(key, referenceImages.map(() => imagePlaceholder)) } : {}),
  };
  const stills = kind === 'image' && (ratio || referenceImages.length);
  if (referenceFile?.durationSeconds !== undefined && videoReference
    && (referenceFile.durationSeconds < videoReference.min || referenceFile.durationSeconds > videoReference.max)) {
    throw incompatible(`Choose a reference of ${videoReference.min}–${videoReference.max} seconds. Extend or shorten the shot range.`);
  }
  if (referenceFile?.size && !canUploadFile(tools, 'video/mp4', referenceFile.size)) {
    throw incompatible('Runway cannot upload a reference of this size. Shorten the shot range.');
  }
  if (!row || !eligible(row, kind) || (kind !== 'image' && referenceImages.length) || (kind === 'audio' && ratio)
    || (wantsVideo && !videoReference) || (wantsUpload && !canUpload(tools, tool, row, videoReference, referenceFile?.size))
    || (audio && !audioName) || (startFrame && frames.start === undefined) || (endFrame && frames?.end === undefined)) throw incompatible();
  if (!supportsCall(tool, args)) {
    throw stills ? incompatible(STILL_MISMATCH) : clip ? incompatible(CLIP_MISMATCH) : incompatible();
  }
  const detail = await verifyModel(client, tools, row, args, !!frames);
  if (!detail) throw clip ? incompatible(CLIP_MISMATCH) : incompatible();
  const { ratios = [], references } = kind === 'image' ? stillControls(tools, tool, detail) : {};
  if ((ratio && !ratios.includes(ratio) && kind === 'image') || (referenceImages.length && (!references
    || referenceImages.length < references.min || referenceImages.length > references.max))) {
    throw incompatible(STILL_MISMATCH);
  }
  const controls = kind === 'video' ? videoControls(tools, tool, detail) : null;
  if (controls && clip) {
    const pool = frames ? controls.frames?.ratios : controls.ratios;
    const lengths = (resolution ? controls.resolutions.find(item => item.value === resolution)?.durations : controls.durations) ?? [];
    if ((ratio && !pool?.includes(ratio)) || (resolution && !controls.resolutions.some(item => item.value === resolution))
      || (duration !== undefined && !lengths.includes(duration)) || (audio && !controls.audio)
      || (frames && (!controls.frames || (endFrame && !controls.frames.end)))
      || (frames && !pool?.includes(args.ratio))) throw incompatible(CLIP_MISMATCH);
  }
  return {
    tool: row.tool, args, videoReference,
    setReference: (value, reference) => {
      const properties = referenceNode(tool)?.properties ?? {};
      const projected = Object.fromEntries(Object.entries(reference).filter(([key]) => Object.hasOwn(properties, key)));
      if (tool.name === CREATIVE_AUDIO_TOOLS.effects) value[effectsVideoField(tool)] = projected;
      else value.seedAudio.referenceVideo = projected;
    }, imageReference: referenceImages.length ? references : null,
    frames: frames ? controls.frames : null, frameArg: (name, url) => frameValue(tool, name, url),
    acceptsArgs: value => supportsCall(tool, value),
    estimateCredits: () => estimateCredits(client, tools, args),
  };
}

// Only a tool whose name says it estimates is called: a dry-run or preview tool could still bill.
export const ESTIMATE_TOOLS = new Set(CREATIVE_ESTIMATE_TOOLS);
export const estimateSchema = z.object({ credits: z.number().min(0).finite() });

/** Workspace credits Runway estimates for these args, or null when no estimator is advertised or it declines. */
async function estimateCredits(client, tools, { startFrame, endFrame, referenceImages, ...args }) {
  const estimator = tools.find(item => ESTIMATE_TOOLS.has(item.name) && supportsCall(item, args));
  if (!estimator) return null;
  const parsed = readStructured(await client.call(estimator.name, args), estimateSchema);
  return parsed.success ? parsed.data.credits : null;
}
