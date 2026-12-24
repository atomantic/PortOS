/**
 * Video object removal / inpainting — method contract, segment math and cost planning.
 *
 * Pure module (no disk/ffprobe I/O) so planning, segment clamping, model routing
 * and cost math stay unit-testable and shared between the plan endpoint and the
 * fal.ai queue worker.
 */

import { promptAddition, sentPromptRecord } from '../../lib/modelInput.js';

export { ERASE_METHODS, DEFAULT_ERASE_METHOD } from '../../lib/video/videoGenRequestFields.js';

export const VIDEO_ERASE_JOB_KIND = 'video-erase';

export const FAL_VOID_MODEL_ID = 'fal-ai/void-video-inpainting';
export const FAL_BRIA_MASK_MODEL_ID = 'bria/bria_video_eraser/erase/mask';
export const FAL_BRIA_KEYPOINTS_MODEL_ID = 'bria/bria_video_eraser/erase/keypoints';
export const FAL_BRIA_PROMPT_MODEL_ID = 'bria/bria_video_eraser/erase/prompt';

export const FAL_VOID_BASE_USD = 0.05;
export const FAL_VOID_PASS2_USD = 0.05;
export const FAL_VOID_SAM3_USD = 0.05;
export const FAL_VOID_MIN_FRAMES = 69;
export const FAL_VOID_MAX_FRAMES = 197;

export const FAL_BRIA_USD_PER_SEC = 0.14;
export const FAL_BRIA_MAX_SEC = 5.0;

/** Snap a requested frame count to VOID's CogVideoX-safe grid (69 + 8k, capped at 197). */
export const snapVoidFrameCount = (frameCount) => {
  if (!(Number.isFinite(frameCount) && frameCount > 0)) return 85;
  if (frameCount <= FAL_VOID_MIN_FRAMES) return FAL_VOID_MIN_FRAMES;
  if (frameCount >= FAL_VOID_MAX_FRAMES) return FAL_VOID_MAX_FRAMES;
  const steps = Math.ceil((frameCount - FAL_VOID_MIN_FRAMES) / 8);
  return Math.min(FAL_VOID_MAX_FRAMES, FAL_VOID_MIN_FRAMES + steps * 8);
};

/** Resolve the exact `[startFrame, startFrame + frameCount)` slice of a source clip. */
export const resolveEraseSegment = ({
  durationSec, fps, frameCount, startSec = null, endSec = null,
} = {}) => {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : null;
  const totalFrames = Number.isFinite(frameCount) && frameCount > 0
    ? Math.round(frameCount)
    : (safeFps && Number.isFinite(durationSec) && durationSec > 0 ? Math.max(1, Math.round(durationSec * safeFps)) : null);
  const totalSec = Number.isFinite(durationSec) && durationSec > 0
    ? durationSec
    : (safeFps && totalFrames ? totalFrames / safeFps : null);
  if (totalSec === null || totalFrames === null || safeFps === null) {
    return {
      startSec: 0, endSec: null, durationSec: null, startFrame: 0, frameCount: null, totalFrames, isPartial: false,
    };
  }
  const clampedStart = startSec != null && Number.isFinite(startSec)
    ? Math.max(0, Math.min(startSec, totalSec))
    : 0;
  const clampedEnd = endSec != null && Number.isFinite(endSec)
    ? Math.max(clampedStart, Math.min(endSec, totalSec))
    : totalSec;
  const startFrame = Math.min(totalFrames - 1, Math.max(0, Math.floor(clampedStart * safeFps)));
  const endFrameExclusive = Math.min(totalFrames, Math.max(startFrame + 1, Math.ceil(clampedEnd * safeFps)));
  const segFrames = endFrameExclusive - startFrame;
  const segDurationSec = Math.round((segFrames / safeFps) * 1000) / 1000;
  return {
    startSec: Math.round((startFrame / safeFps) * 1000) / 1000,
    endSec: Math.round((endFrameExclusive / safeFps) * 1000) / 1000,
    durationSec: segDurationSec,
    startFrame,
    frameCount: segFrames,
    totalFrames,
    isPartial: startFrame > 0 || endFrameExclusive < totalFrames,
  };
};

/** Pick the exact fal.ai model endpoint for the chosen erase method and targeting input. */
export const resolveFalEraseModelId = ({ method = 'fal-void', hasMask = false, hasKeypoints = false } = {}) => {
  if (method === 'fal-bria') {
    if (hasMask) return FAL_BRIA_MASK_MODEL_ID;
    if (hasKeypoints) return FAL_BRIA_KEYPOINTS_MODEL_ID;
    return FAL_BRIA_PROMPT_MODEL_ID;
  }
  return FAL_VOID_MODEL_ID;
};

/** What VOID is told to paint in the object's place when the user describes no background. */
const VOID_DEFAULT_BACKGROUND = promptAddition(
  'default-background', 'Default background description', 'Clean natural background continuing the surrounding scene seamlessly',
);

/**
 * The text an erase sends as its prompt, with its record: the background VOID paints, or the object
 * Bria looks for. Null when Bria has a mask or points, because it then takes no text.
 */
export const eraseSentPrompt = ({
  method = 'fal-void', erasePrompt = null, maskPrompt = null, hasMask = false, hasKeypoints = false,
} = {}) => {
  if (method === 'fal-bria') {
    return hasMask || hasKeypoints ? null : sentPromptRecord({ sentPrompt: erasePrompt || maskPrompt });
  }
  return erasePrompt
    ? sentPromptRecord({ sentPrompt: erasePrompt })
    : sentPromptRecord({ sentPrompt: VOID_DEFAULT_BACKGROUND.text, added: [VOID_DEFAULT_BACKGROUND] });
};

/** Estimate fal.ai USD spend for an erase job. */
export const estimateFalEraseCostUsd = ({
  method = 'fal-void',
  segmentDurationSec = null,
  hasMask = false,
  enablePass2Refinement = true,
} = {}) => {
  if (method === 'fal-bria') {
    if (!(Number.isFinite(segmentDurationSec) && segmentDurationSec > 0)) return null;
    return Math.round(segmentDurationSec * FAL_BRIA_USD_PER_SEC * 1e4) / 1e4;
  }
  const total = FAL_VOID_BASE_USD
    + (enablePass2Refinement ? FAL_VOID_PASS2_USD : 0)
    + (hasMask ? 0 : FAL_VOID_SAM3_USD);
  return Math.round(total * 1e4) / 1e4;
};

/** Build a read-only erase plan with readiness, exact fal model id, cost estimate, and blockers. */
export const buildFalErasePlan = ({
  source = {},
  method = 'fal-void',
  startSec = null,
  endSec = null,
  hasMask = false,
  hasKeypoints = false,
  enablePass2Refinement = true,
  falReady = false,
} = {}) => {
  const segment = resolveEraseSegment({
    durationSec: source.durationSec,
    fps: source.fps,
    frameCount: source.frameCount,
    startSec,
    endSec,
  });
  const falModelId = resolveFalEraseModelId({ method, hasMask, hasKeypoints });
  const estimatedCostUsd = estimateFalEraseCostUsd({
    method,
    segmentDurationSec: segment.durationSec,
    hasMask,
    enablePass2Refinement,
  });
  const maxSegmentSec = method === 'fal-bria'
    ? FAL_BRIA_MAX_SEC
    : (source.fps ? Math.round((FAL_VOID_MAX_FRAMES / source.fps) * 100) / 100 : null);

  let blocker = null;
  if (!falReady) {
    blocker = {
      status: 400,
      code: 'FAL_NOT_CONFIGURED',
      message: 'Configure FAL_KEY in Settings → Credentials to use fal.ai video object removal.',
    };
  } else if (segment.frameCount == null || !(source.width > 0 && source.height > 0)) {
    blocker = {
      status: 422,
      code: 'ERASE_SOURCE_UNMEASURED',
      message: 'Could not measure this clip’s geometry or frame count.',
    };
  } else if (method === 'fal-bria' && segment.durationSec > FAL_BRIA_MAX_SEC) {
    blocker = {
      status: 400,
      code: 'ERASE_SEGMENT_TOO_LONG',
      message: `Bria Video Eraser supports up to ${FAL_BRIA_MAX_SEC}s per pass (selected ${segment.durationSec.toFixed(2)}s). Narrow the Start/End window or switch to VOID.`,
    };
  } else if (method === 'fal-void' && segment.frameCount > FAL_VOID_MAX_FRAMES) {
    blocker = {
      status: 400,
      code: 'ERASE_SEGMENT_TOO_LONG',
      message: `VOID Video Inpainting supports up to ${FAL_VOID_MAX_FRAMES} frames per pass (selected ${segment.frameCount}). Narrow the Start/End window.`,
    };
  }

  return {
    method,
    falModelId,
    historyModelId: `fal:${falModelId}`,
    source,
    segment,
    maxSegmentSec,
    estimatedCostUsd,
    // Shown under the empty description field before the user submits.
    emptyPrompt: method === 'fal-void' ? eraseSentPrompt({ method }) : null,
    ready: blocker === null,
    blocker,
  };
};
