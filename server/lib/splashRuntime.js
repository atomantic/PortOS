/** Default endpoint and served model shared by the Splash runtime and provider presets. */

import { PORTS } from './ports.js';

export const SPLASH_COMPANION_ORIGIN = `http://127.0.0.1:${PORTS.SPLASH_COMPANION}`;
export const SPLASH_COMPANION_MODEL = 'muse-glimmer-1.5-30b';
export const SPLASH_COMPANION_CONTEXT = 131072;
export const SPLASH_COMPANION_MEMORY_GIB = 44;
export const SPLASH_COMPANION_MIN_HOST_GIB = 96;
export const SPLASH_ORIGIN = `http://127.0.0.1:${PORTS.SPLASH}`;
export const SPLASH_MODEL = 'inkling2-mini';
export const SPLASH_INKLING_ALIAS = 'unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M';

/**
 * Reviewed models the managed Splash runtime may prepare and serve. Each repo
 * is pinned to an exact Hugging Face commit; `draftRepo` is the DFlash2 draft
 * Splash's model families table (install/families.py) pairs with it, so
 * download progress can name it. `downloadBytes` is the quoted figure and the
 * disk preflight's estimate for the target quant plus its draft. `id` is the
 * served model name every Splash provider preset lists.
 */
export const SPLASH_MODELS = Object.freeze([
  Object.freeze({
    id: SPLASH_MODEL,
    label: 'Inkling 2 Mini',
    repo: SPLASH_INKLING_ALIAS,
    revision: '8078d149286eec7193795413b9e0643da6d11fa1',
    draftRepo: 'incoai/Inkling-2-Mini-DFlash2',
    downloadBytes: 17e9,
    license: 'Apache-2.0',
  }),
  Object.freeze({
    id: 'qwen4-35b-a3b',
    label: 'Qwen4-35B-A3B',
    repo: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M',
    revision: '85a51187d937d87d799be9a10fa30732ee31432c',
    draftRepo: 'incoai/Qwen4-35B-A3B-DFlash2',
    draftRevision: 'c5a9152602aa9af9165e518f1df3aa09688217fe',
    downloadBytes: 36e9,
    license: 'Apache-2.0',
  }),
  Object.freeze({
    id: SPLASH_COMPANION_MODEL,
    label: 'Muse Glimmer 1.5 30B',
    repo: 'meta-models/Muse-Glimmer-1.5-30B-GGUF:INT4-Q4_K',
    revision: '916bf4e6737f6e99751310a7d4c569f21da516aa',
    draftRepo: 'meta-models/Muse-Glimmer-1.5-30B-assistant',
    draftRevision: 'f8417c127ef82fd30337acd210ea2a89c9f9f65c',
    // INT4 target, vision projector, and Splash's default assistant checkpoint.
    downloadBytes: 23e9,
    license: 'Apache-2.0',
  }),
]);

/** The reviewed Splash model with this served id, or null for anything unlisted. */
export const splashModelById = (id) => SPLASH_MODELS.find((model) => model.id === id) ?? null;
/** Content-addressed ids reserved for explicitly chosen local GGUF models. */
export const isLocalSplashModelId = id => typeof id === 'string' && /^local-gguf-[a-f0-9]{64}$/.test(id);
// Splash advertises both the model id and local/<id> for a staged GGUF.
// Only the bare id is valid for configuring a slot.
export function splashLocalFileId(id) {
  const bare = typeof id === 'string' && id.startsWith('local/') ? id.slice(6) : id;
  return isLocalSplashModelId(bare) ? bare : null;
}
export const isSplashSlotModelId = id => splashModelById(id) !== null || isLocalSplashModelId(id);

/** Display one choice per reviewed model. Leave alias-only catalogs and existing selected values usable. */
export function collapseSplashModelAliases(models, selectedModel, { includeLocal = false } = {}) {
  const idOf = model => typeof model === 'string' ? model : model?.id;
  const ids = new Set(models.map(idOf));
  const hidden = new Set();
  for (const { id, repo } of SPLASH_MODELS) {
    if (ids.has(id) && ids.has(repo)) hidden.add(selectedModel === repo ? id : repo);
  }
  // Preserve both GGUF ids in server catalogs for pin validation. Pickers
  // can hide the duplicate once they know which spelling is selected.
  if (includeLocal) {
    for (const id of ids) {
      if (isLocalSplashModelId(id) && ids.has(`local/${id}`)) hidden.add(selectedModel === `local/${id}` ? id : `local/${id}`);
    }
  }
  return hidden.size ? models.filter(model => !hidden.has(idOf(model))) : models;
}
export const SPLASH_CACHE_DISK_GIB_OPTIONS = Object.freeze(['auto', 16, 32, 64, 128, 256, 512]);
export const isSplashCacheDiskGib = value => SPLASH_CACHE_DISK_GIB_OPTIONS.includes(value);
export const SPLASH_CONTEXT = 65536;

export const SPLASH_CONTEXT_WINDOWS = Object.freeze([SPLASH_CONTEXT, 131072, 262144, 524288, 1000000]);
export const isSplashContextWindow = (value) => SPLASH_CONTEXT_WINDOWS.includes(value);

/** Splash context window (always one of `SPLASH_CONTEXT_WINDOWS`) scaled to Apple Silicon unified memory. */
export function recommendedSplashContext(totalMemoryGb) {
  if (totalMemoryGb >= 128) return 1_000_000;
  if (totalMemoryGb >= 64) return 524_288;
  if (totalMemoryGb >= 48) return 262_144;
  return SPLASH_CONTEXT;
}

/** Deterministic provider-graph service slug for a Splash instance on `port`. */
export const splashServiceSlug = (port) => `splash-${port}`;

/** Harnesses whose Splash routes default to following the Splash runtime's context window. */
export const SPLASH_FOLLOW_RUNTIME_HARNESSES = Object.freeze(['claude', 'opencode']);

/** Claude Code model-slot env keys a Splash launch points at the one served model. */
export const SPLASH_CLAUDE_MODEL_ENV_KEYS = Object.freeze([
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
]);

/** Claude Code env overrides that pin every model tier to a single Splash model and disable cloud side-traffic. */
export const splashClaudeEnvVars = (model) => ({
  ...Object.fromEntries(SPLASH_CLAUDE_MODEL_ENV_KEYS.map((key) => [key, model])),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
});

function splashTargetBlockerReason({ model, modelLabel, state, servedModel, localModelAvailable }) {
  if (localModelAvailable === false) {
    return 'The selected local GGUF model is missing or unreadable. Re-select or refresh the model in Runtimes.';
  }
  if (state == null || state === 'stopped') return null;
  if (state === 'running') {
    if (servedModel === model) return null;
    const servedLabel = servedModel ? (splashModelById(servedModel)?.label || servedModel) : 'another model';
    return `This Splash instance is currently serving ${servedLabel} instead of ${modelLabel}. Restart it with the configured model first.`;
  }
  if (state === 'starting') return 'This Splash instance is still starting. Wait until it is ready or stop it first.';
  if (state === 'port-in-use') return 'This Splash instance port is already in use by another process.';
  if (state === 'external') return 'An external server is using this port instead of the PortOS-managed Splash instance.';
  if (state === 'unknown') return 'Could not verify this Splash instance status. Refresh Runtimes and try again.';
  return `This Splash instance is currently ${state} and unavailable.`;
}

/** The same saved targets drive the operator's picker and the save-time identity check. */
export function splashPresetTargets(status) {
  if (!status?.supported || !status.installed) return [];
  const local = status.localModels?.find(item => item.id === status.primaryModel);
  const targets = [
    { port: PORTS.SPLASH, name: 'Splash (primary)', model: status.primaryModel, modelLabel: local?.label,
      localModelAvailable: !isLocalSplashModelId(status.primaryModel) || Boolean(local) },
    ...(status.companionSupported ? [{ port: PORTS.SPLASH_COMPANION, name: 'Splash Glimmer companion', model: SPLASH_COMPANION_MODEL }] : []),
    ...status.slots,
  ];
  return targets.filter(target => isSplashSlotModelId(target.model))
    .map(({ port, model, name, modelLabel, state, servedModel, localModelAvailable }) => {
      const resolvedLabel = modelLabel || splashModelById(model)?.label || model;
      const unavailableReason = splashTargetBlockerReason({ model, modelLabel: resolvedLabel, state, servedModel, localModelAvailable });
      return {
        port,
        slug: splashServiceSlug(port),
        model,
        name,
        modelLabel: resolvedLabel,
        unavailable: unavailableReason !== null,
        unavailableReason,
      };
    });
}
