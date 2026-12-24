/**
 * Image-gen mode resolution ladder: the pure "which backend actually renders" resolver shared by every server surface AND the client (#6815).
 *
 * Dependency-free leaf (imports only the dependency-free `generationModes.js`, `imageGenCapabilities.js` and `renderTargets.js`, as `client/src/lib/imageGenModes.js` does) so the browser can import it; `VisualGenSettings.jsx` once hand-copied the ladder for its "Auto → …" label and drifted
 * (#3231 added a per-record pin and a per-render-target pin the copy never got). `services/imageGen/cloudProviderConfig.js` re-exports `isModeUsable` / `pickUsableMode` / `renderTargetDefaults`; this is where they're defined, along with the per-target install rung and the queue resolver (`resolveQueueImageMode`) built on the install default (`resolveDefaultImageMode`, re-exported here) (#23018; table test in `client/src/lib/pipelineImageDefaults.test.js`).
 * Fall-through semantics: every candidate is a PREFERENCE, not a guarantee; a pin naming a backend that is disabled, removed or never enabled falls through to the next candidate rather than failing the render (see `pickUsableMode`).
 * NOT a preference: a caller's own explicit per-request mode (an API body's `mode`, or a non-"auto" `genConfig.imageMode`), which callers prepend ahead of `imageModeCandidates`' output since "usable or reject" there is their contract.
 */

import {
  CLOUD_IMAGE_GEN_MODES,
  IMAGE_GEN_MODE,
  METERED_IMAGE_GEN_MODES,
  QUEUEABLE_IMAGE_MODES,
  configuredSdUrl,
} from './generationModes.js';
import { isEditCapableMode, resolveDefaultImageMode } from './image/imageGenCapabilities.js';
import { RENDER_TARGET, normalizeRenderPinValue, recordRenderPin } from './renderTargets.js';

/** Hosted backends require opt-in. External uses the configured SD API endpoint. */
export function isModeUsable(settings, mode) {
  if (!QUEUEABLE_IMAGE_MODES.includes(mode)) return false;
  if (mode === IMAGE_GEN_MODE.LOCAL) return true;
  if (mode === IMAGE_GEN_MODE.EXTERNAL) {
    const endpoint = URL.parse(configuredSdUrl(settings) || '');
    return endpoint?.protocol === 'http:' || endpoint?.protocol === 'https:';
  }
  return settings?.imageGen?.[mode]?.enabled === true;
}

export { resolveDefaultImageMode };

// Comic pages render far better on a hosted backend than on local diffusion, so with no SAVED
// install mode the pipeline-visual surface lets `pickUsableMode`'s hosted → local tail choose
// instead of the derived install default (`services/pipeline/visualStageHelpers.js` rule 5,
// mirrored by `readPipelineImageSettings`' codex-first default). Kept deliberately in #23018.
const HOSTED_FIRST_TARGETS = Object.freeze([RENDER_TARGET.PIPELINE_VISUAL]);

/**
 * Every entry that can reach the derived install default takes `needsInputImages` as an explicit
 * boolean: does this request carry input images (init, references, edit source, mask, style
 * references, conditioning), or is the surface always reference-driven? A caller that does not
 * decide would silently get a backend that drops its images (#23018), so omitting it is a
 * programmer error in every environment.
 */
export function assertInputImagesFact(fn, needsInputImages) {
  if (typeof needsInputImages !== 'boolean') {
    throw new TypeError(`${fn}: needsInputImages must be an explicit boolean (does this request carry input images?)`);
  }
}

/**
 * The install rung for one request (#23018): the SAVED mode always; otherwise the derived
 * `resolveDefaultImageMode` when it can run this request, else null (no rung: the caller's
 * pre-#23018 unset-mode ladder decides, so nothing moves to a backend main never picked).
 * The derived default is skipped on a hosted-first target, when it cannot run (External with
 * no endpoint, i.e. nothing configured), and when the request carries input images and the
 * derived backend takes none (`isEditCapableMode`). The derived default is never a metered
 * provider: it is external, local or one of codex/grok/agy.
 */
function installImageMode(settings, target, needsInputImages) {
  const saved = settings?.imageGen?.mode;
  if (saved) return saved;
  if (HOSTED_FIRST_TARGETS.includes(target)) return null;
  const derived = resolveDefaultImageMode(settings);
  if (!isModeUsable(settings, derived)) return null;
  return needsInputImages && !isEditCapableMode(derived) ? null : derived;
}

const withoutSavedMode = (settings) => ({ ...settings, imageGen: { ...settings?.imageGen, mode: null } });

/**
 * The install rung for a surface that takes a usable fallback (#26101). A saved provider that cannot
 * run (switched off, or External with no URL, #26233) counts as no saved mode, and any free backend
 * that can run the request comes before `pickUsableMode`'s tail, so a paid provider the user never
 * chose renders only when nothing free can. A surface without the fallback reads `installImageMode`
 * and refuses the saved one.
 */
function fallbackInstallMode(settings, target, needsInputImages) {
  const install = installImageMode(settings, target, needsInputImages);
  if (HOSTED_FIRST_TARGETS.includes(target)) return install;
  if (install && isModeUsable(settings, install)) return install;
  const unsaved = withoutSavedMode(settings);
  // Local is always "usable", so ask the derived default whether its settings alone name a runtime.
  const localReady = resolveDefaultImageMode({ imageGen: { local: settings?.imageGen?.local } }) === IMAGE_GEN_MODE.LOCAL;
  return installImageMode(unsaved, target, needsInputImages)
    ?? CLOUD_IMAGE_GEN_MODES.find((mode) => !METERED_IMAGE_GEN_MODES.includes(mode) && isModeUsable(settings, mode))
    ?? (localReady ? IMAGE_GEN_MODE.LOCAL : null);
}

/** First usable mode from an ordered candidate list, falling back to the cloud providers (`CLOUD_IMAGE_GEN_MODES` order) then local. A pin to a DISABLED backend falls through (the enforceRenderBackendPin contract); LOCAL is always usable, so the tail resolves. */
export function pickUsableMode(settings, candidates = []) {
  const ordered = [...candidates, ...CLOUD_IMAGE_GEN_MODES, IMAGE_GEN_MODE.LOCAL];
  return ordered.find((m) => m && isModeUsable(settings, m)) || IMAGE_GEN_MODE.LOCAL;
}

/**
 * The queue-capable image mode for a render request: the per-request override (a cloud backend only while enabled), else the install default when it can run (a saved External with an endpoint included), else the `pickUsableMode` tail.
 * A requested External stays exact so callers can report a missing endpoint or unsupported inputs.
 * The install rung is `fallbackInstallMode`'s. External takes no input images, so for a request that
 * carries them a saved External counts as no saved mode; it is honoured for a text-only request.
 */
export function resolveQueueImageMode(requested, settings, { needsInputImages } = {}) {
  assertInputImagesFact('resolveQueueImageMode', needsInputImages);
  if (requested === IMAGE_GEN_MODE.LOCAL || requested === IMAGE_GEN_MODE.EXTERNAL) return requested;
  if (CLOUD_IMAGE_GEN_MODES.includes(requested) && isModeUsable(settings, requested)) return requested;
  const savedTakesNoImages = needsInputImages && settings?.imageGen?.mode === IMAGE_GEN_MODE.EXTERNAL;
  return pickUsableMode(settings, [fallbackInstallMode(savedTakesNoImages ? withoutSavedMode(settings) : settings, null, needsInputImages)]);
}

/** The user's saved per-surface pins for one render target (#3231 Phase 2), `settings.renderDefaults[target]` normalized: the `'auto'` sentinel and blanks collapse to null ("no pin"). */
export function renderTargetDefaults(settings, target) {
  const d = settings?.renderDefaults?.[target] || {};
  return {
    imageMode: normalizeRenderPinValue(d.imageMode),
    imageModel: normalizeRenderPinValue(d.imageModel),
    videoMode: normalizeRenderPinValue(d.videoMode),
    videoModel: normalizeRenderPinValue(d.videoModel),
  };
}

/**
 * The image-mode candidate order for every "auto-resolve a backend" caller, declared ONCE so a new rung can't drift between the server resolver and a UI's display of it (#6815):
 *   1. `record`'s own persisted pin (a series/universe/sprite's `imageMode`); 2. the render target's saved `renderDefaults` pin (#3231 Phase 2); 3. the install default (`fallbackInstallMode`; the saved mode only, for a hosted-first target).
 * `record` is optional. Usability gating (`pickUsableMode`/`isModeUsable`) happens when the caller resolves the list, not here; the caller's explicit per-request override isn't part of this list: `pickUsableMode(settings, [explicitMode, ...imageModeCandidates(...)])`.
 */
export function imageModeCandidates(settings, target, record = null, { needsInputImages } = {}) {
  assertInputImagesFact('imageModeCandidates', needsInputImages);
  return [
    recordRenderPin(record).mode,
    renderTargetDefaults(settings, target).imageMode,
    fallbackInstallMode(settings, target, needsInputImages),
  ];
}

/** Pure pin projection shared by browser previews and server dispatch: a mode-only pin inherits models from lower pins on the SAME usable backend; keeps all candidates so local catalog/hardware validation can skip stale pins. */
export function resolveRenderPins(sources, { mode = null, usable = () => true } = {}) {
  const pins = sources.map(recordRenderPin).filter((pin) => pin.mode && usable(pin.mode));
  const finalMode = mode || pins[0]?.mode || null;
  const modelCandidates = pins.filter((pin) => pin.mode === finalMode)
    .map((pin) => pin.modelId).filter(Boolean);
  return { mode: finalMode, modelId: modelCandidates[0] || null, modelCandidates };
}

/** Resolve preferences without filesystem, catalog, or provider dependencies. */
export function resolveRenderTargetPins(settings, target, {
  mode = null, model = null, recordMode = null, recordModel = null, fallbackMode = null,
  usableInstallFallback = false, needsInputImages,
} = {}) {
  assertInputImagesFact('resolveRenderTargetPins', needsInputImages);
  const defaults = renderTargetDefaults(settings, target);
  const sources = [
    { imageMode: recordMode, imageModelId: recordModel },
    { imageMode: defaults.imageMode, imageModelId: defaults.imageModel },
  ];
  // Keep an explicit saved External pin even when the endpoint was removed.
  // Dispatch can then report the missing endpoint before sending the prompt.
  const usable = (candidate) => candidate === IMAGE_GEN_MODE.EXTERNAL || isModeUsable(settings, candidate);
  const pin = resolveRenderPins(sources, { usable });
  const installMode = installImageMode(settings, target, needsInputImages);
  // A saved cloud preference may outlive its enable toggle: opt-in callers take
  // `fallbackInstallMode`'s answer, batch callers keep it exact so they can skip it; a saved
  // External stays exact so dispatch reports a missing endpoint. With no install rung, opt-in
  // callers do the same when a hosted backend is enabled, then each caller's own `fallbackMode` (its declared "nothing resolved" answer:
  // External for an immediate "configure this" refusal, local for image-input surfaces, or
  // none for callers that refuse a null route themselves).
  const needsUsableFallback = installMode
    ? CLOUD_IMAGE_GEN_MODES.includes(installMode) && !usable(installMode)
    : CLOUD_IMAGE_GEN_MODES.some(usable);
  const installFallback = usableInstallFallback && needsUsableFallback
    ? pickUsableMode(settings, [fallbackInstallMode(settings, target, needsInputImages)]) : installMode;
  const finalMode = mode || pin.mode || installFallback || fallbackMode;
  const resolved = resolveRenderPins(sources, { mode: finalMode, usable });
  const requestedModel = typeof model === 'string' && model.trim() ? model.trim() : null;
  return { ...resolved, modelId: requestedModel || resolved.modelId };
}
