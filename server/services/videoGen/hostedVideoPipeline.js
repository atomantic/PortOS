/**
 * Composable pipeline helpers shared by hosted video adapters (Higgsfield, Vivix).
 * Centralizes timeout parsing, key lookup, conformed frame validation, and job run/collect loops.
 */

import { readFile } from 'node:fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import { getSettings } from '../settings.js';
import { videoGenEvents } from './events.js';
import { frameDataUriAtAspect } from './falFrameAspect.js';
import { CLOUD_RENDER_PHASE, emitCloudRenderStatus } from './generateVideoHelpers.js';

export const DEFAULT_HOSTED_VIDEO_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_HOSTED_VIDEO_RENDER_TIMEOUT_MS = 30 * 60 * 1000;

/** Parse a positive finite render timeout (ms) from an env value, or fall back. */
export function parseRenderTimeoutMs(raw, fallbackMs = DEFAULT_HOSTED_VIDEO_RENDER_TIMEOUT_MS) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallbackMs;
}

/** Resolve a provider API key from explicit params or live settings, or throw 400. */
export async function requireHostedApiKey({ apiKey, settings } = {}, { resolve, code, message, loadSettings = getSettings }) {
  const resolved = apiKey || resolve(settings || await loadSettings().catch(() => null));
  if (!resolved) throw new ServerError(message, { status: 400, code });
  return resolved;
}

/** Conform a frame to `aspect`, verify detected MIME matches the data URI label, and upload it. */
export async function uploadConformedFrame({ path, aspect = null, upload, invalidCode, invalidMessage }) {
  const { dataUri, conformed } = await frameDataUriAtAspect(path, aspect);
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUri);
  const bytes = match ? Buffer.from(match[2], 'base64') : null;
  // Unrecognized bytes can carry fal's PNG fallback label. Check the upload bytes instead.
  const contentType = bytes ? detectImageFormat(bytes)?.mime : null;
  if (!contentType || contentType !== match[1]) throw new ServerError(invalidMessage, { status: 400, code: invalidCode });
  return { url: await upload({ bytes, contentType }), conformed };
}

/** Execute a hosted video render with cancellation gates before frames, audio, and paid submit. */
export async function runHostedVideoJob(job, {
  runner, entry, meta, uploadedTempPath = null, uploadedTempPaths = [],
  sourceImagePath = null, lastImagePath = null, referenceImagePaths = [], audioFilePath = null, frameAspect = null,
  uploadFrame, uploadAudio = null, buildRequest, submit, collect,
}) {
  const run = runner.begin(job, entry, { inputs: [uploadedTempPath, audioFilePath, ...(Array.isArray(uploadedTempPaths) ? uploadedTempPaths : [])] });
  const { finishFailure, fail, markSubmitted } = run;
  try {
    const signal = entry.controller.signal;
    if (entry.aborted) return finishFailure('Canceled');
    const start = sourceImagePath ? await uploadFrame({ path: sourceImagePath, aspect: frameAspect, signal }) : null;
    const end = lastImagePath ? await uploadFrame({ path: lastImagePath, aspect: frameAspect, signal }) : null;
    if (start?.conformed || end?.conformed) {
      meta.frameConformed = { aspect: frameAspect, ...(start?.conformed ? { start: start.conformed } : {}), ...(end?.conformed ? { end: end.conformed } : {}) };
    }
    const referenceImageUrls = [];
    for (const path of referenceImagePaths) referenceImageUrls.push((await uploadFrame({ path, aspect: null, signal })).url);
    if (entry.aborted) return finishFailure('Canceled');
    const audioUrl = audioFilePath && uploadAudio ? await uploadAudio({ bytes: await readFile(audioFilePath), signal }) : null;
    if (entry.aborted) return finishFailure('Canceled');
    const { endpoint, body } = buildRequest({
      imageUrl: start?.url ?? null, endImageUrl: end?.url ?? null, referenceImageUrls, audioUrl, audioUrls: audioUrl ? [audioUrl] : [],
    });
    meta.sentRequest = { endpoint, body: structuredClone(body) };
    Object.assign(job, { sentRequest: meta.sentRequest });
    const { request, metaPatch, finish = {} } = await submit({ endpoint, body, signal });
    if (metaPatch) Object.assign(meta, metaPatch);
    markSubmitted(request, { meta, finish });
    await collect(job, run, { meta, finish });
  } catch (err) {
    return fail(err);
  }
}

/** Poll an accepted hosted render, fetch its media, gate on cancellation, and publish. */
export async function collectHostedVideoJob(job, run, { meta, finish = {} }, {
  runner, timeoutMs, downloadTimeoutMs = DEFAULT_HOSTED_VIDEO_DOWNLOAD_TIMEOUT_MS, downloadLabel,
  poll, statusToPhase, fetchOutput = null, onPublished = null,
}) {
  const { id: jobId } = job;
  const { entry, finishFailure, publish, stageOutput } = run;
  const polled = await poll({
    entry, deadline: Date.now() + timeoutMs, timeoutMs,
    onPoll: () => videoGenEvents.emit('activity', { generationId: jobId }),
    onStatus: (status) => emitCloudRenderStatus(job, jobId, ...statusToPhase(status)),
  });
  if (polled.outcome === 'canceled') return finishFailure('Canceled');
  if (polled.outcome === 'failed') return finishFailure(polled.reason);

  emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.FETCH, 'Downloading video…');
  const { buffer } = fetchOutput
    ? await fetchOutput({ entry, url: polled.outputUrl, stageOutput })
    : { buffer: await runner.download(entry, polled.outputUrl, { timeoutMs: downloadTimeoutMs, label: downloadLabel }) };
  if (entry.aborted) return finishFailure('Canceled');
  const published = await publish({ buffer, meta, ...(finish.seed !== undefined ? { actualSeed: finish.seed } : {}) });
  if (published && onPublished) onPublished({ entry, jobId });
  return published;
}
