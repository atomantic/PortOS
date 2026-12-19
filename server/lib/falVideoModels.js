/**
 * Curated fal.ai video model catalog: `FAL_VIDEO_MODELS`, per-model request shapes and durations, and
 * `falCapabilityHint` labels for refs, end frame and audio.
 *
 * Curated fal.ai VIDEO model catalog (#8977 follow-up) — what PortOS knows
 * about each fal video endpoint it offers: the request-body shape (parameter
 * names and wire types differ per family), the duration / resolution / aspect
 * rules, which optional inputs it accepts, and its published price.
 *
 * Every entry was checked against fal's own queue OpenAPI schema
 * (`https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=<id>`) and the
 * model page's pricing text on FAL_VIDEO_PRICING_VERIFIED_AT. fal changes these;
 * when a render is rejected with a 422 or a bill disagrees with an estimate,
 * re-check the schema and pricing text for that endpoint and edit its row.
 *
 * A model id NOT in this catalog (the Video Gen page keeps a free-text model
 * box) still renders — `buildFalVideoRequest()` returns null and the provider
 * falls back to the legacy Hailuo-shaped body — but its cost is unknown (null),
 * so a USD spend cap refuses it rather than guessing.
 *
 * Pricing is deliberately the LIST price. Two MiniMax H3 image-to-video routes
 * were on a 50%-off launch promotion when this was written; an estimate that
 * assumed the promo would under-count spend the day it ends, and an estimate
 * feeds the Music Video autopilot's dollar cap. Over-estimating a cap is safe;
 * under-estimating it is not.
 *
 * Dependency-free so `client/src/lib/falVideoModels.js` can re-export it and the
 * board, the provider and the autopilot price a take identically.
 */

import { coverOrLongest, durationLengths, matchResolution } from './hostedVideoClipRules.js';

/** Date the schemas and prices below were last verified against fal.ai. */
export const FAL_VIDEO_PRICING_VERIFIED_AT = '2026-10-13';

export const FAL_DEFAULT_TEXT_VIDEO_MODEL = 'fal-ai/minimax/hailuo-02/standard/text-to-video';
export const FAL_DEFAULT_IMAGE_VIDEO_MODEL = 'fal-ai/minimax/hailuo-02/standard/image-to-video';
export const FAL_LIPSYNC_VIDEO_MODEL = 'minimax/h3-max/lip-sync/image-to-video';
export const FAL_AUDIO_VIDEO_MODEL = 'fal-ai/bytedance/omnihuman/v1.5';
export const FAL_CLIP_REFINEMENT_MODEL = 'bytedance/seedance-2.5/reference-to-video';
export const FAL_KLING_O3_EDIT_MODEL = 'fal-ai/kling-video/o3/pro/video-to-video/edit';
// The music-driven shot default: a start frame, a prompt and the song slice as
// an audio reference (OmniHuman's takes were judged worse, 2026-10-13).
export const FAL_MUSIC_VIDEO_DEFAULT_MODEL = 'minimax/h3-max/reference-to-video';

const H3_RESOLUTIONS = Object.freeze(['480P', '768P', '1080P']);
const SEEDANCE_RESOLUTIONS = Object.freeze(['480p', '720p', '1080p']);
const WIDE_ASPECTS = Object.freeze(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']);
// H3 Max list rates (the lip-sync and reference routes are billed at these; the
// image-to-video route was 50% off at launch — see the header on list prices).
const H3_MAX_RATES = Object.freeze({ '480P': 0.05, '768P': 0.08, '1080P': 0.16 });
// Seedance 2.5 bills video tokens: ≈ width × height × 24fps × seconds / 1024 at
// $0.0214 per 1,000 (480p/720p) or $0.0234 (1080p). fal publishes the resulting
// per-second price for a 16:9 output; those published figures are used (they
// run ~2% above the nominal-pixel formula, i.e. the provider pads the canvas).
const SEEDANCE_PER_SEC_16X9 = Object.freeze({ '480p': 0.2205, '720p': 0.473, '1080p': 1.164 });

const seedance = (id, kind, label, extra) => ({
  id, kind, label, family: 'seedance-2.5',
  extend: { modelId: FAL_CLIP_REFINEMENT_MODEL },
  prompt: kind === 'i2v' ? 'optional' : 'required',
  // 'auto' lets the model pick 4–30s from the prompt — an unbounded bill for a
  // cap to reason about, so PortOS always pins an explicit length.
  duration: { kind: 'range', min: 4, max: 30, wire: 'string', defaultSec: 5 },
  resolution: { param: 'resolution', options: SEEDANCE_RESOLUTIONS, default: '720p' },
  negativePrompt: 'fold',
  // Same price with or without audio; PortOS still asks for silence by
  // default because a Music Video's master song is its only soundtrack.
  audio: { param: 'generate_audio', providerDefault: true },
  pricing: { videoTokensPerSec16x9: SEEDANCE_PER_SEC_16X9 },
  ...extra,
});

const h3 = (id, label, rates, extra = {}) => ({
  id, kind: 'i2v', label, family: 'minimax-h3',
  prompt: 'required',
  // MiniMax's own prompt cap, the same as Hailuo-02's.
  promptMaxChars: 2000,
  image: { param: 'image_url', required: false },
  endImage: { param: 'end_image_url' },
  duration: { kind: 'range', min: 5, max: 15, wire: 'integer', defaultSec: 5 },
  resolution: { param: 'resolution', options: H3_RESOLUTIONS, default: '768P' },
  // The output canvas follows the start frame — there is no aspect parameter.
  aspectRatio: null,
  negativePrompt: 'fold',
  seed: 'seed',
  // Listed as required by the schema (with a default): send it explicitly.
  fixed: { prompt_expansion_mode: 'balanced' },
  pricing: { perSecond: rates },
  ...extra,
});

/**
 * Veo 3.1 extend (#16150): continues a clip PortOS already rendered, which holds a likeness better than a
 * fresh shot. Its queue schema (read 2026-11-15) takes `video_url` (720p or 1080p, 16:9 or 9:16, input up
 * to 8s) and renders a fixed 7s at 720p. List price $0.10/s silent, $0.15/s with audio; priced at $0.15/s
 * either way, as the i2v row above is billed. Whether fal returns the extension alone or the original joined
 * with it is not published, so the Music Video hook compares the delivered length with `EXTEND_SEC` and sets
 * the child take's in-point from that (musicVideoSceneVideoHook.js).
 */
export const FAL_EXTEND_SEC = 7;
const EXTEND_SOURCE_ASPECTS = Object.freeze(['16:9', '9:16']);

/** The curated catalog, one frozen row per fal endpoint. */
export const FAL_VIDEO_MODELS = Object.freeze([
  {
    id: FAL_DEFAULT_IMAGE_VIDEO_MODEL, kind: 'i2v', label: 'MiniMax Hailuo-02 Standard (image)', family: 'hailuo-02',
    prompt: 'required',
    // fal refuses a longer prompt with a 422 after the job is queued.
    promptMaxChars: 2000,
    image: { param: 'image_url', required: true },
    endImage: { param: 'end_image_url' },
    duration: { kind: 'enum', values: [6, 10], wire: 'string', defaultSec: 6 },
    resolution: { param: 'resolution', options: ['512P', '768P'], default: '768P' },
    aspectRatio: null,
    negativePrompt: 'fold',
    pricing: { perSecond: { '512P': 0.017, '768P': 0.045 } },
  },
  {
    id: FAL_DEFAULT_TEXT_VIDEO_MODEL, kind: 't2v', label: 'MiniMax Hailuo-02 Standard (text)', family: 'hailuo-02',
    prompt: 'required',
    promptMaxChars: 2000,
    duration: { kind: 'enum', values: [6, 10], wire: 'string', defaultSec: 6 },
    // Fixed 768P output; the text route takes neither resolution nor aspect ratio.
    resolution: null,
    aspectRatio: null,
    negativePrompt: 'fold',
    pricing: { perSecond: 0.045 },
  },
  h3('minimax/h3-max/image-to-video', 'MiniMax H3 Max (image)', H3_MAX_RATES),
  h3('minimax/h3-max-turbo/image-to-video', 'MiniMax H3 Max Turbo (image)', { '480P': 0.025, '768P': 0.04, '1080P': 0.08 }),
  {
    id: 'minimax/h3-max/reference-to-video', kind: 'ref2v', label: 'MiniMax H3 Max (reference)', family: 'minimax-h3',
    prompt: 'required',
    promptMaxChars: 2000,
    // Reads its inputs from URLs: the frame and song slice are hosted on fal's CDN first.
    hostedInputs: true,
    // "The video opens exactly on this image": a true start frame, unlike the references.
    image: { param: 'image_url', required: false },
    endImage: { param: 'end_image_url' },
    // Referenced in the prompt as "Image 1", "Audio 1", … in list order.
    referenceImages: { param: 'reference_image_urls', max: 9 },
    // 2–15 s each and at most 15 s combined.
    referenceAudio: { param: 'reference_audio_urls', max: 3, minSec: 2, maxSec: 15, promptName: 'Audio 1' },
    duration: { kind: 'range', min: 5, max: 15, wire: 'integer', defaultSec: 5 },
    resolution: { param: 'resolution', options: H3_RESOLUTIONS, default: '768P' },
    aspectRatio: { param: 'aspect_ratio', options: WIDE_ASPECTS, auto: 'adaptive' },
    negativePrompt: 'fold',
    seed: 'seed',
    fixed: { prompt_expansion_mode: 'balanced' },
    // Each request includes 4,096 reference tokens (four square images); beyond
    // that fal adds $0.02 per 1,000 tokens, which this estimate does not model.
    pricing: { perSecond: H3_MAX_RATES },
  },
  {
    id: FAL_LIPSYNC_VIDEO_MODEL, kind: 'lipsync', label: 'MiniMax H3 Max lip-sync', family: 'minimax-h3',
    // No prompt field at all: the frame and the audio are the whole request.
    prompt: 'none',
    image: { param: 'image_url', required: true },
    // fal accepts 5s to 15 minutes; the output length follows the audio. The queue
    // OpenAPI schema (checked 2026-10-13) says so; the h3-max-lip-sync marketing page
    // claims a 15s clip and $0.255/s at 2K, which contradicts the schema and the model
    // page. $0.32 stays: the higher figure is the safe side for the autopilot dollar cap.
    audioInput: { param: 'audio_url', minSec: 5, maxSec: 900 },
    duration: { kind: 'audio' },
    resolution: { param: 'resolution', options: [...H3_RESOLUTIONS, '2K'], default: '768P' },
    aspectRatio: null,
    negativePrompt: null,
    transcription: 'enable_transcription',
    seed: 'seed',
    // "A 1.2x multiplier is added to videos over 15 seconds" — the whole take.
    pricing: { perSecond: { ...H3_MAX_RATES, '2K': 0.32 }, longTake: { overSec: 15, factor: 1.2 } },
  },
  seedance('bytedance/seedance-2.5/image-to-video', 'i2v', 'Seedance 2.5 (image)', {
    image: { param: 'image_url', required: true },
    endImage: { param: 'end_image_url' },
    // "Always auto for image-to-video": the canvas follows the start frame.
    aspectRatio: null,
  }),
  seedance('bytedance/seedance-2.5/text-to-video', 't2v', 'Seedance 2.5 (text)', {
    aspectRatio: { param: 'aspect_ratio', options: WIDE_ASPECTS, auto: 'auto' },
  }),
  {
    // Audio-driven human figure: expression, gesture and body movement follow
    // the audio, not just the mouth. Expects a person in the frame.
    id: FAL_AUDIO_VIDEO_MODEL, kind: 'a2v', label: 'OmniHuman v1.5 (audio-driven person)', family: 'omnihuman',
    prompt: 'optional',
    // Downloads its inputs: a data URI fails with "Failed to download the file"
    // (#11381), so the frame and audio are hosted on fal's CDN first.
    hostedInputs: true,
    image: { param: 'image_url', required: true },
    // "Audio must be under 30s long for 1080p generation and under 60s long for 720p".
    audioInput: { param: 'audio_url', minSec: 1, maxSec: 30 },
    duration: { kind: 'audio' },
    resolution: { param: 'resolution', options: ['720p', '1080p'], default: '1080p' },
    aspectRatio: null,
    negativePrompt: 'fold',
    pricing: { perSecond: 0.16 },
  },
  seedance(FAL_CLIP_REFINEMENT_MODEL, 'ref2v', 'Seedance 2.5 (reference)', {
    // Referenced in the prompt as @Image1 / @Audio1. There is no start-frame
    // field: a PortOS start frame is the first reference image. Audio needs an
    // image reference beside it, and each clip is capped at 30.2s.
    hostedInputs: true,
    referenceImages: { param: 'image_urls', max: 30, promptName: '@Image1' },
    referenceAudio: { param: 'audio_urls', max: 10, minSec: 1.8, maxSec: 30.2, promptName: '@Audio1' },
    bidirectionalExtension: true,
    clipRefinement: Object.freeze({
      mode: 'seedance-edit',
      minSec: 1.8, maxSec: 30.2, maxBytes: 200_000_000, minSize: 300, maxSize: 6000,
      minAspect: 0.4, maxAspect: 2.5, minFps: 24, maxFps: 60, maxImageBytes: 30_000_000, maxImageMb: 30,
    }),
    aspectRatio: { param: 'aspect_ratio', options: WIDE_ASPECTS, auto: 'auto' },
    seed: 'seed',
  }),
  {
    // Dedicated video-to-video edit endpoint (schema verified 2026-12-02):
    // preserves camera/scene motion from @Video1 while applying surgical edits.
    id: FAL_KLING_O3_EDIT_MODEL, kind: 'v2v', label: 'Kling O3 Pro (edit)', family: 'kling-o3',
    prompt: 'required',
    promptMaxChars: 2500,
    hostedInputs: true,
    referenceImages: { param: 'image_urls', max: 4, promptName: '@Image1' },
    clipRefinement: Object.freeze({
      mode: 'kling-edit',
      minSec: 3, maxSec: 15.05, maxBytes: 209_715_200, minSize: 720, maxSize: 3840,
      minAspect: 0.4, maxAspect: 2.5, minFps: 23, maxFps: 60, maxImageBytes: 52_428_800, maxImageMb: 50,
    }),
    duration: { kind: 'range', min: 3, max: 15, wire: 'string', defaultSec: 5 },
    resolution: null,
    aspectRatio: null,
    negativePrompt: null,
    audio: { param: 'keep_audio', providerDefault: true },
    pricing: { perSecond: 0.168 },
  },
  {
    id: 'fal-ai/kling-video/v3/pro/image-to-video', kind: 'i2v', label: 'Kling v3 Pro (image)', family: 'kling-v3',
    prompt: 'required',
    promptMaxChars: 2500,
    image: { param: 'start_image_url', required: true },
    endImage: { param: 'end_image_url' },
    duration: { kind: 'range', min: 3, max: 15, wire: 'string', defaultSec: 5 },
    resolution: null,
    aspectRatio: null,
    negativePrompt: 'native',
    audio: { param: 'generate_audio', providerDefault: true },
    // What fal actually bills (an invoice, 2026-10-11: $0.14/s with audio off),
    // not the model page's $0.112; the audio-on rate is scaled by the same 1.25.
    pricing: { perSecond: 0.14, perSecondWithAudio: 0.21 },
  },
  {
    id: 'fal-ai/veo3.1/fast/image-to-video', kind: 'i2v', label: 'Veo 3.1 Fast (image)', family: 'veo-3.1',
    prompt: 'required',
    image: { param: 'image_url', required: true },
    duration: { kind: 'enum', values: [4, 6, 8], wire: 'seconds-suffix', defaultSec: 8 },
    resolution: { param: 'resolution', options: ['720p', '1080p', '4k'], default: '720p' },
    // Only 16:9 and 9:16; a start frame of another shape is cropped to fit.
    aspectRatio: { param: 'aspect_ratio', options: ['16:9', '9:16'], auto: 'auto' },
    negativePrompt: 'native',
    audio: { param: 'generate_audio', providerDefault: true },
    seed: 'seed',
    extend: { modelId: 'fal-ai/veo3.1/fast/extend-video' },
    // The same invoice billed a silent (generate_audio: false) 4 s clip at the
    // audio-on $0.15/s, so silence saves nothing here: priced at what is billed.
    pricing: {
      perSecond: { '720p': 0.15, '1080p': 0.15, '4k': 0.35 },
      perSecondWithAudio: { '720p': 0.15, '1080p': 0.15, '4k': 0.35 },
    },
  },
  {
    id: 'fal-ai/veo3.1/fast/extend-video', kind: 'extend', label: 'Veo 3.1 Fast (extend a clip)', family: 'veo-3.1',
    prompt: 'required',
    promptMaxChars: 20000,
    // Downloads its source clip: it is hosted on fal's CDN first.
    hostedInputs: true,
    videoInput: { param: 'video_url', maxSec: 8, aspects: EXTEND_SOURCE_ASPECTS, minShortSide: 720 },
    duration: { kind: 'enum', values: [FAL_EXTEND_SEC], wire: 'seconds-suffix', defaultSec: FAL_EXTEND_SEC },
    resolution: { param: 'resolution', options: ['720p'], default: '720p' },
    aspectRatio: { param: 'aspect_ratio', options: EXTEND_SOURCE_ASPECTS, auto: 'auto' },
    negativePrompt: 'native',
    audio: { param: 'generate_audio', providerDefault: true },
    seed: 'seed',
    pricing: { perSecond: { '720p': 0.15 }, perSecondWithAudio: { '720p': 0.15 } },
  },
].map((model) => Object.freeze(model)));

const BY_ID = new Map(FAL_VIDEO_MODELS.map((m) => [m.id, m]));

/** The catalog row for `modelId`, or null for a model PortOS has not curated. */
export const getFalVideoModel = (modelId) => (typeof modelId === 'string' ? BY_ID.get(modelId.trim()) || null : null);

/** The extend endpoint a clip rendered by `historyModelId` (a history row's `fal:<id>`, or a bare id) can continue on, or null. */
export const falExtendModel = (historyModelId) => {
  const id = typeof historyModelId === 'string' ? historyModelId.replace(/^fal:/, '') : '';
  const target = getFalVideoModel(id)?.extend?.modelId;
  return target ? getFalVideoModel(target) : null;
};

/**
 * Refusal reason when a source clip cannot be extended on `model` (too long, wrong shape or too small), else
 * null. Checked before anything is paid for; an unreadable measurement is refused, never assumed fine.
 */
export function falExtendSourceProblem(model, { durationSec, width, height } = {}) {
  const rule = model?.videoInput;
  if (!rule) return `${model?.label || 'This model'} takes no source video`;
  if (!(durationSec > 0) || !(width > 0) || !(height > 0)) return 'The source clip could not be measured';
  if (durationSec > rule.maxSec + 1e-6) return `The source clip is ${durationSec.toFixed(1)}s; ${model.label} extends a clip of at most ${rule.maxSec}s`;
  const aspect = width / height;
  if (!rule.aspects.some((a) => Math.abs(ratioOf(a) - aspect) < 0.02)) return `The source clip is ${width}x${height}; ${model.label} needs ${rule.aspects.join(' or ')}`;
  if (Math.min(width, height) < rule.minShortSide) return `The source clip is ${width}x${height}; ${model.label} needs at least ${rule.minShortSide}p`;
  return null;
}

/** How many extra reference images a form may add on `model`; a model with no start-frame field of its own spends one slot on a start frame in Image mode (buildFalVideoRequest). */
export const falExtraReferenceLimit = (model, mode) => (model?.referenceImages
  ? Math.max(0, model.referenceImages.max - (mode === 'image' && !model.image ? 1 : 0)) : 0);

/** Picker hint for the inputs a model takes beyond text, e.g. "refs ≤9 · end frame · audio refs". */
export const falCapabilityHint = (model) => (model ? [
  model.referenceImages ? `refs ≤${model.referenceImages.max}` : 'no refs',
  model.endImage ? 'end frame' : null,
  model.referenceAudio ? 'audio refs' : null,
].filter(Boolean).join(' · ') : '');

/**
 * Music Video cutaway models that accept a frame, including reference models.
 * A reference-only model treats it as guidance instead of a pinned first frame;
 * the shot card and its submitted prompt state that distinction.
 */
export const FAL_IMAGE_VIDEO_MODELS = Object.freeze(FAL_VIDEO_MODELS.filter((m) => m.kind === 'i2v' || (m.kind === 'ref2v' && m.referenceImages)));

/**
 * Models that move a whole frame to supplied audio (the music-driven
 * performance lane): an audio-to-video model, or a reference model that hears
 * the song slice as a reference its prompt names ("Audio 1" / @Audio1).
 */
export const FAL_AUDIO_VIDEO_MODELS = Object.freeze(FAL_VIDEO_MODELS.filter((m) => m.kind === 'a2v' || m.referenceAudio));

/** Whether `model` hears supplied audio as a prompt-named reference rather than as its source audio. */
export const falHearsAudioReference = (model) => Boolean(model?.referenceAudio && !model.audioInput);

/** Resolution choices a model offers (empty when it has no resolution parameter). */
export const falVideoResolutions = (model) => (model?.resolution?.options ? [...model.resolution.options] : []);

/**
 * The model's spelling of `requested` (matched case-insensitively — fal writes
 * '1080P' for MiniMax and '1080p' for Seedance/Veo), else its default. Null when
 * the model has no resolution parameter.
 */
export const resolveFalVideoResolution = (model, requested) =>
  matchResolution(falVideoResolutions(model), model?.resolution?.default ?? null, requested);

/** Clip lengths a model renders, for a length picker. */
export const falVideoLengths = (model) => durationLengths(model?.duration);

/**
 * The clip length (seconds) `model` will render for a request of `seconds`: the
 * shortest supported length that still COVERS it, else the longest — a Music
 * Video shot must not be under-covered (the renderer refuses a clip more than a
 * frame short) and nothing loops or stretches footage. An absent / invalid
 * request gets the model's default. Null for a source-audio model, whose length
 * follows its audio.
 */
export const coerceFalVideoSeconds = (model, seconds) => coverOrLongest(model?.duration, seconds);

const wireDuration = (rule, sec) => (
  rule.wire === 'integer' ? sec : rule.wire === 'seconds-suffix' ? `${sec}s` : String(sec)
);

const ratioOf = (r) => { const [w, h] = String(r).split(':').map(Number); return w / h; };

function pickAspectRatio(rule, { aspectRatio, width, height }) {
  if (!rule) return null;
  if (rule.options.includes(aspectRatio)) return aspectRatio;
  const w = Number(width);
  const h = Number(height);
  if (!(w > 0 && h > 0)) return null; // the provider's own auto/adaptive default
  const target = w / h;
  let best = null;
  for (const option of rule.options) {
    if (!best || Math.abs(ratioOf(option) - target) < Math.abs(ratioOf(best) - target)) best = option;
  }
  return best;
}

function perSecondRate(model, resolution, withAudio) {
  const { pricing } = model;
  const table = withAudio && pricing.perSecondWithAudio != null ? pricing.perSecondWithAudio : pricing.perSecond;
  if (typeof table === 'number') return table;
  return table?.[resolution] ?? null;
}

const round4 = (n) => Math.round(n * 1e4) / 1e4;

/** The shortest clip fal bills `model` for (seconds): its shortest delivered length, or its audio minimum. */
function falVideoMinBilledSec(model) {
  const rule = model?.duration;
  if (!rule) return null;
  if (rule.kind === 'audio') return model.audioInput?.minSec ?? null;
  return rule.kind === 'enum' ? rule.values[0] : rule.min;
}

function videoAspectFactor(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!(w > 0 && h > 0)) return 1;
  return Math.max(1, (Math.max(w, h) / Math.min(w, h)) / (16 / 9));
}

/**
 * What one fal render costs and why, or null when the model is not curated or
 * the inputs cannot be priced: `{ modelId, label, requestedSec, billedSec,
 * minBilledSec, resolution, perSec, costUsd }`. `seconds` is what the caller
 * asks for; `billedSec` is the length fal renders and bills — coerced exactly
 * as the request body will be, so a 2 s shot on a model whose shortest clip is
 * 6 s bills 6 s (a lip-sync take is billed on its audio length). `width`/
 * `height` only matter for token-priced models (Seedance), where a canvas wider
 * than 16:9 costs proportionally more; a narrower one is still priced at the
 * 16:9 figure so the estimate never undershoots. `generateAudio` selects the
 * audio-on rate where one exists.
 */
export function falVideoClipQuote({ modelId, seconds, resolution, width, height, generateAudio = false } = {}) {
  const model = getFalVideoModel(modelId);
  if (!model) return null;
  let billedSec;
  if (model.duration.kind === 'audio') {
    billedSec = Number(seconds);
    if (!Number.isFinite(billedSec) || billedSec <= 0) return null;
    billedSec = Math.max(billedSec, model.audioInput.minSec);
  } else {
    billedSec = coerceFalVideoSeconds(model, seconds);
  }
  const res = resolveFalVideoResolution(model, resolution);
  let perSec;
  if (model.pricing.videoTokensPerSec16x9) {
    perSec = model.pricing.videoTokensPerSec16x9[res] ?? null;
    if (perSec != null) perSec *= videoAspectFactor(width, height);
  } else {
    perSec = perSecondRate(model, res, generateAudio === true && !!model.audio);
  }
  if (perSec == null) return null;
  const long = model.pricing.longTake;
  const factor = long && billedSec > long.overSec ? long.factor : 1;
  const requested = Number(seconds);
  return {
    modelId: model.id,
    label: model.label,
    requestedSec: Number.isFinite(requested) && requested > 0 ? requested : null,
    billedSec,
    minBilledSec: falVideoMinBilledSec(model),
    resolution: res,
    perSec: round4(perSec),
    costUsd: round4(perSec * billedSec * factor),
  };
}

/** Estimated USD for one fal render (`falVideoClipQuote`'s `costUsd`), or null when it cannot be priced. */
export const estimateFalVideoCostUsd = (options = {}) => falVideoClipQuote(options)?.costUsd ?? null;

/**
 * Every curated start-frame model priced for one shot of `seconds`, cheapest
 * first — what a per-shot model picker lists. `endFrame: true` keeps only the
 * models that take an end frame. Each entry is a `falVideoClipQuote` plus
 * `endFrame` (whether the model takes one); a model with no price is left out.
 */
export function falImageVideoQuotes({ seconds, resolution = null, endFrame = false } = {}) {
  return FAL_IMAGE_VIDEO_MODELS
    .filter((model) => !endFrame || model.endImage)
    .map((model) => {
      const quote = falVideoClipQuote({ modelId: model.id, seconds, resolution });
      return quote ? { ...quote, endFrame: Boolean(model.endImage) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.costUsd - b.costUsd || a.perSec - b.perSec);
}

/**
 * A one-line human rate for `model` at `resolution`, with the shortest clip fal
 * bills, e.g. "$0.045/s at 768P · bills 6s min" or "$0.16/s at 1080P (×1.2 over 15s)".
 */
export function describeFalVideoRate(modelId, resolution) {
  const model = getFalVideoModel(modelId);
  if (!model) return null;
  const res = resolveFalVideoResolution(model, resolution);
  const min = model.duration.kind === 'audio' ? '' : ` · bills ${falVideoMinBilledSec(model)}s min`;
  if (model.pricing.videoTokensPerSec16x9) {
    const perSec = model.pricing.videoTokensPerSec16x9[res];
    return perSec == null ? null : `≈$${perSec.toFixed(4)}/s at ${res} (16:9)${min}`;
  }
  const perSec = perSecondRate(model, res, false);
  if (perSec == null) return null;
  const long = model.pricing.longTake;
  return `$${perSec}/s${res ? ` at ${res}` : ''}${long ? ` (×${long.factor} over ${long.overSec}s)` : ''}${min}`;
}

const PROMPT_EXPANSION_MODES = ['disabled', 'balanced'];

/** The `promptExpansion` override a model can take (it has a fixed `prompt_expansion_mode`), else null. */
export const falPromptExpansionMode = (model, promptExpansion) => (
  PROMPT_EXPANSION_MODES.includes(promptExpansion) && model?.fixed && 'prompt_expansion_mode' in model.fixed
    ? promptExpansion : null);

/** The labeled prompt addition naming the expansion mode a request sends. */
export const falPromptExpansionAddition = (mode) => (mode ? {
  id: 'prompt-expansion',
  label: 'Prompt expansion',
  text: `Prompt expansion: ${mode}${mode === 'disabled' ? ' (the provider sends the prompt unchanged)' : ''}`,
} : null);

/** The prompt fal receives: a fold-model's negative prompt rides along as an "Avoid:" clause. Both inputs are already trimmed. */
export function falFoldedPrompt(model, text, avoid) {
  return model?.negativePrompt === 'fold' && avoid ? `${text}\nAvoid: ${avoid}` : text;
}

const refuse = (message) => Object.assign(new Error(message), { code: 'FAL_MODEL_INPUT' });

/**
 * Build the fal queue request body for a curated model, or return null for an
 * uncurated id (the caller keeps its legacy body). Returns `{ body, model,
 * seconds, resolution, generateAudio, estimatedCostUsd }` — `seconds` is the
 * coerced clip length (null for a source-audio model, whose length is `audioSec`).
 *
 * Inputs a model cannot take are dropped rather than sent (fal ignores unknown
 * keys, which would bill a render that silently disregarded them); a missing
 * REQUIRED input throws an Error with `code = 'FAL_MODEL_INPUT'` so the caller
 * refuses before anything is paid for.
 *
 * `generateAudio` defaults to false: PortOS's video renders are cutaways for a
 * master soundtrack (Music Video) or silent-by-default clips; a caller asks for
 * provider audio explicitly.
 */
export function buildFalVideoRequest(options = {}) {
  const model = getFalVideoModel(options.modelId);
  if (options.extensionDirection != null) return buildExtensionRequest(model, options);
  if (options.editing) return buildClipRefinementRequest(model, options);
  return model ? buildCatalogVideoRequest(model, options) : null;
}

function buildExtensionRequest(model, { extensionDirection, videoUrl, sourceSec, prompt, resolution, seconds, width, height }) {
  if (!model?.bidirectionalExtension || !['before', 'after'].includes(extensionDirection)) throw refuse('Unsupported extension direction for this model');
  if (!videoUrl || !(sourceSec > 0)) throw refuse('Seedance extension needs a measured source clip');
  if (typeof prompt !== 'string' || !prompt.trim()) throw refuse('Describe what happens in the extension');
  const text = extensionDirection === 'before'
    ? 'Extend @Video1 backward. End the new footage where the source clip begins.'
    : 'Extend @Video1 forward. Begin the new footage where the source clip ends.';
  const sentPrompt = `${text}\n${prompt}`;
  if (sentPrompt.length > 20000) throw refuse('The full extension prompt exceeds 20,000 characters');
  const res = resolveFalVideoResolution(model, resolution);
  const length = coerceFalVideoSeconds(model, seconds);
  // fal bills both source and generated seconds at its video-reference rate.
  const perSecond = { '480p': 0.1323, '720p': 0.2838, '1080p': 0.6964 }[res];
  const aspectFactor = videoAspectFactor(width, height);
  return {
    body: { task: 'extension', prompt: sentPrompt, video_urls: [videoUrl], aspect_ratio: 'auto', duration: String(length), resolution: res, generate_audio: false },
    model, seconds: length, resolution: res, generateAudio: false,
    estimatedCostUsd: round4((sourceSec + length) * perSecond * aspectFactor),
    directionAddition: { id: 'extension-direction', label: 'Extension direction', text },
  };
}

function buildClipRefinementRequest(model, {
  videoUrl, prompt, imageUrl, endImageUrl, audioUrl, referenceAudioUrls = [], negativePrompt,
  referenceImageUrls = [], generateAudio, resolution,
}) {
  if (!model?.clipRefinement) throw refuse('Choose a fal.ai model that supports clip refinement');
  if (!videoUrl) throw refuse(`${model.label} needs the source clip to edit`);
  if (typeof prompt !== 'string' || !prompt.trim()) throw refuse(`${model.label} needs an edit prompt`);
  if (imageUrl || endImageUrl || audioUrl || referenceAudioUrls.length || negativePrompt?.trim()) {
    throw refuse('Clip refinement accepts the source clip, an edit prompt and optional reference images');
  }
  if (model.promptMaxChars && prompt.length > model.promptMaxChars) {
    throw refuse(`The prompt is ${prompt.length.toLocaleString('en-US')} characters; ${model.label} takes ${model.promptMaxChars.toLocaleString('en-US')}. Shorten it to render.`);
  }
  if (referenceImageUrls.length > model.referenceImages.max) {
    throw refuse(`${model.label} takes at most ${model.referenceImages.max} reference images`);
  }
  if (model.clipRefinement.mode === 'kling-edit') {
    return {
      body: {
        prompt,
        video_url: videoUrl,
        ...(referenceImageUrls.length ? { image_urls: referenceImageUrls } : {}),
        keep_audio: generateAudio === true,
      },
      model, seconds: null, resolution: null, generateAudio: generateAudio === true,
      // Output duration matches the input clip; do not guess from i2v defaults.
      estimatedCostUsd: null,
    };
  }
  const res = resolveFalVideoResolution(model, resolution);
  return {
    body: {
      task: 'editing', prompt, video_urls: [videoUrl],
      ...(referenceImageUrls.length ? { image_urls: referenceImageUrls } : {}),
      resolution: res, generate_audio: generateAudio === true,
    },
    model, seconds: null, resolution: res, generateAudio: generateAudio === true,
    // The provider chooses duration/aspect and can bill input-video tokens. Do not estimate from i2v output defaults.
    estimatedCostUsd: null,
  };
}

function applyCatalogPrompt(body, model, { prompt, negativePrompt }) {
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  const avoid = typeof negativePrompt === 'string' ? negativePrompt.trim() : '';

  if (model.prompt !== 'none') {
    if (model.prompt === 'required' && !text) throw refuse(`${model.label} needs a prompt`);
    // No native field: fold the negative prompt into the prompt as an "Avoid:"
    // clause — the same fallback grok.js uses for a provider without one.
    const folded = falFoldedPrompt(model, text, avoid);
    // fal refuses an over-cap prompt only after the job is queued, so it is refused
    // here, before anything is paid for. It is never shortened (AGENTS.md, #11317).
    if (model.promptMaxChars && folded.length > model.promptMaxChars) {
      throw refuse(`The prompt is ${folded.length.toLocaleString('en-US')} characters${folded === text ? '' : ' with its "Avoid:" clause'}; ${model.label} takes ${model.promptMaxChars.toLocaleString('en-US')}. Shorten it to render.`);
    }
    if (folded) body.prompt = folded;
    if (model.negativePrompt === 'native' && avoid) body.negative_prompt = avoid;
  }
}

function applyCatalogVisuals(body, model, { imageUrl, videoUrl, referenceImageUrls, endImageUrl }) {
  if (model.image) {
    if (imageUrl) body[model.image.param] = imageUrl;
    else if (model.image.required) throw refuse(`${model.label} renders from a start frame — supply a source image`);
  } else if (imageUrl && !model.referenceImages) {
    throw refuse(`${model.label} is text-to-video — it cannot use a source image`);
  }
  if (model.videoInput) {
    if (!videoUrl) throw refuse(`${model.label} needs the source clip to extend`);
    body[model.videoInput.param] = videoUrl;
  } else if (videoUrl) {
    throw refuse(`${model.label} takes no source video`);
  }
  if (model.referenceImages) {
    // Without a start-frame field, a PortOS start frame becomes the first reference ("Image 1" / @Image1).
    const refs = [model.image ? null : imageUrl, ...(Array.isArray(referenceImageUrls) ? referenceImageUrls : [])].filter(Boolean);
    if (refs.length > model.referenceImages.max) throw refuse(`${model.label} takes at most ${model.referenceImages.max} reference images`);
    if (refs.length) body[model.referenceImages.param] = refs;
  } else if (referenceImageUrls?.length) {
    throw refuse(`${model.label} takes no extra reference images`);
  }
  if (endImageUrl) {
    if (!model.endImage) throw refuse(`${model.label} takes no end frame`);
    body[model.endImage.param] = endImageUrl;
  }
}

function applyCatalogAudio(body, model, { referenceAudioUrls, audioUrl, enableTranscription }) {
  const audioRefs = (Array.isArray(referenceAudioUrls) ? referenceAudioUrls : []).filter(Boolean);
  if (audioRefs.length) {
    if (!model.referenceAudio) throw refuse(`${model.label} takes no reference audio`);
    if (audioRefs.length > model.referenceAudio.max) throw refuse(`${model.label} takes at most ${model.referenceAudio.max} reference audio clips`);
    body[model.referenceAudio.param] = audioRefs;
  }
  if (model.audioInput) {
    if (!audioUrl) throw refuse(`${model.label} needs the source audio to ${model.kind === 'a2v' ? 'drive its motion' : 'synchronize to'}`);
    body[model.audioInput.param] = audioUrl;
    if (model.transcription && enableTranscription) body[model.transcription] = true;
  } else if (audioUrl) {
    throw refuse(`${model.label} does not synchronize to source audio`);
  }
}

function buildCatalogVideoRequest(model, options) {
  if (model.kind === 'v2v') throw refuse(`${model.label} edits a source clip — use Refine clip`);
  const body = {};
  applyCatalogPrompt(body, model, options);
  applyCatalogVisuals(body, model, options);
  applyCatalogAudio(body, model, options);

  const { seconds, audioSec, resolution, aspectRatio, width, height, generateAudio, seed, promptExpansion } = options;
  const coercedSec = coerceFalVideoSeconds(model, seconds);
  if (coercedSec != null) body.duration = wireDuration(model.duration, coercedSec);
  const res = resolveFalVideoResolution(model, resolution);
  if (res) body[model.resolution.param] = res;
  const aspect = pickAspectRatio(model.aspectRatio, { aspectRatio, width, height });
  if (aspect) body[model.aspectRatio.param] = aspect;
  const wantsAudio = generateAudio === true && !!model.audio;
  if (model.audio) body[model.audio.param] = wantsAudio;
  if (model.seed && Number.isInteger(seed) && seed >= 0) body[model.seed] = seed;
  Object.assign(body, model.fixed || {});
  // A caller that must send its prose unchanged (a music-video shot) overrides the model's default after the fixed assign.
  const expansion = falPromptExpansionMode(model, promptExpansion);
  if (expansion) body.prompt_expansion_mode = expansion;

  return {
    body,
    model,
    seconds: coercedSec,
    resolution: res,
    generateAudio: wantsAudio,
    estimatedCostUsd: estimateFalVideoCostUsd({
      modelId: model.id, seconds: coercedSec ?? audioSec, resolution: res, width, height, generateAudio: wantsAudio,
    }),
  };
}

/** The name a fal reference model knows its `index`-th (0-based) reference image by (@Image1 or "Image 1"), or null when it takes none. */
export function falReferenceImageName(model, index) {
  if (!model?.referenceImages) return null;
  return (model.referenceImages.promptName ?? 'Image 1').replace(/1$/, String(index + 1));
}
