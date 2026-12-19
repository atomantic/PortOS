/**
 * Video upscale — method contract, alignment math, and the provenance shape.
 *
 * The upscale methods share one request contract (#6502 / #6509):
 *
 *  - `lanczos` — the historical ffmpeg pass. Pixel-faithful, no model, no
 *    alignment constraint, and the DEFAULT for every existing caller.
 *  - `ltx` — the LTX-2.5 Pixel Spatial Upscaler adapter, which synthesizes
 *    detail on a GPU runtime. Gated on a cached adapter and a supported
 *    backend, and constrained by the model's frame/spatial grid.
 *  - `realesrgan` — the opt-in local Real-ESRGAN runtime (#19985), a 2x
 *    frame-by-frame enhancement with no grid constraint.
 *  - `fal-seedvr2` — the paid fal.ai SeedVR2 cloud upscale to a target size.
 *
 * This module holds only the pure parts (the enum, the grid, the padding math
 * and the provenance field list) so the numbers can be tested without touching
 * ffprobe, the HF cache, or the history file.
 */

export {
  UPSCALE_METHODS, DEFAULT_UPSCALE_METHOD,
  FAL_SEEDVR2_TARGET_RESOLUTIONS, DEFAULT_FAL_SEEDVR2_TARGET_RESOLUTION,
  REALESRGAN_MODEL_IDS, DEFAULT_REALESRGAN_MODEL,
} from '../../lib/video/videoGenRequestFields.js';

// Real-ESRGAN (#19985) runs the official ncnn-Vulkan build frame by frame on
// the local GPU lane. Each selectable weight names the network file the binary
// loads (`-n`), the scale that network actually produces (`-s`), and the model
// files it reads. `realesrgan-x4plus` is a fixed-4x network — asking the binary
// for `-s 2` returns corrupt frames — so it renders at 4x and the encode step
// resamples each frame to the 2x deliverable; the animation-video model has a
// native 2x variant.
export const REALESRGAN_RUNTIME_ID = 'realesrgan-ncnn-vulkan';
export const REALESRGAN_JOB_MODE = 'realesrgan';
export const REALESRGAN_MODELS = Object.freeze({
  'realesrgan-x4plus': Object.freeze({
    id: 'realesrgan-x4plus',
    label: 'Real-ESRGAN x4plus (general footage)',
    network: 'realesrgan-x4plus',
    nativeScale: 4,
    files: Object.freeze(['realesrgan-x4plus.param', 'realesrgan-x4plus.bin']),
  }),
  'realesr-animevideov3': Object.freeze({
    id: 'realesr-animevideov3',
    label: 'Real-ESRGAN animevideov3 (animation)',
    network: 'realesr-animevideov3',
    nativeScale: 2,
    files: Object.freeze(['realesr-animevideov3-x2.param', 'realesr-animevideov3-x2.bin']),
  }),
});

export const FAL_SEEDVR2_MODEL_ID = 'fal-ai/seedvr/upscale/video';
export const FAL_SEEDVR2_HISTORY_MODEL_ID = `fal:${FAL_SEEDVR2_MODEL_ID}`;
export const FAL_SEEDVR2_RUNTIME_ID = 'fal-seedvr2';
export const FAL_SEEDVR2_USD_PER_MP = 0.001;
const FAL_SEEDVR2_TARGET_SHORT_EDGE = Object.freeze({ '720p': 720, '1080p': 1080, '1440p': 1440, '2160p': 2160 });

/** Target dimensions SeedVR2 aims for in `upscale_mode: 'target'` (rounded to multiples of 16). */
export const planFalSeedvr2Target = ({ width, height, frameCount, targetResolution = '1080p' } = {}) => {
  const frames = Number.isFinite(frameCount) && frameCount > 0 ? Math.round(frameCount) : null;
  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) {
    return { width: null, height: null, frameCount: frames };
  }
  const targetShort = FAL_SEEDVR2_TARGET_SHORT_EDGE[targetResolution] ?? 1080;
  const scale = targetShort / Math.min(width, height);
  const round16 = (n) => Math.max(16, Math.round(n / 16) * 16);
  return { width: round16(width * scale), height: round16(height * scale), frameCount: frames };
};

/** SeedVR2 bills $0.001 per output megapixel (width * height * frameCount / 1e6). */
export const estimateFalSeedvr2CostUsd = ({ width, height, frameCount } = {}) => {
  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 && Number.isFinite(frameCount) && frameCount > 0)) {
    return null;
  }
  return Math.round(((width * height * frameCount) / 1_000_000) * FAL_SEEDVR2_USD_PER_MP * 1e4) / 1e4;
};

// Both methods double each axis. Declared once because the plan endpoint, the
// Lanczos entry builder and the client disclosure all quote it.
export const UPSCALE_SCALE = 2;

// The registry key of the adapter the generative method fuses (#6508).
export const LTX_UPSCALE_WEIGHT_KEY = 'pixel-upscale';

// The BYOV runtime carrying the generative method per host class: MLX on macOS
// (#6512), the distilled CUDA runner elsewhere with a CUDA card (#6513). A host
// with neither has no generative backend, which the plan reports up front.
export const LTX_UPSCALE_RUNTIME_BY_PLATFORM = Object.freeze({
  darwin: 'ltx25',
  win32: 'ltx25_cuda',
  linux: 'ltx25_cuda',
});

export const ltxUpscaleRuntimeId = (platform = process.platform) => (
  LTX_UPSCALE_RUNTIME_BY_PLATFORM[platform] || null
);

// The base checkpoint each generative backend renders against. #6511 keeps the
// model out of the REQUEST: the adapter was trained against one LTX-2.5
// checkpoint. The runtime names its own pin and dispatch resolves it cache-only
// like every other pinned LTX entry (generateVideo.js).
export const LTX_UPSCALE_BASE_MODEL_BY_RUNTIME = Object.freeze({
  ltx25: 'ltx25_mlx_q8',
  ltx25_cuda: 'ltx25_cuda_distilled',
});

export const ltxUpscaleBaseModelId = (runtime) => (
  LTX_UPSCALE_BASE_MODEL_BY_RUNTIME[runtime] || null
);

// The LTX-2.5 grid, mirrored from `scripts/ml/_upscale_contract.py`: output
// dimensions divisible by 64 and `frames % 8 == 1` with a floor of 9.
// The upscaler is a single-stage IC-LoRA pass at the OUTPUT size with the source
// as a reference at half of it. The video VAE compresses spatially by 32, so the
// output must divide by 2 × 32 for the reference to land on-grid unresampled;
// temporal compression is 8 and the IC encoder needs a (1 + 8k)-frame input.
export const LTX_GRID = Object.freeze({
  spatialMultiple: 64,
  frameModulus: 8,
  frameRemainder: 1,
  minFrames: 9,
});

const roundUpTo = (value, multiple) => Math.ceil(value / multiple) * multiple;

// The smallest frame count >= `frames` that satisfies the grid. `frames % 8 == 1`
// has a solution every 8 frames, so this never overshoots by more than 7.
export const alignFrameCount = (frames, grid = LTX_GRID) => {
  const floor = Math.max(grid.minFrames, Math.ceil(frames));
  const remainder = ((floor % grid.frameModulus) + grid.frameModulus) % grid.frameModulus;
  const delta = (grid.frameRemainder - remainder + grid.frameModulus) % grid.frameModulus;
  return floor + delta;
};

/**
 * What the generative method must do to a source before it fits the model grid,
 * stated as an explicit plan rather than applied silently.
 *
 * #6502 forbids hidden cropping and duration loss, so this ALWAYS pads (right/
 * bottom pixels, tail frames; the caller crops the padding off the output) and
 * never trims. `trimFrames` is 0 on every path today.
 *
 * Padding is computed on the SOURCE axis (so the disclosure can say "848 →
 * 864"); the target is the padded source scaled by `UPSCALE_SCALE`. With scale 2
 * and grid multiple 64, a source axis conforms exactly when divisible by 32.
 */
export const planLtxAlignment = ({ width, height, frameCount } = {}, grid = LTX_GRID) => {
  const sourceMultiple = grid.spatialMultiple / UPSCALE_SCALE;
  const knownWidth = Number.isFinite(width) && width > 0 ? Math.round(width) : null;
  const knownHeight = Number.isFinite(height) && height > 0 ? Math.round(height) : null;
  const knownFrames = Number.isFinite(frameCount) && frameCount > 0 ? Math.round(frameCount) : null;

  const paddedWidth = knownWidth === null ? null : roundUpTo(knownWidth, sourceMultiple);
  const paddedHeight = knownHeight === null ? null : roundUpTo(knownHeight, sourceMultiple);
  const paddedFrames = knownFrames === null ? null : alignFrameCount(knownFrames, grid);

  const padWidth = knownWidth === null ? null : paddedWidth - knownWidth;
  const padHeight = knownHeight === null ? null : paddedHeight - knownHeight;
  const padFrames = knownFrames === null ? null : paddedFrames - knownFrames;

  // An unmeasured axis is `null`, never a silent 0: a failed probe must not read as "no padding needed".
  const measured = [padWidth, padHeight, padFrames];
  const conforming = measured.every((n) => n !== null) ? measured.every((n) => n === 0) : null;

  return {
    ...grid,
    sourceMultiple,
    padWidth,
    padHeight,
    padFrames,
    trimFrames: 0,
    paddedSource: { width: paddedWidth, height: paddedHeight, frameCount: paddedFrames },
    conforming,
  };
};

// Lanczos and Real-ESRGAN scale the source verbatim (2x); the generative method scales the PADDED source;
// fal-seedvr2 scales to the requested target resolution preserving aspect ratio.
export const planTargetDimensions = ({ method, width, height, frameCount, alignment, targetResolution }) => {
  if (method === 'fal-seedvr2') return planFalSeedvr2Target({ width, height, frameCount, targetResolution });
  const scaleAxis = (n) => (Number.isFinite(n) && n > 0 ? Math.round(n) * UPSCALE_SCALE : null);
  if (method !== 'ltx') {
    return {
      width: scaleAxis(width),
      height: scaleAxis(height),
      frameCount: Number.isFinite(frameCount) && frameCount > 0 ? Math.round(frameCount) : null,
    };
  }
  return {
    width: scaleAxis(alignment?.paddedSource?.width),
    height: scaleAxis(alignment?.paddedSource?.height),
    frameCount: alignment?.paddedSource?.frameCount ?? null,
  };
};

/**
 * Provenance an upscaled history entry records (#6509 item 4).
 *
 * A video-history row is a plain JSON object with no sanitizer, so these are a
 * documented contract. Every upscale method writes the full list; the
 * generative dispatch (#6511) fills the model-specific ones Lanczos leaves null:
 *
 *  - `upscaledFrom`   — source history id. Also the ALREADY_UPSCALED guard.
 *  - `upscaleMethod`  — `'lanczos' | 'ltx' | 'fal-seedvr2' | 'realesrgan'`.
 *  - `width`/`height` — the ACTUAL output dimensions, measured from the file
 *                       (a padded generative render is not 2x the source).
 *  - `fps`, `numFrames`, `duration` — output frame rate, frame count, seconds.
 *  - `seed`           — the generative render's seed. Lanczos writes none; tell
 *                       the methods apart by `upscaleMethod`, not this key, since
 *                       an upscaled row also inherits the SOURCE render's fields.
 *  - `upscaleRuntime` — runtime id that rendered it (`ltx25` / `ltx25_cuda`,
 *                       `realesrgan-ncnn-vulkan`, `fal-seedvr2`), or `'ffmpeg'`
 *                       for Lanczos. Real-ESRGAN rows add `upscaleModel`.
 *  - `renderStartedAt`/`renderMs` — measured wall-clock render time (#5878).
 */
export const UPSCALE_PROVENANCE_FIELDS = Object.freeze([
  'upscaledFrom',
  'upscaleMethod',
  'width',
  'height',
  'fps',
  'numFrames',
  'duration',
  'seed',
  'upscaleRuntime',
  'renderStartedAt',
  'renderMs',
]);

// The subset of the contract the Lanczos pass writes ITSELF rather than inheriting
// from the source row; a test asserts it so dropping one fails loudly.
export const LANCZOS_PROVENANCE_FIELDS = Object.freeze([
  'upscaledFrom',
  'upscaleMethod',
  'upscaleRuntime',
  'width',
  'height',
  'renderStartedAt',
  'renderMs',
]);

// The runtime id Lanczos records (an ffmpeg pass, not a BYOV runtime), keeping
// `upscaleRuntime` non-null on every upscaled row.
export const LANCZOS_RUNTIME_ID = 'ffmpeg';

// The media-job kind the generative pass is dispatched as (#6511). Its OWN kind,
// not a `video` mode, so the local-only rule is structural: the federation kind
// maps (`REMOTE_MEDIA_MODULES`, `ROUTABLE_MEDIA_KINDS`, `KNOWN_MEDIA_KINDS`) are
// closed lists that do not contain it.
export const LTX_UPSCALE_JOB_KIND = 'video-upscale';

/**
 * Why this source cannot be aligned to the model grid, or `null` when it can.
 * Refused BEFORE the job is queued (#6502 forbids silent cropping and duration
 * loss): the plan must have every axis measurable and pad rather than trim.
 */
export const ltxAlignmentBlocker = (alignment) => {
  if (!alignment) return 'The source could not be measured, so the model grid alignment is unknown.';
  const unmeasured = ['padWidth', 'padHeight', 'padFrames'].filter((key) => alignment[key] === null);
  if (unmeasured.length > 0) {
    const axes = unmeasured.map((key) => key.replace('pad', '').toLowerCase()).join(', ');
    return `The source ${axes} could not be measured, so it cannot be aligned to the model grid without guessing.`;
  }
  if (alignment.trimFrames > 0) {
    return `Aligning this source to the model grid would trim ${alignment.trimFrames} frame(s) off the end, losing duration.`;
  }
  return null;
};

// `false` means the render can read the ORIGINAL clip as its IC reference: no
// padded temp copy, nothing to crop back off.
export const ltxAlignmentIsNoop = (alignment) => (
  ltxAlignmentBlocker(alignment) === null
  && alignment.padWidth === 0 && alignment.padHeight === 0 && alignment.padFrames === 0
);
