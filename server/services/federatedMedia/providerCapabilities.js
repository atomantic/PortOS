/** Discover locally runnable media capabilities for configured federation routes. */

import { totalmem, freemem } from 'node:os';
import { evaluateHardwareRequirements } from '../../lib/systemCapabilities.js';
import { supportsSourceAudioWindow } from './sourceAudio.js';
import { findCachedRepoFiles, inspectModelCache } from '../../lib/hfCache.js';
import { getImageModels, getVideoModels, isEditOnly, isFlux2, repoForModel, requiredModelCacheGroups } from '../../lib/mediaModels.js';
import { IMAGE_RUNTIME_REMEDY } from '../../lib/image/imageRuntimeRemedies.js';
import { imageRuntimeFor } from '../imageGen/isolatedRuntimes.js';
import { usesDiffusersRunner } from '../../lib/runners.js';
import {
  FEDERATED_MEDIA_ASSET_MAX_BYTES,
  FEDERATED_MEDIA_ASSET_MAX_COUNT,
  FEDERATED_MEDIA_ASSET_MIME_TYPES,
  FEDERATED_MEDIA_FEATURES,
  FEDERATED_MEDIA_MAX_VIDEO_FRAMES,
  FEDERATED_MEDIA_STALE_AFTER_MS,
  FEDERATED_MEDIA_WIRE_VERSION,
  KNOWN_MEDIA_KINDS,
} from '../../lib/federatedMediaWire.js';
import { resolveVideoSupportedModes } from '../../lib/video/videoModeProfiles.js';
import { gpuReservationState } from '../gpuReservation.js';
import { getSettings } from '../settings.js';
import { isVideoModelHeld } from '../mediaJobQueue/index.js';
import { listMusicEngineCapabilities, musicEngineReadinessReason } from '../musicEngineCapabilities.js';
import { BYOV_VIDEO_RUNTIMES, isByovRuntimeReady } from '../videoGen/runtimes.js';
import { activeQueueSnapshot } from './providerCapacity.js';

const requiresConfiguredPython = (kind, model) => {
  if (kind === 'image') return !imageRuntimeFor(model) && !isFlux2(model) && !usesDiffusersRunner(model);
  if (kind === 'video') return !BYOV_VIDEO_RUNTIMES.has(model?.runtime);
  return false;
};

/**
 * Which conditioning slots this model can actually fill, and whether it can
 * render at all without one (ADR
 * docs/decisions/2026-08-22-federated-media-input-assets.md rule 1).
 *
 * Derived from what the LOCAL RUNNER accepts, not from a wish list: only the
 * FLUX.2 branch of imageGen/local.js passes `--reference-image`, and a video
 * model's start/end frame slots follow its declared `supportedModes`. Offering
 * a role the runner would drop is how a render silently comes back
 * unconditioned.
 *
 * @returns {{roles: string[], required: boolean}|null} `null` when this model
 *   takes no conditioning at all.
 */
function federatedInputProfile(kind, model) {
  if (!model) return null;
  if (kind === 'image') {
    const runtime = imageRuntimeFor(model);
    if (runtime) return runtime.inputRoles.length ? { roles: [...runtime.inputRoles], required: false } : null;
    if (model.supportsImg2Img === false) return null;
    return {
      roles: isFlux2(model) ? ['initImage', 'referenceImages'] : ['initImage'],
      // An edit-only model has nothing to edit without one.
      required: isEditOnly(model),
    };
  }
  if (kind === 'video') {
    // Through the registry resolver, not a local Array.isArray fallback: it is
    // the single documented answer to "which modes does this model support?",
    // and its undeclared-model fallback is the OPPOSITE of a naive null (see
    // server/services/videoGen/modeContract.js, which rules against restating
    // this).
    const modes = resolveVideoSupportedModes(model);
    if (!Array.isArray(modes) || modes.length === 0) return null;
    const roles = [];
    if (modes.includes('image') || modes.includes('fflf') || modes.includes('a2v')) roles.push('sourceImage');
    if (modes.includes('fflf')) roles.push('lastImage');

    if (!roles.length) return null;
    return { roles, required: !modes.includes('text') };
  }
  return null;
}

// Do not advertise a catalog model this contract cannot drive; otherwise the
// provider accepts the job, persists it, and only rejects it after a worker
// starts. Since conditioning images cross, "can render text-only" is no longer
// the bar — a model that needs an init image is advertisable, carrying
// `inputAssets.required` so a consumer knows to send one. An older consumer
// blind to that field submits text-only and gets a typed
// MEDIA_PROVIDER_INPUT_REQUIRED at admission rather than a stalled job.
//
// That leaves only VIDEO with anything to reject here: every image model is now
// drivable (an edit-only one via its init image), so the old `isEditOnly` filter
// is gone rather than kept as a condition that can no longer be false. A video
// model with declared modes but neither `text` nor a frame slot has no way in.
const supportsFederatedInput = (kind, model) => {
  if (kind !== 'video') return true;
  const modes = resolveVideoSupportedModes(model);
  return modes.some((mode) => ['text', 'image', 'fflf'].includes(mode)) || supportsSourceAudioWindow(model);
};

// The capability's input-asset block. Limits only — never a filename, digest, or
// anything derived from a prompt (ADR 2026-08-20 rule 3 still governs status).
const federatedInputAssetsBlock = (kind, model) => {
  const profile = federatedInputProfile(kind, model);
  if (!profile) return null;
  return {
    maxBytes: FEDERATED_MEDIA_ASSET_MAX_BYTES,
    maxCount: FEDERATED_MEDIA_ASSET_MAX_COUNT,
    mimeTypes: FEDERATED_MEDIA_ASSET_MIME_TYPES.filter((mime) => mime.startsWith('image/')),
    roles: profile.roles,
    required: profile.required,
  };
};

const inspectFederatedModelCache = async (model, repo) => {
  const revision = model?.revision ? { revision: model.revision } : undefined;
  const base = repo
    ? await inspectModelCache(repo, revision).catch(() => ({ cached: false }))
    : { cached: requiredModelCacheGroups(model).length === 0 };
  if (base.cached !== true) return false;

  // Some video profiles are deliberately selective: the main snapshot is not
  // sufficient without the exact pinned Wan adapters, H3 checkpoint files, or
  // H3 CUDA repo-file subset that the runner will load.
  for (const group of requiredModelCacheGroups(model)) {
    if (!group || typeof group.repo !== 'string' || !group.repo
      || !Array.isArray(group.files) || group.files.length === 0
      || typeof group.revision !== 'string' || !group.revision) return false;
    if (!await findCachedRepoFiles(group.repo, group.files, { revision: group.revision })) return false;
  }
  return true;
};

async function configuredAudioCapabilities(config) {
  const { engines } = await listMusicEngineCapabilities();
  const enginesById = new Map(engines.map((engine) => [engine.id, engine]));
  return config.audioModels.map((selected) => {
    const engine = enginesById.get(selected.engine);
    const model = engine?.models.find((candidate) => candidate.id === selected.modelId);
    const modelReady = !!model && (!engine.fixedModelInstall || engine.modelReadyById?.[model.id] === true);
    const reason = model ? musicEngineReadinessReason(engine, modelReady) : (engine ? 'unknown-model' : 'unknown-engine');
    return {
      kind: 'audio',
      engine: selected.engine,
      engineName: engine?.name ?? selected.engine,
      modelId: selected.modelId,
      modelName: model?.name ?? selected.modelId,
      ready: reason === null,
      unavailableReason: reason,
      runtimeReady: engine?.runtimeReady === true,
      platformSupported: engine?.platformSupported === true,
      cudaRequired: engine?.cudaRequired === true,
      cudaState: engine?.cudaRequired ? engine.cudaState : 'available',
      minDurationSec: engine?.minDurationSec ?? null,
      maxDurationSec: engine?.maxDurationSec ?? null,
      defaultDurationSec: engine?.defaultDurationSec ?? null,
      lyrics: engine?.lyrics === true,
      inputAssets: null,
      autoDuration: engine?.autoDuration === true,
      frameStride: null,
      maxNumFrames: null,
      frameOptions: null,
      fpsOptions: null,
      resolutionOptions: null,
      _engine: engine,
      _model: model,
    };
  });
}

// Local image/video generation (mflux on Apple Silicon, diffusers elsewhere)
// has no per-engine CUDA/platform registry like music's ENGINES map — it's one
// shared runtime gated on a single configured pythonPath, with per-model
// readiness coming from the same HF-cache check music capabilities use.
// Reported as platformSupported/cudaRequired: false rather than omitting
// those fields, so this stays a single capability shape the wire schema
// already validates instead of forking a second one per kind.
//
// `runtimeReady` here means "a local pythonPath is configured," not
// "verified importable" — music's isEngineHealthy() and image regen's
// resolveRegenBackend() (server/services/imageGen/regen.js) both go further
// and probe the actual mflux binary / FLUX.2 venv per model family. Matching
// that depth for every image/video model family (mflux vs FLUX.2 vs the
// diffusers runners, plus per-runtime BYOV video probes) is real scope, not a
// cleanup — left as follow-up work; a submission that clears this coarser
// admission check still fails safely if the runtime turns out missing, since
// the local generator itself errors and fails the queued job.
async function localGeneratorCapabilities(kind, pythonPath, { models, configuredList }) {
  const modelsById = new Map(models.map((model) => [model.id, model]));
  return Promise.all(configuredList.map(async (selected) => {
    const isLocal = selected.engine === 'local';
    const model = isLocal ? modelsById.get(selected.modelId) : null;
    const repo = model ? repoForModel(model) : null;
    const modelSupportsInput = supportsFederatedInput(kind, model);
    const needsPython = requiresConfiguredPython(kind, model);
    const isolated = kind === 'image' ? imageRuntimeFor(model) : null;
    const isolatedStatus = isolated
      ? await import('../imageGen/localRuntime.js')
        .then(({ diagnoseLocalRuntime }) => diagnoseLocalRuntime({ modelId: model.id }))
        .catch(() => ({ readiness: 'unknown' }))
      : null;
    const modelReady = isolated?.federatedModelReady
      ? await isolated.federatedModelReady(model, isolatedStatus)
      : Boolean(model) && await inspectFederatedModelCache(model, repo);
    const runtimeReady = !isLocal ? false
      : isolatedStatus ? isolatedStatus.readiness === 'ready' || isolatedStatus.remedy?.kind === IMAGE_RUNTIME_REMEDY.DOWNLOAD_MOSS_WEIGHTS
        : needsPython ? !!pythonPath
          : kind === 'video' ? await isByovRuntimeReady(model?.runtime)
            : true;
    const requiredGb = model?.hardwareRequirements?.minMemoryGb ?? model?.memoryGb ?? null;
    const hardware = model?.hardwareCompatibility || evaluateHardwareRequirements({
      ...model?.hardwareRequirements, ...(requiredGb ? { minMemoryGb: requiredGb } : {}),
    });
    const hardwareEligible = hardware.state === 'available';
    const memory = { requiredGb, totalGb: totalmem() / 2 ** 30, freeGb: freemem() / 2 ** 30 };
    const held = kind === 'video' && model && isVideoModelHeld(model.id, model.runtime);
    const reason = !isLocal ? 'unknown-engine'
      : !model ? 'unknown-model'
        : !modelSupportsInput ? 'unsupported-input'
          : !runtimeReady || held ? 'runtime-unavailable'
            : !modelReady ? 'model-unavailable'
              : !hardwareEligible ? 'hardware-ineligible'
                : null;
    const frameStride = Number.isInteger(Number(model?.frameStride)) && Number(model.frameStride) >= 1 && Number(model.frameStride) <= 64
      ? Number(model.frameStride)
      : null;
    const validFrameOptions = Array.isArray(model?.frameOptions)
      ? model.frameOptions
        .filter((f) => Number.isInteger(f) && f >= 1 && f <= FEDERATED_MEDIA_MAX_VIDEO_FRAMES)
        .slice(0, 100)
      : [];
    const validFpsOptions = Array.isArray(model?.fpsOptions)
      ? model.fpsOptions.filter((f) => Number.isInteger(f) && f >= 1 && f <= 60).slice(0, 20)
      : [];
    const rawMaxNumFrames = Number.isInteger(Number(model?.maxNumFrames))
      && Number(model.maxNumFrames) >= 1
      && Number(model.maxNumFrames) <= FEDERATED_MEDIA_MAX_VIDEO_FRAMES
      ? Number(model.maxNumFrames)
      : (validFrameOptions.length > 0 ? Math.max(...validFrameOptions) : null);
    const maxNumFrames = rawMaxNumFrames && rawMaxNumFrames <= FEDERATED_MEDIA_MAX_VIDEO_FRAMES
      ? rawMaxNumFrames
      : null;
    const validResolutions = Array.isArray(model?.resolutionOptions)
      ? model.resolutionOptions
        .filter((opt) => Number.isInteger(Number(opt?.w)) && Number.isInteger(Number(opt?.h))
          && Number(opt.w) >= 64 && Number(opt.w) <= 2048
          && Number(opt.h) >= 64 && Number(opt.h) <= 2048)
        .slice(0, 100)
        .map(({ label, w, h }) => ({
          w: Number(w),
          h: Number(h),
          ...(label ? { label: String(label).slice(0, 120) } : {}),
        }))
      : [];
    return {
      kind,
      engine: selected.engine,
      engineName: isLocal ? 'Local' : selected.engine,
      modelId: selected.modelId,
      modelName: model?.name ?? selected.modelId,
      ready: reason === null,
      unavailableReason: reason,
      runtimeReady,
      platformSupported: isLocal,
      cudaRequired: false,
      cudaState: 'available',
      minDurationSec: null,
      maxDurationSec: null,
      defaultDurationSec: null,
      lyrics: false,
      inputAssets: federatedInputAssetsBlock(kind, model),
      ...(kind === 'video' ? { supportedModes: resolveVideoSupportedModes(model).filter((mode) =>
        ['text', 'image', 'fflf'].includes(mode) || (mode === 'a2v' && supportsSourceAudioWindow(model))) } : {}),
      hardwareEligible,
      memory,
      ...(kind === 'video' && supportsSourceAudioWindow(model)
        ? { sourceAudio: { requiresImage: true } } : {}),
      autoDuration: false,
      frameStride,
      maxNumFrames: Number.isFinite(maxNumFrames) && maxNumFrames > 0 ? maxNumFrames : null,
      frameOptions: validFrameOptions.length > 0 ? validFrameOptions : null,
      fpsOptions: validFpsOptions.length > 0 ? validFpsOptions : null,
      resolutionOptions: validResolutions.length > 0 ? validResolutions : null,
      _pythonPath: isLocal ? pythonPath : null,
      _model: model,
    };
  }));
}

const configuredImageCapabilities = (pythonPath, config) => localGeneratorCapabilities('image', pythonPath, {
  models: getImageModels(), configuredList: config.imageModels,
});

const configuredVideoCapabilities = (pythonPath, config) => localGeneratorCapabilities('video', pythonPath, {
  models: getVideoModels(), configuredList: config.videoModels,
});

// Local image/video readiness shares one settings field
// (imageGen.local.pythonPath — video local generation reuses the same
// Python venv). Resolve it once per top-level call rather than once per
// requested kind, so asking for both image and video status in one request
// doesn't fetch+clone the full settings object twice.
export async function resolveLocalRuntimePythonPath(kinds) {
  if (!kinds.some((kind) => kind === 'image' || kind === 'video')) return null;
  const settings = await getSettings();
  return settings?.imageGen?.local?.pythonPath || null;
}

export async function capabilitiesForKind(kind, config, { pythonPath = null } = {}) {
  if (kind === 'audio') return configuredAudioCapabilities(config);
  if (kind === 'image') return configuredImageCapabilities(pythonPath, config);
  if (kind === 'video') return configuredVideoCapabilities(pythonPath, config);
  return [];
}

// Strip every private (`_`-prefixed) helper field before a capability crosses
// the wire — `_engine`/`_model` (audio) and `_pythonPath`/`_model` (image/
// video) all carry local runtime state, never public capability data.
const publicCapability = (capability) => Object.fromEntries(
  Object.entries(capability).filter(([key]) => !key.startsWith('_')),
);

// `kinds` defaults to audio-only so a caller that never opts in (every
// already-shipped consumer) gets back the exact status shape it has always
// understood — see normalizeRequestedMediaKinds in federatedMediaWire.js.
export async function getFederatedMediaProviderStatus(config, { kinds = ['audio'] } = {}) {
  const requestedKinds = kinds.filter((kind) => KNOWN_MEDIA_KINDS.includes(kind));
  const pythonPath = await resolveLocalRuntimePythonPath(requestedKinds);
  const capabilities = (await Promise.all(
    requestedKinds.map((kind) => capabilitiesForKind(kind, config, { pythonPath })),
  )).flat();
  const queue = activeQueueSnapshot(config, requestedKinds);
  const { reserved, until, nextEligibleAt, source } = gpuReservationState();
  if (reserved) queue.accepting = false;
  const anyReady = capabilities.some((capability) => capability.ready);
  return {
    wireVersion: FEDERATED_MEDIA_WIRE_VERSION,
    generatedAt: new Date().toISOString(),
    staleAfterMs: FEDERATED_MEDIA_STALE_AFTER_MS,
    status: !anyReady ? 'unavailable' : (queue.accepting ? 'ready' : 'busy'),
    // What this BUILD speaks, verbatim and unconditional — a feature is listed
    // because the code handling it shipped, not because a configured model
    // happens to use it. Copied rather than passed by reference so a consumer
    // deserializing this payload cannot mutate the frozen module constant.
    features: [...FEDERATED_MEDIA_FEATURES],
    kinds: requestedKinds,
    queue,
    ...(reserved && { gpuReservation: { reserved, until, nextEligibleAt, source } }),
    capabilities: capabilities.map(publicCapability),
  };
}

/**
 * Every LOCAL model this instance could offer to share, per visual kind, with
 * the same readiness projection the wire status uses.
 *
 * This is the provider-side answer to a chicken-and-egg problem: the status
 * endpoint only ever describes models the operator has ALREADY allowlisted, so
 * it can never tell the Sharing UI what there is to allowlist in the first
 * place. Audio doesn't need this — its Sharing UI is driven by the music-engine
 * catalog, which already enumerates candidates.
 *
 * LOCAL ONLY. This is exposed under `/api/` for this instance's own settings
 * screen, never on the peer surface: it enumerates unshared local models, which
 * is exactly the inventory a peer has no business reading.
 *
 * @returns {Promise<{image: object[], video: object[]}>}
 */
/** Project placement checks one explicit local model without enabling sharing. */
export async function getLocalVideoRenderCapability(modelId) {
  const pythonPath = await resolveLocalRuntimePythonPath(['video']);
  const capabilities = await configuredVideoCapabilities(pythonPath, { videoModels: [{ engine: 'local', modelId }] });
  return capabilities[0] ? publicCapability(capabilities[0]) : null;
}

export async function listLocalMediaShareCandidates() {
  const pythonPath = await resolveLocalRuntimePythonPath(['image', 'video']);
  const catalogs = { image: getImageModels(), video: getVideoModels() };
  const entries = await Promise.all(
    Object.entries(catalogs).map(async ([kind, models]) => [
      kind,
      (await localGeneratorCapabilities(kind, pythonPath, {
        models,
        // Offer the whole local catalog as candidates rather than the
        // configured subset — that subset is what this call exists to help the
        // operator choose.
        configuredList: models.map((model) => ({ engine: 'local', modelId: model.id })),
      })).map(publicCapability),
    ]),
  );
  return Object.fromEntries(entries);
}
