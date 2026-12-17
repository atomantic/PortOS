/** Validate Creative workspace model capabilities against the single-output Media Gen request. */
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { runwayCreativeModelIdSchema } from '../../lib/runwayCreativeValidation.js';
import { z } from '../../lib/schema/index.js';
import { creativeError } from './client.js';

const generationTools = { image: 'generate_image', video: 'generate_video' };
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
const settings = z.object({
  promptText: z.union([z.literal(true), z.object({ maxLength: z.number().int().positive() })]).optional(),
  count: numberLimit.optional(),
  duration: z.union([z.literal(true), numericRange.extend({ byResolution: z.record(z.string(), numericRange).optional() })]).optional(),
  ratio: stringLimit.optional(),
  resolution: stringLimit.optional(),
});
const detailSchema = z.object({ ...availability, model: modelRow.extend({ settings }) });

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
  && row.operations.includes('generate') && row.inputs?.includes('text');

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
  if (args.promptText.length > (limits.promptText?.maxLength ?? Infinity)) return false;
  if (row.modality === 'image') return limits.count === undefined || acceptsNumber(limits.count, args.count);
  return acceptsDuration(limits.duration, args.duration, args.resolution) && acceptsString(limits.ratio, args.ratio)
    && (args.resolution === undefined || acceptsString(limits.resolution, args.resolution));
}

function generationArgs(kind, model, promptText) {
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
  return eligible(detail.data.model, row.modality) && acceptsSettings(detail.data.model, args);
}

export async function discoverCreativeModels(client) {
  const tools = await client.listTools();
  requireTool(tools, 'get_task', { id: 'discovery-only' });
  const result = await listModels(client, tools);
  const status = catalogState(result);
  const models = { image: [], video: [] };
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
  const choices = new Set(candidates.filter((_, index) => supported[index]));
  const entries = rows.map(row => {
    const canSubmit = choices.has(row);
    if (canSubmit) models[row.modality].push({ id: row.id, label: row.name });
    return { ...row, canSubmit };
  });
  return { models, catalog: { status, entries } };
}

export async function verifyCreativeSubmission(client, { kind, model, prompt }) {
  const tools = await client.listTools();
  requireTool(tools, 'get_task', { id: 'discovery-only' });
  const result = await listModels(client, tools, { modality: kind, query: model });
  if (catalogState(result) !== 'ready') {
    throw creativeError('Runway could not confirm current access to this model. Refresh models before generating.', 'RUNWAY_CREATIVE_CATALOG_UNVERIFIED');
  }
  const row = result.models.find(entry => entry.id === model && entry.modality === kind);
  const args = generationArgs(kind, model, prompt);
  if (!row || !eligible(row, kind) || !supportsCall(tools.find(tool => tool.name === row.tool), args)
    || !await verifyModel(client, tools, row, args)) {
    throw creativeError('This model cannot run the current PortOS request. Refresh models or choose another model.', 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE', 400);
  }
  return { tool: generationTools[kind], args };
}
