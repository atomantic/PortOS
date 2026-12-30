/**
 * Node-safe image/video backend constants + pure helpers.
 *
 * Image/video render-backend constants + pure helpers — the NODE-SAFE half of
 * `imageGenBackends.js`, split out (#3231 Phase 4) so it loads where client-only
 * packages (React and the icon set built on it) are not installed. Nothing here may import React, icons, or any package —
 * the only imports allowed are the dependency-free server leaves below,
 * the same way `Layout.jsx` reads `server/lib/navManifest.js`. Icon metadata
 * and settings-driven backend derivation stay in `imageGenBackends.js`, which
 * re-exports everything below so client consumers keep a single import site.
 *
 * NOTHING here is a hand-copied server fact. The backend / render-target /
 * execution-lane ALPHABETS re-export from `server/lib/generationModes.js` and
 * `server/lib/renderTargets.js`, and the per-backend CAPABILITY literals —
 * input-image caps, the prompt rule, model-override support, the shipped
 * default models/effort, the aspect-ratio alphabets — from
 * `server/lib/image/imageGenCapabilities.js` (#6590). So a backend added or re-probed
 * server-side reaches every client picker in the same commit. A hand-copied
 * alphabet is how fal.ai and Reactor video renders came to be filed under
 * "Local machine" (#6292), and the shipped defaults were free to drift
 * silently until the capability leaf existed. What stays local to this module
 * is only what the CLIENT owns: the form's own slot/strength predicates.
 */

import {
  CLOUD_IMAGE_GEN_MODES,
  CLOUD_VIDEO_GEN_MODES,
  GENERATION_MODE_DESCRIPTIONS as MODE_DESCRIPTIONS,
  GENERATION_MODE_LABELS as MODE_LABELS,
  IMAGE_GEN_MODE,
  MEDIA_JOB_EXECUTION_LANES,
  QUEUEABLE_IMAGE_MODES,
  VIDEO_GEN_MODES,
  mediaJobExecutionLane,
} from '../../../server/lib/generationModes.js';
import {
  RENDER_TARGET,
  RENDER_TARGET_BACKEND_AUTO,
  normalizeRenderPinValue,
} from '../../../server/lib/renderTargets.js';
import {
  assertInputImagesFact,
  resolveQueueImageMode,
  resolveRenderPins,
  resolveRenderTargetPins,
  imageModeCandidates,
  isModeUsable,
  pickUsableMode,
  renderTargetDefaults,
  resolveDefaultImageMode,
} from '../../../server/lib/renderModeLadder.js';
import {
  AGY_IMAGEGEN_DEFAULT_MODEL,
  AGY_IMAGEGEN_IMAGE_MODEL,
  CODEX_IMAGEGEN_DEFAULT_EFFORT,
  CODEX_IMAGEGEN_DEFAULT_MODEL,
  GROK_ASPECT_RATIOS,
  I2I_CAPABLE_MODES,
  LOCAL_IMAGEGEN_DEFAULT_MODEL,
  MODEL_OVERRIDE_CAPABLE_MODES,
  cloudPromptRequired,
  isLocalImageConfigured,
  maxInputImages,
  supportsCloudModelOverride,
} from '../../../server/lib/image/imageGenCapabilities.js';
import {
  IMAGE_RUNTIME_READINESS,
  IMAGE_RUNTIME_REMEDY,
  MOSS_IMAGE_MODEL_ID,
  isSelfManagedLocalImageModelId,
} from '../../../server/lib/image/imageRuntimeRemedies.js';
import {
  FAL_FEATURED_EDIT_MODEL_IDS,
  FAL_FEATURED_IMAGE_MODEL_IDS,
  FAL_IMAGE_DEFAULT_MODEL,
  FAL_IMAGE_FAMILIES,
  FAL_IMAGE_MODEL_IDS,
  FAL_IMAGE_MODEL_OPTIONS,
  falImageFamily,
  falImageModelChoices,
  falImageModelGroups,
  falImagePriceLabel,
  isPlausibleFalEndpointId,
} from '../../../server/lib/falImageModels.js';
import {
  HIGGSFIELD_IMAGE_DEFAULT_MODEL,
  HIGGSFIELD_IMAGE_FAMILIES,
  HIGGSFIELD_IMAGE_MODEL_IDS,
  higgsfieldImageFamily,
} from '../../../server/lib/higgsfieldImageModels.js';
import {
  GOOGLE_IMAGE_DEFAULT_MODEL,
  GOOGLE_IMAGE_FAMILIES,
  GOOGLE_IMAGE_MODEL_IDS,
  googleImageFamily,
  googleImagePriceLabel,
} from '../../../server/lib/googleImageModels.js';
import { localImageReferenceSlots } from '../../../server/lib/localImageInputRules.js';

export {
  // Shipped per-backend defaults, so a UI that displays "the model/effort a job
  // used" resolves an absent value to what actually renders rather than to a
  // blank or to the CLI's own default (which stopped being true when the pins
  // shipped).
  AGY_IMAGEGEN_DEFAULT_MODEL,
  // The image model behind agy's generate_image tool — fixed by Antigravity and
  // NOT selectable by PortOS, surfaced read-only in Settings so the
  // agent-model field can't be mistaken for an image-model picker.
  AGY_IMAGEGEN_IMAGE_MODEL,
  CLOUD_IMAGE_GEN_MODES,
  CODEX_IMAGEGEN_DEFAULT_EFFORT,
  CODEX_IMAGEGEN_DEFAULT_MODEL,
  // Curated fal.ai image families are priced exactly. The picker also offers
  // every listed text-to-image and image-to-image endpoint. A plausible
  // endpoint id can be saved; the server still refuses an id that is neither
  // curated nor in the loaded list before a paid call.
  FAL_FEATURED_EDIT_MODEL_IDS,
  FAL_FEATURED_IMAGE_MODEL_IDS,
  FAL_IMAGE_DEFAULT_MODEL,
  FAL_IMAGE_FAMILIES,
  FAL_IMAGE_MODEL_IDS,
  FAL_IMAGE_MODEL_OPTIONS,
  falImageFamily,
  falImageModelChoices,
  falImageModelGroups,
  falImagePriceLabel,
  // The curated Higgsfield image catalog — same contract as the fal.ai one above.
  HIGGSFIELD_IMAGE_DEFAULT_MODEL,
  HIGGSFIELD_IMAGE_FAMILIES,
  HIGGSFIELD_IMAGE_MODEL_IDS,
  higgsfieldImageFamily,
  // The curated Google image catalog (Gemini image and Imagen 4), keyed by model id.
  GOOGLE_IMAGE_DEFAULT_MODEL,
  GOOGLE_IMAGE_FAMILIES,
  GOOGLE_IMAGE_MODEL_IDS,
  googleImageFamily,
  googleImagePriceLabel,
  isPlausibleFalEndpointId,
  // The ratios grok's image tools accept — the Settings default-ratio picker.
  GROK_ASPECT_RATIOS,
  // Backends that support image-to-image, ordered best-first: what the i2i-only
  // pickers filter through and what `pickI2iMode` walks.
  I2I_CAPABLE_MODES,
  IMAGE_GEN_MODE,
  // The local image-runtime vocabulary the status probe, the renderer's
  // pre-flight refusal and every blocked surface share. A component branches on
  // `IMAGE_RUNTIME_REMEDY.X`, never on the literal string — a hand-copied
  // remedy kind is a button that silently stops matching the server.
  IMAGE_RUNTIME_READINESS,
  IMAGE_RUNTIME_REMEDY,
  MOSS_IMAGE_MODEL_ID,
  isLocalImageConfigured,
  isSelfManagedLocalImageModelId,
  // The local model a blank `imageGen.local.modelId` resolves to, so the
  // Settings Local tab can name the install default instead of showing a blank
  // select whose meaning the user has to guess.
  LOCAL_IMAGEGEN_DEFAULT_MODEL,
  // Cloud CLIs that accept a per-render model override. Use
  // `supportsCloudModelOverride` at branch sites rather than a hand-rolled
  // `mode === CODEX || mode === AGY` disjunction.
  MODEL_OVERRIDE_CAPABLE_MODES,
  RENDER_TARGET,
  RENDER_TARGET_BACKEND_AUTO,
  // The backend alphabet for the video pin controls and the install-wide
  // `settings.videoGen.mode` pin, under the name the pickers already use.
  VIDEO_GEN_MODES as VIDEO_RENDER_MODES,
  // Text-to-image always needs a prompt; with an input image it depends on
  // whether the backend's tool lists the prompt as required. Gating the
  // Generate button on the server's own predicate keeps the button from
  // enabling a render `prepareParams` then 400s.
  cloudPromptRequired,
  // How many input images (init image + reference slots, combined) a backend's
  // tool accepts — null when its schema declares no maximum.
  maxInputImages,
  normalizeRenderPinValue,
  supportsCloudModelOverride,
  // The image-gen mode resolution ladder (#6815) — the SAME resolver every
  // server surface dispatches through, so a client display of "what will Auto
  // resolve to" can't hand-copy the ladder and drift from it. See
  // `server/lib/renderModeLadder.js` for the fall-through semantics (a pin is
  // a preference, not a guarantee) and the candidate-order contract.
  imageModeCandidates,
  resolveQueueImageMode,
  resolveRenderTargetPins,
  isModeUsable,
  pickUsableMode,
  renderTargetDefaults,
  // The install default every unpinned resolver above starts from (#23018).
  resolveDefaultImageMode,
  // Every resolver above takes a required `needsInputImages` boolean (#23018).
  assertInputImagesFact,
};

export { MODE_DESCRIPTIONS, MODE_LABELS };

// The Media Gen Settings → Defaults rows are `RENDER_TARGET_OPTIONS`, declared beside the alphabet in `server/lib/renderTargets.js`.
export { RENDER_TARGET_OPTIONS } from '../../../server/lib/renderTargets.js';

// True when a video backend renders in a provider's cloud rather than on the
// local accelerator.
export const isCloudVideoMode = (mode) => CLOUD_VIDEO_GEN_MODES.includes(mode);

// Keep the existing picker order, with External appended as a text-only choice.
export const IMAGE_PIN_MODES = Object.freeze([
  ...QUEUEABLE_IMAGE_MODES.filter((mode) => ![IMAGE_GEN_MODE.GEMINI, IMAGE_GEN_MODE.EXTERNAL].includes(mode)),
  IMAGE_GEN_MODE.GEMINI,
  IMAGE_GEN_MODE.EXTERNAL,
]);

export { RUNWAY_IMAGE_DISCLOSURE, RUNWAY_IMAGE_MODELS, RUNWAY_IMAGE_DEFAULT_MODEL, RUNWAY_IMAGE_MODEL_IDS, getRunwayImageModel } from '../../../server/lib/runwayImageModels.js';

// The Higgsfield picker rows — one per family, keyed by its text-to-image
// endpoint; the provider switches to the edit endpoint when a render carries images.
export const HIGGSFIELD_IMAGE_MODEL_OPTIONS = Object.freeze(HIGGSFIELD_IMAGE_FAMILIES.map((family) => Object.freeze({
  id: family.textEndpoint,
  label: `${family.label} (${family.maxInputImages ? `up to ${family.maxInputImages} ref${family.maxInputImages === 1 ? '' : 's'}` : 'text only'})`,
})));

// The Google picker rows — one per model, labeled with price and reference cap.
export const GOOGLE_IMAGE_MODEL_OPTIONS = Object.freeze(GOOGLE_IMAGE_FAMILIES.map((family) => {
  const price = googleImagePriceLabel(family);
  const refs = family.maxInputImages ? `up to ${family.maxInputImages} refs` : 'text only';
  return Object.freeze({ id: family.id, label: `${family.label} (${price ? `${price}, ` : ''}${refs})` });
}));

// True for a cloud-CLI backend: one that picks model/steps/seed internally,
// runs through the media queue's parallel cloud lane, and needs a prompt for
// text-to-image. Use this instead of hand-rolled `mode === CODEX || mode ===
// GROK` disjunctions.
export const isCloudCliMode = (mode) => CLOUD_IMAGE_GEN_MODES.includes(mode);

/**
 * The client-side counterpart of the server's `renderTargetDefaults`
 * (`lib/renderModeLadder.js`, re-exported above) — one surface's saved
 * `settings.renderDefaults` pin, re-keyed to the flat `imageMode`/`imageModelId`
 * shape `renderPinLadder` consumes so a target pin and a record pin are the
 * same kind of thing. Its input is the settings payload the client already
 * holds, so this reads that object directly rather than calling
 * `renderTargetDefaults` itself, which returns the fuller
 * `{imageMode, imageModel, videoMode, videoModel}` shape `pickUsableMode` /
 * `imageModeCandidates` consume — not `renderPinLadder`'s pin-source shape.
 */
export const renderTargetPin = (settings, target) => ({
  imageMode: settings?.renderDefaults?.[target]?.imageMode ?? null,
  imageModelId: settings?.renderDefaults?.[target]?.imageModel ?? null,
});

/**
 * The mode a Pipeline / Writers Room form should show: the backend the server's queue resolver
 * picks when the surface's stored mode is the request, so a mode that cannot run falls through to
 * a free backend before a paid one (#26233). A stored External stays exact (dispatch reports a
 * missing endpoint). `hostedFirst` keeps the comic-page rule: with no saved install mode, an
 * enabled hosted backend comes before local.
 */
export function resolveStoredImageMode(storedMode, settings, { hostedFirst = false } = {}) {
  if (hostedFirst && !settings?.imageGen?.mode && storedMode !== IMAGE_GEN_MODE.EXTERNAL) return pickUsableMode(settings, [storedMode]);
  return resolveQueueImageMode(storedMode, settings, { needsInputImages: false });
}

/**
 * The local model a render resolves to when nothing else names one — the
 * client mirror of the tail of the server's `selectLocalImageModel`
 * (`settings.imageGen.local.modelId`, then `LOCAL_IMAGEGEN_DEFAULT_MODEL`).
 *
 * Every surface that is not the Pipeline visual form has to read THIS rather
 * than `settings.pipeline.imageGen.modelId`: that key is the Pipeline form's
 * own sticky state, so a model picked once on a comic page followed the Decks
 * "Renders on Local · …" summary around and named a model a deck render would
 * never actually use — the server has always read the install pin here.
 */
export const installLocalModelId = (settings) => (
  normalizeRenderPinValue(settings?.imageGen?.local?.modelId) || LOCAL_IMAGEGEN_DEFAULT_MODEL
);

/**
 * The option list + blank-option label a local-image-model `<select>` needs.
 *
 * A pin the live catalog no longer lists (model rotated out, or this machine
 * stopped being compatible) still has to render as the selected option —
 * otherwise the select paints blank, reads as "use the default", and the next
 * save silently drops a pin the server is still honouring.
 *
 * @param {Array<{id:string,name?:string}>|null} models - Catalog; `null` while it loads.
 * @param {string|null} pinned - Currently selected id ('' / null = no pin).
 * @param {string} [fallbackId] - What a blank pin resolves to on this surface.
 * @returns {{options: Array<{id:string,name?:string}>, fallbackLabel: string}}
 */
export function localModelSelectOptions(models, pinned, fallbackId = LOCAL_IMAGEGEN_DEFAULT_MODEL) {
  const orphaned = pinned && models !== null && !models.some((m) => m.id === pinned);
  return {
    options: orphaned
      ? [{ id: pinned, name: `${pinned} (unavailable on this machine)` }, ...models]
      : models ?? [],
    fallbackLabel: models?.find((m) => m.id === fallbackId)?.name || fallbackId,
  };
}

/**
 * Resolve the effective render pin from an ordered ladder of pin sources — the
 * client-side counterpart of the server's `resolveRenderTargetConfig` (#3231), minus the
 * explicit-per-request rung the caller owns. Pass sources highest-priority
 * first, which for every surface is: the record's own pin (`recordRenderPin`'s
 * `imageMode`/`imageModelId`), then the target's `renderTargetPin(settings, target)`.
 *
 * This is a compatibility wrapper over the shared pure pin resolver. Model
 * inheritance follows lower pins on the same usable backend. The optional
 * backend list gates previews; null means the list has not loaded yet.
 *
 * @param {Array<object|null>} sources - Pin sources, highest priority first.
 * @param {Array<{id:string}>|null} [availableBackends] - Enabled backends, or null.
 * @returns {{mode: string|null, modelId: string|null}} The first usable pin.
 */
export function renderPinLadder(sources, availableBackends = null) {
  const { mode, modelId } = resolveRenderPins(sources, {
    usable: (candidate) => candidate === IMAGE_GEN_MODE.EXTERNAL || !Array.isArray(availableBackends)
      || availableBackends.some((backend) => backend.id === candidate),
  });
  return { mode, modelId };
}

/**
 * Fold `renderPinLadder`'s result over a settings-derived per-render config.
 *
 * Returns `cfg` BY IDENTITY when no pin applies — every consumer passes this
 * cfg down as a prop, so an unconditional spread would churn a re-render for
 * every unpinned record.
 *
 * @param {object} cfg - Settings-derived config (`readPipelineImageSettings` shape).
 * @param {Array<object|null>} sources - Pin sources, highest priority first.
 * @param {Array<{id:string}>|null} [availableBackends] - Enabled backends, or null.
 * @returns {object} `cfg` unchanged when there's no usable pin, else a pinned copy.
 */
export function applyRecordRenderPin(cfg, sources, availableBackends = null) {
  const { mode, modelId } = renderPinLadder(sources, availableBackends);
  if (!mode) return cfg;
  const isLocal = mode === IMAGE_GEN_MODE.LOCAL;
  return {
    ...cfg,
    mode,
    // The pinned model lands on the knob that backend actually reads: local
    // diffusion takes `modelId`, an override-capable cloud CLI takes
    // `cloudModel`. The other is nulled rather than omitted — `cfg` arrives
    // spread in with a settings-derived local `modelId`, which would otherwise
    // ride along into a cloud render.
    modelId: isLocal ? (modelId || cfg?.modelId) : null,
    cloudModel: !isLocal && supportsCloudModelOverride(mode) ? modelId : null,
  };
}

// Human-facing name for a backend ('Local', 'Codex', 'Grok', 'Gemini via Agy', 'External').
// Shared so label ladders (`isCodex ? 'Codex model' : …`) don't re-type what
// MODE_LABELS already holds and grow a branch per backend.
export const modeLabel = (mode) => MODE_LABELS[mode] || mode || '';

/** The backends one record or render can be pinned to, after the `''` choice named `autoLabel` that pins none. */
export const imagePinOptions = (autoLabel) => [{ value: '', label: autoLabel }, ...IMAGE_PIN_MODES.map((mode) => ({ value: mode, label: modeLabel(mode) }))];

// True when a mode can run image-to-image.
export const isI2iCapableMode = (mode) => I2I_CAPABLE_MODES.includes(mode);

// THE one lane read for a projected media job: the server's classification
// when it is there, and otherwise the scheduler's own `mediaJobExecutionLane`
// re-run over the projection — the only client-side work is reading
// "federated" off the projected `renderer` field. The fallback is not routine
// version skew (the bundle is served by the install whose API it calls): it
// covers the window where a rebuilt client is already being served by a server
// process that has not restarted yet, and a replayed/hand-edited response.
export const mediaJobLane = (job) => (
  MEDIA_JOB_EXECUTION_LANES.includes(job?.executionLane)
    ? job.executionLane
    : mediaJobExecutionLane({ kind: job?.kind, mode: job?.params?.mode, remote: job?.renderer === 'remote' })
);

// Pick the best available i2i backend from a list of `{ id }` backends,
// preferring local (its form exposes strength + LoRAs), then codex, grok, agy.
// Returns null when none is installed.
export function pickI2iMode(backends) {
  for (const mode of I2I_CAPABLE_MODES) {
    if (backends.some((b) => b.id === mode)) return mode;
  }
  return null;
}

/**
 * How many reference slots the form should offer for `mode`.
 *
 * The client half of the server's input-image cap: a cloud CLI's tool caps the
 * COMBINED count, so an init image eats one of its slots — the same "init image
 * leads" rule `resolveInputImages` applies server-side, predicted here so the
 * form never offers a slot the backend would drop. A backend that declares no
 * cap gets `maxSlots`. A local model takes its `localImageInputLimits`
 * (`localLimits`) through `localImageReferenceSlots`.
 */
export function referenceSlotsFor(mode, {
  hasInitImage = false, maxSlots = 4, localLimits = null, cloudModelId = null,
} = {}) {
  if (mode === IMAGE_GEN_MODE.LOCAL) {
    return localLimits ? localImageReferenceSlots(localLimits, { hasInitImage, maxSlots }) : 0;
  }
  if (!isCloudCliMode(mode)) return 0;
  // `cloudModelId` refines the cap for backends whose limits vary by model.
  const cap = maxInputImages(mode, cloudModelId) ?? Infinity;
  return Math.max(0, Math.min(maxSlots, cap - (hasInitImage ? 1 : 0)));
}

// Backends that honor a NUMERIC per-reference strength. Only the local FLUX.2
// runner does (its K/V reference-attention scales each reference's V slice by
// its weight); the cloud CLIs expose no such knob, so their forms must not show
// a slider that does nothing. The single init image is the exception — its
// strength maps to a fidelity PHRASE in the cloud prompts (describeFidelity),
// so that slider stays meaningful everywhere.
export const supportsReferenceStrength = (mode) => mode === IMAGE_GEN_MODE.LOCAL;
