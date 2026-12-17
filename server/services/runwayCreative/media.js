/** Typed, single-output generation through the Creative MCP tool catalog. */
import { z } from '../../lib/schema/index.js';
import { GENERATION_METADATA_LIMITS } from '../../lib/pngMetadata.js';
import { fetchPublicBinary } from '../../lib/safeUrlFetch.js';
import { saveUploadedGalleryImage } from '../imageGen/localGallery.js';
import { saveUploadedGalleryVideoBuffer } from '../videoUpload.js';
import { getRunwayCreativeAccessToken } from './auth.js';
import { creativeError, openCreativeMcp } from './client.js';

const taskIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/);
// Seedream IDs are not in a public Runway schema, so each one is offered only
// when the connected generate_image tool lists it in its model enum. A plan
// without Seedream, or a guessed ID Runway does not use, is simply omitted.
const MODELS = {
  image: {
    'gen-4': { label: 'Gen-4 Image' },
    'seedream-5': { label: 'Seedream 5.0', advertised: true },
    'seedream-5-pro': { label: 'Seedream 5.0 Pro', advertised: true },
    'seedream-5-flash': { label: 'Seedream 5.0 Flash', advertised: true },
    'seedream-5.5': { label: 'Seedream 5.5', advertised: true },
  },
  video: { 'gen-4.5': { label: 'Gen-4.5' }, 'seedance-2.5': { label: 'Seedance 2.5' } },
};
const OPERATIONS = { image: 'generate_image', video: 'generate_video' };
const RATIONALE = 'The user explicitly requested one generation in PortOS Media Gen.';

async function withClient(fn) {
  const client = await openCreativeMcp(await getRunwayCreativeAccessToken());
  try { return await fn(client); } finally { void client.close(); }
}

/** Never execute instructions in MCP text or render its HTML. */
function payload(result) {
  if (result.structuredContent && typeof result.structuredContent === 'object' && Object.keys(result.structuredContent).length) return result.structuredContent;
  for (const block of result.content || []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    try {
      const parsed = JSON.parse(block.text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* Some Creative clients return a labeled text ID instead of JSON. */ }
    const taskId = block.text.match(/^(?:\*\*)?Task ID:?(?:\*\*)? *:?[ \t]*`?([a-zA-Z0-9_-]{8,120})`?[ \t]*$/im)?.[1];
    // Only the explicitly labeled fields are data. Never follow HTML or prose links.
    const status = block.text.match(/^(?:\*\*)?Status:?(?:\*\*)? *:?[ \t]*`?([a-zA-Z]+)`?[ \t]*$/im)?.[1];
    const output = block.text.match(/^(?:\*\*)?(Video|Image)(?: URL| asset):?(?:\*\*)? *:?[ \t]*<?(https:\/\/[^\s>]+)>?[ \t]*$/im);
    if (taskId || status) return { taskId, status, ...(output ? { kind: output[1].toLowerCase(), assetUrl: output[2] } : {}) };
  }
  return {};
}

function taskIdFrom(value) {
  const id = value.taskId ?? value.taskIds?.[0] ?? value.id ?? value.tasks?.[0]?.id ?? value.task?.id;
  return taskIdSchema.safeParse(id).data ?? null;
}

function outputUrlFrom(value, kind) {
  if (value.kind === kind && typeof value.assetUrl === 'string') return value.assetUrl;
  if (value.kind === kind && typeof value.url === 'string') return value.url;
  const outputs = Array.isArray(value.artifacts) ? value.artifacts : Array.isArray(value.outputs) ? value.outputs : [];
  const output = outputs.find((item) => item?.kind === kind || item?.type === kind);
  return output?.url ?? output?.assetUrl ?? null;
}

function providerAsset(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return null;
    return ['.runwayml.com', '.runway.com', '.cloudfront.net', '.amazonaws.com'].some((domain) => url.hostname.endsWith(domain)) ? url : null;
  } catch { return null; }
}

function supported(tool, args) {
  const schema = tool?.inputSchema;
  return schema?.type === 'object'
    && Object.keys(args).every((key) => Object.hasOwn(schema.properties ?? {}, key))
    && (schema.required ?? []).every((key) => Object.hasOwn(args, key))
    && Object.entries(args).every(([key, value]) => !Array.isArray(schema.properties[key].enum) || schema.properties[key].enum.includes(value));
}

function available(tools, kind, model, prompt) {
  const tool = tools.find((entry) => entry.name === OPERATIONS[kind]);
  const args = generationArgs({ kind, model, prompt });
  if (!supported(tool, args)) return null;
  const listed = tool.inputSchema.properties.model.enum;
  return !MODELS[kind][model].advertised || (Array.isArray(listed) && listed.includes(model)) ? { tool, args } : null;
}

export function inspectRunwayCreative() {
  return withClient(async (client) => {
    const tools = await client.listTools();
    const status = tools.find((tool) => tool.name === 'get_task');
    if (!supported(status, { id: 'discovery-only' })) throw creativeError('Runway did not advertise the expected task status tool.');
    return {
      models: Object.fromEntries(Object.entries(MODELS).map(([kind, models]) => [
        kind,
        Object.entries(models).filter(([model]) => available(tools, kind, model, 'discovery-only'))
          .map(([id, value]) => ({ id, label: value.label })),
      ])),
    };
  });
}

function generationArgs({ kind, model, prompt }) {
  return {
    promptText: prompt,
    model,
    rationale: RATIONALE,
    ...(kind === 'video' ? { duration: 5, ratio: '16:9', ...(model === 'seedance-2.5' ? { resolution: '720p' } : {}) } : { count: 1 }),
  };
}

export function submitRunwayCreative({ kind, model, prompt }) {
  if (!Object.hasOwn(MODELS, kind) || !Object.hasOwn(MODELS[kind], model)) throw creativeError('Choose a supported Runway Creative model.', 'VALIDATION_ERROR', 400);
  return withClient(async (client) => {
    const tools = await client.listTools();
    const submission = available(tools, kind, model, prompt);
    if (!submission || !supported(tools.find((entry) => entry.name === 'get_task'), { id: 'discovery-only' })) {
      throw creativeError('Runway did not advertise a compatible tool for this model. No generation was submitted.');
    }
    const result = payload(await client.call(submission.tool.name, submission.args));
    const id = taskIdFrom(result);
    if (!id) throw creativeError('Runway did not return a task ID. Check your Runway task history before submitting again.');
    return { id, kind };
  });
}

async function readTask(client, id, kind) {
  const value = payload(await client.call('get_task', { id }));
  const task = value.task ?? value;
  if (task.taskId !== undefined && task.taskId !== id) throw creativeError('Runway returned a different task. Check its task history.');
  const status = typeof task.status === 'string' ? task.status.toUpperCase() : null;
  if (['QUEUED', 'PENDING', 'THROTTLED', 'RUNNING', 'PROCESSING'].includes(status)) return { status: 'running' };
  if (['FAILED', 'CANCELED', 'CANCELLED'].includes(status)) return { status: 'failed' };
  // Creative can return the finished media directly, with no status field.
  // Require the matching task and original URL for that response shape.
  const directMedia = task === value && task.status === undefined
    && task.taskId === id && task.kind === kind && typeof task.url === 'string';
  if (!directMedia && status !== 'SUCCEEDED') throw creativeError('Runway did not return a recognized task status. Check its task history.');
  const url = providerAsset(directMedia ? task.url : outputUrlFrom(task, kind));
  if (!url) throw creativeError('Runway completed the task, but did not expose a supported file to import. Open it in Runway.');
  // Some Creative responses carry a signed URL and additional private fields.
  // Project only prompt text from the verified task, never its entire payload.
  const prompt = [task.prompt, task.promptText].find(text => typeof text === 'string'
    && text.length <= GENERATION_METADATA_LIMITS.prompt && text.trim() && !text.includes('\0') && text.isWellFormed());
  return { status: 'ready', url, prompt };
}

export async function getRunwayCreativeTask({ id, kind }) {
  const result = await withClient((client) => readTask(client, id, kind));
  return { status: result.status };
}

/** The remote result URL is never accepted from a caller, exposed, or sent an OAuth header. */
export async function importRunwayCreativeTask({ id, kind, prompt }) {
  const result = await withClient((client) => readTask(client, id, kind));
  if (result.status !== 'ready') throw creativeError('The Runway result is not ready to import.', 'RUNWAY_CREATIVE_NOT_READY', 409);
  const file = await fetchPublicBinary(result.url.href, {
    blockPrivate: true, maxBytes: kind === 'video' ? 128 * 1024 * 1024 : 24 * 1024 * 1024, timeoutMs: 120_000,
  }).catch(() => null);
  if (!file?.buffer) throw creativeError('Could not download the Runway result. Try importing again without regenerating.');
  // A task with only a status and output URL can still carry the original
  // submission via the operator's pending task. Never send it back to Runway.
  const generationPrompt = result.prompt ?? prompt;
  const saved = kind === 'video'
    ? await saveUploadedGalleryVideoBuffer(file.buffer, 'Runway Creative', generationPrompt)
    : await saveUploadedGalleryImage(file.buffer.toString('base64'), null, generationPrompt);
  return { key: `${kind}:${kind === 'video' ? saved.id : saved.filename}` };
}
