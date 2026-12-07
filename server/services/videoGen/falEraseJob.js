/**
 * Cloud video object removal / inpainting via fal.ai:
 *  - `fal-void`: VOID Video Inpainting (`fal-ai/void-video-inpainting`)
 *  - `fal-bria`: Bria Video Eraser (`bria/bria_video_eraser/erase/{mask,keypoints,prompt}`)
 *
 * Rides `mediaJobQueue` on the `cloud` lane (`kind: 'video-erase', mode: 'fal'`).
 * Never modifies the source clip: publishes a NEW file + history entry with
 * `erasedFrom: source.id`, preserving original pixels outside the feathered mask
 * (and outside `[startSec, endSec]`) when `compositeMaskOnly` is enabled.
 */

import { existsSync } from 'fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { extname, join } from 'path';
import { tmpdir } from 'os';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { FINISHED_OUTPUT_ADMISSION_MS } from '../../lib/backupPublicationWait.js';
import { ServerError } from '../../lib/errorHandler.js';
import {
  generateThumbnail, probeVideoDuration, probeVideoStreamInfo, safeUnder, stripMediaContainerMetadata,
} from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { omitDerivedRenderFields, renderTimingFields } from '../../lib/renderTiming.js';
import { enqueueJob } from '../mediaJobQueue/index.js';
import { getSettings } from '../settings.js';
import {
  awaitFalCompletion, cancelFalRequest, createFalRequestEntry,
  hostFalDataUri, readCompletedFalResult, resolveFalApiKey, submitFalRequest,
} from '../falQueue.js';
import { autoDeleteHostedCopy } from '../hostedRenderRemoteDelete.js';
import { videoGenEvents } from './events.js';
import { getHistoryItem, mutateVideoHistory } from './history.js';
import { removeOwnedUpscaleFile, resolveUpscaleMusicVideo } from './upscaleJobHelpers.js';
import { extractSegmentVideo, finalizeEraseOutput, renderMaskVideo } from './eraseFfmpeg.js';
import {
  DEFAULT_ERASE_METHOD,
  VIDEO_ERASE_JOB_KIND,
  buildFalErasePlan,
  snapVoidFrameCount,
} from './erasePlan.js';

const FAL_ERASE_RENDER_TIMEOUT_MS = 15 * 60 * 1000;
const FAL_ERASE_QUEUE_TIMEOUT_MS = 30 * 60 * 1000;
const FAL_ERASE_DOWNLOAD_TIMEOUT_MS = 3 * 60 * 1000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const eraseStagingDir = () => join(PATHS.videos, '.erase-staging');

const activeErases = new Map();

const erasedPromptLabel = (sourcePrompt, { method, maskPrompt, prompt }) => {
  const detail = maskPrompt || prompt;
  const tag = method === 'fal-bria' ? 'Bria erase' : 'VOID erase';
  if (sourcePrompt && detail) return `${sourcePrompt} (${tag}: ${detail.slice(0, 80)})`;
  if (sourcePrompt) return `${sourcePrompt} (${tag})`;
  return detail ? `(${tag}: ${detail.slice(0, 80)})` : `(${tag})`;
};

const formatBriaKeypoint = ({ x, y, type }) => `{'x': ${Math.round(x)}, 'y': ${Math.round(y)}, 'type': '${type}'}`;

async function resolveEraseSource(historyId, sourceFilename) {
  const item = await getHistoryItem(historyId);
  if (!item) throw new ServerError('Video not found', { status: 404, code: 'NOT_FOUND' });
  if (sourceFilename !== undefined && item.filename !== sourceFilename) {
    throw new ServerError('The source clip was replaced while this erase job was queued.', {
      status: 409,
      code: 'ERASE_SOURCE_CHANGED',
    });
  }
  const sourcePath = safeUnder(PATHS.videos, item.filename);
  if (!sourcePath || !existsSync(sourcePath)) {
    throw new ServerError('Video file not found on disk', { status: 404, code: 'NOT_FOUND' });
  }
  return { item, sourcePath };
}

async function probeEraseSource(sourcePath) {
  const [stream, durationSec] = await Promise.all([
    probeVideoStreamInfo(sourcePath),
    probeVideoDuration(sourcePath),
  ]);
  return {
    width: stream.width ?? null,
    height: stream.height ?? null,
    fps: stream.fps ?? null,
    frameCount: stream.frameCount ?? null,
    durationSec: durationSec ?? null,
  };
}

/** Read-only plan for a video object-removal job: geometry, segment, model id, cost, and blockers. */
export async function planEraseHistoryItem(historyId, {
  method = DEFAULT_ERASE_METHOD,
  startSec = null,
  endSec = null,
  hasMask = false,
  hasKeypoints = false,
  enablePass2Refinement = true,
} = {}) {
  const { sourcePath } = await resolveEraseSource(historyId);
  const [source, settings] = await Promise.all([probeEraseSource(sourcePath), getSettings()]);
  const falReady = Boolean(resolveFalApiKey(settings));
  return buildFalErasePlan({
    source,
    method,
    startSec,
    endSec,
    hasMask,
    hasKeypoints,
    enablePass2Refinement,
    falReady,
  });
}

function decodeMaskPng(maskDataUrl) {
  const prefix = 'data:image/png;base64,';
  if (!maskDataUrl.startsWith(prefix)) {
    throw new ServerError('Mask must be a PNG data URL', { status: 400, code: 'INVALID_MASK' });
  }
  const buf = Buffer.from(maskDataUrl.slice(prefix.length), 'base64');
  if (buf.length < PNG_MAGIC.length || !buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new ServerError('Mask payload is not a valid PNG image', { status: 400, code: 'INVALID_MASK' });
  }
  return buf;
}

/** Validate a video erase request, stage any painted mask PNG, and enqueue on the cloud lane. */
export async function enqueueFalVideoErase(historyId, {
  method = DEFAULT_ERASE_METHOD,
  prompt = null,
  maskPrompt = null,
  maskDataUrl = null,
  keypoints = null,
  startSec = null,
  endSec = null,
  compositeMaskOnly = true,
  featherPx = 6,
  enablePass2Refinement = true,
  musicVideoProjectId = null,
  sceneId = null,
  selectOnComplete = false,
} = {}) {
  const hasMask = Boolean(maskDataUrl);
  const hasKeypoints = Array.isArray(keypoints) && keypoints.length > 0;
  const plan = await planEraseHistoryItem(historyId, {
    method,
    startSec,
    endSec,
    hasMask,
    hasKeypoints,
    enablePass2Refinement,
  });
  if (plan.blocker) {
    throw new ServerError(plan.blocker.message, { status: plan.blocker.status, code: plan.blocker.code });
  }
  const { item } = await resolveEraseSource(historyId);

  let maskFilename = null;
  if (hasMask) {
    const maskBytes = decodeMaskPng(maskDataUrl);
    await mkdir(eraseStagingDir(), { recursive: true, mode: 0o700 });
    await chmod(eraseStagingDir(), 0o700);
    maskFilename = `${randomUUID()}.png`;
    await writeFile(join(eraseStagingDir(), maskFilename), maskBytes, { mode: 0o600 });
  }

  const musicVideoTag = musicVideoProjectId
    ? {
      projectId: musicVideoProjectId,
      ...(sceneId ? { sceneId } : {}),
      tier: 'final',
      selectOnComplete: Boolean(selectOnComplete),
    }
    : null;

  try {
    return await enqueueJob({
      kind: VIDEO_ERASE_JOB_KIND,
      params: {
        mode: 'fal',
        eraseMethod: method,
        falModelId: plan.falModelId,
        historyId: item.id,
        sourceFilename: item.filename,
        prompt: erasedPromptLabel(item.prompt, { method, maskPrompt, prompt }),
        erasePrompt: prompt || null,
        maskPrompt: maskPrompt || null,
        maskFilename,
        keypoints: hasKeypoints ? keypoints : null,
        startSec: plan.segment.startSec,
        endSec: plan.segment.endSec,
        compositeMaskOnly: Boolean(compositeMaskOnly && hasMask),
        featherPx,
        enablePass2Refinement: Boolean(enablePass2Refinement),
        width: plan.source.width,
        height: plan.source.height,
        numFrames: plan.source.frameCount,
        fps: plan.source.fps,
        ...(plan.estimatedCostUsd != null ? {
          estimatedCostUsd: plan.estimatedCostUsd,
          musicVideoCostUsd: plan.estimatedCostUsd,
          musicVideoCostModelId: plan.historyModelId,
        } : {}),
        ...resolveUpscaleMusicVideo(item, { musicVideo: musicVideoTag, musicVideoProjectId, sceneId }),
      },
    });
  } catch (err) {
    if (maskFilename) await removeOwnedUpscaleFile('enqueue-erase', join(eraseStagingDir(), maskFilename));
    throw err;
  }
}

/** Cancel an in-flight fal.ai video erase job locally and remotely. */
export function cancel(jobId) {
  const entry = activeErases.get(jobId);
  if (!entry) return false;
  entry.aborted = true;
  entry.controller.abort();
  void cancelFalRequest(entry);
  return true;
}

async function publishErasedVideo({
  jobId, newId, newFilename, deliverablePath, item, musicVideo, renderStartedAtMs,
  isCanceled, buildFields, formatSuccessLog,
}) {
  const assertActive = () => {
    if (isCanceled()) throw new ServerError('Erase canceled', { status: 499, code: 'ERASE_CANCELED' });
  };
  let admitted = false;
  let result;
  try {
    result = await withBackupAssetPublication(async () => {
      admitted = true;
      try {
        assertActive();
        const [measured, duration] = await Promise.all([
          probeVideoStreamInfo(deliverablePath),
          probeVideoDuration(deliverablePath),
        ]);
        const thumbnail = await generateThumbnail(deliverablePath, newId);
        assertActive();
        const attribution = musicVideo?.projectId
          ? { projectId: musicVideo.projectId, ...(musicVideo.sceneId ? { sceneId: musicVideo.sceneId } : {}) }
          : item.musicVideo;
        const row = {
          ...omitDerivedRenderFields(item),
          ...buildFields(measured),
          id: newId,
          filename: newFilename,
          thumbnail,
          createdAt: new Date().toISOString(),
          erasedFrom: item.id,
          duration,
          durationSec: duration,
          ...(attribution ? { musicVideo: attribution } : {}),
          hidden: false,
          ...renderTimingFields(renderStartedAtMs),
        };
        await mutateVideoHistory((rows) => { rows.unshift(row); return rows; });
        return row;
      } catch (error) {
        await removeOwnedUpscaleFile(jobId, deliverablePath);
        await removeOwnedUpscaleFile(jobId, join(PATHS.videoThumbnails, `${newId}.jpg`));
        throw error;
      }
    }, {
      timeoutMs: FINISHED_OUTPUT_ADMISSION_MS,
      onWait: () => {
        console.log(`⏸️ Video erase [${jobId.slice(0, 8)}] waiting for the backup to finish before saving`);
        videoGenEvents.emit('activity', { generationId: jobId });
      },
    });
  } catch (error) {
    if (!admitted) await removeOwnedUpscaleFile(jobId, deliverablePath);
    throw error;
  }
  console.log(formatSuccessLog(result));
  return result;
}

/** Queue worker invoked by `mediaJobQueue` for `kind: 'video-erase', mode: 'fal'`. */
export async function runVideoErase(request) {
  const {
    jobId,
    historyId,
    sourceFilename,
    eraseMethod = DEFAULT_ERASE_METHOD,
    erasePrompt = null,
    maskPrompt = null,
    maskFilename = null,
    keypoints = null,
    startSec = null,
    endSec = null,
    compositeMaskOnly = true,
    featherPx = 6,
    enablePass2Refinement = true,
    musicVideo = null,
  } = request;

  const stagedMaskPath = maskFilename ? safeUnder(eraseStagingDir(), maskFilename) : null;
  const entry = createFalRequestEntry(null);
  activeErases.set(jobId, entry);
  const renderStartedAtMs = Date.now();
  const scratch = [];
  if (stagedMaskPath) scratch.push(stagedMaskPath);
  let jobTmpDir = null;
  const ensureJobTmpDir = async () => {
    if (!jobTmpDir) {
      jobTmpDir = await mkdtemp(join(tmpdir(), 'portos-fal-erase-'));
      await chmod(jobTmpDir, 0o700);
    }
    return jobTmpDir;
  };
  let unpublishedPath = null;
  let result = null;
  let failureReason = null;

  const assertNotAborted = () => {
    if (entry.aborted) throw new ServerError('Erase canceled', { status: 499, code: 'ERASE_CANCELED' });
  };

  try {
    const settings = await getSettings();
    assertNotAborted();
    const apiKey = resolveFalApiKey(settings);
    if (!apiKey) {
      throw new ServerError('Configure FAL_KEY in Settings → Credentials to use fal.ai video object removal.', {
        status: 400,
        code: 'FAL_KEY_MISSING',
      });
    }
    entry.apiKey = apiKey;

    const { item, sourcePath } = await resolveEraseSource(historyId, sourceFilename);
    assertNotAborted();
    const source = await probeEraseSource(sourcePath);
    assertNotAborted();
    const hasMask = Boolean(stagedMaskPath && existsSync(stagedMaskPath));
    const hasKeypoints = Array.isArray(keypoints) && keypoints.length > 0;
    const plan = buildFalErasePlan({
      source,
      method: eraseMethod,
      startSec,
      endSec,
      hasMask,
      hasKeypoints,
      enablePass2Refinement,
      falReady: true,
    });
    if (plan.blocker) {
      throw new ServerError(plan.blocker.message, { status: plan.blocker.status, code: plan.blocker.code });
    }

    const { segment, falModelId } = plan;
    let uploadVideoPath = sourcePath;
    if (segment.isPartial) {
      videoGenEvents.emit('progress', { generationId: jobId, progress: 0.05, message: 'Extracting selected clip window…' });
      const segPath = join(await ensureJobTmpDir(), `seg-${jobId}.mp4`);
      const extracted = await extractSegmentVideo(sourcePath, segPath, {
        startFrame: segment.startFrame,
        frameCount: segment.frameCount,
        signal: entry.controller.signal,
      });
      assertNotAborted();
      if (!extracted.ok) {
        throw new ServerError(`Failed to extract clip window: ${extracted.reason}`, { status: 500, code: 'ERASE_EXTRACT_FAILED' });
      }
      uploadVideoPath = segPath;
    }

    let maskVideoUrl = null;
    if (hasMask) {
      videoGenEvents.emit('progress', { generationId: jobId, progress: 0.1, message: 'Rendering mask video…' });
      const maskVideoPath = join(await ensureJobTmpDir(), `mask-${jobId}.mp4`);
      const renderedMask = await renderMaskVideo(stagedMaskPath, maskVideoPath, {
        width: source.width,
        height: source.height,
        fps: source.fps,
        frameCount: segment.frameCount,
        // VOID expects 0=remove, 255=keep; Bria expects 255=erase, 0=keep.
        invert: eraseMethod === 'fal-void',
        signal: entry.controller.signal,
      });
      assertNotAborted();
      if (!renderedMask.ok) {
        throw new ServerError(`Failed to render mask video: ${renderedMask.reason}`, { status: 500, code: 'ERASE_MASK_FAILED' });
      }
      const maskBytes = await readFile(maskVideoPath, { signal: entry.controller.signal });
      assertNotAborted();
      maskVideoUrl = await hostFalDataUri({
        apiKey,
        dataUri: `data:video/mp4;base64,${maskBytes.toString('base64')}`,
        fileName: `erase-mask-${historyId.slice(0, 8)}`,
        signal: entry.controller.signal,
      });
      assertNotAborted();
    }

    console.log(`🧹 Erasing video [${historyId.slice(0, 8)}] on ${falModelId} (${segment.startSec}s–${segment.endSec}s, ${segment.frameCount}f)`);
    videoGenEvents.emit('progress', { generationId: jobId, progress: 0.15, message: 'Uploading clip to fal.ai…' });
    videoGenEvents.emit('activity', { generationId: jobId });

    let videoBytes;
    let videoMime = 'video/mp4';
    if (segment.isPartial) {
      videoBytes = await readFile(uploadVideoPath, { signal: entry.controller.signal });
    } else {
      const stripDir = await mkdtemp(join(tmpdir(), 'portos-fal-erase-strip-'));
      await chmod(stripDir, 0o700);
      try {
        const ext = extname(sourcePath).toLowerCase() === '.mov' ? '.mov' : '.mp4';
        videoMime = ext === '.mov' ? 'video/quicktime' : 'video/mp4';
        const strippedPath = join(stripDir, `upload${ext}`);
        await stripMediaContainerMetadata(sourcePath, strippedPath, { kind: 'video', signal: entry.controller.signal });
        assertNotAborted();
        videoBytes = await readFile(strippedPath, { signal: entry.controller.signal });
      } finally {
        await rm(stripDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    assertNotAborted();
    const videoUrl = await hostFalDataUri({
      apiKey,
      dataUri: `data:${videoMime};base64,${videoBytes.toString('base64')}`,
      fileName: `erase-src-${historyId.slice(0, 8)}`,
      signal: entry.controller.signal,
    });
    assertNotAborted();

    const falBody = eraseMethod === 'fal-bria'
      ? {
        video_url: videoUrl,
        auto_trim: false,
        preserve_audio: false,
        ...(maskVideoUrl
          ? { mask_video_url: maskVideoUrl }
          : hasKeypoints
            ? { keypoints: keypoints.map(formatBriaKeypoint) }
            : { prompt: erasePrompt || maskPrompt || '' }),
      }
      : {
        video_url: videoUrl,
        prompt: erasePrompt || 'Clean natural background continuing the surrounding scene seamlessly',
        ...(maskVideoUrl ? { quad_mask_video_url: maskVideoUrl } : { mask_prompt: maskPrompt || '' }),
        enable_pass2_refinement: Boolean(enablePass2Refinement),
        num_frames: snapVoidFrameCount(segment.frameCount),
      };

    const receipt = await submitFalRequest({
      apiKey,
      modelId: falModelId,
      body: falBody,
      signal: entry.controller.signal,
    });
    entry.cancelUrl = receipt.cancel_url;
    assertNotAborted();

    const providerName = eraseMethod === 'fal-bria' ? 'Bria Video Eraser' : 'VOID Video Inpainting';
    const completion = await awaitFalCompletion({
      entry,
      statusUrl: receipt.status_url,
      apiKey,
      timeoutMs: FAL_ERASE_RENDER_TIMEOUT_MS,
      queueTimeoutMs: FAL_ERASE_QUEUE_TIMEOUT_MS,
      onPoll: () => videoGenEvents.emit('activity', { generationId: jobId }),
      onStatus: (status) => {
        const label = status === 'IN_QUEUE' ? `Queued on fal.ai ${providerName}…` : `Erasing on fal.ai ${providerName}…`;
        videoGenEvents.emit('progress', { generationId: jobId, progress: status === 'IN_QUEUE' ? 0.25 : 0.55, message: label });
      },
    });
    if (completion.outcome === 'canceled') {
      throw new ServerError('Erase canceled', { status: 499, code: 'ERASE_CANCELED' });
    }
    if (completion.outcome !== 'completed') {
      throw new ServerError(completion.reason || `fal.ai ${providerName} failed`, { status: 502, code: 'FAL_ERASE_FAILED' });
    }

    videoGenEvents.emit('progress', { generationId: jobId, progress: 0.82, message: 'Downloading erased clip…' });
    const deadline = Date.now() + FAL_ERASE_DOWNLOAD_TIMEOUT_MS;
    const payload = await readCompletedFalResult(receipt.response_url, {
      apiKey,
      signal: entry.controller.signal,
      deadline,
      label: `${providerName} result retrieval`,
    });
    const outUrl = payload?.video?.url || payload?.output?.url || payload?.url;
    if (typeof outUrl !== 'string' || !outUrl) {
      throw new ServerError(`fal.ai ${providerName} returned no output video URL`, { status: 502, code: 'FAL_ERASE_FAILED' });
    }

    const rawBytes = await readCompletedFalResult(outUrl, {
      signal: entry.controller.signal,
      deadline,
      binary: true,
      binaryTimeoutMs: FAL_ERASE_DOWNLOAD_TIMEOUT_MS,
      label: `${providerName} video download`,
    });
    const rawPath = join(await ensureJobTmpDir(), `erased-${jobId}.mp4`);
    await writeFile(rawPath, Buffer.from(rawBytes), { mode: 0o600 });

    videoGenEvents.emit('progress', { generationId: jobId, progress: 0.9, message: 'Compositing and finalizing clip…' });
    const newId = randomUUID();
    const newFilename = `${newId}.mp4`;
    const deliverablePath = join(PATHS.videos, newFilename);
    unpublishedPath = deliverablePath;

    const finalized = await finalizeEraseOutput({
      sourcePath,
      erasedPath: rawPath,
      maskPngPath: hasMask ? stagedMaskPath : null,
      outPath: deliverablePath,
      width: source.width,
      height: source.height,
      fps: source.fps,
      totalFrames: segment.totalFrames,
      startFrame: segment.startFrame,
      segmentFrames: segment.frameCount,
      compositeMaskOnly: Boolean(compositeMaskOnly && hasMask),
      featherPx,
      signal: entry.controller.signal,
    });
    if (!finalized.ok) {
      throw new ServerError(`Failed to finish the erased clip: ${finalized.reason}`, { status: 500, code: 'ERASE_COMPOSITE_FAILED' });
    }

    unpublishedPath = null;
    result = await publishErasedVideo({
      jobId,
      newId,
      newFilename,
      deliverablePath,
      item,
      musicVideo,
      renderStartedAtMs,
      isCanceled: () => entry.aborted,
      buildFields: (measured) => ({
        modelId: plan.historyModelId,
        width: measured.width ?? source.width,
        height: measured.height ?? source.height,
        fps: measured.fps ?? source.fps,
        numFrames: measured.frameCount ?? segment.totalFrames,
        estimatedCostUsd: plan.estimatedCostUsd,
        falRequestId: receipt.request_id,
        eraseMethod,
        eraseRange: segment.isPartial ? { startSec: segment.startSec, endSec: segment.endSec } : null,
        eraseCompositeMaskOnly: Boolean(compositeMaskOnly && hasMask),
        prompt: erasedPromptLabel(item.prompt, { method: eraseMethod, maskPrompt, prompt: erasePrompt }),
      }),
      formatSuccessLog: (row) => `✅ Erased [${newId.slice(0, 8)}] on ${eraseMethod}: ${newFilename} (${row.width}×${row.height}, $${row.estimatedCostUsd ?? '?'}, ${Math.round((row.renderMs ?? 0) / 1000)}s)`,
    });
    if (result) void autoDeleteHostedCopy('fal', 'video', result.id, { apiKey });
  } catch (err) {
    await removeOwnedUpscaleFile(jobId, unpublishedPath);
    if (entry.cancelPromise || (entry.cancelUrl && !entry.remoteTerminal)) {
      await cancelFalRequest(entry);
    }
    const reason = entry.aborted ? 'Canceled while running' : (err?.message || 'Video erase failed');
    if (entry.aborted) console.log(`🛑 Video erase canceled [${jobId.slice(0, 8)}]`);
    else console.error(`❌ Video erase failed [${jobId.slice(0, 8)}]: ${reason}`);
    failureReason = reason;
  } finally {
    for (const path of scratch) await removeOwnedUpscaleFile(jobId, path);
    if (jobTmpDir) await rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});
    activeErases.delete(jobId);
  }

  if (failureReason) videoGenEvents.emit('failed', { generationId: jobId, error: failureReason });
  else videoGenEvents.emit('completed', { generationId: jobId, ...result });
  return result;
}
