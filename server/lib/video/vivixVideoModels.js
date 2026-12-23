/**
 * Vivix video model catalog — the W1.2 models the `vivix` video backend
 * (services/videoGen/vivix.js) may call, and the one request builder.
 *
 * Dependency-free and shared with the client, so the Video Gen picker offers exactly
 * the lengths, sizes and inputs the server sends.
 *
 * Schema read from docs.vivix.ai "W1.2: Video Generation" on 2026-12-22: one
 * `POST /v1/videos/jobs` endpoint takes a prompt, 5–15 whole seconds, an aspect
 * ratio, a 720p/1080p/1440p tier and either keyframes (`first_frame_image` /
 * `last_frame_image`) or references (`ref_images` ≤8, `ref_audios` ≤4), never
 * both. The four models share one backend and quality and differ only in speed
 * and price. `rates` are the per-second USD list prices the same page published
 * (W credits, 1 credit = $0.003, marked as a limited-time discount), plus its
 * reference fees; `vivixVideoClipQuote` prices one clip from them. They are
 * estimates: the W credit balance is the final word.
 *
 * Model input is sent as written (root AGENTS.md): W1.2 takes no negative
 * prompt, so one rides as a visible "Avoid:" clause. `pe_mode` (Vivix's own
 * prompt enhancement) is left at the provider default and named in the docs.
 */
import { nearestRatio } from '../aspectRatios.js';
import { durationLengths } from '../hostedVideoClipRules.js';
import { hostedClipRequest, hostedClipSetFields } from '../hostedVideoClipFields.js';

export const VIVIX_VIDEO_RATIOS = Object.freeze(['16:9', '9:16', '1:1', '4:3', '3:4']);
export const VIVIX_VIDEO_RESOLUTIONS = Object.freeze(['720p', '1080p', '1440p']);
export const VIVIX_USD_PER_CREDIT = 0.003;
const DURATION = Object.freeze({ min: 5, max: 15, defaultSec: 5 });
const SEED = Object.freeze({ min: 0, max: 2_147_483_647 });

const w12 = (id, label, speed, rates) => Object.freeze({
  id, label, speed, ledger: 'W',
  priceNote: `~$${rates['720p']}/s at 720p`,
  rates: Object.freeze(rates),
  duration: DURATION, resolutions: VIVIX_VIDEO_RESOLUTIONS, defaultResolution: '720p',
  ratios: VIVIX_VIDEO_RATIOS, maxReferenceImages: 8, maxReferenceAudio: 4, endFrame: true, seed: SEED,
});

/** Same quality on every model; the speed decides price. Ordered cheapest first. */
export const VIVIX_VIDEO_MODELS = Object.freeze([
  w12('vivix-w1.2', 'Vivix W1.2', 'Standard speed', { '720p': 0.005, '1080p': 0.01, '1440p': 0.015 }),
  w12('vivix-w1.2-auto', 'Vivix W1.2 Auto', 'Fastest available speed', { '720p': 0.009, '1080p': 0.019, '1440p': 0.0285 }),
  w12('vivix-w1.2-fast', 'Vivix W1.2 Fast', 'Fast', { '720p': 0.016, '1080p': 0.03, '1440p': 0.045 }),
  w12('vivix-w1.2-ultrafast', 'Vivix W1.2 Ultra Fast', 'Fastest', { '720p': 0.028, '1080p': 0.04, '1440p': 0.06 }),
]);

export const VIVIX_DEFAULT_VIDEO_MODEL = VIVIX_VIDEO_MODELS[0].id;
export const VIVIX_VIDEO_MODEL_IDS = Object.freeze(VIVIX_VIDEO_MODELS.map((m) => m.id));
export const getVivixVideoModel = (id) => VIVIX_VIDEO_MODELS.find((m) => m.id === id) || null;

/** Every whole-second length the model accepts, for a picker. */
export const vivixVideoLengths = (model) => durationLengths(model?.duration);

/** Picker hint for the inputs a model takes beyond text. */
export const vivixCapabilityHint = (model) => (model ? `${model.speed} · refs ≤${model.maxReferenceImages} · end frame · audio refs` : '');

// Reference fees (docs.vivix.ai W1.2 Pricing): 1–5 images $0.015 per request, each image after the
// fifth +$0.015; audio $0.003 per started 5 s of combined reference audio.
const IMAGE_REF_FEE = 0.015;
const AUDIO_REF_FEE_PER_5S = 0.003;

/**
 * The list price of one clip: `{ costUsd, ratePerSec }`, or null for an unknown model or tier.
 * `referenceImages` counts every `ref_images` entry; `referenceAudioSec` is their combined length.
 */
export function vivixVideoClipQuote({ modelId, seconds, resolution = null, referenceImages = 0, referenceAudioSec = 0 } = {}) {
  const model = getVivixVideoModel(modelId);
  const ratePerSec = model?.rates?.[resolution || model?.defaultResolution];
  const sec = Number(seconds);
  if (!Number.isFinite(ratePerSec) || !(sec > 0)) return null;
  const images = Math.max(0, Number(referenceImages) || 0);
  const imageFee = images ? IMAGE_REF_FEE * (1 + Math.max(0, images - 5)) : 0;
  const audioSec = Math.max(0, Number(referenceAudioSec) || 0);
  const audioFee = audioSec ? AUDIO_REF_FEE_PER_5S * Math.ceil(audioSec / 5) : 0;
  return { costUsd: Math.round((ratePerSec * sec + imageFee + audioFee) * 1e4) / 1e4, ratePerSec };
}

/**
 * The line PortOS adds when a shot's start frame rides as the first reference image (Vivix
 * keyframes cannot combine with references), so the take still opens on it. Shown as a chip.
 */
export const VIVIX_FRAME_ROLE_LINE = 'Image 1 is the opening frame of the shot: begin exactly from it and keep its place, light, framing and people.';

// An unlisted '4:3'-style request picks the nearest listed ratio, like a width/height pair.
function pickRatio(ratios, aspectRatio, width, height) {
  if (ratios.includes(aspectRatio)) return aspectRatio;
  const parsed = /^(\d+):(\d+)$/.exec(typeof aspectRatio === 'string' ? aspectRatio : '');
  return parsed ? nearestRatio(Number(parsed[1]), Number(parsed[2]), ratios) : nearestRatio(width, height, ratios);
}

const refuse = (message) => Object.assign(new Error(message), { status: 400, code: 'VIVIX_VIDEO_INPUT_INVALID' });

/** The prompt text the model receives: the user's words plus a folded "Avoid:" clause. */
export const vivixVideoPromptText = (prompt = '', negativePrompt = '') => {
  const negative = typeof negativePrompt === 'string' ? negativePrompt : '';
  const base = String(prompt ?? '');
  return negative ? `${base}\nAvoid: ${negative}` : base;
};

/**
 * Build one `POST /v1/videos/jobs` body. `imageUrl` / `endImageUrl` / `referenceImageUrls`
 * / `audioUrls` may be placeholders for a dry run. Throws a 400-shaped error rather than
 * dropping or truncating an input.
 *
 * @returns {{ model, route, body, seconds, resolution, estimatedCostUsd, frameAsReference }}
 *   `route` is 'text' | 'frame' | 'reference'.
 */
export function buildVivixVideoRequest({
  modelId = VIVIX_DEFAULT_VIDEO_MODEL, prompt = '', negativePrompt = '', seconds, resolution, width, height,
  aspectRatio, imageUrl = null, endImageUrl = null, referenceImageUrls = [], audioUrls = [], audioSec = null, seed,
}) {
  const model = getVivixVideoModel(modelId);
  if (!model) throw refuse(`"${modelId}" is not a Vivix video model PortOS offers`);
  let refs = (Array.isArray(referenceImageUrls) ? referenceImageUrls : []).filter(Boolean);
  const audios = (Array.isArray(audioUrls) ? audioUrls : []).filter(Boolean);
  // Keyframes and references are separate modes: a start frame beside references or audio goes
  // in as image 1, and the prompt says it is the opening frame.
  const frameAsReference = Boolean(imageUrl && (refs.length || audios.length));
  if (frameAsReference && endImageUrl) throw refuse('Vivix cannot combine an end frame with reference images or song audio; remove the end frame or the references');
  if (frameAsReference) { refs = [imageUrl, ...refs]; imageUrl = null; }
  if (refs.length > model.maxReferenceImages) throw refuse(`${model.label} takes at most ${model.maxReferenceImages} reference images (received ${refs.length})`);
  if (audios.length > model.maxReferenceAudio) throw refuse(`${model.label} takes at most ${model.maxReferenceAudio} audio references (received ${audios.length})`);
  const route = refs.length || audios.length ? 'reference' : imageUrl || endImageUrl ? 'frame' : 'text';
  const text = vivixVideoPromptText(prompt, negativePrompt) + (frameAsReference ? `\n${VIVIX_FRAME_ROLE_LINE}` : '');
  if (!text.trim()) throw refuse('Prompt is required');
  const requested = Number(seconds);
  const sec = Number.isFinite(requested) && requested > 0
    ? Math.min(model.duration.max, Math.max(model.duration.min, Math.ceil(requested - 1e-6)))
    : model.duration.defaultSec;
  const tier = model.resolutions.includes(resolution) ? resolution : model.defaultResolution;
  const ratio = pickRatio(model.ratios, aspectRatio, width, height);
  const job = { prompt: text, duration: sec, resolution: tier, ...(ratio ? { aspect_ratio: ratio } : {}) };
  if (imageUrl) job.first_frame_image = imageUrl;
  if (endImageUrl) job.last_frame_image = endImageUrl;
  if (refs.length) job.ref_images = refs.map((url) => ({ url }));
  if (audios.length) job.ref_audios = audios.map((url) => ({ url }));
  const body = { model: model.id, jobs: [job] };
  const seedNum = typeof seed === 'number' ? seed : (typeof seed === 'string' && seed.trim() ? Number(seed) : NaN);
  if (Number.isInteger(seedNum) && seedNum >= model.seed.min && seedNum <= model.seed.max) body.seed = seedNum;
  const estimatedCostUsd = vivixVideoClipQuote({
    modelId: model.id, seconds: sec, resolution: tier, referenceImages: refs.length,
    referenceAudioSec: audios.length ? (Number(audioSec) > 0 ? Number(audioSec) : sec) : 0,
  })?.costUsd ?? null;
  return { model, route, body, seconds: sec, resolution: tier, estimatedCostUsd, frameAsReference };
}

/**
 * A1 avatar video (docs.vivix.ai "Avatar Video Generation", read 2026-12-22): a start
 * frame plus driving audio becomes a lip-synced 720p clip as long as the audio
 * (`POST /v1/videos/generations`). It spends A credits at 2.5 per second (the
 * developers.vivix.ai A-series price table); `usdPerSec` converts at the A1 Starter
 * plan's $19 / 9,000 credits, so it is an estimate. `maxAudioSec` is PortOS's
 * per-take ceiling, the same one-phrase limit the other lip-sync lanes keep.
 */
export const VIVIX_AVATAR_MODEL = Object.freeze({
  id: 'vivix-a1', label: 'Vivix A1 Avatar', ledger: 'A', creditsPerSec: 2.5, usdPerSec: Math.round(2.5 * (19 / 9000) * 1e5) / 1e5,
  resolutions: Object.freeze(['720p', '480p']), defaultResolution: '720p', ratios: Object.freeze(['16:9', '9:16']),
  minAudioSec: 1, maxAudioSec: 30,
});
export const isVivixAvatarModel = (id) => id === VIVIX_AVATAR_MODEL.id;
/** Streaming Avatar: a live session on the A ledger at the same 2.5 credits a second (routes/vivixLive.js). */
export const VIVIX_LIVE_MODEL_ID = 'vivix-a1-stream';

/** The A1 estimate for `seconds` of output: `{ costUsd, credits }`, or null. */
export function vivixAvatarClipQuote(seconds) {
  const sec = Number(seconds);
  if (!(sec > 0)) return null;
  return { costUsd: Math.round(VIVIX_AVATAR_MODEL.usdPerSec * sec * 1e4) / 1e4, credits: Math.round(VIVIX_AVATAR_MODEL.creditsPerSec * sec * 10) / 10 };
}

/** Build one A1 `POST /v1/videos/generations` body; the clip length follows the audio. */
export function buildVivixAvatarRequest({ prompt = '', negativePrompt = '', imageUrl = null, audioUrl = null, resolution, aspectRatio, width, height }) {
  const model = VIVIX_AVATAR_MODEL;
  if (!imageUrl) throw refuse(`${model.label} needs a start frame of the character`);
  if (!audioUrl) throw refuse(`${model.label} needs the audio the character speaks or sings`);
  const text = vivixVideoPromptText(prompt, negativePrompt);
  if (!text.trim()) throw refuse('Prompt is required');
  const tier = model.resolutions.includes(resolution) ? resolution : model.defaultResolution;
  const ratio = pickRatio(model.ratios, aspectRatio, width, height);
  return {
    model, route: 'avatar', resolution: tier,
    body: { model: model.id, prompt: text, first_frame_image: imageUrl, audio: audioUrl, resolution: tier, ...(ratio ? { video_ratio: ratio } : {}) },
  };
}

/** Shot settings shared by the board and server card endpoint. */
export function vivixShotRequestFields(settings, spanSec = null) {
  const saved = hostedClipRequest('vivix', settings);
  const modelId = saved.modelId || VIVIX_DEFAULT_VIDEO_MODEL;
  const model = getVivixVideoModel(modelId);
  const duration = saved.duration ?? Math.max(model?.duration.min || 5, spanSec != null ? Math.ceil(spanSec - 1e-6) : model?.duration.defaultSec || 5);
  if (model && duration > model.duration.max) throw refuse(`${model.label} takes at most ${model.duration.max} seconds; shorten the shot or choose another model`);
  return hostedClipSetFields('vivix', { modelId, duration, resolution: saved.resolution, seed: saved.seed });
}
