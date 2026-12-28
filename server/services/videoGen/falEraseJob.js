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

import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { probeVideoDuration, probeVideoStreamInfo, safeUnder } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { omitSentPromptRecord } from '../../lib/modelInput.js';
import { withoutAddedHouseRules } from '../../lib/productionRules/houseRules.js';
import { createDerivedJobRunner } from '../mediaJobQueue/derivedJobRunner.js';
import { enqueueJob } from '../mediaJobQueue/index.js';
import { getSettings } from '../settings.js';
import { resolveFalApiKey } from '../falQueue.js';
import { videoGenEvents } from './events.js';
import { createFalDerivedVideoJob } from './falDerivedVideoJob.js';
import { getHistoryItem } from './history.js';
import { removeOwnedUpscaleFile, resolveUpscaleMusicVideo } from './upscaleJobHelpers.js';
import { extractSegmentVideo, finalizeEraseOutput, renderMaskVideo } from './eraseFfmpeg.js';
import {
  DEFAULT_ERASE_METHOD,
  VIDEO_ERASE_JOB_KIND,
  buildFalErasePlan,
  eraseSentPrompt,
  snapVoidFrameCount,
} from './erasePlan.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const eraseStagingDir = () => join(PATHS.videos, '.erase-staging');


/**
 * The new clip's visible prompt. It leaves out the source's added house rules: the record that names
 * them stays with the source, so a remix of this clip could not tell them from the user's words.
 */
const erasedPromptLabel = (item, { method, maskPrompt, prompt }) => {
  const sourcePrompt = withoutAddedHouseRules(item.prompt, item.promptAdditions);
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
        prompt: erasedPromptLabel(item, { method, maskPrompt, prompt }),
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

/** Queue worker invoked by `mediaJobQueue` for `kind: 'video-erase', mode: 'fal'`. */
const eraseVideo = createFalDerivedVideoJob({
  tempPrefix: 'portos-fal-erase-',
  missingKeyMessage: 'Configure FAL_KEY in Settings → Credentials to use fal.ai video object removal.',
  publication: {
    relationField: 'erasedFrom',
    logLabel: 'Video erase',
    cancelMessage: 'Erase canceled',
    cancelCode: 'ERASE_CANCELED',
  },
  stagedFile: ({ maskFilename }) => maskFilename ? safeUnder(eraseStagingDir(), maskFilename) : null,
}, async ({
  jobId, params, signal, emitProgress, stagedPath: stagedMaskPath,
  continuing, activity, assertNotAborted, ensureJobTmpDir, uploadVideo, renderVideo, finalizeAndPublish,
}) => {
  const {
    historyId,
    sourceFilename,
    eraseMethod = DEFAULT_ERASE_METHOD,
    erasePrompt = null,
    maskPrompt = null,
    keypoints = null,
    startSec = null,
    endSec = null,
    compositeMaskOnly = true,
    featherPx = 6,
    enablePass2Refinement = true,
    musicVideo = null,
  } = params;

  const { item, sourcePath } = await resolveEraseSource(historyId, sourceFilename);
  assertNotAborted();
  const source = await probeEraseSource(sourcePath);
  assertNotAborted();
  const hasMask = Boolean(stagedMaskPath && existsSync(stagedMaskPath));
  // A requested mask that is gone (cleaned up after an earlier failure) must
  // not silently degrade to a maskless paid request.
  if (stagedMaskPath && !hasMask) {
    throw new ServerError('The staged erase mask is no longer available — re-submit the erase with the mask attached', { status: 409, code: 'ERASE_MASK_MISSING' });
  }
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

  // Never bill fal.ai for a request that names nothing to erase (Bria would
  // send an empty prompt; VOID would buy an auto-mask from an empty prompt).
  if (!hasMask && !hasKeypoints && !erasePrompt && !maskPrompt) {
    throw new ServerError('Select a mask, keypoints or a prompt describing what to erase', { status: 400, code: 'ERASE_TARGET_MISSING' });
  }

  const { segment, falModelId } = plan;
  // A continued request already has its inputs; only the composite below still needs the source and the mask.
  let uploadVideoPath = sourcePath;
  if (segment.isPartial && !continuing) {
    emitProgress({ progress: 0.05, message: 'Extracting selected clip window…' });
    const segPath = join(await ensureJobTmpDir(), `seg-${jobId}.mp4`);
    const extracted = await extractSegmentVideo(sourcePath, segPath, {
      startFrame: segment.startFrame,
      frameCount: segment.frameCount,
      signal,
    });
    assertNotAborted();
    if (!extracted.ok) {
      throw new ServerError(`Failed to extract clip window: ${extracted.reason}`, { status: 500, code: 'ERASE_EXTRACT_FAILED' });
    }
    uploadVideoPath = segPath;
  }

  let maskVideoUrl = null;
  if (hasMask && !continuing) {
    emitProgress({ progress: 0.1, message: 'Rendering mask video…' });
    const maskVideoPath = join(await ensureJobTmpDir(), `mask-${jobId}.mp4`);
    const renderedMask = await renderMaskVideo(stagedMaskPath, maskVideoPath, {
      width: source.width,
      height: source.height,
      fps: source.fps,
      frameCount: segment.frameCount,
      // VOID expects 0=remove, 255=keep; Bria expects 255=erase, 0=keep.
      invert: eraseMethod === 'fal-void',
      signal,
    });
    assertNotAborted();
    if (!renderedMask.ok) {
      throw new ServerError(`Failed to render mask video: ${renderedMask.reason}`, { status: 500, code: 'ERASE_MASK_FAILED' });
    }
    maskVideoUrl = await uploadVideo(maskVideoPath, {
      generated: true,
      fileName: `erase-mask-${historyId.slice(0, 8)}`,
    });
  }

  if (!continuing) {
    console.log(`🧹 Erasing video [${historyId.slice(0, 8)}] on ${falModelId} (${segment.startSec}s–${segment.endSec}s, ${segment.frameCount}f)`);
    emitProgress({ progress: 0.15, message: 'Uploading clip to fal.ai…' });
    activity();
  }

  const videoUrl = await uploadVideo(uploadVideoPath, {
    generated: segment.isPartial,
    fileName: `erase-src-${historyId.slice(0, 8)}`,
  });

  const sent = eraseSentPrompt({ method: eraseMethod, erasePrompt, maskPrompt, hasMask, hasKeypoints });
  const falBody = eraseMethod === 'fal-bria'
    ? {
      video_url: videoUrl,
      auto_trim: false,
      preserve_audio: false,
      ...(maskVideoUrl
        ? { mask_video_url: maskVideoUrl }
        : hasKeypoints
          ? { keypoints: keypoints.map(formatBriaKeypoint) }
          : { prompt: sent.sentPrompt }),
    }
    : {
      video_url: videoUrl,
      prompt: sent.sentPrompt,
      ...(maskVideoUrl ? { quad_mask_video_url: maskVideoUrl } : { mask_prompt: maskPrompt || '' }),
      enable_pass2_refinement: Boolean(enablePass2Refinement),
      num_frames: snapVoidFrameCount(segment.frameCount),
    };

  const providerName = eraseMethod === 'fal-bria' ? 'Bria Video Eraser' : 'VOID Video Inpainting';
  const { rawPath, requestId } = await renderVideo({
    modelId: falModelId,
    body: falBody,
    providerName,
    failureMessage: `fal.ai ${providerName} failed`,
    failureCode: 'FAL_ERASE_FAILED',
    outputName: `erased-${jobId}.mp4`,
    onStatus: (status) => {
      const label = status === 'IN_QUEUE' ? `Queued on fal.ai ${providerName}…` : `Erasing on fal.ai ${providerName}…`;
      emitProgress({ progress: status === 'IN_QUEUE' ? 0.25 : 0.55, message: label });
    },
    onDownload: () => emitProgress({ progress: 0.82, message: 'Downloading erased clip…' }),
  });

  emitProgress({ progress: 0.9, message: 'Compositing and finalizing clip…' });
  return finalizeAndPublish({
    // The source clip's own sent prompt describes another request.
    item: omitSentPromptRecord(item),
    musicVideo,
    finalize: async (deliverablePath) => {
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
        signal,
      });
      if (!finalized.ok) {
        throw new ServerError(`Failed to finish the erased clip: ${finalized.reason}`, { status: 500, code: 'ERASE_COMPOSITE_FAILED' });
      }
    },
    buildFields: (measured) => ({
      modelId: plan.historyModelId,
      width: measured.width ?? source.width,
      height: measured.height ?? source.height,
      fps: measured.fps ?? source.fps,
      numFrames: measured.frameCount ?? segment.totalFrames,
      estimatedCostUsd: plan.estimatedCostUsd,
      falRequestId: requestId,
      eraseMethod,
      eraseRange: segment.isPartial ? { startSec: segment.startSec, endSec: segment.endSec } : null,
      eraseCompositeMaskOnly: Boolean(compositeMaskOnly && hasMask),
      prompt: erasedPromptLabel(item, { method: eraseMethod, maskPrompt, prompt: erasePrompt }),
      ...sent,
    }),
    formatSuccessLog: (row) => `✅ Erased [${row.id.slice(0, 8)}] on ${eraseMethod}: ${row.filename} (${row.width}×${row.height}, $${row.estimatedCostUsd ?? '?'}, ${Math.round((row.renderMs ?? 0) / 1000)}s)`,
  });
});

const runner = createDerivedJobRunner({
  label: 'Video erase',
  events: videoGenEvents,
  started: (id, { historyId, eraseMethod = DEFAULT_ERASE_METHOD }) => ({
    id, erasedFrom: historyId, eraseMethod, etaMs: null,
  }),
  run: eraseVideo,
});

export const { cancel } = runner;
export const runVideoErase = ({ jobId, ...params }) => runner.start(jobId, params);
