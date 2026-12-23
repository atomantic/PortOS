/**
 * Static contract for concept-image depth maps (World Builder concept stage, #25619).
 *
 * Two sources produce a depth map for a concept image:
 *  - `image-model`: the project's image renderer (Nano Banana, Codex GPT image,
 *    ...) draws the depth map, in the same job as a new concept view or as an
 *    edit of an existing image (the primary path). Its output is only trusted
 *    after `assessDepthMap` agrees it lines up with the image.
 *  - `local`: Depth Anything V2 Small, run on this machine in a dedicated offline
 *    venv. It is the fallback when the image model's map fails the check, and the
 *    only source when a project picks it. No paid cloud depth endpoint exists.
 *
 * Every depth map PortOS writes is a 16-bit grayscale PNG at the source image's
 * exact size, with NEAR = WHITE (relative inverse depth, min-max normalized).
 * Pure: no I/O.
 */

export const DEPTH_MAP_SOURCES = Object.freeze(['image-model', 'local']);
export const DEFAULT_DEPTH_MAP_SOURCE = 'image-model';

export const normalizeDepthMapSource = (value) => (DEPTH_MAP_SOURCES.includes(value) ? value : DEFAULT_DEPTH_MAP_SOURCE);

// Apache-2.0, ungated. The Base/Large/Giant checkpoints are CC-BY-NC-4.0, so
// they are never offered: PortOS output must stay usable commercially.
export const DEPTH_MAP_MODEL = Object.freeze({
  id: 'depth-anything-v2-small',
  name: 'Depth Anything V2 Small',
  repository: 'depth-anything/Depth-Anything-V2-Small-hf',
  revision: '5426e4f0f36572d16453bbda7a8389317b1bef99',
  runtime: 'python-transformers',
  params: '25M',
  gated: false,
  license: 'apache-2.0',
  sourceUrl: 'https://huggingface.co/depth-anything/Depth-Anything-V2-Small-hf',
  // The checkpoint's own preprocessor_config.json: aspect-preserving bicubic
  // resize toward 518, each side a multiple of the ViT's 14 px patch, then
  // ImageNet normalization. The runner reimplements it so the runtime does
  // not need Pillow.
  inputSize: 518,
  patchSize: 14,
  imageMean: Object.freeze([0.485, 0.456, 0.406]),
  imageStd: Object.freeze([0.229, 0.224, 0.225]),
});

// Only these files are downloaded. The preprocessor config is not loaded: its
// values are pinned above.
export const DEPTH_MAP_REQUIRED_FILES = Object.freeze(['config.json', 'model.safetensors']);

export const DEPTH_MAP_PYTHON_IMPORTS = Object.freeze(['torch', 'transformers', 'safetensors', 'huggingface_hub', 'numpy']);

// The `guard-runtime` lock's direct pins, installed into a SEPARATE venv so a
// depth repair can never change the Prompt Guard or jev environments. A bump
// here must move with `MODEL_ABUSE_GUARD_PYTHON_PACKAGES` (a test enforces it).
export const DEPTH_MAP_PYTHON_PACKAGES = Object.freeze([
  'torch==2.14.1',
  'transformers==5.22.2',
  'safetensors==0.8.0',
  'huggingface_hub==2.4.0',
]);

export const DEPTH_MAP_STAGES = Object.freeze([
  { id: 'python', label: 'Host Python', description: 'Python 3.11 or newer, with a supported PyTorch wheel for this machine.' },
  { id: 'venv', label: 'Dedicated depth runtime', description: 'A private virtualenv that shares no packages with other PortOS runtimes.' },
  { id: 'packages', label: 'Depth packages', description: 'Pinned torch, transformers, safetensors, and huggingface_hub imports.' },
  { id: 'model', label: 'Pinned model snapshot', description: 'Depth Anything V2 Small config and weights (about 100 MB).' },
]);

export function depthMapStageReadiness({ pythonAvailable = false, venvReady = false, runtimeReady = false, modelCached = false } = {}) {
  const readyById = { python: pythonAvailable === true, venv: venvReady === true, packages: runtimeReady === true, model: modelCached === true };
  return {
    stages: DEPTH_MAP_STAGES.map((stage) => ({ ...stage, ready: readyById[stage.id] })),
    ready: readyById.packages && readyById.model,
  };
}

/**
 * The model's input size for a `width` x `height` image, as the checkpoint's
 * DPTImageProcessor computes it: of the two scales that would fit each side to
 * `inputSize`, keep the one closer to 1 for both sides (aspect preserved), then
 * round each side to the nearest patch multiple.
 */
export function depthModelInputSize(width, height, { inputSize = DEPTH_MAP_MODEL.inputSize, patchSize = DEPTH_MAP_MODEL.patchSize } = {}) {
  if (!(width > 0 && height > 0)) throw new RangeError('Image size must be positive.');
  const scaleW = inputSize / width;
  const scaleH = inputSize / height;
  const scale = Math.abs(1 - scaleW) < Math.abs(1 - scaleH) ? scaleW : scaleH;
  const fit = (side) => Math.max(patchSize, Math.round((side * scale) / patchSize) * patchSize);
  return { width: fit(width), height: fit(height) };
}

// ── Format check for a depth map the image model returned ────────────────────
// A cheap plausibility check: right aspect ratio, grayscale, real range, not
// blown out, not a copy of the image's surface detail. It does not prove the
// map registers with the subject's outline, so a pass means "usable as a
// candidate", and the modeling stage or a person still chooses among candidates.

export const DEPTH_MAP_CHECK = Object.freeze({
  // Image models round output sizes, so an exact match is not required; the
  // aspect ratio has to agree, and the map is resampled to the image's size.
  maxAspectDrift: 0.02,
  // A depth map is grayscale. Measured per pixel (max - min channel above a
  // tolerance), since differently colored regions cancel out in channel means.
  maxColorFraction: 0.05,
  // A flat or near-flat map carries no geometry.
  minStdev: 12,
  minRange: 64,
  // Near surfaces are light, so a map mostly blown out to white is clipped. A
  // black (far) background may legitimately fill most of a cutout subject's frame.
  maxClippedFraction: 0.6,
  // Fine detail a depth map may share with its image, as the absolute value of a
  // correlation: an inverted grayscale copy is no more depth than an upright one.
  maxDetailCorrelation: 0.8,
  // Both are compared at this size on the long side.
  detailSamplePx: 128,
  // Detail is each pixel minus the mean of the square this far around it.
  detailBlurRadius: 2,
  // The map's strongest edges are left out. Depth and image share outlines, and
  // for a flat-shaded image the outlines alone correlate almost perfectly.
  detailOutlineFraction: 0.1,
  // Below this spread (0-255 scale), or with fewer pixels than this left, there
  // is no surface detail to compare.
  minDetailStdev: 1,
  minDetailFraction: 0.05,
});

function highPass(luma, width, height, radius) {
  const blur = (source, lineStep, lines, pixelStep, length) => {
    const out = new Float64Array(source.length);
    for (let line = 0; line < lines; line++) {
      for (let i = 0; i < length; i++) {
        let sum = 0;
        for (let k = -radius; k <= radius; k++) sum += source[line * lineStep + Math.min(length - 1, Math.max(0, i + k)) * pixelStep];
        out[line * lineStep + i * pixelStep] = sum / (2 * radius + 1);
      }
    }
    return out;
  };
  const blurred = blur(blur(luma, width, height, 1, width), 1, width, width, height);
  return Float64Array.from(luma, (value, i) => value - blurred[i]);
}

/** 1 for each pixel away from the map's strongest edges, else 0. */
function awayFromOutlines(luma, width, height, { detailOutlineFraction, detailBlurRadius }) {
  const at = (x, y) => luma[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))];
  const gradient = Float64Array.from(luma, (_, i) => {
    const x = i % width;
    const y = (i - x) / width;
    return Math.hypot(at(x + 1, y) - at(x - 1, y), at(x, y + 1) - at(x, y - 1));
  });
  const threshold = gradient.slice().sort()[Math.floor((1 - detailOutlineFraction) * (gradient.length - 1))];
  const keep = new Uint8Array(luma.length).fill(1);
  // An edge spreads as far as the blur reaches, so that much around it goes too.
  for (let i = 0; i < gradient.length; i++) {
    if (!(gradient[i] > threshold)) continue;
    const x = i % width;
    const y = (i - x) / width;
    for (let row = Math.max(0, y - detailBlurRadius); row <= Math.min(height - 1, y + detailBlurRadius); row++) {
      keep.fill(0, row * width + Math.max(0, x - detailBlurRadius), row * width + Math.min(width - 1, x + detailBlurRadius) + 1);
    }
  }
  return keep;
}

/**
 * How closely the fine detail of a map follows that of its image, 0 to 1, from
 * two 8-bit luma planes of the same `width` x `height`. A grayscale copy keeps
 * the image's texture and scores near 1; depth is smooth inside surfaces.
 * Null when either has no detail away from the outlines, where a correlation
 * is undefined.
 */
export function detailCorrelation({ width, height, image, map }, limits = DEPTH_MAP_CHECK) {
  const imageDetail = highPass(image, width, height, limits.detailBlurRadius);
  const mapDetail = highPass(map, width, height, limits.detailBlurRadius);
  const keep = awayFromOutlines(map, width, height, limits);
  let count = 0;
  let sumA = 0;
  let sumB = 0;
  let sumAA = 0;
  let sumBB = 0;
  let sumAB = 0;
  for (let i = 0; i < keep.length; i++) {
    if (!keep[i]) continue;
    const a = imageDetail[i];
    const b = mapDetail[i];
    count += 1;
    sumA += a; sumB += b; sumAA += a * a; sumBB += b * b; sumAB += a * b;
  }
  if (!count || count < keep.length * limits.minDetailFraction) return null;
  const varianceA = sumAA / count - (sumA / count) ** 2;
  const varianceB = sumBB / count - (sumB / count) ** 2;
  const floor = limits.minDetailStdev ** 2;
  if (!(varianceA >= floor && varianceB >= floor)) return null;
  return Math.abs(sumAB / count - (sumA / count) * (sumB / count)) / Math.sqrt(varianceA * varianceB);
}

/** A sentence when a derived map's aspect ratio does not match its image, else null. */
export function aspectMismatchReason(label, { imageWidth, imageHeight, stats }, limits = DEPTH_MAP_CHECK) {
  const imageAspect = imageWidth / imageHeight;
  if (Math.abs(stats.width / stats.height - imageAspect) / imageAspect <= limits.maxAspectDrift) return null;
  return `The ${label} is ${stats.width}x${stats.height} but the image is ${imageWidth}x${imageHeight}, so they do not line up.`;
}

/**
 * Judge a candidate depth map from measured facts. `stats` is
 * `{ width, height, colorFraction, stdev, min, max, clippedFraction }` on the
 * 0-255 scale (luma for stdev/min/max; `clippedFraction` counts near-white pixels).
 * `luma` is `detailCorrelation`'s input; without it (the image's pixels could not
 * be read) the content is not compared. Returns `{ ok, reasons }`; each reason
 * is one sentence a person can act on.
 */
export function assessDepthMap({ imageWidth, imageHeight, stats, luma }, limits = DEPTH_MAP_CHECK) {
  if (!stats || !(stats.width > 0 && stats.height > 0)) return { ok: false, reasons: ['The depth map could not be read as an image.'] };
  const reasons = [aspectMismatchReason('depth map', { imageWidth, imageHeight, stats }, limits)].filter(Boolean);
  if (!(stats.colorFraction <= limits.maxColorFraction)) {
    reasons.push('The depth map is in color, so it is probably another render of the image rather than depth.');
  } else if (luma && detailCorrelation(luma, limits) > limits.maxDetailCorrelation) {
    reasons.push('The depth map copies the image\'s surface detail, so it is probably a grayscale copy of the image rather than depth.');
  }
  if (!(stats.stdev >= limits.minStdev) || !(stats.max - stats.min >= limits.minRange)) {
    reasons.push('The depth map is nearly flat, so it carries no usable shape.');
  }
  if (stats.clippedFraction > limits.maxClippedFraction) {
    reasons.push('Most of the depth map is pure white, so its near depth is clipped.');
  }
  return { ok: reasons.length === 0, reasons };
}
