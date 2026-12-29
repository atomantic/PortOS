/** Validate Creative workspace model capabilities against the single-output Media Gen request. */
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import {
  RUNWAY_CREATIVE_UPLOAD_FILENAMES, RUNWAY_IMAGE_REFERENCE_MAX_COUNT, RUNWAY_IMAGE_REFERENCE_MIME_TYPES, RUNWAY_SEED_AUDIO_MODELS,
  RUNWAY_VIDEO_AUDIO_SECONDS, RUNWAY_VIDEO_REFERENCE_MAX_BYTES, runwayCreativeModelIdSchema, runwayCreativeRatioSchema,
} from '../../lib/runwayCreativeValidation.js';
import { z } from '../../lib/schema/index.js';
import { CREATIVE_AUDIO_TOOLS, CREATIVE_ESTIMATE_TOOLS, creativeError } from './client.js';
import { withRunwayReason } from './failureReason.js';
import { extractMcpJson } from './mcpJson.js';

const generationTools = { image: 'generate_image', video: 'generate_video', audio: CREATIVE_AUDIO_TOOLS.speech };
const AUDIO_TOOL_NAMES = Object.values(CREATIVE_AUDIO_TOOLS);
const AUDIO_SOURCE_BY_TOOL = { [CREATIVE_AUDIO_TOOLS.effects]: 'effects', [CREATIVE_AUDIO_TOOLS.music]: 'music' };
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

function readStructured(result, schema) {
  const data = result.structuredContent === undefined ? extractMcpJson(result) : result.structuredContent;
  return schema.safeParse(data);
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

export async function loadReadyModelRow(client, kind, model) {
  const tools = await client.listTools();
  requireTool(tools, 'get_task', { id: 'discovery-only' });
  const result = await listModels(client, tools, { modality: kind, query: model });
  if (catalogState(result) !== 'ready') {
    throw creativeError('Runway could not confirm current access to this model. Refresh models before generating.', 'RUNWAY_CREATIVE_CATALOG_UNVERIFIED');
  }
  return { tools, row: result.models.find(entry => entry.id === model && entry.modality === kind) };
}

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
export const numeric = type => type === 'number' || type === 'integer';
export const propertyOf = (properties, names, test) => names.find(name => test(properties?.[name]?.type));
const fieldOf = (tool, names, test = numeric) => propertyOf(tool?.inputSchema?.properties, names, test);
const isBoolean = type => type === 'boolean';
export const isString = type => type === 'string';
const instrumentalField = tool => fieldOf(tool, INSTRUMENTAL_FIELDS, isBoolean);
const preserveSpeechField = tool => fieldOf(tool, ['preserveSpeech'], isBoolean);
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

// Stand-ins for staged files, used only in verification and quotes.
export const VIDEO_PLACEHOLDER = 'https://media.runwayml.com/reference.mp4';
export const IMAGE_PLACEHOLDER = 'https://media.runwayml.com/reference.png';

export const maxUploadBytes = tools => Math.min(RUNWAY_VIDEO_REFERENCE_MAX_BYTES,
  tools.find(item => item.name === 'init_upload')?.inputSchema?.properties?.fileSize?.maximum ?? Infinity);
export function canUploadFile(tools, mimeType, fileSize = 1) {
  const find = name => tools.find(tool => tool.name === name);
  const filename = RUNWAY_CREATIVE_UPLOAD_FILENAMES[mimeType];
  return supportsCall(find('init_upload'), { filename, fileSize, mimeType, rationale })
    && supportsCall(find('complete_upload'), {
      uploadId: 'discovery-only', filename, mimeType, rationale, parts: [{ partNumber: 1, etag: 'discovery-only' }],
    });
}
const canUpload = (tools, speech, row, limits, fileSize) => supportsCall(speech, generationArgs('audio', row.id, 'PortOS model discovery', { url: VIDEO_PLACEHOLDER, durationSeconds: limits.min }, speech))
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
    const instrumental = instrumentalField(tool);
    return { ...base, ...(instrumental ? { [instrumental]: true } : {}) };
  }
  const video = effectsVideoField(tool);
  const speech = preserveSpeechField(tool);
  return { ...base, ...(speech ? { [speech]: false } : {}), ...(wavAdvertised(tool) ? { format: 'wav' } : {}),
    ...(reference && video ? { [video]: reference } : {}) };
}

/** Bounds and upload formats for a tool that takes `referenceImages: [{ uri }]` or `[{ url }]`. */
export function referenceImageLimits(tools, tool, model, minimum = 1) {
  const field = tool?.inputSchema?.properties?.referenceImages;
  if (field?.type !== 'array' || field.items?.type !== 'object') return null;
  const properties = field.items.properties;
  const key = referenceKey(tool);
  if (!key) return null;
  const limit = model.settings.referenceImages === true ? {} : model.settings.referenceImages;
  const min = Math.max(minimum, field.minItems ?? minimum, limit?.min ?? minimum);
  const max = Math.min(RUNWAY_IMAGE_REFERENCE_MAX_COUNT, field.maxItems ?? Infinity, limit?.max ?? Infinity);
  const mimeTypes = min <= max ? imageUploadTypes(tools) : [];
  return { key, tagged: isString(properties.tag?.type), min, max, mimeTypes };
}

function referenceKey(tool) {
  const field = tool?.inputSchema?.properties?.referenceImages;
  if (field?.type !== 'array' || field.items?.type !== 'object') return undefined;
  return propertyOf(field.items.properties, ['uri', 'url'], isString);
}

const imageUploadTypes = tools => RUNWAY_IMAGE_REFERENCE_MIME_TYPES.filter(type => canUploadFile(tools, type));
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
  const limits = model.inputs?.includes('image') ? referenceImageLimits(tools, tool, model) : null;
  const acceptsCount = count => supportsCall(tool, { ...base, referenceImages: referenceArgs(limits.key, Array(count).fill(IMAGE_PLACEHOLDER)) });
  const references = limits?.mimeTypes.length && acceptsCount(limits.min) && acceptsCount(limits.max)
    ? { min: limits.min, max: limits.max, mimeTypes: limits.mimeTypes, key: limits.key } : null;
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
  const key = item ? propertyOf(item, ['uri', 'url'], isString) : null;
  return key ? { [key]: url } : undefined;
}
export const audioField = tool => ['generateAudio', 'audio'].find(name => tool?.inputSchema?.properties?.[name]?.type === 'boolean');

const listedValues = (limit, field) => uniqueStrings(limit === true ? field?.enum : limit?.values);
const listedRatios = (tool, limits) => listedValues(limits.ratio, tool?.inputSchema?.properties?.ratio)
  .filter(ratio => runwayCreativeRatioSchema.safeParse(ratio).success);
const listedResolutions = (tool, limits) => listedValues(limits.resolution, tool?.inputSchema?.properties?.resolution);
const discoveryArgs = (kind, model) => generationArgs(kind, model, 'PortOS model discovery');

function acceptsVideoRatio(tool, limits, base, ratio, frames) {
  const acceptsRatio = frames ? acceptsFrameRatio : acceptsString;
  return acceptsRatio(limits.ratio, ratio) && supportsCall(tool, { ...base, ratio });
}

function acceptsVideoDuration(tool, limits, base, duration, resolution) {
  return Number.isInteger(duration) && duration >= 1 && duration <= MAX_VIDEO_SECONDS
    && acceptsDuration(limits.duration, duration, resolution ?? base.resolution)
    && supportsCall(tool, { ...base, duration, ...(resolution ? { resolution } : {}) });
}

function acceptsVideoResolution(tool, limits, base, resolution) {
  return RESOLUTION.test(resolution) && acceptsString(limits.resolution, resolution) && supportsCall(tool, { ...base, resolution });
}

function acceptsVideoAudio(tool, limits, base) {
  const field = audioField(tool);
  return !!field && audioAdvertised(limits.generateAudio ?? limits.audio) && supportsCall(tool, { ...base, [field]: true });
}

function videoFrameControls(tools, tool, model, base, ratioPool) {
  const limits = model.settings;
  if (!model.inputs?.includes('image') || limits.startFrame === false) return null;
  const start = frameValue(tool, 'startFrame', IMAGE_PLACEHOLDER);
  const withStart = { ...base, startFrame: start };
  if (!start || !supportsCall(tool, withStart)) return null;
  const ratios = ratioPool.filter(ratio => acceptsVideoRatio(tool, limits, base, ratio, true));
  const mimeTypes = imageUploadTypes(tools);
  if (!ratios.length || !mimeTypes.length) return null;
  const end = advertised(limits.endFrame) && frameValue(tool, 'endFrame', IMAGE_PLACEHOLDER);
  return { end: !!end && supportsCall(tool, { ...withStart, endFrame: end }), ratios, mimeTypes };
}

/** Enumerate the advertised choices for discovery. Submission checks only the requested settings. */
export function videoControls(tools, tool, model) {
  const limits = model.settings;
  const base = discoveryArgs('video', model.id);
  const ratioPool = listedRatios(tool, limits);
  const durationsAt = resolution => Array.from({ length: MAX_VIDEO_SECONDS }, (_, index) => index + 1)
    .filter(seconds => acceptsVideoDuration(tool, limits, base, seconds, resolution));
  return {
    ratios: ratioPool.filter(ratio => acceptsVideoRatio(tool, limits, base, ratio, false)),
    durations: durationsAt(),
    resolutions: listedResolutions(tool, limits).filter(value => acceptsVideoResolution(tool, limits, base, value))
      .map(value => ({ value, durations: durationsAt(value) })),
    frames: videoFrameControls(tools, tool, model, base, ratioPool),
    audio: acceptsVideoAudio(tool, limits, base),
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

function presentImageModel(tools, tool, detail) {
  const { ratios, references } = stillControls(tools, tool, detail);
  return {
    ...(ratios ? { ratios } : {}),
    ...(references ? { references: { min: references.min, max: references.max, mimeTypes: references.mimeTypes } } : {}),
  };
}

function presentVideoModel(tools, tool, detail) {
  const { ratios, durations, resolutions, frames, audio } = videoControls(tools, tool, detail);
  return {
    defaults: modelDefaults('video', detail.id),
    ...(ratios.length ? { ratios } : {}),
    ...(durations.length ? { durations } : {}),
    ...(resolutions.length ? { resolutions } : {}),
    ...(frames ? { frames } : {}),
    ...(audio ? { audio: true } : {}),
  };
}

function audioVideoReference(tools, tool, row, detail) {
  const source = AUDIO_SOURCE_BY_TOOL[row.tool];
  const supportsReference = source ? source === 'effects' && effectsVideoField(tool) && preserveSpeechField(tool) : acceptsVideoReference(detail);
  const limits = supportsReference ? referenceLimits(tool) : null;
  if (!limits) return null;
  const taskReference = !source && supportsCall(tool, generationArgs('audio', row.id, 'PortOS model discovery', { taskId: 'discovery-only' }, tool));
  const localUpload = canUpload(tools, tool, row, limits);
  if (!taskReference && !localUpload) return null;
  return { ...limits, ...(localUpload ? { localUpload: true, maxBytes: maxUploadBytes(tools) } : {}),
    ...(!taskReference ? { taskUnavailable: true } : {}) };
}

function presentAudioModel(tools, tool, detail, row) {
  const source = AUDIO_SOURCE_BY_TOOL[row.tool];
  const videoReference = audioVideoReference(tools, tool, row, detail);
  return {
    promptLimit: Math.min(row.id === 'seed-audio-1.0' ? 2048 : 8000, detail.settings.text?.maxLength ?? Infinity, tool?.inputSchema?.properties?.text?.maxLength ?? Infinity),
    ...(videoReference ? { videoReference } : {}),
    ...(source ? { source, seconds: audioDurationLimits(tool), wav: wavAdvertised(tool) } : {}),
    ...(source === 'music' ? { instrumental: !!instrumentalField(tool) } : {}),
  };
}

const presenters = { image: presentImageModel, video: presentVideoModel, audio: presentAudioModel };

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
      const tool = tools.find(item => item.name === row.tool);
      const controls = presenters[row.modality](tools, tool, detail, row);
      models[row.modality].push({ id: row.id, label: row.name, ...controls });
    }
    return { ...row, canSubmit, ...(choice?.unavailableReason ? { unavailableReason: choice.unavailableReason } : {}) };
  });
  return { models, catalog: { status, entries } };
}

const STILL_MISMATCH = 'This model does not accept that aspect ratio or reference set. Refresh models to see its current controls.';
const CLIP_MISMATCH = 'This model does not accept that duration, resolution, aspect ratio, audio or frame combination. Refresh models to see its current controls.';
export const incompatible = (message = 'This model cannot run the current PortOS request. Refresh models or choose another model.') => creativeError(
  message, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE', 400,
);

async function verifyImageSubmission({ client, tools, row, tool }, { prompt, ratio, referenceImages = [] }) {
  const key = referenceImages.length ? referenceKey(tool) : null;
  const args = {
    ...generationArgs('image', row.id, prompt),
    ...(ratio ? { ratio } : {}),
    ...(key ? { referenceImages: referenceArgs(key, referenceImages.map(() => IMAGE_PLACEHOLDER)) } : {}),
  };
  if (!supportsCall(tool, args)) throw incompatible(ratio || referenceImages.length ? STILL_MISMATCH : undefined);
  const detail = await verifyModel(client, tools, row, args);
  if (!detail) throw incompatible();
  if (!ratio && !referenceImages.length) return { args };
  const { ratios, references } = stillControls(tools, tool, detail);
  if (ratio && !ratios?.includes(ratio)) throw incompatible(STILL_MISMATCH);
  if (referenceImages.length && (!references || referenceImages.length < references.min || referenceImages.length > references.max)) {
    throw incompatible(STILL_MISMATCH);
  }
  return { args, imageReference: referenceImages.length ? references : null };
}

function verifyVideoControls(tools, tool, model, args, { ratio, duration, resolution, audio, startFrame, endFrame }) {
  const limits = model.settings;
  const base = discoveryArgs('video', model.id);
  if (resolution && (!listedResolutions(tool, limits).includes(resolution) || !acceptsVideoResolution(tool, limits, base, resolution))) {
    throw incompatible(CLIP_MISMATCH);
  }
  if (duration !== undefined && !acceptsVideoDuration(tool, limits, base, duration, resolution)) throw incompatible(CLIP_MISMATCH);
  if (audio && !acceptsVideoAudio(tool, limits, base)) throw incompatible(CLIP_MISMATCH);
  if (!ratio && !startFrame) return null;
  const ratioPool = listedRatios(tool, limits);
  if (startFrame) {
    const frames = videoFrameControls(tools, tool, model, base, ratioPool);
    if (!frames?.ratios.includes(args.ratio) || (endFrame && !frames.end)) throw incompatible(CLIP_MISMATCH);
    return frames;
  }
  if (!ratioPool.includes(ratio) || !acceptsVideoRatio(tool, limits, base, ratio, false)) throw incompatible(CLIP_MISMATCH);
  return null;
}

async function verifyVideoSubmission({ client, tools, row, tool }, request) {
  const { prompt, ratio, duration, resolution, audio, startFrame, endFrame } = request;
  const audioName = audio ? audioField(tool) : undefined;
  const start = startFrame ? frameValue(tool, 'startFrame', IMAGE_PLACEHOLDER) : undefined;
  const end = startFrame && endFrame ? frameValue(tool, 'endFrame', IMAGE_PLACEHOLDER) : undefined;
  if ((audio && !audioName) || (startFrame && start === undefined) || (endFrame && end === undefined)) throw incompatible();
  const args = {
    ...generationArgs('video', row.id, prompt),
    ...(ratio ? { ratio } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(resolution ? { resolution } : {}),
    ...(audioName ? { [audioName]: true } : {}),
    ...(start !== undefined ? { startFrame: start } : {}),
    ...(end !== undefined ? { endFrame: end } : {}),
  };
  const mismatch = duration !== undefined || resolution || audio || startFrame || ratio ? CLIP_MISMATCH : undefined;
  if (!supportsCall(tool, args)) throw incompatible(mismatch);
  const detail = await verifyModel(client, tools, row, args, !!startFrame);
  if (!detail) throw incompatible(mismatch);
  return { args, frames: verifyVideoControls(tools, tool, detail, args, request) };
}

function verifyAudioReference(tools, tool, row, { referenceTaskId, referenceFile, uploadedReference }) {
  const wantsUpload = !!(referenceFile || uploadedReference);
  if (!wantsUpload && !referenceTaskId) return { videoReference: null, reference: null };
  const videoReference = referenceLimits(tool);
  const seconds = referenceFile?.durationSeconds;
  if (seconds !== undefined && videoReference && (seconds < videoReference.min || seconds > videoReference.max)) {
    throw incompatible(`Choose a reference of ${videoReference.min}–${videoReference.max} seconds. Extend or shorten the shot range.`);
  }
  if (referenceFile?.size && !canUploadFile(tools, 'video/mp4', referenceFile.size)) {
    throw incompatible('Runway cannot upload a reference of this size. Shorten the shot range.');
  }
  if (!videoReference || (wantsUpload && !canUpload(tools, tool, row, videoReference, referenceFile?.size))) throw incompatible();
  const reference = wantsUpload ? { url: VIDEO_PLACEHOLDER, durationSeconds: seconds ?? videoReference.min } : { taskId: referenceTaskId };
  return { videoReference, reference };
}

async function verifyAudioSubmission({ client, tools, row, tool }, request) {
  const { prompt, audioTool, audioSeconds, referenceTaskId, referenceFile, uploadedReference, ratio } = request;
  const wantsUpload = !!(referenceFile || uploadedReference);
  const wantedAudio = audioTool ?? CREATIVE_AUDIO_TOOLS.speech;
  const music = wantedAudio === CREATIVE_AUDIO_TOOLS.music;
  const effects = wantedAudio === CREATIVE_AUDIO_TOOLS.effects;
  if (row.tool !== wantedAudio || (music && (wantsUpload || referenceTaskId)) || (effects && referenceTaskId)) {
    throw incompatible('Runway did not confirm this model for the requested audio tool. Refresh models.');
  }
  if (ratio || (music && !instrumentalField(tool)) || (effects && wantsUpload && !preserveSpeechField(tool))) throw incompatible();
  const { videoReference, reference } = verifyAudioReference(tools, tool, row, request);
  const args = generationArgs('audio', row.id, prompt, reference, tool, audioSeconds);
  if (!supportsCall(tool, args) || !await verifyModel(client, tools, row, args)) throw incompatible();
  return { args, videoReference };
}

const verifiers = { image: verifyImageSubmission, video: verifyVideoSubmission, audio: verifyAudioSubmission };

export async function verifyCreativeSubmission(client, request) {
  const { kind, model, referenceImages } = request;
  const { tools, row } = await loadReadyModelRow(client, kind, model);
  if (!row || !eligible(row, kind) || (kind !== 'image' && referenceImages?.length)) throw incompatible();
  const tool = tools.find(item => item.name === row.tool);
  const { args, videoReference = null, imageReference = null, frames = null } = await verifiers[kind]({ client, tools, row, tool }, request);
  return {
    tool: row.tool, args, videoReference,
    setReference: (value, reference) => {
      const properties = referenceNode(tool)?.properties ?? {};
      const projected = Object.fromEntries(Object.entries(reference).filter(([key]) => Object.hasOwn(properties, key)));
      if (tool.name === CREATIVE_AUDIO_TOOLS.effects) value[effectsVideoField(tool)] = projected;
      else value.seedAudio.referenceVideo = projected;
    },
    imageReference, frames, frameArg: (name, url) => frameValue(tool, name, url),
    acceptsArgs: value => supportsCall(tool, value),
    estimateCredits: () => {
      const { startFrame, endFrame, referenceImages: stills, ...priced } = args;
      return quoteToolCredits(client, tools, row.tool, priced);
    },
  };
}

// Only a tool whose name says it estimates is called: a dry-run or preview tool could still bill.
const ESTIMATE_TOOLS = new Set(CREATIVE_ESTIMATE_TOOLS);
const estimateSchema = z.object({ credits: z.number().min(0).finite() });

/**
 * Body for an estimator that wraps the request as `{ tool, arguments }`, or null when it does not accept this one.
 * `arguments` may be a free-form object; declared properties are checked like any tool schema.
 */
function wrappedEstimateBody(schema, toolName, args, priced) {
  const { arguments: inner, ...outer } = schema.properties;
  const { required = [] } = schema;
  if (schema.type !== 'object' || inner?.type !== 'object' || !Array.isArray(required)) return null;
  const declared = Object.keys(inner.properties ?? {});
  const request = declared.includes('rationale') ? args : priced;
  if (declared.length ? !supportsCall({ inputSchema: inner }, request) : inner.additionalProperties === false) return null;
  const fields = { tool: toolName, ...(Object.hasOwn(outer, 'rationale') ? { rationale: args.rationale } : {}) };
  const envelope = { type: 'object', properties: outer, required: required.filter(key => key !== 'arguments') };
  return supportsCall({ inputSchema: envelope }, fields) ? { ...fields, arguments: request } : null;
}

/** `toolName` is the verified generation tool. Rationale is sent only where the estimator declares it. */
export function findEstimateCall(tools, toolName, args) {
  const { rationale: _rationale, ...priced } = args;
  for (const tool of tools) {
    if (!ESTIMATE_TOOLS.has(tool.name)) continue;
    const properties = tool.inputSchema?.properties ?? {};
    if (Object.hasOwn(properties, 'tool') && Object.hasOwn(properties, 'arguments')) {
      const body = wrappedEstimateBody(tool.inputSchema, toolName, args, priced);
      if (body) return { name: tool.name, body };
      continue;
    }
    const body = Object.hasOwn(properties, 'rationale') ? args : priced;
    if (supportsCall(tool, body)) return { name: tool.name, body };
  }
  return null;
}

/** `{ credits }` for a confirmed workspace quote, otherwise `{ credits: null, reason }`. */
export async function quoteToolCredits(client, tools, toolName, args) {
  const unknown = reason => ({ credits: null, reason });
  const call = findEstimateCall(tools, toolName, args);
  if (!call) return unknown('Runway did not advertise a credit estimator that accepts this request.');
  try {
    const reply = await client.call(call.name, call.body);
    const parsed = readStructured(reply, estimateSchema);
    return parsed.success ? { credits: parsed.data.credits }
      : unknown(withRunwayReason('Runway replied without a confirmed workspace-credit quote.', reply));
  } catch (error) {
    if (error?.code === 'RUNWAY_CREATIVE_RECONNECT') throw error;
    // Only a definite refusal carries Runway's answer; transport errors talk about resubmitting a generation.
    return unknown(error?.refused ? error.message : 'Runway’s credit estimate did not complete.');
  }
}
