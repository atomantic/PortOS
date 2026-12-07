/**
 * Cloud generative video upscale via fal.ai SeedVR2 (`fal-ai/seedvr/upscale/video`).
 *
 * Rides `mediaJobQueue` on the `cloud` lane (`mode: 'fal'`), mirroring
 * `upscaleJob.js` and `fal.js`: the source clip is never modified, a NEW file
 * and NEW history entry are published atomically inside `withBackupAssetPublication`,
 * and `estimatedCostUsd` + `musicVideo` attribution feed directly into Music Video
 * history, takes, collections and `renderSpend` accounting.
 */

import { chmod, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { extname, join } from 'path';
import { tmpdir } from 'os';
import { probeVideoStreamInfo, stripMediaContainerMetadata } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { enqueueJob } from '../mediaJobQueue/index.js';
import { getSettings } from '../settings.js';
import {
  awaitFalCompletion, cancelFalRequest, createFalRequestEntry,
  hostFalDataUri, readCompletedFalResult, resolveFalApiKey, submitFalRequest,
} from '../falQueue.js';
import { autoDeleteHostedCopy } from '../hostedRenderRemoteDelete.js';
import { videoGenEvents } from './events.js';
import { getHistoryItem } from './history.js';
import {
  publishUpscaledVideo, removeOwnedUpscaleFile, resolveQueuedUpscaleSource, resolveUpscaleMusicVideo,
} from './upscaleJobHelpers.js';
import { finalizeUpscaleOutput } from './upscaleFfmpeg.js';
import { planUpscaleHistoryItem } from './upscaleVideo.js';
import { upscalePlanBlocker } from './upscalePlanBlocker.js';
import {
  DEFAULT_FAL_SEEDVR2_TARGET_RESOLUTION,
  FAL_SEEDVR2_HISTORY_MODEL_ID,
  FAL_SEEDVR2_MODEL_ID,
  FAL_SEEDVR2_RUNTIME_ID,
  LTX_UPSCALE_JOB_KIND,
  estimateFalSeedvr2CostUsd,
} from './upscalePlan.js';

const FAL_UPSCALE_RENDER_TIMEOUT_MS = 15 * 60 * 1000;
const FAL_UPSCALE_QUEUE_TIMEOUT_MS = 30 * 60 * 1000;
const FAL_UPSCALE_DOWNLOAD_TIMEOUT_MS = 3 * 60 * 1000;
const FAL_SEEDVR2_NOISE_SCALE = 0.1;

const activeUpscales = new Map();

const upscaledPrompt = (prompt, targetResolution) => (
  prompt ? `${prompt} (${targetResolution} SeedVR2)` : `(upscaled ${targetResolution} SeedVR2)`
);

/**
 * Validate a fal.ai SeedVR2 upscale request and enqueue it on the cloud lane.
 * Refuses already-upscaled clips or missing `FAL_KEY` before committing a job.
 */
export async function enqueueFalSeedvr2Upscale(historyId, {
  targetResolution = DEFAULT_FAL_SEEDVR2_TARGET_RESOLUTION,
  musicVideoProjectId = null,
  sceneId = null,
  musicVideo: shot = null,
} = {}) {
  const plan = await planUpscaleHistoryItem(historyId, { method: 'fal-seedvr2', targetResolution });
  const blocker = upscalePlanBlocker(plan, { requireCost: Boolean(shot) });
  if (blocker) throw new ServerError(blocker.message, { status: blocker.status, code: blocker.code });
  const item = await getHistoryItem(historyId);
  if (!item) throw new ServerError('Video not found', { status: 404, code: 'NOT_FOUND' });

  return enqueueJob({
    kind: LTX_UPSCALE_JOB_KIND,
    params: {
      mode: 'fal',
      upscaleMethod: 'fal-seedvr2',
      historyId: item.id,
      sourceFilename: item.filename,
      targetResolution,
      prompt: upscaledPrompt(item.prompt, targetResolution),
      width: plan.target.width,
      height: plan.target.height,
      numFrames: plan.target.frameCount,
      fps: plan.source.fps,
      ...(plan.estimatedCostUsd != null ? {
        estimatedCostUsd: plan.estimatedCostUsd,
        musicVideoCostUsd: plan.estimatedCostUsd,
        musicVideoCostModelId: FAL_SEEDVR2_HISTORY_MODEL_ID,
      } : {}),
      ...resolveUpscaleMusicVideo(item, { musicVideo: shot, musicVideoProjectId, sceneId }),
    },
  });
}

/** Cancel an in-flight fal.ai SeedVR2 upscale job locally and remotely. */
export function cancel(jobId) {
  const entry = activeUpscales.get(jobId);
  if (!entry) return false;
  entry.aborted = true;
  entry.controller.abort();
  void cancelFalRequest(entry);
  return true;
}

/** Queue worker invoked by `mediaJobQueue` for `kind: 'video-upscale', mode: 'fal'`. */
export async function runVideoUpscale(request) {
  const {
    jobId,
    historyId,
    sourceFilename,
    targetResolution = DEFAULT_FAL_SEEDVR2_TARGET_RESOLUTION,
    musicVideo = null,
  } = request;

  const entry = createFalRequestEntry(null);
  activeUpscales.set(jobId, entry);
  const renderStartedAtMs = Date.now();
  let jobTmpDir = null;
  let unpublishedPath = null;
  let result = null;
  let failureReason = null;

  const assertNotAborted = () => {
    if (entry.aborted) throw new ServerError('Upscale canceled', { status: 499, code: 'UPSCALE_CANCELED' });
  };

  try {
    const settings = await getSettings();
    assertNotAborted();
    const apiKey = resolveFalApiKey(settings);
    if (!apiKey) {
      throw new ServerError('Configure FAL_KEY in Settings → Credentials to use fal.ai SeedVR2 upscaling.', {
        status: 400,
        code: 'FAL_KEY_MISSING',
      });
    }
    entry.apiKey = apiKey;

    const { item, sourcePath } = await resolveQueuedUpscaleSource(historyId, sourceFilename);
    assertNotAborted();

    const sourceStream = await probeVideoStreamInfo(sourcePath);
    assertNotAborted();
    const stripDir = await mkdtemp(join(tmpdir(), 'portos-fal-upscale-strip-'));
    await chmod(stripDir, 0o700);
    let dataUri;
    try {
      const ext = extname(sourcePath).toLowerCase() === '.mov' ? '.mov' : '.mp4';
      const strippedPath = join(stripDir, `upload${ext}`);
      await stripMediaContainerMetadata(sourcePath, strippedPath, { kind: 'video', signal: entry.controller.signal });
      assertNotAborted();
      const sourceBytes = await readFile(strippedPath, { signal: entry.controller.signal });
      assertNotAborted();
      const mime = ext === '.mov' ? 'video/quicktime' : 'video/mp4';
      dataUri = `data:${mime};base64,${sourceBytes.toString('base64')}`;
    } finally {
      await rm(stripDir, { recursive: true, force: true }).catch(() => {});
    }

    console.log(`🔍 Upscaling video [${historyId.slice(0, 8)}] on fal-seedvr2 → ${targetResolution}`);
    videoGenEvents.emit('progress', { generationId: jobId, progress: 0.05, message: 'Uploading clip to fal.ai…' });
    videoGenEvents.emit('activity', { generationId: jobId });

    const videoUrl = await hostFalDataUri({
      apiKey,
      dataUri,
      fileName: `upscale-${historyId.slice(0, 8)}`,
      signal: entry.controller.signal,
    });
    assertNotAborted();

    const receipt = await submitFalRequest({
      apiKey,
      modelId: FAL_SEEDVR2_MODEL_ID,
      body: {
        video_url: videoUrl,
        upscale_mode: 'target',
        target_resolution: targetResolution,
        noise_scale: FAL_SEEDVR2_NOISE_SCALE,
      },
      signal: entry.controller.signal,
    });
    entry.cancelUrl = receipt.cancel_url;
    assertNotAborted();

    const completion = await awaitFalCompletion({
      entry,
      statusUrl: receipt.status_url,
      apiKey,
      timeoutMs: FAL_UPSCALE_RENDER_TIMEOUT_MS,
      queueTimeoutMs: FAL_UPSCALE_QUEUE_TIMEOUT_MS,
      onPoll: () => videoGenEvents.emit('activity', { generationId: jobId }),
      onStatus: (status) => {
        const label = status === 'IN_QUEUE' ? 'Queued on fal.ai SeedVR2…' : 'Upscaling on fal.ai SeedVR2…';
        videoGenEvents.emit('progress', { generationId: jobId, progress: status === 'IN_QUEUE' ? 0.15 : 0.5, message: label });
      },
    });
    if (completion.outcome === 'canceled') {
      throw new ServerError('Upscale canceled', { status: 499, code: 'UPSCALE_CANCELED' });
    }
    if (completion.outcome !== 'completed') {
      throw new ServerError(completion.reason || 'fal.ai SeedVR2 upscale failed', { status: 502, code: 'FAL_UPSCALE_FAILED' });
    }

    videoGenEvents.emit('progress', { generationId: jobId, progress: 0.85, message: 'Downloading upscaled clip…' });
    const deadline = Date.now() + FAL_UPSCALE_DOWNLOAD_TIMEOUT_MS;
    const payload = await readCompletedFalResult(receipt.response_url, {
      apiKey,
      signal: entry.controller.signal,
      deadline,
      label: 'SeedVR2 result retrieval',
    });
    const outUrl = payload?.video?.url || payload?.output?.url || payload?.url;
    if (typeof outUrl !== 'string' || !outUrl) {
      throw new ServerError('fal.ai SeedVR2 returned no output video URL', { status: 502, code: 'FAL_UPSCALE_FAILED' });
    }

    const rawBytes = await readCompletedFalResult(outUrl, {
      signal: entry.controller.signal,
      deadline,
      binary: true,
      binaryTimeoutMs: FAL_UPSCALE_DOWNLOAD_TIMEOUT_MS,
      label: 'SeedVR2 video download',
    });

    jobTmpDir = await mkdtemp(join(tmpdir(), 'portos-fal-upscale-'));
    await chmod(jobTmpDir, 0o700);
    const rawPath = join(jobTmpDir, `upscaled-${jobId}.mp4`);
    await writeFile(rawPath, Buffer.from(rawBytes), { mode: 0o600 });

    const outStream = await probeVideoStreamInfo(rawPath);
    const outWidth = outStream.width;
    const outHeight = outStream.height;
    const outFrames = sourceStream.frameCount ?? outStream.frameCount;

    const newId = randomUUID();
    const newFilename = `${newId}.mp4`;
    const deliverablePath = join(PATHS.videos, newFilename);
    unpublishedPath = deliverablePath;

    const finalized = await finalizeUpscaleOutput(rawPath, deliverablePath, {
      width: outWidth,
      height: outHeight,
      frameCount: outFrames,
      audioSourcePath: sourcePath,
      signal: entry.controller.signal,
    });
    if (!finalized.ok) {
      throw new ServerError(`Failed to finish the upscaled clip: ${finalized.reason}`, { status: 500, code: 'UPSCALE_MUX_FAILED' });
    }

    unpublishedPath = null;
    result = await publishUpscaledVideo({
      jobId, newId, newFilename, deliverablePath, item, musicVideo, renderStartedAtMs,
      isCanceled: () => entry.aborted,
      buildFields: measured => {
        const width = measured.width ?? outWidth;
        const height = measured.height ?? outHeight;
        const numFrames = measured.frameCount ?? outFrames;
        return {
          modelId: FAL_SEEDVR2_HISTORY_MODEL_ID,
          resolution: targetResolution,
          width,
          height,
          fps: measured.fps ?? sourceStream.fps ?? outStream.fps,
          numFrames,
          estimatedCostUsd: estimateFalSeedvr2CostUsd({ width, height, frameCount: numFrames }),
          falRequestId: receipt.request_id,
          upscaleMethod: 'fal-seedvr2',
          upscaleRuntime: FAL_SEEDVR2_RUNTIME_ID,
          prompt: upscaledPrompt(item.prompt, targetResolution),
        };
      },
      formatSuccessLog: row => `✅ Upscaled [${newId.slice(0, 8)}] on fal-seedvr2: ${newFilename} (${row.width}×${row.height}, $${row.estimatedCostUsd ?? '?'}, ${Math.round((row.renderMs ?? 0) / 1000)}s)`,
    });
    if (result) void autoDeleteHostedCopy('fal', 'video', result.id, { apiKey });
  } catch (err) {
    await removeOwnedUpscaleFile(jobId, unpublishedPath);
    if (entry.cancelPromise || (entry.cancelUrl && !entry.remoteTerminal)) {
      await cancelFalRequest(entry);
    }
    const reason = entry.aborted ? 'Canceled while running' : (err?.message || 'Upscale failed');
    if (entry.aborted) console.log(`🛑 Video upscale canceled [${jobId.slice(0, 8)}]`);
    else console.error(`❌ Video upscale failed [${jobId.slice(0, 8)}]: ${reason}`);
    failureReason = reason;
  } finally {
    if (jobTmpDir) await rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});
    activeUpscales.delete(jobId);
  }

  if (failureReason) videoGenEvents.emit('failed', { generationId: jobId, error: failureReason });
  else videoGenEvents.emit('completed', { generationId: jobId, ...result });
  return result;
}
