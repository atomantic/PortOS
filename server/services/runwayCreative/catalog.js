/** Validate Creative workspace model capabilities against the single-output Media Gen request. */
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import {
  RUNWAY_CREATIVE_UPLOAD_FILENAMES, RUNWAY_IMAGE_REFERENCE_MAX_COUNT, RUNWAY_IMAGE_REFERENCE_MIME_TYPES, RUNWAY_SEED_AUDIO_MODELS,
  RUNWAY_VIDEO_AUDIO_SECONDS, runwayCreativeModelIdSchema, runwayCreativeRatioSchema,
} from '../../lib/runwayCreativeValidation.js';
import { z } from '../../lib/schema/index.js';
import { creativeError } from './client.js';

const generationTools = { image: 'generate_image', video: 'generate_video', audio: 'generate_speech' };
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
});
const detailSchema = z.object({ ...availability, model: modelRow.extend({ settings: settings.default({}) }) });

const catalogState = (result) => {
  if (result.availabilityFreshness === 'recent') return 'stale';
  return result.availabilityKnown && result.availabilityFreshness === 'fresh' ? 'ready' : 'unavailable';
};

function readStructured(result, schema) {
  if (result.structuredContent !== undefined) return schema.safeParse(result.structuredContent);
  for (const block of result.content ?? []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    try { return schema.safeParse(JSON.parse(block.text)); }
    catch { /* Ignore prose and accept only the modeled JSON result. */ }
  }
  return schema.safeParse(undefined);
}

function supportsCall(tool, args) {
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

function requireTool(tools, name, args) {
  if (!supportsCall(tools.find(tool => tool.name === name), args)) {
    throw creativeError('Runway did not advertise the expected Creative model or task lookup tools.');
  }
}

async function listModels(client, tools, args = {}) {
  requireTool(tools, 'list_models', args);
  const parsed = readStructured(await client.call('list_models', args), catalogSchema);
  if (!parsed.success) throw creativeError('Runway returned an invalid Creative model catalog.');
  return parsed.data;
}

const eligible = (row, kind) => Object.hasOwn(generationTools, kind)
  && row.modality === kind && row.tool === generationTools[kind] && row.availability === 'available'
  && row.operations.includes('generate') && row.inputs?.includes('text')
  && (kind !== 'audio' || RUNWAY_SEED_AUDIO_MODELS.includes(row.id));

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

function acceptsSettings(row, args) {
  const limits = row.settings;
  if (row.modality === 'audio') {
    const max = Math.min(row.id === 'seed-audio-1.0' ? 2048 : Infinity, limits.text?.maxLength ?? Infinity);
    return args.text.length <= max && (!args.seedAudio || acceptsVideoReference(row));
  }
  if (args.promptText.length > (limits.promptText?.maxLength ?? Infinity)) return false;
  if (row.modality === 'image') return (limits.count === undefined || acceptsNumber(limits.count, args.count))
    && (args.ratio === undefined || acceptsString(limits.ratio, args.ratio));
  return acceptsDuration(limits.duration, args.duration, args.resolution) && acceptsString(limits.ratio, args.ratio)
    && (args.resolution === undefined || acceptsString(limits.resolution, args.resolution));
}

const acceptsVideoReference = row => row.id === 'seed-audio-1.5'
  && row.inputs?.includes('video') && row.settings.seedAudio === true;

function referenceLimits(speechTool) {
  const seconds = speechTool?.inputSchema?.properties?.seedAudio?.properties?.referenceVideo?.properties?.durationSeconds;
  if (seconds?.type !== 'number') return null;
  const min = Math.max(RUNWAY_VIDEO_AUDIO_SECONDS.min, seconds.minimum ?? 0);
  const max = Math.min(RUNWAY_VIDEO_AUDIO_SECONDS.max, seconds.maximum ?? Infinity);
  return min <= max ? { min, max } : null;
}

const uploadReference = { url: 'https://media.runwayml.com/reference.mp4', durationSeconds: RUNWAY_VIDEO_AUDIO_SECONDS.min };
// Stands in for a provider asset URL until the operator's still is uploaded; never sent to a paid tool.
const imagePlaceholder = 'https://media.runwayml.com/reference.png';
function canUploadFile(tools, mimeType) {
  const find = name => tools.find(tool => tool.name === name);
  const filename = RUNWAY_CREATIVE_UPLOAD_FILENAMES[mimeType];
  return supportsCall(find('init_upload'), { filename, fileSize: 1, mimeType, rationale })
    && supportsCall(find('complete_upload'), {
      uploadId: 'discovery-only', filename, mimeType, rationale, parts: [{ partNumber: 1, etag: 'discovery-only' }],
    });
}
const canUpload = (tools, speech, row) => supportsCall(speech, generationArgs('audio', row.id, 'PortOS model discovery', uploadReference))
  && canUploadFile(tools, 'video/mp4');

/** The advertised reference item key: the tool takes `referenceImages: [{ uri }]` or `[{ url }]`, nothing else. */
function referenceKey(tool) {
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

function generationArgs(kind, model, promptText, reference) {
  if (kind === 'audio') return { model, text: promptText, rationale,
    ...(reference ? { seedAudio: { referenceVideo: reference } } : {}),
  };
  return {
    model, promptText, rationale,
    ...(kind === 'video' ? { duration: 5, ratio: '16:9', ...(model === 'seedance-2.5' ? { resolution: '720p' } : {}) } : { count: 1 }),
  };
}

async function verifyModel(client, tools, row, args) {
  const lookup = { model: row.id };
  requireTool(tools, 'get_model', lookup);
  const detail = readStructured(await client.call('get_model', lookup), detailSchema);
  if (!detail.success || detail.data.model.id !== row.id) {
    throw creativeError('Runway returned invalid Creative model capabilities.');
  }
  if (catalogState(detail.data) !== 'ready') {
    throw creativeError('Runway could not confirm current access to this model. Refresh models before generating.', 'RUNWAY_CREATIVE_CATALOG_UNVERIFIED');
  }
  const model = detail.data.model;
  return eligible(model, row.modality) && acceptsSettings(model, args) ? model : null;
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
    const args = generationArgs(row.modality, row.id, 'PortOS model discovery');
    if (!supportsCall(tools.find(tool => tool.name === row.tool), args)) return false;
    try { return await verifyModel(client, tools, row, args); }
    catch (error) { lookupError ??= error; return false; }
  });
  if (lookupError) throw lookupError;
  const choices = new Map(candidates.map((row, index) => [row, supported[index]]));
  const entries = rows.map(row => {
    const detail = choices.get(row);
    const canSubmit = !!detail;
    if (canSubmit) {
      const speech = tools.find(tool => tool.name === row.tool);
      const limits = row.modality === 'audio' && acceptsVideoReference(detail) ? referenceLimits(speech) : null;
      const taskReference = limits && supportsCall(speech, generationArgs('audio', row.id, 'PortOS model discovery', { taskId: 'discovery-only' }));
      const localUpload = limits && canUpload(tools, speech, row);
      const videoReference = taskReference || localUpload ? { ...limits, ...(localUpload ? { localUpload: true } : {}),
        ...(!taskReference ? { taskUnavailable: true } : {}) } : null;
      const still = row.modality === 'image' ? stillControls(tools, tools.find(tool => tool.name === row.tool), detail) : {};
      models[row.modality].push({ id: row.id, label: row.name, ...(still.ratios ? { ratios: still.ratios } : {}),
        ...(still.references ? { references: { min: still.references.min, max: still.references.max, mimeTypes: still.references.mimeTypes } } : {}),
        ...(row.modality === 'audio' ? {
        promptLimit: Math.min(row.id === 'seed-audio-1.0' ? 2048 : 8000, detail.settings.text?.maxLength ?? Infinity),
        ...(videoReference ? { videoReference } : {}),
      } : {}) });
    }
    return { ...row, canSubmit };
  });
  return { models, catalog: { status, entries } };
}

const STILL_MISMATCH = 'This model does not accept that aspect ratio or reference set. Refresh models to see its current controls.';
const incompatible = (message = 'This model cannot run the current PortOS request. Refresh models or choose another model.') => creativeError(
  message, 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE', 400,
);

export async function verifyCreativeSubmission(client, { kind, model, prompt, referenceTaskId, referenceFile, ratio, referenceImages = [] }) {
  const tools = await client.listTools();
  requireTool(tools, 'get_task', { id: 'discovery-only' });
  const result = await listModels(client, tools, { modality: kind, query: model });
  if (catalogState(result) !== 'ready') {
    throw creativeError('Runway could not confirm current access to this model. Refresh models before generating.', 'RUNWAY_CREATIVE_CATALOG_UNVERIFIED');
  }
  const row = result.models.find(entry => entry.id === model && entry.modality === kind);
  const tool = tools.find(item => item.name === row?.tool);
  const wantsVideo = referenceFile || referenceTaskId;
  const videoReference = wantsVideo ? referenceLimits(tool) : null;
  const key = referenceImages.length ? referenceKey(tool) : null;
  const args = {
    ...generationArgs(kind, model, prompt, referenceFile && videoReference
      ? { ...uploadReference, durationSeconds: videoReference.min }
      : referenceTaskId ? { taskId: referenceTaskId } : null),
    ...(ratio ? { ratio } : {}),
    ...(key ? { referenceImages: referenceArgs(key, referenceImages.map(() => imagePlaceholder)) } : {}),
  };
  const stills = ratio || referenceImages.length;
  if (!row || !eligible(row, kind) || (stills && kind !== 'image') || (wantsVideo && !videoReference)
    || (referenceFile && !canUpload(tools, tool, row))) throw incompatible();
  if (!supportsCall(tool, args)) {
    throw stills ? incompatible(STILL_MISMATCH) : incompatible();
  }
  const detail = await verifyModel(client, tools, row, args);
  if (!detail) throw incompatible();
  const { ratios = [], references } = kind === 'image' ? stillControls(tools, tool, detail) : {};
  if ((ratio && !ratios.includes(ratio)) || (referenceImages.length && (!references
    || referenceImages.length < references.min || referenceImages.length > references.max))) {
    throw incompatible(STILL_MISMATCH);
  }
  return {
    tool: generationTools[kind], args, videoReference, imageReference: referenceImages.length ? references : null,
    acceptsArgs: value => supportsCall(tool, value),
  };
}
