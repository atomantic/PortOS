/**
 * Fit a planned render to its local video model: a frame count and rate it renders, and no control it refuses.
 *
 * Unattended callers plan a length in seconds, or a frame count of their own. A model with a fixed list of frame
 * counts, or a frame grid, refuses any other one.
 */

import { fpsForModel, framesCoveringShot, nearestOption } from './videoFrameOptions.js';

/** The frame count nearest to `frames` that the model renders: one it lists, or one on its frame grid. */
function nearestFrameCount(model, frames) {
  if (model?.frameOptions?.length) return nearestOption(frames, model.frameOptions);
  const stride = Number(model?.frameStride);
  return stride > 0 ? Math.max(1, Math.round((frames - 1) / stride)) * stride + 1 : frames;
}

const hasFrameGrid = (model) => model?.frameOptions?.length > 0 || Number(model?.frameStride) > 0;

/**
 * With `coverSeconds` the clip is not shorter than that, for a shot that is cut to its length afterward. Without it
 * the clip is the nearest length. A request that names no `numFrames` keeps the model's own default length.
 */
export function fitVideoParamsToModel(params, model, { coverSeconds = null } = {}) {
  const fitted = { ...params };
  if (params.numFrames) {
    fitted.fps = fpsForModel(model, params.fps);
    fitted.numFrames = coverSeconds && hasFrameGrid(model)
      ? framesCoveringShot(model, fitted.fps, coverSeconds).frames
      : nearestFrameCount(model, Math.max(1, Math.round((params.numFrames / params.fps) * fitted.fps)));
  }
  if (model?.samplerLocked) {
    delete fitted.steps;
    delete fitted.guidanceScale;
  }
  if (model?.supportsNegativePrompt === false) delete fitted.negativePrompt;
  if (model?.supportsDisableAudio === false) delete fitted.disableAudio;
  if (model?.supportsTiling === false) delete fitted.tiling;
  return fitted;
}
