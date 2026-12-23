/**
 * The clip a video provider renders for a planned shot: the shortest length it makes that covers the shot, or its longest.
 *
 * FableLoom's batch, its single-scene renders and the lengths it shows before a start all read this,
 * so the clip named on screen is the clip that is queued and paid for. Pure, so the browser loads it too.
 */

import { VIDEO_GEN_MODE } from '../generationModes.js';
import { GEMINI_OMNI_WEB_MODEL } from '../geminiWebVideo.js';
import { planGrokClipDurations } from '../grokVideoClip.js';
import { videoShotClipOptions } from '../hostedVideoClipOptions.js';
import { REACTOR_MAX_CLIP_SECONDS, REACTOR_MIN_CLIP_SECONDS } from '../reactorVideoClip.js';
import { framesCoveringShot } from './videoFrameOptions.js';

/** The frame rate a local model renders at when the request names none. */
export const localClipFps = (model) => model?.fpsOptions?.[0] || 24;

/**
 * `{ seconds }` for a hosted provider, plus `numFrames` and `fps` for a local `model`. Null when the
 * shot has no length or the provider's model takes none. `seconds` below `shotSeconds` means the
 * provider cannot cover the shot.
 */
export function shotClipLength(backend, shotSeconds, { modelId = null, model = null, fps = localClipFps(model) } = {}) {
  if (!(shotSeconds > 0)) return null;
  switch (backend) {
    case VIDEO_GEN_MODE.LOCAL: {
      const fit = model && framesCoveringShot(model, fps, shotSeconds);
      return fit ? { seconds: fit.frames / fps, numFrames: fit.frames, fps } : null;
    }
    case VIDEO_GEN_MODE.GROK:
      return { seconds: planGrokClipDurations(shotSeconds).reduce((sum, clip) => sum + clip, 0) };
    case VIDEO_GEN_MODE.GEMINI:
      return { seconds: GEMINI_OMNI_WEB_MODEL.clipSeconds };
    case VIDEO_GEN_MODE.REACTOR:
      return { seconds: Math.min(REACTOR_MAX_CLIP_SECONDS, Math.max(REACTOR_MIN_CLIP_SECONDS, shotSeconds)) };
    default: {
      const seconds = videoShotClipOptions({ mode: backend, modelId })?.coerceSeconds(shotSeconds);
      return seconds ? { seconds } : null;
    }
  }
}
