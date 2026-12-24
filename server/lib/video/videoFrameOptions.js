// Pure frame-count and frame-rate options for local video models, shared by the Video Gen form and the
// server's Film clips batch so both size a clip to cover a shot the same way.

// Values follow LTX-2's 8k+1 latent boundary so the model doesn't silently
// snap. 241 = 10s @ 24fps is the comfortable single-pass ceiling on 48 GB
// at standard widths; the higher options push past that and may swap or OOM at
// 1280×704. 481 used to be the final picker entry even though neither the LTX
// runtime nor PortOS' 1024-frame request boundary stopped there. Keep useful
// 25/30/35/40-second choices plus the highest legal 8k+1 value under that API
// boundary so a proven long render is reproducible from the UI. For reliable
// clips longer than ~10s, Extend is still the lower-memory path.
export const FRAME_OPTIONS = [
  25, 49, 73, 97, 121, 145, 169, 193, 217, 241, 265, 313, 361, 481,
  601, 721, 841, 961, 1017,
];
export const FPS_OPTIONS = [16, 24, 30];
export const WAN_FRAME_OPTIONS = [...new Set([
  ...FRAME_OPTIONS,
  41, 61, 81, 101, 161, 201, 321,
])].sort((a, b) => a - b);

export const isValidFrameCountForModel = (value, model) => {
  const frames = Number(value);
  if (Array.isArray(model?.frameOptions) && model.frameOptions.length > 0) {
    return Number.isInteger(frames) && model.frameOptions.includes(frames);
  }
  const stride = Number(model?.frameStride);
  return Number.isInteger(frames) && frames > 0
    && Number.isFinite(stride) && stride > 0
    && (frames - 1) % stride === 0;
};
export const frameOptionsForModel = (model, currentValue = null, minFrames = null) => {
  const options = Array.isArray(model?.frameOptions) && model.frameOptions.length > 0
    ? model.frameOptions
    : Number(model?.frameStride) === 4 ? WAN_FRAME_OPTIONS : FRAME_OPTIONS;
  const frames = Number(currentValue);
  const choices = isValidFrameCountForModel(frames, model) && !options.includes(frames)
    ? [...options, frames].sort((a, b) => a - b)
    : options;
  return minFrames == null ? choices : choices.filter((count) => count >= minFrames);
};
/**
 * The shortest frame-count option the model offers that covers `shotSec` at `fps`, or the longest
 * option (`covers: false`) when none reaches it. `null` for an unusable shot length or no options.
 */
export const framesCoveringShot = (model, fps, shotSec) => {
  const seconds = Number(shotSec);
  const rate = Number(fps);
  if (!(seconds > 0) || !(rate > 0)) return null;
  const options = frameOptionsForModel(model);
  if (!options.length) return null;
  const sorted = [...options].sort((a, b) => a - b);
  const fit = sorted.find((frames) => frames / rate >= seconds - 1e-6);
  return fit != null ? { frames: fit, covers: true } : { frames: sorted.at(-1), covers: false };
};
export const fpsOptionsForModel = (model) => Array.isArray(model?.fpsOptions) && model.fpsOptions.length > 0
  ? model.fpsOptions
  : FPS_OPTIONS;
/** The frame rate a model renders at when `wanted` is asked: that one, or the first it lists. */
export const fpsForModel = (model, wanted) => (model?.fpsOptions?.length && !model.fpsOptions.includes(wanted) ? model.fpsOptions[0] : wanted);
export const nearestOption = (value, options) => options.reduce(
  (best, option) => Math.abs(option - Number(value)) < Math.abs(best - Number(value)) ? option : best,
  options[0],
);
