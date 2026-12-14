/**
 * Cloud generative video upscale via fal.ai SeedVR2 (`fal-ai/seedvr/upscale/video`).
 *
 * Rides `mediaJobQueue` on the `cloud` lane (`mode: 'fal'`), mirroring
 * `upscaleJob.js` and `fal.js`: the source clip is never modified, a NEW file
 * and NEW history entry are published atomically inside `withBackupAssetPublication`,
 * and `estimatedCostUsd` + `musicVideo` attribution feed directly into Music Video
 * history, takes, collections and `renderSpend` accounting.
 */

import { probeVideoStreamInfo } from '../../lib/ffmpeg.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createDerivedJobRunner } from '../mediaJobQueue/derivedJobRunner.js';
import { enqueueJob } from '../mediaJobQueue/index.js';
import { videoGenEvents } from './events.js';
import { createFalDerivedVideoJob } from './falDerivedVideoJob.js';
import { getHistoryItem } from './history.js';
import { UPSCALE_PUBLICATION, resolveQueuedUpscaleSource, resolveUpscaleMusicVideo } from './upscaleJobHelpers.js';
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

const FAL_SEEDVR2_NOISE_SCALE = 0.1;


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

/** Queue worker invoked by `mediaJobQueue` for `kind: 'video-upscale', mode: 'fal'`. */
const upscaleVideo = createFalDerivedVideoJob({
  tempPrefix: 'portos-fal-upscale-',
  missingKeyMessage: 'Configure FAL_KEY in Settings → Credentials to use fal.ai SeedVR2 upscaling.',
  publication: UPSCALE_PUBLICATION,
}, async ({
  jobId, params, signal, emitProgress,
  activity, assertNotAborted, uploadVideo, renderVideo, finalizeAndPublish,
}) => {
  const {
    historyId,
    sourceFilename,
    targetResolution = DEFAULT_FAL_SEEDVR2_TARGET_RESOLUTION,
    musicVideo = null,
  } = params;

  const { item, sourcePath } = await resolveQueuedUpscaleSource(historyId, sourceFilename);
  assertNotAborted();
  const sourceStream = await probeVideoStreamInfo(sourcePath);
  assertNotAborted();

  const videoUrl = await uploadVideo(sourcePath, {
    fileName: `upscale-${historyId.slice(0, 8)}`,
    beforeHost: () => {
      console.log(`🔍 Upscaling video [${historyId.slice(0, 8)}] on fal-seedvr2 → ${targetResolution}`);
      emitProgress({ progress: 0.05, message: 'Uploading clip to fal.ai…' });
      activity();
    },
  });
  const { rawPath, requestId } = await renderVideo({
    modelId: FAL_SEEDVR2_MODEL_ID,
    body: {
      video_url: videoUrl,
      upscale_mode: 'target',
      target_resolution: targetResolution,
      noise_scale: FAL_SEEDVR2_NOISE_SCALE,
    },
    providerName: 'SeedVR2',
    failureMessage: 'fal.ai SeedVR2 upscale failed',
    failureCode: 'FAL_UPSCALE_FAILED',
    outputName: `upscaled-${jobId}.mp4`,
    onStatus: (status) => {
      const label = status === 'IN_QUEUE' ? 'Queued on fal.ai SeedVR2…' : 'Upscaling on fal.ai SeedVR2…';
      emitProgress({ progress: status === 'IN_QUEUE' ? 0.15 : 0.5, message: label });
    },
    onDownload: () => emitProgress({ progress: 0.85, message: 'Downloading upscaled clip…' }),
  });

  const outStream = await probeVideoStreamInfo(rawPath);
  const outWidth = outStream.width;
  const outHeight = outStream.height;
  const outFrames = sourceStream.frameCount ?? outStream.frameCount;

  return finalizeAndPublish({
    item,
    musicVideo,
    finalize: async (deliverablePath) => {
      const finalized = await finalizeUpscaleOutput(rawPath, deliverablePath, {
        width: outWidth,
        height: outHeight,
        frameCount: outFrames,
        audioSourcePath: sourcePath,
        signal,
      });
      if (!finalized.ok) {
        throw new ServerError(`Failed to finish the upscaled clip: ${finalized.reason}`, { status: 500, code: 'UPSCALE_MUX_FAILED' });
      }
    },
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
        falRequestId: requestId,
        upscaleMethod: 'fal-seedvr2',
        upscaleRuntime: FAL_SEEDVR2_RUNTIME_ID,
        prompt: upscaledPrompt(item.prompt, targetResolution),
      };
    },
    formatSuccessLog: row => `✅ Upscaled [${row.id.slice(0, 8)}] on fal-seedvr2: ${row.filename} (${row.width}×${row.height}, $${row.estimatedCostUsd ?? '?'}, ${Math.round((row.renderMs ?? 0) / 1000)}s)`,
  });
});

const runner = createDerivedJobRunner({
  label: 'Video upscale',
  events: videoGenEvents,
  started: (id, { historyId, targetResolution = DEFAULT_FAL_SEEDVR2_TARGET_RESOLUTION }) => ({
    id, upscaledFrom: historyId, upscaleMethod: 'fal-seedvr2',
    upscaleRuntime: FAL_SEEDVR2_RUNTIME_ID, resolution: targetResolution, etaMs: null,
  }),
  run: upscaleVideo,
});

export const { cancel } = runner;
export const runVideoUpscale = ({ jobId, ...params }) => runner.start(jobId, params);
