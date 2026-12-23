/** Typed, single-output generation through the Creative MCP tool catalog. */
import { z } from '../../lib/schema/index.js';
import { GENERATION_METADATA_LIMITS } from '../../lib/pngMetadata.js';
import { fetchPublicBinary } from '../../lib/safeUrlFetch.js';
import { saveUploadedGalleryImage } from '../imageGen/localGallery.js';
import { saveUploadedGalleryVideoBuffer } from '../videoUpload.js';
import { getRunwayCreativeAccessToken } from './auth.js';
import { discoverCreativeModels, verifyCreativeSubmission } from './catalog.js';
import { creativeError, openCreativeMcp } from './client.js';
import { runwayFailure, withRunwayReason } from './failureReason.js';

const taskIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/);
export async function withClient(fn) {
  const client = await openCreativeMcp(await getRunwayCreativeAccessToken());
  try { return await fn(client); } finally { void client.close(); }
}

/** Never execute instructions in MCP text or render its HTML. */
export function payload(result) {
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

export function taskIdFrom(value) {
  const id = value.taskId ?? value.taskIds?.[0] ?? value.id ?? value.tasks?.[0]?.id ?? value.task?.id;
  return taskIdSchema.safeParse(id).data ?? null;
}

function audioOutputs(task) {
  const items = Array.isArray(task.outputs) ? task.outputs : task.artifacts;
  const audio = Array.isArray(items) ? items.filter(item => (item?.kind ?? item?.type) === 'audio') : [];
  const rows = audio.length ? audio : task.kind === 'audio' ? [task] : [];
  if (rows.length > 32) throw creativeError('Runway returned too many files to import together. Open them in Runway.');
  return rows.map((item, index) => {
    const url = providerAsset(item.url ?? item.assetUrl);
    const label = typeof item.name === 'string' && item.name.trim().length && item.name.length <= 120
      && !/[\p{Cc}]/u.test(item.name) && item.name.isWellFormed() ? item.name.trim() : `Audio ${index + 1}`;
    return { index, label, url };
  }).filter(row => row.url);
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

export function inspectRunwayCreative() {
  return withClient(discoverCreativeModels);
}

/** Gallery stills the operator chose for this request, in send order (an image's references, or a clip's start then end frame). */
const stillNames = request => request.kind === 'video'
  ? [request.startFrame, request.endFrame].filter(Boolean) : request.referenceImages ?? [];

/** The exact paid-call text and settings, as the submit path would send them. Never contacts a paid tool. */
export async function previewRunwayCreative(request) {
  const stills = await readStills(request);
  return withClient(async (client) => {
    const { args, imageReference, frames, estimateCredits } = await verifyCreativeSubmission(client, request);
    assertStageable(stills, imageReference ?? frames);
    const credits = await estimateCredits().catch(() => null);
    if (request.kind === 'image') {
      return {
        kind: 'image',
        credits,
        model: request.model,
        prompt: args.promptText,
        settings: { count: args.count, ...(args.ratio ? { ratio: args.ratio } : {}) },
        referenceImages: request.referenceImages ?? [],
      };
    }
    if (request.kind === 'audio') {
      return {
        kind: 'audio',
        credits,
        model: request.model,
        prompt: args.text,
        settings: {
          mode: request.audioTool === 'generate_sound_effect' ? 'effects' : request.audioTool === 'generate_music' ? 'music'
            : request.referenceTaskId || request.uploadedReference ? 'soundtrack' : 'voice',
          ...(request.audioSeconds ? { seconds: request.audioSeconds } : {}),
          ...(request.referenceTaskId ? { referenceTaskId: request.referenceTaskId } : {}),
          ...(request.uploadedReference ? { uploadedReference: true, note: 'plus the uploaded reference video' } : {}),
        },
      };
    }
    return {
      kind: 'video',
      credits,
      model: request.model,
      prompt: args.promptText,
      settings: {
        duration: args.duration, ratio: args.ratio, ...(args.resolution ? { resolution: args.resolution } : {}),
        audio: !!request.audio,
      },
      frames: [['start', request.startFrame], ['end', request.endFrame]].filter(([, filename]) => filename)
        .map(([role, filename]) => ({ role, filename })),
    };
  });
}

async function readStills(request) {
  const names = stillNames(request);
  return names.length ? (await import('./imageReferences.js')).readCreativeImageReferences(names) : [];
}

function assertStageable(stills, limits) {
  const unsupported = limits && stills.find(still => !limits.mimeTypes.includes(still.mimeType));
  if (!unsupported) return;
  const accepted = limits.mimeTypes.map(type => type.slice('image/'.length).toUpperCase()).join(', ');
  throw creativeError(`Runway cannot stage ${unsupported.filename} for this model. Choose a ${accepted} still.`, 'RUNWAY_CREATIVE_REFERENCE', 400);
}

/** What one paid generate call did with its quoted credits. */
export function submissionOutcome(kind, result) {
  const taskId = taskIdFrom(result);
  if (result.kind === 'task_failed') return { taskId, status: 'refunded' };
  return { taskId, status: taskId && (kind !== 'audio' || result.kind === 'task_pending') ? 'submitted' : 'unconfirmed' };
}

/** `owner` names the project ledger the credits belong to (`film:<workId>`); without one they follow the asset. */
export async function submitRunwayCreative(request, { owner } = {}) {
  const stills = await readStills(request);
  return withClient(async (client) => {
    const { tool, args, videoReference, imageReference, frames, frameArg, acceptsArgs, setReference, estimateCredits } = await verifyCreativeSubmission(client, request);
    if (stills.length) {
      assertStageable(stills, imageReference ?? frames);
      const { uploadCreativeImages } = await import('./referenceUpload.js');
      const urls = await uploadCreativeImages(client, stills, payload);
      if (request.kind === 'video') {
        args.startFrame = frameArg('startFrame', urls[0]);
        if (urls[1]) args.endFrame = frameArg('endFrame', urls[1]);
      } else args.referenceImages = urls.map(url => ({ [imageReference.key]: url }));
      if (!acceptsArgs(args)) throw creativeError('Runway did not accept the uploaded reference shape. No generation was started.');
    }
    if (request.referenceFile) {
      const { uploadCreativeReference } = await import('./referenceUpload.js');
      setReference(args, await uploadCreativeReference(client, request.referenceFile, videoReference, payload));
      if (!acceptsArgs(args)) throw creativeError('Runway did not accept the uploaded reference shape. No generation was started.');
    } else if (videoReference) {
      let reference;
      try { reference = await readTask(client, request.referenceTaskId, 'video'); }
      catch { throw creativeError('Use the task ID of a finished Runway video.', 'RUNWAY_CREATIVE_REFERENCE', 400); }
      if (reference.status !== 'ready' || !(reference.duration >= videoReference.min && reference.duration <= videoReference.max)) {
        throw creativeError(`Use a finished video with a verified duration of ${videoReference.min}–${videoReference.max} seconds. Split longer cuts into scenes.`, 'RUNWAY_CREATIVE_REFERENCE', 400);
      }
    }
    const credits = await estimateCredits().catch(() => null);
    const { chargeRunwayCreative } = await import('./credits.js');
    const reply = await chargeRunwayCreative(
      { kind: request.kind, model: request.model, credits, owner },
      () => client.call(tool, args),
      (value) => submissionOutcome(request.kind, payload(value)),
    );
    const result = payload(reply);
    if (request.kind === 'audio' && result.kind !== 'task_pending') {
      throw creativeError(withRunwayReason('Runway did not accept the audio request. Check your Runway task history before submitting again.', reply));
    }
    const id = taskIdFrom(result);
    if (!id) throw creativeError(withRunwayReason('Runway did not return a task ID. Check your Runway task history before submitting again.', reply));
    return { id, kind: request.kind };
  });
}

/** A verified finish or failure also settles the generation's credits. */
async function readTask(client, id, kind) {
  const task = await fetchTask(client, id, kind);
  if (task.status !== 'running') {
    const { settleRunwayCreativeTask } = await import('./credits.js');
    await settleRunwayCreativeTask(id, task.status);
  }
  return task;
}

async function fetchTask(client, id, kind) {
  const reply = await client.call('get_task', { id });
  const value = payload(reply);
  const task = value.task ?? value;
  if ((task.taskId !== undefined && task.taskId !== id) || (kind === 'audio' && task.taskId !== id)) throw creativeError('Runway returned a different task. Check its task history.');
  const status = typeof task.status === 'string' ? task.status.toUpperCase() : null;
  if (task.kind === 'task_pending' && !status) return { status: 'running' };
  const failed = () => {
    const failure = runwayFailure(reply);
    return { status: 'failed', ...(failure ? { failure } : {}) };
  };
  if (task.kind === 'task_failed') return failed();
  if (['QUEUED', 'PENDING', 'THROTTLED', 'RUNNING', 'PROCESSING'].includes(status)) return { status: 'running' };
  if (['FAILED', 'CANCELED', 'CANCELLED'].includes(status)) return failed();
  // Creative can return the finished media directly, with no status field.
  // Require the matching task and original URL for that response shape.
  const directMedia = task === value && task.status === undefined
    && task.taskId === id && task.kind === kind
    && (typeof task.url === 'string' || (kind === 'audio' && Array.isArray(task.outputs)));
  if (!directMedia && status !== 'SUCCEEDED') throw creativeError('Runway did not return a recognized task status. Check its task history.');
  if (kind === 'audio') {
    const outputs = audioOutputs(task);
    if (!outputs.length) throw creativeError('Runway did not expose a supported audio file to import. Open the result in Runway.');
    return { status: 'ready', outputs };
  }
  const url = providerAsset(directMedia ? task.url : outputUrlFrom(task, kind));
  if (!url) throw creativeError('Runway completed the task, but did not expose a supported file to import. Open it in Runway.');
  // Some Creative responses carry a signed URL and additional private fields.
  // Project only prompt text from the verified task, never its entire payload.
  const prompt = [task.prompt, task.promptText].find(text => typeof text === 'string'
    && text.length <= GENERATION_METADATA_LIMITS.prompt && text.trim() && !text.includes('\0') && text.isWellFormed());
  const duration = typeof task.meta?.duration === 'number' ? task.meta.duration : null;
  return { status: 'ready', url, prompt, duration };
}

export async function getRunwayCreativeTask({ id, kind }) {
  const result = await withClient((client) => readTask(client, id, kind));
  return {
    status: result.status, ...(result.failure ? { failure: result.failure } : {}),
    ...(result.outputs ? { outputs: result.outputs.map(({ index, label }) => ({ index, label })) } : {}),
  };
}

/** The remote result URL is never accepted from a caller, exposed, or sent an OAuth header. */
const audioTitle = (tool, referenced) => tool === 'generate_sound_effect' ? 'Runway sound effects'
  : tool === 'generate_music' ? 'Runway instrumental score' : referenced ? 'Runway soundtrack' : 'Runway voice take';

export async function importRunwayCreativeTask({
  id, kind, prompt, model, outputIndex = 0, audioTool, referenceTaskId, uploadedReference, ratio, referenceImages, duration, resolution, audio, startFrame, endFrame, history,
}) {
  const result = await withClient((client) => readTask(client, id, kind));
  if (result.status !== 'ready') throw creativeError('The Runway result is not ready to import.', 'RUNWAY_CREATIVE_NOT_READY', 409);
  const output = result.outputs?.find(item => item.index === outputIndex);
  const url = kind === 'audio' ? output?.url : result.url;
  if (!url) throw creativeError('That Runway output is no longer available to import.', 'RUNWAY_CREATIVE_OUTPUT_MISSING', 400);
  const file = await fetchPublicBinary(url.href, {
    blockPrivate: true, maxBytes: (kind === 'image' ? 24 : 128) * 1024 * 1024, timeoutMs: 120_000,
  }).catch(() => null);
  if (!file?.buffer) throw creativeError('Could not download the Runway result. Try importing again without regenerating.');
  const { findRunwayCreativeJob, linkRunwayCreativeAssets } = await import('./credits.js');
  const job = await findRunwayCreativeJob(id);
  // null means Runway gave no quote; a task PortOS never recorded carries no field at all.
  const quoted = job ? { runwayCredits: job.credits } : {};
  // A task with only a status and output URL can still carry the original
  // submission via the operator's pending task. Never send it back to Runway.
  if (kind === 'audio') {
    const { saveCreativeAudio } = await import('./audioImport.js');
    const title = result.outputs.length === 1
      ? prompt ? audioTitle(audioTool, referenceTaskId || uploadedReference) : 'Runway audio'
      : `Runway · ${output.label}`;
    const track = await saveCreativeAudio(file.buffer, { title, model, prompt, referenceTaskId, ...(uploadedReference ? { uploadedReference } : {}) });
    await linkRunwayCreativeAssets(id, [track.filename]);
    return track;
  }
  const generationPrompt = result.prompt ?? prompt;
  if (kind === 'video') {
    // The operator's selections for this take; gallery filenames stay beside the clip so a Film take keeps its source stills.
    const clip = {
      ...(model ? { modelId: `runway-creative:${model}` } : {}), ...(ratio ? { aspectRatio: ratio } : {}),
      ...(duration !== undefined ? { duration } : {}), ...(resolution ? { resolution } : {}), ...(audio ? { generatedAudio: true } : {}),
      ...(startFrame ? { sourceImageFile: startFrame } : {}), ...(endFrame ? { lastImageFile: endFrame } : {}),
      // Set only by a PortOS service (the route schema refuses it): the inputs its own take was made from.
      ...history,
      ...quoted,
    };
    const saved = await saveUploadedGalleryVideoBuffer(file.buffer, 'Runway Creative', generationPrompt, ...(Object.keys(clip).length ? [clip] : []));
    await linkRunwayCreativeAssets(id, [saved.id, saved.filename]);
    return { key: `video:${saved.id}` };
  }
  // The operator's selections from this tab; gallery filenames only, never paths or provider URLs.
  const generation = {
    ...(model ? { model, modelId: `runway-creative:${model}` } : {}), ...(ratio ? { aspectRatio: ratio } : {}),
    ...(referenceImages?.length ? { referenceImageFilenames: referenceImages } : {}),
    ...quoted,
  };
  const saved = await saveUploadedGalleryImage(file.buffer.toString('base64'), null, generationPrompt, generation);
  await linkRunwayCreativeAssets(id, [saved.filename]);
  return { key: `image:${saved.filename}`, width: saved.width, height: saved.height };
}
