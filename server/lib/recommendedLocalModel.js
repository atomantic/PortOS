/**
 * Hardware-aware recommended local model, runtime, harness, and provider preset profiles.
 *
 * Pure and side-effect-free (no I/O, no subprocess probes): takes coarse host capabilities
 * (`detectSystemCapabilities()`) plus optional runtime-support flags (such as `supportsManagedSplash()`)
 * and returns the single curated local setup PortOS recommends for that machine, along with
 * predicates to check whether the user already has it configured as an enabled provider and
 * builders to create or enable the matching provider preset.
 *
 * Updating PortOS's flagship local recommendation (currently Inkling 2 Mini) is a single-file
 * change here; the Providers page walkthrough card, API status, and preset apply route all
 * derive from this module.
 */

import { opencodeConfiguredBaseUrl } from './localProviderRuntime.js';
import { isLoopbackEndpoint, isPrivateNetworkEndpoint } from './localEndpoint.js';
import { LOCAL_RUNTIME_LABELS, LOCAL_RUNTIME_MANAGE_URLS } from './modelPinMembership.js';
import { opencodeLocalBaseUrl } from './opencodeLocalProviders.js';
import { PORTS } from './ports.js';
import { SPLASH_MODEL, SPLASH_ORIGIN } from './splashRuntime.js';

/** Flagship local model PortOS currently recommends on capable hardware. */
export const LATEST_RECOMMENDED_LOCAL_MODEL = Object.freeze({
  id: 'inkling-2-mini',
  label: 'Inkling 2 Mini',
  params: '26B / 3.4B active',
});

const INKLING_MATCH_IDS = Object.freeze(['inkling2-mini', 'inkling-2-mini']);
const INKLING_LOCAL_RUNTIMES = new Set(['splash', 'mtplx', 'mkserve', 'ollama', 'llama']);
const QWEN38_MATCH_IDS = Object.freeze(['qwen3.8-27b', 'qwen3.8:27b', 'qwen38-27b']);
const GEMMA4_12B_MATCH_IDS = Object.freeze(['gemma4:12b', 'gemma-4-12b', 'gemma4-12b']);
const QWEN25_7B_MATCH_IDS = Object.freeze(['qwen2.5:7b-instruct', 'qwen2.5:7b', 'qwen2.5-7b']);

const positiveNumber = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const platformDisplayName = (platform) => {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  return 'This machine';
};

const APPLE_CHIP_RE = /^Apple M\d+(?:\s+(?:Pro|Max|Ultra))?$/;

const normalizedAppleChip = (chipModel) => {
  if (typeof chipModel !== 'string') return null;
  const trimmed = chipModel.trim();
  return APPLE_CHIP_RE.test(trimmed) ? trimmed : null;
};

/** Concise, secret-free hardware label for the Providers page action card. */
export function describeMachineSpecs(capabilities, { chipModel = null } = {}) {
  const platform = platformDisplayName(capabilities?.platform);
  const memory = positiveNumber(capabilities?.totalMemoryGb);
  const parts = [platform];
  if (capabilities?.appleSilicon === true) {
    parts.push(normalizedAppleChip(chipModel) || 'Apple Silicon');
  } else if (capabilities?.cuda?.status === 'available' && Array.isArray(capabilities.cuda.gpus) && capabilities.cuda.gpus.length > 0) {
    const primary = capabilities.cuda.gpus[0];
    const vram = positiveNumber(primary?.vramGb ?? capabilities.cuda.maxVramGb);
    parts.push(primary?.name ? `${primary.name}${vram ? ` (${Math.round(vram)} GB VRAM)` : ''}` : `${Math.round(vram || 0)} GB NVIDIA GPU`);
  } else if (capabilities?.cuda?.status === 'absent') {
    parts.push('CPU-only');
  }
  if (memory !== null) parts.push(`${Math.round(memory)} GB RAM`);
  return parts.join(' · ');
}

/** Recommended Splash context window (must be in `SPLASH_CONTEXT_WINDOWS`) scaled to Apple Silicon memory. */
function appleSplashContextTarget(totalMemoryGb) {
  if (totalMemoryGb >= 128) return 1_000_000;
  if (totalMemoryGb >= 64) return 524_288;
  if (totalMemoryGb >= 48) return 262_144;
  return 65_536;
}

/** Recommended MTPLX context window for Inkling 2 Mini scaled to Apple Silicon unified memory. */
function appleInklingContextTarget(totalMemoryGb) {
  if (totalMemoryGb >= 128) return 1_048_576;
  if (totalMemoryGb >= 64) return 524_288;
  if (totalMemoryGb >= 48) return 262_144;
  return 65_536;
}

const formatContextTarget = (tokens) => (tokens >= 1_000_000 ? `${Math.round(tokens / 1_000_000)}M` : `${Math.round(tokens / 1024)}K`);

const SPLASH_HARNESS_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    shortLabel: 'Claude Code',
    command: 'claude',
    providerId: 'claude-splash',
    fallbackIds: Object.freeze([]),
    recommended: true,
    description: 'Claude Code CLI using Splash’s Anthropic-compatible API with structured thinking and runtime-followed context',
  }),
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode TUI',
    shortLabel: 'OpenCode',
    command: 'opencode',
    providerId: 'opencode-splash-tui',
    fallbackIds: Object.freeze(['opencode-splash']),
    recommended: false,
    description: 'Interactive coding-agent TUI backed by Splash',
  }),
  Object.freeze({
    id: 'pi',
    label: 'Pi',
    shortLabel: 'Pi',
    command: 'pi',
    providerId: 'pi-splash-tui',
    fallbackIds: Object.freeze([]),
    recommended: false,
    description: 'Pi coding-agent TUI backed by Splash’s OpenAI-compatible API',
  }),
  Object.freeze({
    id: 'api',
    label: 'Direct API',
    shortLabel: 'API only',
    command: null,
    providerId: 'splash',
    fallbackIds: Object.freeze([]),
    recommended: false,
    description: 'OpenAI-compatible HTTP provider without a coding CLI',
  }),
]);

const MTPLX_HARNESS_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode TUI',
    shortLabel: 'OpenCode',
    command: 'opencode',
    providerId: 'opencode-mtplx-tui',
    fallbackIds: Object.freeze(['opencode-mtplx']),
    recommended: true,
    description: 'Interactive coding-agent TUI backed by MTPLX',
  }),
  Object.freeze({
    id: 'pi',
    label: 'Pi',
    shortLabel: 'Pi',
    command: 'pi',
    providerId: 'pi-mtplx-tui',
    fallbackIds: Object.freeze([]),
    recommended: false,
    description: 'Pi coding-agent TUI backed by MTPLX',
  }),
  Object.freeze({
    id: 'api',
    label: 'Direct API',
    shortLabel: 'API only',
    command: null,
    providerId: 'mtplx',
    fallbackIds: Object.freeze([]),
    recommended: false,
    description: 'OpenAI-compatible HTTP provider without a coding CLI',
  }),
]);

const OLLAMA_HARNESS_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode TUI',
    shortLabel: 'OpenCode',
    command: 'opencode',
    providerId: 'opencode-ollama-tui',
    fallbackIds: Object.freeze(['opencode-ollama']),
    recommended: true,
    description: 'Interactive coding-agent TUI backed by Ollama',
  }),
  Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    shortLabel: 'Claude Code',
    command: 'claude',
    providerId: 'claude-ollama-tui',
    fallbackIds: Object.freeze(['claude-ollama']),
    recommended: false,
    description: 'Claude Code TUI backed by Ollama',
  }),
  Object.freeze({
    id: 'pi',
    label: 'Pi',
    shortLabel: 'Pi',
    command: 'pi',
    providerId: 'pi-ollama-tui',
    fallbackIds: Object.freeze([]),
    recommended: false,
    description: 'Pi coding-agent TUI backed by Ollama',
  }),
  Object.freeze({
    id: 'api',
    label: 'Direct API',
    shortLabel: 'API only',
    command: null,
    providerId: 'ollama',
    fallbackIds: Object.freeze([]),
    recommended: false,
    description: 'Direct Ollama HTTP API provider',
  }),
]);

const LLAMA_HARNESS_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode TUI',
    shortLabel: 'OpenCode',
    command: 'opencode',
    providerId: 'opencode-llama-tui',
    fallbackIds: Object.freeze([]),
    recommended: true,
    description: 'Interactive coding-agent TUI backed by llama.cpp',
  }),
  Object.freeze({
    id: 'pi',
    label: 'Pi',
    shortLabel: 'Pi',
    command: 'pi',
    providerId: 'pi-llama-tui',
    fallbackIds: Object.freeze([]),
    recommended: false,
    description: 'Pi coding-agent TUI backed by llama.cpp',
  }),
  Object.freeze({
    id: 'api',
    label: 'Direct API',
    shortLabel: 'API only',
    command: null,
    providerId: 'llama-server',
    fallbackIds: Object.freeze([]),
    recommended: false,
    description: 'Direct llama.cpp HTTP API provider',
  }),
]);

const VLLM_HOST_HARNESS_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'pi',
    label: 'Pi (recommended)',
    shortLabel: 'Pi',
    command: 'pi',
    providerId: 'fleet-gpu-pi',
    fallbackIds: Object.freeze([]),
    fleetClientSelfHost: true,
    recommended: true,
    description: 'Coding-agent TUI connected to this machine’s shared queue',
  }),
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode TUI',
    shortLabel: 'OpenCode',
    command: 'opencode',
    providerId: 'opencode-vllm-tui',
    fallbackIds: Object.freeze(['opencode-vllm']),
    fleetClientSelfHost: true,
    recommended: false,
    description: 'OpenCode TUI connected to this machine’s shared queue',
  }),
  Object.freeze({
    id: 'api',
    label: 'Direct API',
    shortLabel: 'API only',
    command: null,
    providerId: 'dedicated-model-host-api',
    fallbackIds: Object.freeze([]),
    recommended: false,
    description: 'Created automatically by dedicated host setup',
  }),
]);

const hasRtx3090 = (capabilities) => {
  if (!['win32', 'linux'].includes(capabilities?.platform)) return false;
  return Boolean(
    capabilities?.cuda?.gpus?.some((gpu) => /rtx\s*3090\b/i.test(gpu?.name || '') && (positiveNumber(gpu?.vramGb) ?? 0) >= 23),
  );
};

/**
 * Determine the recommended local model, runtime, and harness for this machine.
 *
 * @param {object|null|undefined} capabilities - output of `detectSystemCapabilities()`
 * @param {{ splashSupported?: boolean, chipModel?: string|null }} [runtimeSupport]
 */
export function recommendLocalModelSetup(capabilities, { splashSupported = false, chipModel = null, dedicatedHost = false } = {}) {
  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const platform = caps.platform || null;
  const memory = positiveNumber(caps.totalMemoryGb);
  const maxVram = caps.cuda?.status === 'available' ? positiveNumber(caps.cuda.maxVramGb) : null;
  const machine = describeMachineSpecs(caps, { chipModel });
  const platformLabel = platformDisplayName(platform);

  // 1. Apple Silicon with >= 32 GB unified memory -> Inkling 2 Mini.
  if (platform === 'darwin' && caps.appleSilicon === true && memory !== null && memory >= 32) {
    if (splashSupported) {
      const contextTarget = appleSplashContextTarget(memory);
      return Object.freeze({
        id: 'apple-splash-inkling-2-mini',
        machine,
        platformLabel,
        totalMemoryGb: memory,
        supportsRecommendedModel: true,
        contextTarget,
        contextLabel: `${formatContextTarget(contextTarget)} context`,
        model: Object.freeze({
          id: LATEST_RECOMMENDED_LOCAL_MODEL.id,
          label: LATEST_RECOMMENDED_LOCAL_MODEL.label,
          params: LATEST_RECOMMENDED_LOCAL_MODEL.params,
          downloadSize: '~17 GB',
          servedId: SPLASH_MODEL,
          matchIds: INKLING_MATCH_IDS,
          alternateRuntimes: [...INKLING_LOCAL_RUNTIMES],
        }),
        runtime: Object.freeze({
          kind: 'splash',
          label: LOCAL_RUNTIME_LABELS.splash,
          manageUrl: LOCAL_RUNTIME_MANAGE_URLS.splash,
          defaultEndpoint: `${SPLASH_ORIGIN}/v1`,
          bundlesModel: true,
          canHostFleet: false,
        }),
        recommendedHarness: 'claude',
        harnessOptions: SPLASH_HARNESS_OPTIONS,
        reason: `Claude Code + Splash + Inkling 2 Mini is the turnkey Apple Silicon setup for ${Math.round(memory)} GB unified memory — verified runtime, DFlash2 drafter, native structured thinking, and ${formatContextTarget(contextTarget)} context.`,
      });
    }
    const contextTarget = appleInklingContextTarget(memory);
    if (memory >= 48) {
      return Object.freeze({
        id: 'apple-mtplx-inkling-2-mini',
        machine,
        platformLabel,
        totalMemoryGb: memory,
        supportsRecommendedModel: true,
        contextTarget,
        contextLabel: `${formatContextTarget(contextTarget)} context`,
        model: Object.freeze({
          id: LATEST_RECOMMENDED_LOCAL_MODEL.id,
          label: LATEST_RECOMMENDED_LOCAL_MODEL.label,
          params: LATEST_RECOMMENDED_LOCAL_MODEL.params,
          downloadSize: '~16 GiB',
          servedId: 'inkling-2-mini',
          matchIds: INKLING_MATCH_IDS,
          alternateRuntimes: [...INKLING_LOCAL_RUNTIMES],
        }),
        runtime: Object.freeze({
          kind: 'mtplx',
          label: LOCAL_RUNTIME_LABELS.mtplx,
          manageUrl: LOCAL_RUNTIME_MANAGE_URLS.mtplx,
          defaultEndpoint: opencodeLocalBaseUrl('mtplx'),
          bundlesModel: false,
          canHostFleet: false,
        }),
        recommendedHarness: 'opencode',
        harnessOptions: MTPLX_HARNESS_OPTIONS,
        reason: `Inkling 2 Mini on MTPLX uses native MTP speculative decoding on ${Math.round(memory)} GB Apple Silicon with up to ${formatContextTarget(contextTarget)} context.`,
      });
    }
    return Object.freeze({
      id: 'apple-ollama-inkling-2-mini',
      machine,
      platformLabel,
      totalMemoryGb: memory,
      supportsRecommendedModel: true,
      contextTarget: 65_536,
      contextLabel: '64K context',
      model: Object.freeze({
        id: LATEST_RECOMMENDED_LOCAL_MODEL.id,
        label: 'Inkling 2 Mini MLX',
        params: LATEST_RECOMMENDED_LOCAL_MODEL.params,
        downloadSize: '~20 GB',
        servedId: 'inkling-2-mini:26b-a5b-nvfp4',
        ollamaPullId: 'inkling-2-mini:26b-a5b-nvfp4',
        matchIds: INKLING_MATCH_IDS,
        alternateRuntimes: [...INKLING_LOCAL_RUNTIMES],
      }),
      runtime: Object.freeze({
        kind: 'ollama',
        label: LOCAL_RUNTIME_LABELS.ollama,
        manageUrl: LOCAL_RUNTIME_MANAGE_URLS.ollama,
        defaultEndpoint: opencodeLocalBaseUrl('ollama'),
        bundlesModel: false,
        canHostFleet: false,
      }),
      recommendedHarness: 'opencode',
      harnessOptions: OLLAMA_HARNESS_OPTIONS,
      reason: `Inkling 2 Mini MLX runs natively on ${Math.round(memory)} GB Apple Silicon through Ollama’s MLX engine (update to macOS 26.4+ on M3+ for Splash).`,
    });
  }

  // 2. Windows / Linux + RTX 3090 (24 GB VRAM) -> Validated dedicated vLLM host (serves this machine + federated instances).
  if (dedicatedHost && hasRtx3090(caps)) {
    return Object.freeze({
      id: 'rtx-3090-vllm-host',
      machine,
      platformLabel,
      totalMemoryGb: memory,
      supportsRecommendedModel: true,
      contextTarget: 65_536,
      contextLabel: '64K context',
      model: Object.freeze({
        id: 'qwen3.8-27b',
        label: 'Qwen3.8-27B (vLLM + DFlash 2)',
        params: '27B',
        downloadSize: '~30 GB',
        servedId: 'qwen3.8-27b',
        matchIds: QWEN38_MATCH_IDS,
        alternateRuntimes: ['vllm', 'llama'],
      }),
      runtime: Object.freeze({
        kind: 'vllm',
        label: LOCAL_RUNTIME_LABELS.vllm,
        manageUrl: '/ai/fleet?fleetStep=host',
        defaultEndpoint: `http://127.0.0.1:${PORTS.FLEET_LLM}/v1`,
        bundlesModel: true,
        canHostFleet: true,
      }),
      recommendedHarness: 'pi',
      harnessOptions: VLLM_HOST_HARNESS_OPTIONS,
      reason: 'Validated RTX 3090 recipe: run this machine as a dedicated model host with a shared queue for this box and your other federated PortOS instances, or connect as a client to another host.',
    });
  }

  // 3. Windows / Linux with >= 24 GB NVIDIA VRAM or >= 32 GB RAM -> Inkling 2 Mini on llama.cpp.
  if (['win32', 'linux'].includes(platform) && ((maxVram !== null && maxVram >= 24) || (memory !== null && memory >= 32))) {
    const contextTarget = (maxVram !== null && maxVram >= 32) || (memory !== null && memory >= 64) ? 131_072 : 65_536;
    return Object.freeze({
      id: 'desktop-llama-inkling-2-mini',
      machine,
      platformLabel,
      totalMemoryGb: memory,
      supportsRecommendedModel: true,
      contextTarget,
      contextLabel: `${formatContextTarget(contextTarget)} context`,
      model: Object.freeze({
        id: LATEST_RECOMMENDED_LOCAL_MODEL.id,
        label: LATEST_RECOMMENDED_LOCAL_MODEL.label,
        params: LATEST_RECOMMENDED_LOCAL_MODEL.params,
        downloadSize: '~16.5 GB',
        servedId: 'inkling-2-mini',
        specPresetId: 'inkling-2-mini',
        modelPath: 'models/Inkling-2-Mini-Q4_K_M.gguf',
        matchIds: INKLING_MATCH_IDS,
        alternateRuntimes: [...INKLING_LOCAL_RUNTIMES],
      }),
      runtime: Object.freeze({
        kind: 'llama',
        label: LOCAL_RUNTIME_LABELS.llama,
        manageUrl: LOCAL_RUNTIME_MANAGE_URLS.llama,
        defaultEndpoint: opencodeLocalBaseUrl('llama'),
        bundlesModel: false,
        canHostFleet: false,
      }),
      recommendedHarness: 'opencode',
      harnessOptions: LLAMA_HARNESS_OPTIONS,
      reason: `Inkling 2 Mini Q4_K_M runs on ${machine} via llama.cpp (b12406+), or connect this instance as a client to a federated model host.`,
    });
  }

  // 4. Mid-tier memory (24–31 GB Apple Silicon or 12–23 GB NVIDIA VRAM) -> Gemma 4 12B on Ollama.
  if ((platform === 'darwin' && caps.appleSilicon === true && memory !== null && memory >= 24)
    || (maxVram !== null && maxVram >= 12)) {
    return Object.freeze({
      id: 'mid-tier-ollama-gemma4-12b',
      machine,
      platformLabel,
      totalMemoryGb: memory,
      supportsRecommendedModel: false,
      contextTarget: 65_536,
      contextLabel: '64K context',
      model: Object.freeze({
        id: 'gemma4-12b',
        label: 'Gemma 4 12B',
        params: '12B',
        downloadSize: '~7.6 GB',
        servedId: 'gemma4:12b',
        ollamaPullId: 'gemma4:12b',
        matchIds: GEMMA4_12B_MATCH_IDS,
        alternateRuntimes: ['ollama', 'lmstudio'],
      }),
      runtime: Object.freeze({
        kind: 'ollama',
        label: LOCAL_RUNTIME_LABELS.ollama,
        manageUrl: LOCAL_RUNTIME_MANAGE_URLS.ollama,
        defaultEndpoint: opencodeLocalBaseUrl('ollama'),
        bundlesModel: false,
        canHostFleet: false,
      }),
      recommendedHarness: 'opencode',
      harnessOptions: OLLAMA_HARNESS_OPTIONS,
      reason: `Inkling 2 Mini requires at least 32 GB RAM. For ${machine}, Gemma 4 12B on Ollama fits comfortably locally — or connect this instance as a client to a larger federated PortOS host.`,
    });
  }

  // 5. Low-RAM / CPU-only hosts -> Qwen2.5 7B Instruct on Ollama (plus federated client option).
  return Object.freeze({
    id: 'compact-ollama-qwen25-7b',
    machine,
    platformLabel,
    totalMemoryGb: memory,
    supportsRecommendedModel: false,
    contextTarget: 32_768,
    contextLabel: '32K context',
    model: Object.freeze({
      id: 'qwen2.5-7b-instruct',
      label: 'Qwen2.5 7B Instruct',
      params: '7B',
      downloadSize: '~4.7 GB',
      servedId: 'qwen2.5:7b-instruct',
      ollamaPullId: 'qwen2.5:7b-instruct',
      matchIds: QWEN25_7B_MATCH_IDS,
      alternateRuntimes: ['ollama', 'lmstudio'],
    }),
    runtime: Object.freeze({
      kind: 'ollama',
      label: LOCAL_RUNTIME_LABELS.ollama,
      manageUrl: LOCAL_RUNTIME_MANAGE_URLS.ollama,
      defaultEndpoint: opencodeLocalBaseUrl('ollama'),
      bundlesModel: false,
      canHostFleet: false,
    }),
    recommendedHarness: 'api',
    harnessOptions: OLLAMA_HARNESS_OPTIONS,
    reason: `Inkling 2 Mini requires at least 32 GB RAM. For ${machine}, Qwen2.5 7B Instruct on Ollama gives you a lightweight local model — or connect as a client to another federated PortOS host for larger models.`,
  });
}

/** True when a model id matches any expected identifier for `recommendation.model`. */
export function matchesRecommendedModelId(modelId, recommendation) {
  if (typeof modelId !== 'string' || !modelId.trim() || !recommendation?.model?.matchIds) return false;
  const normalized = modelId.trim().toLowerCase().split('/').at(-1);
  return recommendation.model.matchIds.some((token) => {
    const t = token.toLowerCase();
    return normalized === t || ['-', ':', '.', '_'].some(separator => normalized.startsWith(t + separator));
  });
}

/**
 * True when an ENABLED provider already satisfies this machine's recommended local setup.
 *
 * Accepts alternate local runtimes running the same recommended model (for example, an
 * operator on Apple Silicon who deliberately configured Inkling 2 Mini on mkserve or MTPLX)
 * so the action card clears instead of nagging for a duplicate install.
 */
export function matchesRecommendedLocalProvider(provider, recommendation) {
  if (!provider || provider.enabled !== true || !recommendation) return false;
  const kind = matchingLocalRuntime(provider, recommendation);
  if (!kind) return false;
  if (provider.command && !['claude', 'opencode', 'pi'].includes(provider.command)) return false;
  const model = effectiveLocalModel(provider);
  if (!model) return (kind === 'splash' || kind === 'mkserve') && recommendation.model.id === LATEST_RECOMMENDED_LOCAL_MODEL.id;
  return matchesRecommendedModelId(model, recommendation);
}

export function effectiveLocalModel(provider) {
  return (provider.command === 'claude' && provider.envVars?.ANTHROPIC_MODEL) || provider.defaultModel || null;
}

function loopbackBase(endpoint) {
  if (!URL.canParse(endpoint) || !isLoopbackEndpoint(endpoint)) return null;
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.protocol}//localhost:${url.port}${url.pathname.replace(/\/v1\/?$|\/$/g, '')}`;
}

export function matchingLocalRuntime(provider, recommendation) {
  const endpoint = loopbackBase(provider.endpoint);
  if (!endpoint) return null;
  if (provider.command === 'claude' && provider.envVars?.ANTHROPIC_BASE_URL &&
      loopbackBase(provider.envVars.ANTHROPIC_BASE_URL) !== endpoint) return null;
  const kinds = recommendation.model.alternateRuntimes || [recommendation.runtime.kind];
  return kinds.find(kind => {
    const configured = provider.command === 'opencode' && opencodeConfiguredBaseUrl(provider, kind);
    if (configured && loopbackBase(configured) !== endpoint) return false;
    const base = kind === recommendation.runtime.kind ? recommendation.runtime.defaultEndpoint : opencodeLocalBaseUrl(kind);
    return base && loopbackBase(base) === endpoint;
  }) || null;
}

/** True when an enabled provider points at a federated/private remote host rather than loopback. */
export function isFederatedClientProvider(provider) {
  if (!provider || provider.enabled !== true) return false;
  const endpoint = provider.endpoint;
  if (typeof endpoint !== 'string' || !endpoint.trim()) return false;
  return !isLoopbackEndpoint(endpoint) && isPrivateNetworkEndpoint(endpoint);
}

/** Look up a harness option by id, defaulting to `recommendation.recommendedHarness`. */
export function resolveHarnessOption(recommendation, harnessId) {
  const options = recommendation?.harnessOptions || [];
  if (harnessId) {
    const exact = options.find((opt) => opt.id === harnessId);
    if (exact) return exact;
  }
  return options.find((opt) => opt.id === recommendation?.recommendedHarness) || options[0] || null;
}

/** Find an existing provider record (enabled or disabled) corresponding to one harness option. */
export function findExistingPresetForOption(providers, option, recommendation) {
  if (!Array.isArray(providers) || !option) return null;
  if (recommendation) {
    const equivalent = providers.find(p => matchesRecommendedLocalProvider(p, recommendation)
      && (option.command ? p.command === option.command : p.type === 'api'));
    if (equivalent) return equivalent;
  }
  const ids = [option.providerId, ...(option.fallbackIds || [])];
  for (const id of ids) {
    const found = providers.find((p) => p?.id === id);
    if (found) return found;
  }
  // A disabled custom pair still belongs to the operator. Preview a repair
  // against its existing record instead of minting a second pair.
  return recommendation && providers.find(p => p.enabled === false &&
    (option.command ? p.command === option.command : p.type === 'api') &&
    matchesRecommendedLocalProvider({ ...p, enabled: true }, recommendation)) || null;
}

/**
 * Build the create or update payload to add/enable the recommended provider preset.
 * Preserves unrelated fields when updating an existing (typically disabled) preset.
 */
export function buildRecommendedProviderRecord(recommendation, harnessId, { existingProvider = null, servedModel = null } = {}) {
  const option = resolveHarnessOption(recommendation, harnessId);
  if (!option) return null;

  const modelId = (typeof servedModel === 'string' && servedModel.trim())
    ? servedModel.trim()
    : recommendation.model.servedId;

  if (existingProvider) {
    const existingModels = Array.isArray(existingProvider.models) ? [...existingProvider.models] : [];
    const models = modelId && !existingModels.includes(modelId)
      ? [modelId, ...existingModels]
      : existingModels;
    const patch = {
      enabled: true,
      ...(modelId ? { defaultModel: modelId, models } : {}),
    };
    if (option.id === 'claude' && existingProvider.envVars?.ANTHROPIC_MODEL) {
      patch.envVars = {
        ...existingProvider.envVars,
        ANTHROPIC_MODEL: modelId,
        ANTHROPIC_DEFAULT_OPUS_MODEL: modelId,
        ANTHROPIC_DEFAULT_SONNET_MODEL: modelId,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId,
        ANTHROPIC_SMALL_FAST_MODEL: modelId,
      };
    }
    return { mode: 'update', id: existingProvider.id, payload: patch };
  }

  const kind = recommendation.runtime.kind;
  const endpoint = recommendation.runtime.defaultEndpoint;
  const models = modelId ? [modelId] : [];

  // Dedicated vLLM host providers require the host's private VLLM_API_KEY provisioned by
  // `configureFleetLlmHost()` (or self-host client setup), so never synthesize one here.
  if (kind === 'vllm') return null;

  if (option.id === 'pi') {
    const markerKey = kind === 'splash' ? 'splashBacked'
      : kind === 'mtplx' ? 'mtplxBacked'
        : kind === 'llama' ? 'llamaBacked'
          : kind === 'ollama' ? 'ollamaBacked' : null;
    return {
      mode: 'create',
      payload: {
        id: option.providerId,
        name: `Pi · ${recommendation.runtime.label} (local)`,
        type: 'tui',
        command: 'pi',
        args: [],
        endpoint,
        apiKey: '',
        ...(markerKey ? { [markerKey]: true } : {}),
        models,
        defaultModel: modelId,
        timeout: 900000,
        enabled: true,
        envVars: {},
        secretEnvVars: [],
        tuiIdleTimeoutMs: 180000,
      },
    };
  }

  if (kind === 'splash') {
    if (option.id === 'claude') {
      return {
        mode: 'create',
        payload: {
          id: 'claude-splash',
          name: 'Claude Code · Splash (local)',
          type: 'cli',
          command: 'claude',
          args: ['--print'],
          endpoint,
          apiKey: '',
          splashBacked: true,
          models,
          defaultModel: modelId,
          timeout: 900000,
          enabled: true,
          envVars: {
            ANTHROPIC_BASE_URL: SPLASH_ORIGIN,
            ANTHROPIC_AUTH_TOKEN: 'splash',
            ANTHROPIC_MODEL: modelId,
            ANTHROPIC_DEFAULT_OPUS_MODEL: modelId,
            ANTHROPIC_DEFAULT_SONNET_MODEL: modelId,
            ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId,
            ANTHROPIC_SMALL_FAST_MODEL: modelId,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          },
          secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'],
          headlessArgs: ['--no-session-persistence', '--disable-slash-commands', '--tools', ''],
        },
      };
    }
    if (option.id === 'api') {
      return {
        mode: 'create',
        payload: {
          id: 'splash',
          name: 'Splash (local)',
          type: 'api',
          endpoint,
          apiKey: '',
          splashBacked: true,
          models,
          defaultModel: modelId,
          timeout: 600000,
          enabled: true,
          envVars: {},
          secretEnvVars: [],
        },
      };
    }
    return {
      mode: 'create',
      payload: {
        id: 'opencode-splash-tui',
        name: 'OpenCode · Splash TUI (local)',
        type: 'tui',
        command: 'opencode',
        args: [],
        endpoint,
        apiKey: '',
        splashBacked: true,
        models,
        defaultModel: modelId,
        timeout: 900000,
        enabled: true,
        envVars: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            permission: 'allow',
            provider: {
              splash: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Splash (local)',
                options: { baseURL: endpoint },
              },
            },
          }),
        },
        secretEnvVars: [],
        tuiPromptDelayMs: 2500,
      },
    };
  }

  if (kind === 'mtplx') {
    if (option.id === 'api') {
      return {
        mode: 'create',
        payload: {
          id: 'mtplx',
          name: 'MTPLX (local MTP)',
          type: 'api',
          endpoint,
          apiKey: '',
          models,
          defaultModel: modelId,
          timeout: 300000,
          enabled: true,
          envVars: {},
          secretEnvVars: [],
        },
      };
    }
    return {
      mode: 'create',
      payload: {
        id: 'opencode-mtplx-tui',
        name: 'OpenCode MTPLX TUI (local MTP)',
        type: 'tui',
        command: 'opencode',
        args: [],
        endpoint,
        mtplxBacked: true,
        models,
        defaultModel: modelId,
        timeout: 900000,
        enabled: true,
        envVars: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            permission: 'allow',
            provider: {
              mtplx: {
                npm: '@ai-sdk/openai-compatible',
                name: 'MTPLX (local MTP)',
                options: { baseURL: endpoint },
              },
            },
          }),
        },
        secretEnvVars: [],
        tuiPromptDelayMs: 2500,
      },
    };
  }

  if (kind === 'llama') {
    if (option.id === 'api') {
      return {
        mode: 'create',
        payload: {
          id: 'llama-server',
          name: 'llama.cpp (local)',
          type: 'api',
          endpoint,
          apiKey: '',
          llamaBacked: true,
          models,
          defaultModel: modelId,
          timeout: 300000,
          enabled: true,
          envVars: {},
          secretEnvVars: [],
        },
      };
    }
    return {
      mode: 'create',
      payload: {
        id: 'opencode-llama-tui',
        name: 'OpenCode llama TUI',
        type: 'tui',
        command: 'opencode',
        args: [],
        endpoint,
        llamaBacked: true,
        models,
        defaultModel: modelId,
        timeout: 900000,
        enabled: true,
        envVars: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            permission: 'allow',
            provider: {
              llama: {
                npm: '@ai-sdk/openai-compatible',
                name: 'llama.cpp (local)',
                options: { baseURL: endpoint },
              },
            },
          }),
        },
        secretEnvVars: [],
        tuiPromptDelayMs: 2500,
        tuiIdleTimeoutMs: 180000,
      },
    };
  }

  // Ollama
  if (option.id === 'claude') {
    return {
      mode: 'create',
      payload: {
        id: 'claude-ollama-tui',
        name: 'Claude Ollama TUI (local model)',
        type: 'tui',
        command: 'claude',
        args: ['--dangerously-skip-permissions'],
        ollamaBacked: true,
        models,
        defaultModel: modelId,
        numCtx: recommendation.contextTarget,
        temperature: 0.6,
        thinking: true,
        timeout: 900000,
        enabled: true,
        envVars: {
          ANTHROPIC_BASE_URL: endpoint.replace(/\/v1\/?$/, ''),
          ANTHROPIC_AUTH_TOKEN: 'ollama',
          ANTHROPIC_SMALL_FAST_MODEL: modelId,
        },
        secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'],
        tuiPromptDelayMs: 2500,
      },
    };
  }
  if (option.id === 'api') {
    return {
      mode: 'create',
      payload: {
        id: 'ollama',
        name: 'Ollama',
        type: 'api',
        endpoint,
        apiKey: '',
        models,
        defaultModel: modelId,
        temperature: 0.6,
        thinking: true,
        timeout: 300000,
        enabled: true,
        envVars: {},
        secretEnvVars: [],
      },
    };
  }
  return {
    mode: 'create',
    payload: {
      id: 'opencode-ollama-tui',
      name: 'OpenCode Ollama TUI (local model)',
      type: 'tui',
      command: 'opencode',
      args: [],
      endpoint,
      ollamaBacked: true,
      models,
      defaultModel: modelId,
      temperature: 0.6,
      thinking: true,
      timeout: 900000,
      enabled: true,
      envVars: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          permission: 'allow',
          provider: {
            ollama: {
              npm: '@ai-sdk/openai-compatible',
              name: 'Ollama (local)',
              options: { baseURL: endpoint },
            },
          },
        }),
      },
      secretEnvVars: [],
      tuiPromptDelayMs: 2500,
    },
  };
}
