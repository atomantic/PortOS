/**
 * Host capabilities and the shared hardware-requirement evaluator.
 *
 * Machine-local capability snapshot plus the shared three-state hardware requirement evaluator.
 * Captures coarse platform, architecture, Apple Silicon, memory, CPU, and cached CUDA facts; derives
 * requirements for media models, local-LLM catalog entries, and provider runtimes; hides only
 * known-incompatible choices while preserving `unknown` probe results.
 *
 * This module deliberately reports coarse, machine-local facts only. It never
 * includes a hostname, path, account, or network identity. Consumers use the
 * evaluator's three-state result to hide only a known mismatch; a failed probe
 * stays `unknown` so a transient driver problem cannot make a valid option
 * disappear.
 */

import os from 'node:os';
import { isLocalInstanceEndpoint } from './localEndpoint.js';
import { localRuntimeKind } from './localProviderRuntime.js';
import { isAppleSilicon } from './platform.js';
import { getCudaCapability, getCudaComputeCapability } from './cudaCapability.js';

export const SYSTEM_CAPABILITIES_VERSION = 1;

const KNOWN_CUDA_STATUSES = new Set(['available', 'absent', 'unknown']);

const MEDIA_HARDWARE_REQUIREMENTS = Object.freeze({
  // The legacy entries default to mflux, which is an Apple-MLX runner.
  dev: Object.freeze({ platforms: ['darwin'], requiresAppleSilicon: true }),
  schnell: Object.freeze({ platforms: ['darwin'], requiresAppleSilicon: true }),
  // These are the explicit floors in the shipped model descriptions. Keep
  // them here as derived metadata so older media-models.json files get the
  // same protection without an on-disk migration.
  'flux3-klein-q4': Object.freeze({ minMemoryGb: 32 }),
  'flux3-klein-q6': Object.freeze({ minMemoryGb: 32 }),
  'flux3-klein-q8': Object.freeze({ minMemoryGb: 32 }),
  'flux2-klein-4b': Object.freeze({ minMemoryGb: 16 }),
  'flux2-klein-9b': Object.freeze({ minMemoryGb: 32 }),
  'flux2-klein-4b-int8': Object.freeze({ minMemoryGb: 32 }),
  'flux2-klein-9b-bf16': Object.freeze({ minMemoryGb: 64 }),
  'hidream-i1-full': Object.freeze({ minMemoryGb: 48 }),
  'hidream-i1-fast': Object.freeze({ minMemoryGb: 48 }),
  'qwen-image': Object.freeze({ minMemoryGb: 64 }),
  'qwen-image-edit': Object.freeze({ minMemoryGb: 64 }),
  'z-image-turbo-bf16': Object.freeze({ minMemoryGb: 16 }),
  'ernie-image': Object.freeze({ minMemoryGb: 32 }),
  'ernie-image-turbo': Object.freeze({ minMemoryGb: 32 }),
});

const LOCAL_LLM_HARDWARE_REQUIREMENTS = Object.freeze({
  // These entries are the 15–24 GB builds in the catalog's 32–128 GB tier.
  // The extra headroom accounts for the runtime and context cache, rather
  // than treating the quantized file size as the whole machine requirement.
  'qwen3.8-27b-mlx-4bit': Object.freeze({
    platforms: ['darwin'],
    requiresAppleSilicon: true,
    minMemoryGb: 32,
  }),
  'qwen3.8-27b-uncensored-mlx': Object.freeze({
    platforms: ['darwin'],
    requiresAppleSilicon: true,
    minMemoryGb: 32,
  }),
  'qwen3.8-27b': Object.freeze({ minMemoryGb: 32 }),
  'qwen4-35b-a3b': Object.freeze({ minMemoryGb: 64 }),
  'gemma4-26b-a4b': Object.freeze({ minMemoryGb: 32 }),
  'muse-glimmer-30b': Object.freeze({ minMemoryGb: 32 }),
  'muse-glimmer-1.5-30b': Object.freeze({ minMemoryGb: 32 }),
  'mistral-5-nano-95b-a7b': Object.freeze({ minMemoryGb: 64 }),
  'glm-4.7-flash': Object.freeze({ minMemoryGb: 32 }),
  'olmo-3.1-32b': Object.freeze({ minMemoryGb: 32 }),
  'gemma4-31b': Object.freeze({ minMemoryGb: 64 }),
  'nemotron-3-nano-30b-a3b': Object.freeze({ minMemoryGb: 32 }),
  'nemotron-3.5-lightning': Object.freeze({ minMemoryGb: 32 }),
  'nemotron-3.5-bolt': Object.freeze({ minMemoryGb: 32 }),
  'granite4.2-30b': Object.freeze({ minMemoryGb: 32 }),
  'qwen3.6-27b': Object.freeze({ minMemoryGb: 32 }),
  'inkling-2-mini': Object.freeze({ minMemoryGb: 32 }),
  'inkling-2-mini-mlx': Object.freeze({
    platforms: ['darwin'],
    requiresAppleSilicon: true,
    minMemoryGb: 32,
  }),
  'qwen3-32b': Object.freeze({ minMemoryGb: 32 }),
  'nemotron-cascade-2-30b-a3b': Object.freeze({ minMemoryGb: 32 }),
  'nemotron-cascade-3-30b-a3b': Object.freeze({ minMemoryGb: 32 }),
  'llama4-scout-17b': Object.freeze({ minMemoryGb: 96 }),
  'gpt-oss-120b': Object.freeze({ minMemoryGb: 96 }),
  'nemotron-3-super-120b': Object.freeze({ minMemoryGb: 96 }),
  'nemotron-3.5-super-120b': Object.freeze({ minMemoryGb: 128 }),
  'qwen3.5-122b-a10b': Object.freeze({ minMemoryGb: 96 }),
  'qwen3-coder-30b': Object.freeze({ minMemoryGb: 32 }),
  'devstral-small-2-24b': Object.freeze({ minMemoryGb: 32 }),
  'north-mini-code-1.0': Object.freeze({ minMemoryGb: 32 }),
  'laguna-xs-2.1': Object.freeze({ minMemoryGb: 32 }),
  'ornith-1.5-35b-a3b': Object.freeze({ minMemoryGb: 32 }),
  'ornith-1.5-122b-a10b': Object.freeze({ minMemoryGb: 96 }),
  'flint-1.1-40b-a2b': Object.freeze({ minMemoryGb: 32 }),
  'flint-40b-a2b': Object.freeze({ minMemoryGb: 32 }),
  'nex-n2-mini': Object.freeze({ minMemoryGb: 32 }),
  'qwen3.6-35b-a3b': Object.freeze({ minMemoryGb: 32 }),
  'ripple-preview-65b': Object.freeze({ minMemoryGb: 64 }),
  'qwen3-coder-next': Object.freeze({ minMemoryGb: 64 }),
  'qwen3.6-fable-fusion': Object.freeze({ minMemoryGb: 64 }),
  'qwen3-vl-30b-a3b': Object.freeze({ minMemoryGb: 32 }),
});

// Installed local runtimes expose model IDs with quant/runtime suffixes rather
// than the catalog's stable keys. These aliases keep the automatic gate useful
// for stored provider pins too, including the MLX-only variants.
const LOCAL_MODEL_HARDWARE_REQUIREMENTS = Object.freeze({
  ...LOCAL_LLM_HARDWARE_REQUIREMENTS,
  'nemotron-3-super': Object.freeze({ minMemoryGb: 96 }),
  'nemotron-labs-cascade-3': Object.freeze({ minMemoryGb: 32 }),
  'nemotron-3.5-super': Object.freeze({ minMemoryGb: 128 }),
  'ornith-1.5-35b': Object.freeze({ minMemoryGb: 32 }),
  'ornith-1.5-122b': Object.freeze({ minMemoryGb: 96 }),
  'flint-1.1': Object.freeze({ minMemoryGb: 32 }),
  'flint': Object.freeze({ minMemoryGb: 32 }),
  'qwen4': Object.freeze({ minMemoryGb: 64 }),
  'muse-glimmer-1.5': Object.freeze({ minMemoryGb: 32 }),
  'mistral-5-nano': Object.freeze({ minMemoryGb: 64 }),
  'nemochonk-nano-95b-a7b': Object.freeze({ minMemoryGb: 64 }),
  'qwen3.8-27b-mlx': Object.freeze({
    platforms: ['darwin'],
    requiresAppleSilicon: true,
    minMemoryGb: 32,
  }),
  'gemma4-26b-mlx': Object.freeze({ minMemoryGb: 32, platforms: ['darwin'], requiresAppleSilicon: true }),
  'gemma4-31b-mlx': Object.freeze({ minMemoryGb: 64, platforms: ['darwin'], requiresAppleSilicon: true }),
});
const LOCAL_MODEL_REQUIREMENT_KEYS = Object.freeze(
  Object.keys(LOCAL_MODEL_HARDWARE_REQUIREMENTS).sort((a, b) => b.length - a.length),
);

/** Hardware floors per platform-bound `LOCAL_RUNTIMES` id; cross-platform runtimes (ollama, lmstudio, llama) have none. */
export const PROVIDER_RUNTIME_HARDWARE_REQUIREMENTS = Object.freeze({
  slotstream: Object.freeze({ platforms: ['darwin'], requiresAppleSilicon: true }),
  omlx: Object.freeze({ platforms: ['darwin'], requiresAppleSilicon: true }),
  rapidmlx: Object.freeze({ platforms: ['darwin'], requiresAppleSilicon: true }),
  mkserve: Object.freeze({ platforms: ['darwin'], requiresAppleSilicon: true, minMemoryGb: 36 }),
  splash: Object.freeze({ platforms: ['darwin'], requiresAppleSilicon: true }),
  mtplx: Object.freeze({
    platforms: ['darwin'],
    requiresAppleSilicon: true,
  }),
  vllm: Object.freeze({
    platforms: ['linux', 'win32'],
    requiresNvidiaGpu: true,
    minVramGb: 24,
  }),
  sglang: Object.freeze({
    platforms: ['linux', 'win32'],
    requiresNvidiaGpu: true,
    minVramGb: 32,
    minCudaComputeCapability: 9,
  }),
});

const localProvider = (provider) => Boolean(localRuntimeKind(provider));

const localModelHardwareRequirements = (model) => {
  if (typeof model !== 'string' || !model.trim()) return {};
  const normalized = model.trim().toLowerCase().replace(/[:_/]/g, '-');
  const key = LOCAL_MODEL_REQUIREMENT_KEYS
    .find((candidate) => normalized === candidate || normalized.startsWith(`${candidate}-`));
  return key ? LOCAL_MODEL_HARDWARE_REQUIREMENTS[key] : {};
};

const positiveNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

const uniqueStrings = (value) => [...new Set(
  (Array.isArray(value) ? value : [])
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim()),
)];

/**
 * Normalize the user-editable requirement shape. Unknown values are omitted,
 * not treated as a failing requirement, so old/custom records remain safe to
 * read while the compatibility state stays honest.
 */
export function normalizeHardwareRequirements(requirements) {
  if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)) return {};
  const normalized = {};
  const platforms = uniqueStrings(requirements.platforms);
  const architectures = uniqueStrings(requirements.architectures);
  if (platforms.length) normalized.platforms = platforms;
  if (architectures.length) normalized.architectures = architectures;
  for (const key of ['requiresAppleSilicon', 'requiresNvidiaGpu']) {
    if (typeof requirements[key] === 'boolean') normalized[key] = requirements[key];
  }
  for (const key of ['minMemoryGb', 'minVramGb', 'minCudaComputeCapability']) {
    const value = positiveNumber(requirements[key]);
    if (value !== null) normalized[key] = value;
  }
  return normalized;
}

/** Merge requirement layers, with later explicit values taking precedence. */
function mergeHardwareRequirements(...layers) {
  return normalizeHardwareRequirements(Object.assign({}, ...layers));
}

const memoryGbFromBytes = (bytes) => {
  const number = Number(bytes);
  return Number.isFinite(number) && number > 0
    ? Math.round(number / 1024 ** 3)
    : null;
};

/**
 * Capture the synchronous host facts needed by the selection surfaces.
 * `isAppleSilicon` is the canonical probe and handles Rosetta-launched Node.
 */
export function captureSystemCapabilities({
  platform = process.platform,
  arch = process.arch,
  appleSilicon,
  totalMemoryBytes = os.totalmem(),
  cpuCount = os.cpus().length,
} = {}) {
  const resolvedAppleSilicon = platform === 'darwin'
    ? (typeof appleSilicon === 'boolean' ? appleSilicon : isAppleSilicon({ platform, arch }))
    : false;
  return {
    version: SYSTEM_CAPABILITIES_VERSION,
    platform,
    arch,
    appleSilicon: resolvedAppleSilicon,
    cpuCount: Number.isInteger(cpuCount) && cpuCount > 0 ? cpuCount : null,
    totalMemoryGb: memoryGbFromBytes(totalMemoryBytes),
  };
}

const normalizeCudaCapabilities = (cuda) => {
  const status = KNOWN_CUDA_STATUSES.has(cuda?.status) ? cuda.status : 'unknown';
  const gpus = Array.isArray(cuda?.gpus)
    ? cuda.gpus
      .filter((gpu) => gpu && typeof gpu === 'object')
      .map((gpu) => ({
        name: typeof gpu.name === 'string' ? gpu.name : null,
        vramGb: positiveNumber(gpu.vramGb),
        computeCap: typeof gpu.computeCap === 'string' ? gpu.computeCap : null,
      }))
    : [];
  return {
    status,
    gpus,
    maxVramGb: positiveNumber(cuda?.maxVramGb),
    primaryComputeCap: typeof cuda?.primaryComputeCap === 'string' ? cuda.primaryComputeCap : null,
    error: typeof cuda?.error === 'string' ? cuda.error : null,
  };
};

/**
 * Full capability snapshot for the dedicated system endpoint and provider
 * cards. The CUDA probe has its own cache and three-state result.
 */
export async function detectSystemCapabilities(options = {}) {
  const {
    cudaProbe = getCudaCapability,
    cudaComputeProbe,
    ...captureOptions
  } = options;
  const base = captureSystemCapabilities(captureOptions);
  const cuda = await cudaProbe();
  // Keep injected probes hermetic in tests; production's cached VRAM probe is
  // the only path that automatically adds the cached compute-capability probe.
  const compute = cudaComputeProbe
    ? await cudaComputeProbe()
    : cudaProbe === getCudaCapability && cuda?.status === 'available' && !cuda.primaryComputeCap
      ? await getCudaComputeCapability()
      : null;
  const computeByName = new Map((compute?.gpus || []).map((gpu) => [gpu.name, gpu]));
  const enrichedCuda = compute
    ? {
        ...cuda,
        primaryComputeCap: cuda?.primaryComputeCap || compute.primaryComputeCap,
        gpus: (cuda?.gpus || []).map((gpu) => ({
          ...gpu,
          computeCap: gpu.computeCap || computeByName.get(gpu.name)?.computeCap || null,
        })),
      }
    : cuda;
  return { ...base, cuda: normalizeCudaCapabilities(enrichedCuda) };
}

const reasonFor = (key, value) => {
  if (key === 'platforms') return `Requires ${value.join(' or ')}`;
  if (key === 'architectures') return `Requires ${value.join(' or ')} architecture`;
  if (key === 'requiresAppleSilicon') return 'Requires Apple Silicon';
  if (key === 'requiresNvidiaGpu') return 'Requires an NVIDIA GPU';
  if (key === 'minMemoryGb') return `Requires at least ${value} GB of system memory`;
  if (key === 'minVramGb') return `Requires an NVIDIA GPU with at least ${value} GB VRAM`;
  if (key === 'minCudaComputeCapability') return `Requires CUDA compute capability ${value}+`;
  return 'Hardware requirement not met';
};

const compareCudaCapability = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/**
 * Evaluate a requirement against a capability snapshot.
 *
 * `state: 'unknown'` is intentionally compatible for filtering purposes. A
 * menu hides only `unavailable`, while a caller that needs a hard execution
 * gate can distinguish unknown and ask the runtime to verify again.
 */
export function evaluateHardwareRequirements(requirements, capabilities = captureSystemCapabilities()) {
  const normalized = normalizeHardwareRequirements(requirements);
  const unavailable = [];
  const unknown = [];
  const capability = capabilities || {};

  if (normalized.platforms) {
    if (typeof capability.platform !== 'string') unknown.push(reasonFor('platforms', normalized.platforms));
    else if (!normalized.platforms.includes(capability.platform)) unavailable.push(reasonFor('platforms', normalized.platforms));
  }
  if (normalized.architectures) {
    if (typeof capability.arch !== 'string') unknown.push(reasonFor('architectures', normalized.architectures));
    else if (!normalized.architectures.includes(capability.arch)) unavailable.push(reasonFor('architectures', normalized.architectures));
  }
  if (normalized.requiresAppleSilicon) {
    if (typeof capability.appleSilicon !== 'boolean') unknown.push(reasonFor('requiresAppleSilicon'));
    else if (!capability.appleSilicon) unavailable.push(reasonFor('requiresAppleSilicon'));
  }
  if (normalized.minMemoryGb != null) {
    const memory = positiveNumber(capability.totalMemoryGb);
    if (memory === null) unknown.push(reasonFor('minMemoryGb', normalized.minMemoryGb));
    else if (memory < normalized.minMemoryGb) unavailable.push(reasonFor('minMemoryGb', normalized.minMemoryGb));
  }

  const needsCuda = normalized.requiresNvidiaGpu || normalized.minVramGb != null || normalized.minCudaComputeCapability != null;
  if (needsCuda) {
    const cuda = capability.cuda;
    if (!cuda || !KNOWN_CUDA_STATUSES.has(cuda.status) || cuda.status === 'unknown') {
      unknown.push(reasonFor('requiresNvidiaGpu'));
    } else if (cuda.status === 'absent') {
      unavailable.push(reasonFor('requiresNvidiaGpu'));
    } else {
      if (normalized.minVramGb != null) {
        const vram = positiveNumber(cuda.maxVramGb);
        if (vram === null) unknown.push(reasonFor('minVramGb', normalized.minVramGb));
        else if (vram < normalized.minVramGb) unavailable.push(reasonFor('minVramGb', normalized.minVramGb));
      }
      if (normalized.minCudaComputeCapability != null) {
        const computeCap = compareCudaCapability(cuda.primaryComputeCap);
        if (computeCap === null) unknown.push(reasonFor('minCudaComputeCapability', normalized.minCudaComputeCapability));
        else if (computeCap < normalized.minCudaComputeCapability) {
          unavailable.push(reasonFor('minCudaComputeCapability', normalized.minCudaComputeCapability));
        }
      }
    }
  }

  const reasons = [...new Set([...unavailable, ...unknown])];
  return {
    state: unavailable.length ? 'unavailable' : unknown.length ? 'unknown' : 'available',
    reasons,
    requirements: normalized,
  };
}

export const isHardwareCompatible = (compatibility) => compatibility?.state !== 'unavailable';

/**
 * The one sentence explaining WHY a host was refused, so callers stop
 * hand-rolling it. This module already owns the verdict; owning its wording —
 * and the fallback for an `unavailable` state that carries no reasons — is what
 * keeps every refusal reading the same. `subject` is what the message is about
 * (a model id, a pack name).
 *
 * Mirrored in `client/src/lib/systemCapabilities.js`, like `isHardwareCompatible`.
 */
export const hardwareUnavailableReason = (subject, compatibility) => (
  `${subject} is unavailable on this machine: ${
    (compatibility?.reasons || []).join(' · ') || 'this host does not meet its hardware requirements'}`
);

/** Resolve the derived requirements for an image or video registry entry. */
export function hardwareRequirementsForMediaModel(model, { kind = 'image', bucket } = {}) {
  const runtimeRequirements = {};
  if (kind === 'video') {
    if (bucket === 'mlx') {
      runtimeRequirements.platforms = ['darwin'];
      runtimeRequirements.requiresAppleSilicon = true;
    } else if (bucket === 'cuda') {
      runtimeRequirements.platforms = ['linux', 'win32'];
      runtimeRequirements.requiresNvidiaGpu = true;
    }
  } else if (['mflux', 'flux3', 'minimax-h3-image'].includes(model?.runner) || (!model?.runner && ['dev', 'schnell'].includes(model?.id))) {
    runtimeRequirements.platforms = ['darwin'];
    runtimeRequirements.requiresAppleSilicon = true;
  }
  // Custom image entries may carry the same coarse memory estimate as video
  // entries. Apply it across both registries before the static shipped map and
  // an explicit user override take their usual precedence.
  if (positiveNumber(model?.memoryGb) !== null) runtimeRequirements.minMemoryGb = Number(model.memoryGb);
  return mergeHardwareRequirements(runtimeRequirements, MEDIA_HARDWARE_REQUIREMENTS[model?.id], model?.hardwareRequirements);
}

/** Resolve a catalog entry's explicit platform/memory gates. */
export function hardwareRequirementsForLocalLlm(entry) {
  const platformRequirements = entry?.appleSiliconOnly
    ? { platforms: ['darwin'], requiresAppleSilicon: true }
    : {};
  return mergeHardwareRequirements(platformRequirements, LOCAL_LLM_HARDWARE_REQUIREMENTS[entry?.key], entry?.hardwareRequirements);
}

/** Resolve inferred and user-configured provider requirements. */
export function hardwareRequirementsForProvider(provider) {
  return mergeHardwareRequirements(
    PROVIDER_RUNTIME_HARDWARE_REQUIREMENTS[localRuntimeKind(provider)],
    provider?.hardwareRequirements,
  );
}

export function hardwareRequirementsForProviderModel(provider, model) {
  return mergeHardwareRequirements(
    hardwareRequirementsForProvider(provider),
    localProvider(provider) ? localModelHardwareRequirements(model) : null,
    provider?.modelHardwareRequirements?.[model],
  );
}

/** Add the compatibility facts consumed by model and provider selection UIs. */
export function withHardwareCompatibility(item, capabilities, requirements) {
  const hardwareRequirements = normalizeHardwareRequirements(requirements ?? item?.hardwareRequirements);
  if (Object.keys(hardwareRequirements).length === 0
    && !item?.hardwareRequirements
    && !item?.hardwareCompatibility) return item;
  return {
    ...item,
    hardwareRequirements,
    hardwareCompatibility: evaluateHardwareRequirements(hardwareRequirements, capabilities),
  };
}

export function withProviderHardwareCompatibility(provider, capabilities) {
  // These probes describe this PortOS host, not the machine serving a remote
  // API (including a local CLI harness backed by a fleet GPU endpoint).
  // Preserve requirements, but leave remote hardware unverified and selectable.
  const endpoint = provider?.endpoint;
  const remoteEndpoint = typeof endpoint === 'string' && URL.canParse(endpoint)
    && !isLocalInstanceEndpoint(endpoint);
  const runtimeCapabilities = remoteEndpoint ? null : capabilities;
  const hardwareRequirements = hardwareRequirementsForProvider(provider);
  const modelRequirementLayers = provider?.modelHardwareRequirements || {};
  const modelIds = [...new Set([
    ...(Array.isArray(provider?.models) ? provider.models : []),
    ...Object.keys(modelRequirementLayers),
    provider?.defaultModel,
    provider?.lightModel,
    provider?.mediumModel,
    provider?.heavyModel,
    provider?.ultraModel,
    provider?.fallbackModel,
  ].filter((model) => typeof model === 'string' && model))];
  const modelHardwareCompatibility = Object.fromEntries(modelIds.map((model) => {
    const requirements = hardwareRequirementsForProviderModel(provider, model);
    return [model, evaluateHardwareRequirements(requirements, runtimeCapabilities)];
  }));
  const hasModelRequirements = Object.values(modelHardwareCompatibility).some(
    (compatibility) => Object.keys(compatibility.requirements).length > 0,
  );
  if (Object.keys(hardwareRequirements).length === 0 && !hasModelRequirements) return provider;
  return {
    ...provider,
    hardwareRequirements,
    hardwareCompatibility: evaluateHardwareRequirements(hardwareRequirements, runtimeCapabilities),
    modelHardwareCompatibility,
  };
}
