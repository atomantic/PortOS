/**
 * The clip a video provider renders for a planned shot: the shortest length it makes that covers the shot, or its longest.
 *
 * FableLoom's batch, its single-scene renders and the lengths it shows before a start all read this,
 * so the clip named on screen is the clip that is queued and paid for. Pure, so the browser loads it too.
 */

import { VIDEO_GEN_MODE } from '../generationModes.js';
import { hostedClipLengths } from '../hostedVideoClipOptions.js';
import { coveringLength } from '../hostedVideoClipRules.js';
import { fpsForModel, framesCoveringShot } from './videoFrameOptions.js';

/** What a sketch or a Mind draft asks of a local model. */
export const DRAFT_CLIP_SECONDS = 4;

/** The frame rate a local model renders at when the request names none: the first it lists. */
export const localClipFps = (model) => fpsForModel(model) ?? 24;

/**
 * `{ seconds }` for a hosted provider, plus `numFrames` and `fps` for a local `model`. Null when the
 * shot has no length or the provider's model takes none. `seconds` below `shotSeconds` means the
 * provider cannot cover the shot.
 */
export function shotClipLength(backend, shotSeconds, { modelId = null, model = null, fps = localClipFps(model) } = {}) {
  if (!(shotSeconds > 0)) return null;
  if (backend === VIDEO_GEN_MODE.LOCAL) {
    const fit = model && framesCoveringShot(model, fps, shotSeconds);
    return fit ? { seconds: fit.frames / fps, numFrames: fit.frames, fps } : null;
  }
  const seconds = coveringLength(hostedClipLengths({ mode: backend, modelId }), shotSeconds);
  return seconds ? { seconds } : null;
}
