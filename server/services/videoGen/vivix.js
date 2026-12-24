/**
 * Video Gen — Vivix W1.2 developer API provider.
 *
 * Same job-map/SSE contract as `videoGen/higgsfield.js` (cloud lane, no local
 * child process). `lib/video/vivixVideoModels.js` builds the one request from the
 * inputs: text, keyframes (start and/or end frame) or references (images and the
 * shot's song window). Local frames and audio are uploaded to Vivix first because
 * the API only reads public URLs. The MP4 goes through the shared
 * `finalizeGeneratedVideo`, like every other backend.
 *
 * Money: every submit spends W credits and Vivix has no cancel endpoint. The key
 * is resolved from live settings at dispatch and never rides in persisted queue params.
 */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import {
  VIVIX_AVATAR_MODEL, VIVIX_DEFAULT_VIDEO_MODEL, VIVIX_FRAME_ROLE_LINE, buildVivixAvatarRequest, buildVivixVideoRequest, getVivixVideoModel,
  isVivixAvatarModel, vivixAvatarClipQuote,
} from '../../lib/video/vivixVideoModels.js';
import { findFfmpeg, probeVideoDuration } from '../../lib/ffmpeg.js';
import { videoGenEvents } from './events.js';
import { emitCloudRenderStatus, CLOUD_RENDER_PHASE } from './generateVideoHelpers.js';
import { createHostedVideoJobRunner } from './hostedJobRunner.js';
import { saveHlsTake } from './hlsTake.js';
import { getSettings } from '../settings.js';
import { frameDataUriAtAspect } from './falFrameAspect.js';
import {
  abandonVivixJob, awaitVivixAvatarJob, awaitVivixVideoJob, createVivixJobEntry, resolveVivixApiKey, submitVivixAvatarJob, submitVivixVideoJob,
  uploadVivixAudio, uploadVivixImage,
} from './vivixApi.js';
import { assertVivixCatalogModel } from './vivixModelCatalog.js';
import { carriedPromptAdditions, promptAddition, sentPromptRecord } from '../../lib/modelInput.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';

const VIVIX_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const VIVIX_RENDER_TIMEOUT_MS = (() => {
  const n = Number(process.env.VIVIX_VIDEO_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30 * 60 * 1000;
})();

const runner = createHostedVideoJobRunner({ mode: 'vivix', provider: 'Vivix', cancelRemote: abandonVivixJob });
export const { getActiveJob, attachSseClient, cancel, cancelAll } = runner;

/**
 * Dry-run the request with placeholder media before anything is read or paid
 * for: an unsupported input combination refuses here as a 400. Returns the plan
 * and the record of the text Vivix receives (#11317); the Video Gen preview calls
 * it with the same inputs.
 */
export function vivixVideoSentPrompt({
  hasImage = false, hasEndImage = false, referenceCount = 0, hasAudio = false, promptAdditions = [], ...spec
}) {
  if (isVivixAvatarModel(spec.modelId)) return vivixAvatarSentPrompt({ hasImage, hasEndImage, referenceCount, hasAudio, promptAdditions, ...spec });
  let planned;
  try {
    planned = buildVivixVideoRequest({
      ...spec,
      modelId: spec.modelId || VIVIX_DEFAULT_VIDEO_MODEL,
      audioUrls: hasAudio ? ['pending:audio'] : [],
      imageUrl: hasImage ? 'pending:image' : null,
      endImageUrl: hasEndImage ? 'pending:end-image' : null,
      referenceImageUrls: Array.from({ length: referenceCount }, (_, i) => `pending:reference-${i + 1}`),
    });
  } catch (err) {
    throw new ServerError(err.message, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const record = sentPromptRecord({
    sentPrompt: planned.body.jobs[0].prompt ?? '',
    carried: carriedPromptAdditions({ promptAdditions }),
    added: [
      promptAddition('avoid', 'Negative prompt, sent as "Avoid:"', spec.negativePrompt),
      planned.frameAsReference ? promptAddition('start-frame-role', 'Start frame sent as reference image 1', VIVIX_FRAME_ROLE_LINE) : null,
    ],
  });
  return { planned, record };
}

// A1 takes exactly one start frame and one driving audio clip; nothing else rides along.
function vivixAvatarSentPrompt({ hasImage, hasEndImage, referenceCount, hasAudio, promptAdditions = [], ...spec }) {
  let planned;
  try {
    if (hasEndImage) throw new Error(`${VIVIX_AVATAR_MODEL.label} takes no end frame`);
    if (referenceCount) throw new Error(`${VIVIX_AVATAR_MODEL.label} takes no reference images; its start frame is the character`);
    planned = buildVivixAvatarRequest({
      ...spec, imageUrl: hasImage ? 'pending:image' : null, audioUrl: hasAudio ? 'pending:audio' : null,
    });
  } catch (err) {
    throw new ServerError(err.message, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const record = sentPromptRecord({
    sentPrompt: planned.body.prompt,
    carried: carriedPromptAdditions({ promptAdditions }),
    added: [promptAddition('avoid', 'Negative prompt, sent as "Avoid:"', spec.negativePrompt)],
  });
  return { planned, record };
}

async function requireApiKey({ apiKey, settings }) {
  const resolved = apiKey || resolveVivixApiKey(settings || await getSettings().catch(() => null));
  if (!resolved) {
    throw new ServerError('No Vivix API key configured — add it in Settings → Credentials or set VIVIX_API_KEY', { status: 400, code: 'VIVIX_NOT_CONFIGURED' });
  }
  return resolved;
}

async function generateVideoPrepared({
  apiKey: providedApiKey, settings, modelId: requestedModelId,
  prompt = '', negativePrompt, duration, aspectRatio, width, height, resolution = null, seed = null,
  sourceImagePath = null, lastImagePath = null, referenceImagePaths = [], audioFilePath = null, jobId,
  uploadedTempPath = null, uploadedTempPaths = [], frameAspect = null, promptAdditions = [],
}) {
  await ensureDir(PATHS.videos);
  const renderStartedAtMs = Date.now();
  const modelId = requestedModelId || VIVIX_DEFAULT_VIDEO_MODEL;
  const avatar = isVivixAvatarModel(modelId);
  if (!avatar && !getVivixVideoModel(modelId)) {
    throw new ServerError(`"${modelId}" is not a Vivix video model PortOS offers`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const apiKey = await requireApiKey({ apiKey: providedApiKey, settings });
  await assertVivixCatalogModel(modelId);
  if (avatar) {
    return startAvatar({
      apiKey, jobId, renderStartedAtMs, prompt, negativePrompt, resolution, width, height, aspectRatio: aspectRatio || frameAspect, frameAspect,
      sourceImagePath, audioFilePath, lastImagePath, referenceImagePaths, uploadedTempPath, uploadedTempPaths, promptAdditions,
    });
  }
  const spec = { modelId, prompt, negativePrompt, seconds: duration, resolution, width, height, aspectRatio: aspectRatio || frameAspect, seed };
  const { planned, record: sentRecord } = vivixVideoSentPrompt({
    ...spec, promptAdditions, hasAudio: !!audioFilePath, hasImage: !!sourceImagePath, hasEndImage: !!lastImagePath, referenceCount: referenceImagePaths.length,
  });

  const filename = `${jobId}.mp4`;
  const job = planned.body.jobs[0];
  const meta = {
    id: jobId,
    prompt: (prompt || '').trim(),
    negativePrompt: negativePrompt || '',
    modelId: `vivix:${planned.model.id}`,
    duration: planned.seconds,
    ...(job.aspect_ratio ? { aspectRatio: job.aspect_ratio } : {}),
    resolution: planned.resolution,
    ...(planned.body.seed != null ? { seed: planned.body.seed } : {}),
    // The list price of this take (vivixVideoClipQuote).
    estimatedCostUsd: planned.estimatedCostUsd,
    ...sentRecord,
    // Which input mode carried the take (text / frame / reference), so a take can be explained after the fact.
    vivixRoute: planned.route,
    ...(planned.frameAsReference ? { startFrameAsReference: true } : {}),
    filename,
    createdAt: new Date().toISOString(),
    mode: sourceImagePath ? 'image' : 'text',
    ...(sourceImagePath ? { sourceImageFile: basename(sourceImagePath) } : {}),
    ...(lastImagePath ? { lastImageFile: basename(lastImagePath) } : {}),
    ...(referenceImagePaths.length ? { clipReferenceFiles: referenceImagePaths.map((path) => basename(path)) } : {}),
  };
  return runner.start({
    meta, renderStartedAtMs, logDetail: `${planned.model.id} ${planned.resolution} ${planned.seconds}s${meta.estimatedCostUsd != null ? ` ~$${meta.estimatedCostUsd.toFixed(2)}` : ''}`,
    run: (activeJob) => runVivixVideo(activeJob, jobId, {
      apiKey, spec, sourceImagePath, lastImagePath, referenceImagePaths, audioFilePath, meta,
      uploadedTempPath, uploadedTempPaths, frameAspect,
    }),
  });
}

// A keyframe is cropped to the project's aspect (Music Video) before upload, like the fal lane.
async function uploadFrame({ apiKey, path, aspect, signal }) {
  if (!aspect) return { url: await uploadVivixImage({ apiKey, path, signal }), conformed: null };
  const { dataUri, conformed } = await frameDataUriAtAspect(path, aspect);
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUri);
  const bytes = match ? Buffer.from(match[2], 'base64') : null;
  if (!bytes || !detectImageFormat(bytes)) throw new ServerError('Vivix accepts PNG, JPEG or WebP frames', { status: 400, code: 'VIVIX_INPUT_INVALID' });
  return { url: await uploadVivixImage({ apiKey, bytes, signal }), conformed };
}

async function runVivixVideo(job, jobId, {
  apiKey, spec, sourceImagePath, lastImagePath, referenceImagePaths, audioFilePath, meta,
  uploadedTempPath = null, uploadedTempPaths = [], frameAspect = null,
}) {
  const run = runner.begin(job, createVivixJobEntry(apiKey), {
    inputs: [uploadedTempPath, ...(Array.isArray(uploadedTempPaths) ? uploadedTempPaths : [])],
  });
  const { entry, finishFailure, fail, markSubmitted } = run;
  try {
    const signal = entry.controller.signal;
    if (entry.aborted) return finishFailure('Canceled');
    const start = sourceImagePath ? await uploadFrame({ apiKey, path: sourceImagePath, aspect: frameAspect, signal }) : null;
    const end = lastImagePath ? await uploadFrame({ apiKey, path: lastImagePath, aspect: frameAspect, signal }) : null;
    if (start?.conformed || end?.conformed) {
      meta.frameConformed = { aspect: frameAspect, ...(start?.conformed ? { start: start.conformed } : {}), ...(end?.conformed ? { end: end.conformed } : {}) };
    }
    // References are not frames of the clip, so they go in uncropped.
    const referenceImageUrls = [];
    for (const path of referenceImagePaths) referenceImageUrls.push(await uploadVivixImage({ apiKey, path, signal }));
    const audioUrls = audioFilePath
      ? [await uploadVivixAudio({ apiKey, bytes: await readFile(audioFilePath), name: 'song-window', signal })]
      : [];
    if (entry.aborted) return finishFailure('Canceled');
    const request = buildVivixVideoRequest({ ...spec, imageUrl: start?.url ?? null, endImageUrl: end?.url ?? null, referenceImageUrls, audioUrls });
    meta.sentRequest = { endpoint: '/v1/videos/jobs', body: structuredClone(request.body) };
    Object.assign(job, { sentRequest: meta.sentRequest });
    const submitted = await submitVivixVideoJob({ apiKey, body: request.body, signal });
    meta.vivixJobId = submitted.jobId;
    const finish = { seed: request.body.seed ?? null };
    markSubmitted({ requestId: submitted.jobId }, { meta, finish });
    await collectVivixVideo(job, run, { meta, finish });
  } catch (err) {
    return fail(err);
  }
}

/** Wait for an accepted W1.2 job, then download and publish its clip. */
async function collectVivixVideo(job, { entry, finishFailure, publish }, { meta, finish: { seed } }) {
  const { id: jobId } = job;
  const { apiKey } = entry;
  const polled = await awaitVivixVideoJob({
    entry, apiKey, jobId: entry.requestId, deadline: Date.now() + VIVIX_RENDER_TIMEOUT_MS, timeoutMs: VIVIX_RENDER_TIMEOUT_MS,
    onPoll: () => videoGenEvents.emit('activity', { generationId: jobId }),
    onStatus: (status) => (status === 'processing'
      ? emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.RENDER, 'Rendering…')
      : emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.SUBMIT, 'Queued at Vivix…')),
  });
  if (polled.outcome === 'canceled') return finishFailure('Canceled');
  if (polled.outcome === 'failed') return finishFailure(polled.reason);

  emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.FETCH, 'Downloading video…');
  const buffer = await runner.download(entry, polled.outputUrl, { timeoutMs: VIVIX_DOWNLOAD_TIMEOUT_MS, label: 'Vivix video' });
  if (entry.aborted) return finishFailure('Canceled');
  await publish({ buffer, meta, actualSeed: seed });
}

/** Save the delivered A1 take: an MP4 as bytes, an HLS playlist remuxed into the job's stage. */
async function fetchAvatarTake({ entry, url, stageOutput }) {
  const read = (from) => runner.download(entry, from, { timeoutMs: VIVIX_DOWNLOAD_TIMEOUT_MS, label: 'Vivix avatar video' });
  if (!/\.m3u8$/i.test(new URL(url).pathname)) return { buffer: await read(url) };
  const bin = requireFfmpeg(await findFfmpeg());
  const stagedPath = await stageOutput();
  const result = await saveHlsTake({ url, read, outPath: stagedPath, bin, signal: entry.controller.signal, timeoutMs: VIVIX_DOWNLOAD_TIMEOUT_MS });
  if (!result.ok) throw new ServerError(`Could not save the Vivix avatar take: ${result.reason}`, { status: 502, code: 'VIVIX_DOWNLOAD_FAILED' });
  return { buffer: null };
}

async function startAvatar({
  apiKey, jobId, renderStartedAtMs, prompt, negativePrompt, resolution, width, height, aspectRatio, frameAspect,
  sourceImagePath, audioFilePath, lastImagePath, referenceImagePaths, uploadedTempPath, uploadedTempPaths, promptAdditions,
}) {
  const spec = { modelId: VIVIX_AVATAR_MODEL.id, prompt, negativePrompt, resolution, width, height, aspectRatio };
  const { planned, record: sentRecord } = vivixAvatarSentPrompt({
    ...spec, promptAdditions, hasImage: !!sourceImagePath, hasAudio: !!audioFilePath, hasEndImage: !!lastImagePath, referenceCount: referenceImagePaths.length,
  });
  const audioSec = await probeVideoDuration(audioFilePath).catch(() => null);
  if (Number.isFinite(audioSec) && audioSec > VIVIX_AVATAR_MODEL.maxAudioSec + 0.05) {
    throw new ServerError(`${VIVIX_AVATAR_MODEL.label} takes at most ${VIVIX_AVATAR_MODEL.maxAudioSec} s of audio per take (this clip is ${audioSec.toFixed(1)} s); split the shot`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const quote = Number.isFinite(audioSec) ? vivixAvatarClipQuote(audioSec) : null;
  const filename = `${jobId}.mp4`;
  const meta = {
    id: jobId,
    prompt: (prompt || '').trim(),
    negativePrompt: negativePrompt || '',
    modelId: `vivix:${VIVIX_AVATAR_MODEL.id}`,
    ...(Number.isFinite(audioSec) ? { duration: Math.round(audioSec * 100) / 100 } : {}),
    ...(planned.body.video_ratio ? { aspectRatio: planned.body.video_ratio } : {}),
    resolution: planned.resolution,
    // An estimate at the A1 Starter rate; the spend itself is A credits (`estimatedCredits`).
    estimatedCostUsd: quote?.costUsd ?? null,
    ...(quote ? { estimatedCredits: quote.credits } : {}),
    ...sentRecord,
    vivixRoute: 'avatar',
    lipSync: true,
    filename,
    createdAt: new Date().toISOString(),
    mode: 'image',
    sourceImageFile: basename(sourceImagePath),
  };
  return runner.start({
    meta, renderStartedAtMs, logDetail: `${VIVIX_AVATAR_MODEL.id} ${planned.resolution}${quote ? ` ~${quote.credits} A credits` : ''}`,
    run: (activeJob) => runVivixAvatar(activeJob, jobId, { apiKey, spec, sourceImagePath, audioFilePath, meta, uploadedTempPath, uploadedTempPaths, frameAspect }),
  });
}

async function runVivixAvatar(job, jobId, { apiKey, spec, sourceImagePath, audioFilePath, meta, uploadedTempPath, uploadedTempPaths = [], frameAspect }) {
  const run = runner.begin(job, createVivixJobEntry(apiKey), {
    inputs: [uploadedTempPath, ...(Array.isArray(uploadedTempPaths) ? uploadedTempPaths : [])],
  });
  const { entry, finishFailure, fail, markSubmitted } = run;
  try {
    const signal = entry.controller.signal;
    if (entry.aborted) return finishFailure('Canceled');
    const start = await uploadFrame({ apiKey, path: sourceImagePath, aspect: frameAspect, signal });
    if (start.conformed) meta.frameConformed = { aspect: frameAspect, start: start.conformed };
    const audioUrl = await uploadVivixAudio({ apiKey, bytes: await readFile(audioFilePath), name: 'voice', signal });
    if (entry.aborted) return finishFailure('Canceled');
    const request = buildVivixAvatarRequest({ ...spec, imageUrl: start.url, audioUrl });
    meta.sentRequest = { endpoint: '/v1/videos/generations', body: structuredClone(request.body) };
    Object.assign(job, { sentRequest: meta.sentRequest });
    const submitted = await submitVivixAvatarJob({ apiKey, body: request.body, signal });
    meta.vivixJobId = submitted.videoId;
    markSubmitted({ requestId: submitted.videoId }, { meta, finish: { avatar: true } });
    await collectVivixAvatar(job, run, { meta });
  } catch (err) {
    return fail(err);
  }
}

/** Wait for an accepted A1 generation, then save and publish its take. */
async function collectVivixAvatar(job, { entry, finishFailure, publish, stageOutput }, { meta }) {
  const { id: jobId } = job;
  const { apiKey } = entry;
  const polled = await awaitVivixAvatarJob({
    entry, apiKey, videoId: entry.requestId, deadline: Date.now() + VIVIX_RENDER_TIMEOUT_MS, timeoutMs: VIVIX_RENDER_TIMEOUT_MS,
    onPoll: () => videoGenEvents.emit('activity', { generationId: jobId }),
    onStatus: (status) => (status === 'queued'
      ? emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.SUBMIT, 'Queued at Vivix…')
      : emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.RENDER, 'Rendering avatar…')),
  });
  if (polled.outcome === 'canceled') return finishFailure('Canceled');
  if (polled.outcome === 'failed') return finishFailure(polled.reason);
  emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.FETCH, 'Downloading video…');
  const { buffer } = await fetchAvatarTake({ entry, url: polled.outputUrl, stageOutput });
  if (entry.aborted) return finishFailure('Canceled');
  await publish({ buffer, meta });
}

export const generateVideo = runner.createGenerate({
  prepare: generateVideoPrepared,
  collect: (job, run, saved) => (saved.finish.avatar ? collectVivixAvatar : collectVivixVideo)(job, run, saved),
  openEntry: async (params) => createVivixJobEntry(await requireApiKey(params)),
});
