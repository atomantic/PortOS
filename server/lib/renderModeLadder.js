/**
 * Image-gen mode resolution ladder: the pure "which backend actually renders" resolver shared by every server surface AND the client (#6815).
 *
 * Dependency-free leaf (imports only `generationModes.js` and `renderTargets.js`, as `client/src/lib/imageGenModes.js` does) so the browser can import it; `VisualGenSettings.jsx` once hand-copied the ladder for its "Auto → …" label and drifted
 * (#3231 added a per-record pin and a per-render-target pin the copy never got). `services/imageGen/cloudProviderConfig.js` re-exports `isModeUsable` / `pickUsableMode` / `renderTargetDefaults`; this is where they're defined, along with the install default (`resolveDefaultImageMode`) and the queue resolver (`resolveQueueImageMode`) every unpinned surface starts from (#23018; table test in `client/src/lib/pipelineImageDefaults.test.js`).
 * Fall-through semantics: every candidate is a PREFERENCE, not a guarantee; a pin naming a backend that is disabled, removed or never enabled falls through to the next candidate rather than failing the render (see `pickUsableMode`).
 * NOT a preference: a caller's own explicit per-request mode (an API body's `mode`, or a non-"auto" `genConfig.imageMode`), which callers prepend ahead of `imageModeCandidates`' output since "usable or reject" there is their contract.
 */

import {
  CLOUD_IMAGE_GEN_MODES,
  IMAGE_GEN_MODE,
  QUEUEABLE_IMAGE_MODES,
  configuredSdUrl,
} from './generationModes.js';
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

// Cloud CLI backends in the order an unset install prefers them (#21639).
const UNSET_MODE_CLI_PREFERENCE = Object.freeze([IMAGE_GEN_MODE.CODEX, IMAGE_GEN_MODE.GROK, IMAGE_GEN_MODE.AGY]);

/**
 * THE install default image backend (#21639, #23018): every unpinned resolver (the ladder below, the queue resolver, the browser previews) starts from it, so one settings blob names one backend.
 * Reads stored settings only (no process/network probe) so server and client agree: stored mode, else external when an SD API URL is stored, else local when a python runtime is configured,
 * else the first enabled of codex/grok/agy, else external (the Image Gen page then shows its "No SD API URL configured" guidance; queueing resolvers fall through to a runnable backend).
 */
export function resolveDefaultImageMode(settings) {
  const ig = settings?.imageGen || {};
  if (ig.mode) return ig.mode;
  if (configuredSdUrl(settings)) return IMAGE_GEN_MODE.EXTERNAL;
  if (ig.local?.pythonPath) return IMAGE_GEN_MODE.LOCAL;
  return UNSET_MODE_CLI_PREFERENCE.find((m) => ig[m]?.enabled === true) || IMAGE_GEN_MODE.EXTERNAL;
}

/** First usable mode from an ordered candidate list, falling back to the cloud providers (`CLOUD_IMAGE_GEN_MODES` order) then local. A pin to a DISABLED backend falls through (the enforceRenderBackendPin contract); LOCAL is always usable, so the tail resolves. */
export function pickUsableMode(settings, candidates = []) {
  const ordered = [...candidates, ...CLOUD_IMAGE_GEN_MODES, IMAGE_GEN_MODE.LOCAL];
  return ordered.find((m) => m && isModeUsable(settings, m)) || IMAGE_GEN_MODE.LOCAL;
}

/**
 * The queue-capable image mode for a render request: the per-request override (a cloud backend only while enabled), else the install default when it can run (a saved External with an endpoint included), else the `pickUsableMode` tail.
 * A requested External stays exact so callers can report a missing endpoint or unsupported inputs.
 */
export function resolveQueueImageMode(requested, settings) {
  if (requested === IMAGE_GEN_MODE.LOCAL || requested === IMAGE_GEN_MODE.EXTERNAL) return requested;
  if (CLOUD_IMAGE_GEN_MODES.includes(requested) && isModeUsable(settings, requested)) return requested;
  return pickUsableMode(settings, [resolveDefaultImageMode(settings)]);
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
 *   1. `record`'s own persisted pin (a series/universe/sprite's `imageMode`); 2. the render target's saved `renderDefaults` pin (#3231 Phase 2); 3. the install default (`resolveDefaultImageMode`, #23018; the saved mode only, for a hosted-first target).
 * `record` is optional. Usability gating (`pickUsableMode`/`isModeUsable`) happens when the caller resolves the list, not here; the caller's explicit per-request override isn't part of this list: `pickUsableMode(settings, [explicitMode, ...imageModeCandidates(...)])`.
 */
export function imageModeCandidates(settings, target, record = null) {
  return [
    recordRenderPin(record).mode,
    renderTargetDefaults(settings, target).imageMode,
    HOSTED_FIRST_TARGETS.includes(target) ? settings?.imageGen?.mode : resolveDefaultImageMode(settings),
  ];
}

// Comic pages render far better on a hosted backend than on local diffusion, so with no SAVED
// install mode the pipeline-visual surface lets `pickUsableMode`'s hosted → local tail choose
// instead of the derived install default (`services/pipeline/visualStageHelpers.js` rule 5,
// mirrored by `readPipelineImageSettings`' codex-first default). Kept deliberately in #23018.
const HOSTED_FIRST_TARGETS = Object.freeze([RENDER_TARGET.PIPELINE_VISUAL]);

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
  mode = null, model = null, recordMode = null, recordModel = null, usableInstallFallback = false,
} = {}) {
  const defaults = renderTargetDefaults(settings, target);
  const sources = [
    { imageMode: recordMode, imageModelId: recordModel },
    { imageMode: defaults.imageMode, imageModelId: defaults.imageModel },
  ];
  // Keep an explicit saved External pin even when the endpoint was removed.
  // Dispatch can then report the missing endpoint before sending the prompt.
  const usable = (candidate) => candidate === IMAGE_GEN_MODE.EXTERNAL || isModeUsable(settings, candidate);
  const pin = resolveRenderPins(sources, { usable });
  const installMode = resolveDefaultImageMode(settings);
  // A DERIVED default that cannot run (External with no endpoint: nothing is
  // configured) falls through the usable ladder like `pickUsableMode`. A
  // SAVED cloud mode may outlive its enable toggle: opt-in callers fall
  // through, batch callers keep it exact so they can skip the disabled backend;
  // a saved External stays exact so dispatch reports the missing endpoint.
  const derivedUnusable = !settings?.imageGen?.mode && !isModeUsable(settings, installMode);
  const savedCloudDisabled = CLOUD_IMAGE_GEN_MODES.includes(installMode) && !usable(installMode);
  const installFallback = derivedUnusable || (usableInstallFallback && savedCloudDisabled)
    ? pickUsableMode(settings) : installMode;
  const finalMode = mode || pin.mode || installFallback;
  const resolved = resolveRenderPins(sources, { mode: finalMode, usable });
  const requestedModel = typeof model === 'string' && model.trim() ? model.trim() : null;
  return { ...resolved, modelId: requestedModel || resolved.modelId };
}
