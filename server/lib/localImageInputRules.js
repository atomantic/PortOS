/**
 * Which inputs each local image model takes (`localImageInputLimits`) and why a request is refused (`localImageInputProblem`).
 *
 * The one copy of these facts for the server and the Image Gen form. Keep it dependency-free,
 * like `imageGenCapabilities.js`: the browser bundle cannot load `lib/errorHandler.js` (and
 * through it Node's `events`), so the server's `ServerError` throwers wrap it elsewhere.
 */

import { isFlux2 } from './runners.js';
import { IMAGE_RUNTIME } from './image/imageRuntimeRemedies.js';

export const DEFAULT_LOCAL_IMAGE_DIMENSION = 1024;

export const MINIMAX_H3_IMAGE_MAX_REFERENCES = 16;
export const MINIMAX_H3_IMAGE_STEPS = 6;
// The adapter renders on a 32px-aligned same-aspect canvas (enlarged below
// 2048x2048) and resizes back, so any size inside the image route's own pixel
// cap works; only the release's 1:3 to 3:1 aspect range is a real limit.
export const MINIMAX_H3_IMAGE_MAX_ASPECT = 3;

const FLUX2_MAX_REFERENCES = 4;
const FLUX3_MAX_REFERENCES = 10;
// Init image and references together.
const QWEN_IMAGE_21_MAX_INPUTS = 10;
const MOSS_MAX_STEPS = 100;
const MOSS_MAX_GUIDANCE = 10;
const ALIGNED_BOUNDS = Object.freeze({ min: 256, max: 1024, step: 16 });

const isQwenImage21 = (model) => model?.pipelineClass === 'QwenImage21Pipeline';
const isQuantizedFlux2 = (model) => isFlux2(model) && (model.quantization || 'sdnq') !== 'none';

// The client shares these rules without loading the server's runtime adapters.
const isolatedInputRules = new Map([
  [IMAGE_RUNTIME.FLUX3, {
    problem: flux3Problem,
    limits: { maxReferences: FLUX3_MAX_REFERENCES, fixedReferenceStrength: true, resolutionBounds: ALIGNED_BOUNDS, quantize: false },
    supportsNegativePrompt: false,
  }],
  [IMAGE_RUNTIME.MINIMAX_H3_IMAGE, {
    problem: minimaxH3ImageProblem,
    limits: { maxReferences: MINIMAX_H3_IMAGE_MAX_REFERENCES, fixedReferenceStrength: true, maxAspect: MINIMAX_H3_IMAGE_MAX_ASPECT, lockedSteps: MINIMAX_H3_IMAGE_STEPS },
    supportsNegativePrompt: false,
  }],
  [IMAGE_RUNTIME.MOSS_SWIFT, {
    problem: mossProblem,
    limits: { maxReferences: 0, resolutionBounds: ALIGNED_BOUNDS, maxSteps: MOSS_MAX_STEPS, maxGuidance: MOSS_MAX_GUIDANCE, quantize: false },
    supportsNegativePrompt: true,
  }],
]);

// A catalog cap may lower the runner's limit. Without a runner limit, the
// catalog cap replaces the family default.
const maxReferencesFor = (model, ruleCap) => {
  const declared = model?.maxReferenceImages;
  if (Number.isInteger(declared)) return Math.max(0, Math.min(declared, ruleCap ?? declared));
  if (ruleCap != null) return ruleCap;
  if (isQwenImage21(model)) return QWEN_IMAGE_21_MAX_INPUTS;
  return isFlux2(model) ? FLUX2_MAX_REFERENCES : 0;
};

/**
 * What a local model takes. A catalog `maxReferenceImages` or `supports*: false`
 * flag applies on top of the runner's own limits; with no model, nothing is
 * restricted and no reference slot is offered.
 */
export function localImageInputLimits(model) {
  const rules = isolatedInputRules.get(model?.runner);
  const initImage = !rules && model?.supportsImg2Img !== false;
  const loras = !rules && model?.supportsLoras !== false;
  return {
    initImage,
    sharedInputCap: isQwenImage21(model) ? QWEN_IMAGE_21_MAX_INPUTS : null,
    referencesWithInitImage: initImage && !isFlux2(model),
    referencesWithLoras: loras && !isQuantizedFlux2(model),
    loras,
    negativePrompt: rules?.supportsNegativePrompt !== false && model?.supportsNegativePrompt !== false,
    fixedReferenceStrength: false,
    resolutionBounds: null,
    maxAspect: null,
    lockedSteps: null,
    maxSteps: null,
    maxGuidance: null,
    // False where the weights fix the quantization, so no setting is offered or sent.
    quantize: true,
    ...rules?.limits,
    maxReferences: maxReferencesFor(model, rules?.limits.maxReferences),
  };
}

/**
 * The reference slots a form offers: an init image uses one only under a shared
 * input cap. A model that refuses an init image beside references (FLUX.2) keeps
 * its slots, so the user sees what to remove while the render is blocked.
 */
export function localImageReferenceSlots(limits, { hasInitImage = false, maxSlots }) {
  const shared = (limits.sharedInputCap ?? Infinity) - (hasInitImage ? 1 : 0);
  return Math.max(0, Math.min(maxSlots, limits.maxReferences, shared));
}

/** The size scaled into the model's resolution bounds with its aspect kept; unchanged for a model without bounds. */
export function fitLocalImageSize(model, { width, height }) {
  const bounds = localImageInputLimits(model).resolutionBounds;
  if (!bounds) return { width, height };
  const scale = Math.min(1, bounds.max / Math.max(width, height));
  const edge = (value) => Math.max(bounds.min, Math.round((value * scale) / bounds.step) * bounds.step);
  return { width: edge(width), height: edge(height) };
}

const refusal = (code) => (message) => ({ code, message });
const isAlignedSize = (edges) => edges.every(n => Number.isInteger(n)
  && n >= ALIGNED_BOUNDS.min && n <= ALIGNED_BOUNDS.max && n % ALIGNED_BOUNDS.step === 0);
const ALIGNED_SIZE_RULE = `multiples of ${ALIGNED_BOUNDS.step} between ${ALIGNED_BOUNDS.min} and ${ALIGNED_BOUNDS.max}`;
const overridesStrength = (strengths) => strengths.some(value => Number(value) !== 1);

function flux3Problem({ negativePrompt, width, height, hasInitImage = false, referenceCount = 0, loraCount = 0, referenceImageStrengths = [] }) {
  const refuse = refusal('FLUX3_INPUT_UNSUPPORTED');
  if (negativePrompt) return refuse('FLUX.3 Klein has no negative prompt. Describe the desired scene in the prompt.');
  if (hasInitImage) return refuse('FLUX.3 edits use reference images. Move the init image into a reference slot; image strength is unavailable.');
  if (loraCount) return refuse('This FLUX.3 integration does not support LoRAs. Remove them before rendering.');
  if (referenceCount > FLUX3_MAX_REFERENCES) return refuse(`FLUX.3 accepts at most ${FLUX3_MAX_REFERENCES} reference images.`);
  if (overridesStrength(referenceImageStrengths)) return refuse('FLUX.3 reference strength is fixed. Remove per-reference strength overrides.');
  if (!isAlignedSize([width, height])) return refuse(`FLUX.3 dimensions must be ${ALIGNED_SIZE_RULE}.`);
  return null;
}

function minimaxH3ImageProblem({ negativePrompt, width, height, steps = null, hasInitImage = false, referenceCount = 0, loraCount = 0, referenceImageStrengths = [] }) {
  const refuse = refusal('MINIMAX_H3_IMAGE_INPUT_UNSUPPORTED');
  if (negativePrompt) return refuse('MiniMax H3-Image is CFG-distilled and has no negative prompt. Describe the desired scene in the prompt.');
  if (hasInitImage) return refuse('MiniMax H3-Image edits use reference images. Move the init image into a reference slot; image strength is unavailable.');
  if (loraCount) return refuse('MiniMax H3-Image does not support LoRAs. Remove them before rendering.');
  if (referenceCount > MINIMAX_H3_IMAGE_MAX_REFERENCES) return refuse(`MiniMax H3-Image accepts at most ${MINIMAX_H3_IMAGE_MAX_REFERENCES} reference images.`);
  if (overridesStrength(referenceImageStrengths)) return refuse('MiniMax H3-Image reference strength is fixed. Remove per-reference strength overrides.');
  const w = Number(width);
  const h = Number(height);
  if (![w, h].every(n => Number.isInteger(n) && n > 0)) return refuse('MiniMax H3-Image needs a whole-pixel width and height.');
  if (Math.max(w, h) > MINIMAX_H3_IMAGE_MAX_ASPECT * Math.min(w, h)) return refuse(`MiniMax H3-Image supports aspect ratios from 1:${MINIMAX_H3_IMAGE_MAX_ASPECT} to ${MINIMAX_H3_IMAGE_MAX_ASPECT}:1.`);
  if (steps != null && Number(steps) !== MINIMAX_H3_IMAGE_STEPS) return refuse(`MiniMax H3-Image is distilled for exactly ${MINIMAX_H3_IMAGE_STEPS} steps.`);
  return null;
}

function mossProblem({ negativePrompt, width, height, steps, guidance, seed, hasInitImage, referenceCount, loraCount }) {
  const refuse = refusal('MOSS_INPUT_UNSUPPORTED');
  if (loraCount || hasInitImage || referenceCount) return refuse('MOSS SFT supports text-to-image only; remove LoRAs and input images.');
  if (!isAlignedSize([width, height])) return refuse(`MOSS dimensions must be ${ALIGNED_SIZE_RULE}.`);
  if (!Number.isInteger(steps) || steps < 1 || steps > MOSS_MAX_STEPS) return refuse(`MOSS steps must be an integer between 1 and ${MOSS_MAX_STEPS}.`);
  if (!Number.isFinite(guidance) || guidance < 0 || guidance > MOSS_MAX_GUIDANCE) return refuse(`MOSS guidance must be between 0 and ${MOSS_MAX_GUIDANCE}.`);
  if (guidance === 1 && negativePrompt) return refuse('MOSS negative prompts require guidance other than 1.');
  if (!Number.isSafeInteger(seed) || seed < 0) return refuse('MOSS seed must be a nonnegative safe integer.');
  return null;
}

function flux2Problem(model, { hasInitImage = false, referenceCount = 0, loraCount = 0 }) {
  if (!referenceCount) return null;
  const refuse = refusal('IMAGE_GEN_FLUX2_INPUTS_INCOMPATIBLE');
  if (hasInitImage) return refuse('FLUX.2 cannot combine an init image with reference images. Remove the init image or the references; init-image strength cannot be applied in reference mode.');
  if (loraCount && isQuantizedFlux2(model)) return refuse('This quantized FLUX.2 model cannot combine LoRAs with reference images. Remove the LoRAs or references, or choose a compatible unquantized model.');
  return null;
}

/**
 * The first rule these inputs break on `model`, as `{ code, message }`, or null.
 * `inputs` are resolved values (see `localImageRequestInputs`) plus
 * `hasInitImage`, `referenceCount` and `loraCount`.
 */
export function localImageInputProblem(model, inputs = {}) {
  const rules = isolatedInputRules.get(model?.runner);
  if (rules) return rules.problem(inputs);
  return isFlux2(model) ? flux2Problem(model, inputs) : null;
}

/** A render request's values as the rules read them. Dimensions and sampler defaults mirror generateImage. */
export function localImageRequestInputs(model, params) {
  const steps = params.steps || model?.steps;
  return {
    negativePrompt: params.negativePrompt,
    width: Number(params.width === undefined ? DEFAULT_LOCAL_IMAGE_DIMENSION : params.width),
    height: Number(params.height === undefined ? DEFAULT_LOCAL_IMAGE_DIMENSION : params.height),
    steps: steps == null ? steps : Number(steps),
    guidance: Number(params.guidance != null && params.guidance !== '' ? params.guidance : model?.guidance),
    seed: Number(params.seed ?? 0),
    referenceImageStrengths: params.referenceImageStrengths ?? [],
  };
}
