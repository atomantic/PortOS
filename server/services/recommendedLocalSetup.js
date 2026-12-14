/**
 * Machine-aware local model setup status and preset application for the Providers page.
 *
 * Detects the instance's OS, accelerator, and memory, selects the recommended local model +
 * runtime + harness (`lib/recommendedLocalModel.js`), inspects what is already installed,
 * running, and configured (zero LLM calls, secret-free), and applies the chosen provider preset
 * on explicit user click.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { access } from 'node:fs/promises';
import { cpus } from 'node:os';
import { ServerError } from '../lib/errorHandler.js';
import { bareLocalModelId } from '../lib/provider/providerModels.js';
import { readPortosEnvValue } from '../lib/portosEnv.js';
import { providerModeGroups } from '../lib/aiToolkit/internal/providerModes.js';
import { canonicalStringify } from '../lib/objects.js';
import { LOCAL_RUNTIMES } from '../lib/localProviderRuntime.js';
import { opencodeLocalBaseUrl } from '../lib/opencodeLocalProviders.js';
import { probeOpenAiModels } from '../lib/openAiModelsProbe.js';
import {
  buildRecommendedProviderRecord,
  effectiveLocalModel,
  matchingLocalRuntime,
  findExistingPresetForOption,
  isFederatedClientProvider,
  matchesRecommendedLocalProvider,
  matchesRecommendedModelId,
  recommendLocalModelSetup,
  resolveHarnessOption,
} from '../lib/recommendedLocalModel.js';
import { resolveSpecModelPath } from '../lib/specDecodePresets.js';
import { detectSystemCapabilities } from '../lib/systemCapabilities.js';
import { detectRuntimeInstallation } from './localRuntimeInstallation.js';
import {
  describeRuntimeSetup,
  readRuntimeWeights,
  runtimeSetupBlockedReason,
} from './localRuntimeSetup.js';
import { resetProviderReadinessCache } from './provider/providerReadiness.js';
import { getProviderRuntimeStatuses } from './provider/providerRuntimeInstaller.js';
import {
  createProvider,
  getAllProviders,
  setActiveProvider,
  updateProvider,
} from './provider/providers.js';
import { readPreparedSplashModels, supportsManagedSplash } from './splashManagedRuntime.js';

// A confirmation applies only to the record the operator inspected.
const revisionKey = randomBytes(32);
function affectedPresets(provider, records) {
  if (!provider) return [];
  return providerModeGroups(records).find(group => group.some(item => item.id === provider.id)) || [provider];
}

function presetRevision(records, recommendation, option, servedModel) {
  // modelAccessEffective and modelAccessSource are read-time projections.
  const persisted = records.map(({ modelAccessEffective, modelAccessSource, ...record }) => record)
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHmac('sha256', revisionKey).update(canonicalStringify({
    records: persisted, recommendation: recommendation.id, harness: option.id,
    endpoint: recommendation.runtime.defaultEndpoint, model: servedModel || recommendation.model.servedId,
  })).digest('hex');
}

function selectRecommendation(capabilities, splashSupported, deps) {
  const chipModel = deps.chipModel !== undefined ? deps.chipModel : (cpus()[0]?.model ?? null);
  const dedicatedHost = deps.dedicatedHost ?? (readPortosEnvValue('PORTOS_FLEET_LLM_ENABLED') === '1');
  return recommendLocalModelSetup(capabilities, { splashSupported, chipModel, dedicatedHost });
}

const probeLocalModels = endpoint => probeOpenAiModels(endpoint, { allowRedirects: false });

const fileExists = (path) => access(path).then(() => true).catch(error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

async function probeRuntimeAndModel(recommendation, deps) {
  const kind = recommendation.runtime.kind;
  const endpoint = recommendation.runtime.defaultEndpoint;

  // Dedicated RTX 3090 vLLM host uses its own status probe (Docker, weights, queue).
  if (kind === 'vllm') {
    const getFleetStatus = deps.getFleetLlmHostStatus
      || (async () => (await import('./fleetLlmHost.js')).getFleetLlmHostStatus());
    const fleet = await getFleetStatus().catch(() => null);
    const dockerOk = fleet?.checks?.find((c) => c.id === 'docker')?.ok === true;
    const weightsOk = fleet?.checks?.find((c) => c.id === 'weights')?.ok === true;
    const serving = Boolean(fleet?.serving);
    const runtimeReachable = Boolean(fleet?.runtimeReachable);
    const canStartDocker = !dockerOk && fleet?.specs?.platform === 'win32';
    const canSetUp = serving || weightsOk || canStartDocker;
    return {
      observationFailed: !Array.isArray(fleet?.checks),
      installed: dockerOk,
      running: serving || runtimeReachable,
      serving,
      modelPresent: serving || weightsOk,
      servedModelId: serving ? fleet.model : null,
      servedModels: serving && fleet?.model ? [fleet.model] : [],
      weights: weightsOk ? 'ready' : 'empty',
      setup: {
        runtime: 'vllm',
        label: recommendation.runtime.label,
        action: canSetUp ? 'fleet-host-setup' : null,
        actionLabel: serving ? 'Reapply dedicated host setup' : canSetUp ? 'Set up from existing runtime' : null,
        provisions: false,
        blockedReason: canSetUp ? null : 'A prepared vLLM runtime is required. For local inference, use llama.cpp on demand.',
      },
      fleetHost: fleet
        ? { enabled: Boolean(fleet.enabled), serving, hasApiKey: Boolean(fleet.hasApiKey), model: fleet.model || null }
        : null,
    };
  }

  const readInstallation = deps.detectRuntimeInstallation || detectRuntimeInstallation;
  const probeModels = deps.probeOpenAiModels || probeLocalModels;
  const readWeights = deps.readRuntimeWeights || readRuntimeWeights;
  const checkBlocked = deps.runtimeSetupBlockedReason || runtimeSetupBlockedReason;
  const checkFile = deps.fileExists || fileExists;

  const [installation, probe] = await Promise.all([
    readInstallation(kind, { strict: true }),
    probeModels(endpoint),
  ]);

  const running = Boolean(probe?.reachable);
  const installed = Boolean(installation) || running;
  const servedModels = Array.isArray(probe?.models) ? probe.models : [];
  const matchedServed = servedModels.find((id) => matchesRecommendedModelId(id, recommendation)) || null;

  let weights = 'unknown';
  let modelPresent = Boolean(matchedServed);
  let modelBlockedReason = null;

  if (kind === 'splash') {
    const readSelectedModel = deps.configuredSplashModel
      || (async () => (await import('./splashServerManager.js')).configuredSplashModel({ forStart: true }));
    const readPreparedModels = deps.readPreparedSplashModels || readPreparedSplashModels;
    const [selectedModel, preparedModels] = await Promise.all([
      readSelectedModel(),
      installation ? readPreparedModels(installation) : [],
    ]);
    const prepared = preparedModels.includes(recommendation.model.servedId);
    weights = prepared ? 'ready' : 'empty';
    modelPresent ||= prepared;
    if (selectedModel !== recommendation.model.servedId) {
      modelBlockedReason = `Select ${recommendation.model.label} on the Splash card in Runtimes.`;
    } else if (installation && !prepared) {
      modelBlockedReason = `Use Prepare ${recommendation.model.label} on the Splash card in Runtimes.`;
    }
  } else if (kind === 'mtplx') {
    if (installed && !running) {
      weights = await readWeights('mtplx').catch(() => 'unknown');
    } else if (running) {
      weights = servedModels.length > 0 ? 'ready' : 'empty';
    }
    if (!modelPresent && weights === 'ready') {
      // MTPLX has a cached checkpoint; confirm whether an Inkling 2 Mini checkpoint is among them.
      const listMtplx = deps.listMtplxCachedModels
        || (async () => (await import('../lib/mtplxModels.js')).listMtplxCachedModels());
      const cached = await listMtplx();
      if (!Array.isArray(cached?.models)) throw new Error('Could not read the local MTPLX model cache');
      const cachedRows = cached.models;
      modelPresent = cachedRows.some((row) =>
        row?.validation?.ok !== false && matchesRecommendedModelId(row?.repo_id, recommendation),
      );
    }
  } else if (kind === 'llama') {
    if (!modelPresent && recommendation.model.modelPath) {
      modelPresent = await checkFile(resolveSpecModelPath(recommendation.model.modelPath));
    }
    weights = modelPresent ? 'ready' : 'empty';
  } else if (kind === 'ollama') {
    weights = matchedServed ? 'ready' : (running ? 'empty' : 'unknown');
  }

  const runtimeDef = LOCAL_RUNTIMES[kind];
  const blockedReason = running || !runtimeDef
    ? null
    : await checkBlocked({ ...runtimeDef, kind, endpoint }) || modelBlockedReason;
  const setup = describeRuntimeSetup(kind, { installed, running, weights, blockedReason });

  return {
    observationFailed: !probe || (running ? !Array.isArray(probe.models) : probe.error !== 'ECONNREFUSED')
      || (kind === 'mtplx' && installed && weights === 'unknown'),
    installed,
    running,
    serving: running && Boolean(matchedServed),
    modelPresent,
    servedModelId: matchedServed,
    servedModels,
    weights,
    setup,
    fleetHost: null,
  };
}

async function verifyMatchingPresets(providers, recommendation, runtime, harnesses, deps) {
  const primary = recommendation.runtime.kind;
  const probes = new Map([[primary, { reachable: runtime.running, installed: runtime.installed, models: runtime.servedModels, unknown: runtime.observationFailed }]]);
  const candidates = [];
  for (const provider of providers) {
    const kind = matchingLocalRuntime(provider, recommendation);
    if (!probes.has(kind)) {
      // A maximum of one read per supported alternate runtime, regardless of
      // how many CLI/TUI aliases use it. Only known loopback URLs qualify.
      const endpoint = opencodeLocalBaseUrl(kind);
      const probe = await (deps.probeOpenAiModels || probeLocalModels)(endpoint).catch(() => null);
      const installed = probe?.reachable || await (deps.detectRuntimeInstallation || detectRuntimeInstallation)(kind, { strict: true });
      probes.set(kind, { ...probe, installed: !!installed, unknown: !probe || (probe.reachable ? !Array.isArray(probe.models) : probe.error !== 'ECONNREFUSED') });
    }
    const probe = probes.get(kind);
    const model = bareLocalModelId(effectiveLocalModel(provider), kind) || recommendation.model.servedId;
    const installed = provider.command ? harnesses?.[provider.command]?.installed : true;
    const verified = installed === true && probe.models?.includes(model) === true;
    const candidate = { providerId: provider.id, model, runtime: kind, running: probe.reachable === true,
      verified, runtimeInstalled: probe.installed, harnessReady: installed === true, unknown: probe.unknown || typeof installed !== 'boolean' };
    if (verified) return candidate;
    candidates.push(candidate);
  }
  return candidates.find(item => !item.unknown && item.runtimeInstalled && item.harnessReady && !item.running)
    || candidates.find(item => !item.unknown) || candidates[0] || null;
}

/**
 * Inspect host hardware, recommended local model/runtime, installed prerequisites, and
 * whether an enabled provider already satisfies the recommendation.
 */
export async function getRecommendedLocalSetupStatus(deps = {}) {
  const detectCaps = deps.detectSystemCapabilities || detectSystemCapabilities;
  const checkSplash = deps.supportsManagedSplash || supportsManagedSplash;
  const readProviders = deps.getAllProviders || getAllProviders;
  const readHarnesses = deps.getProviderRuntimeStatuses || getProviderRuntimeStatuses;

  const [capabilities, splashSupported, providerData, harnessMap] = await Promise.all([
    detectCaps(),
    checkSplash(),
    readProviders(),
    readHarnesses(),
  ]);

  if (!Array.isArray(providerData?.providers)) throw new Error('Could not read installed provider presets');
  const providers = providerData.providers;
  const recommendation = selectRecommendation(capabilities, splashSupported, deps);
  const runtimeState = await probeRuntimeAndModel(recommendation, deps);

  const matchedProviders = providers.filter((p) => matchesRecommendedLocalProvider(p, recommendation));
  const fleetClientProviders = providers.filter(isFederatedClientProvider);

  const presetByHarness = {};
  for (const option of recommendation.harnessOptions) {
    const existing = findExistingPresetForOption(providers, option, recommendation);
    const affected = affectedPresets(existing, providers);
    presetByHarness[option.id] = {
      exists: Boolean(existing),
      revision: presetRevision(affected, recommendation, option, runtimeState.servedModelId),
      affectedIds: affected.map(record => record.id),
      manualRepair: Boolean(existing && (!matchingLocalRuntime(existing, recommendation)
        || (option.command ? existing.command !== option.command : existing.type !== 'api'))),
      currentModel: existing ? effectiveLocalModel(existing) : null,
      enabled: existing?.enabled === true,
      configured: Boolean(existing && matchesRecommendedLocalProvider(existing, recommendation)),
      providerId: existing?.id || option.providerId,
      providerName: existing?.name || `${option.label} · ${recommendation.runtime.label}`,
    };
  }

  const harnesses = {};
  for (const option of recommendation.harnessOptions) {
    if (!option.command) continue;
    const status = harnessMap?.[option.command];
    if (status) {
      harnesses[option.command] = {
        id: status.id,
        label: status.label,
        installed: Boolean(status.installed),
        installable: Boolean(status.installable),
        version: status.version ?? null,
        method: status.method ?? null,
        blockedReason: status.blockedReason ?? null,
        docsUrl: status.docsUrl ?? null,
      };
    }
  }

  const verification = await verifyMatchingPresets(matchedProviders, recommendation, runtimeState, harnessMap, deps);
  return {
    checkUnavailable: !capabilities?.platform || !capabilities.totalMemoryGb ||
      (capabilities.platform === 'darwin' ? typeof capabilities.appleSilicon !== 'boolean'
        : !['available', 'absent'].includes(capabilities.cuda?.status)) ||
      (verification ? verification.unknown : runtimeState.observationFailed ||
        recommendation.harnessOptions.some(option => option.command && typeof harnessMap?.[option.command]?.installed !== 'boolean')),
    verification,
    capabilities: {
      platform: capabilities?.platform ?? null,
      arch: capabilities?.arch ?? null,
      appleSilicon: Boolean(capabilities?.appleSilicon),
      totalMemoryGb: capabilities?.totalMemoryGb ?? null,
      cuda: capabilities?.cuda ?? null,
    },
    recommendation,
    configured: {
      isConfigured: matchedProviders.length > 0 || fleetClientProviders.length > 0,
      localConfigured: matchedProviders.length > 0,
      fleetClientConfigured: fleetClientProviders.length > 0,
      matchedProviderIds: matchedProviders.map((p) => p.id),
      fleetClientProviderIds: fleetClientProviders.map((p) => p.id),
      presetByHarness,
    },
    runtime: {
      kind: recommendation.runtime.kind,
      label: recommendation.runtime.label,
      endpoint: recommendation.runtime.defaultEndpoint,
      ...runtimeState,
    },
    harnesses,
  };
}

/**
 * Add or enable & configure the provider preset for this host's recommended local setup.
 * Re-derives the recommendation server-side so no client-supplied endpoint or command is trusted.
 */
export async function applyRecommendedLocalProvider({ harnessId, setDefault = false, expectedRevision } = {}, deps = {}) {
  const detectCaps = deps.detectSystemCapabilities || detectSystemCapabilities;
  const checkSplash = deps.supportsManagedSplash || supportsManagedSplash;
  const readProviders = deps.getAllProviders || getAllProviders;
  const doCreate = deps.createProvider || createProvider;
  const doUpdate = deps.updateProvider || updateProvider;
  const doSetActive = deps.setActiveProvider || setActiveProvider;
  const probeModels = deps.probeOpenAiModels || probeLocalModels;

  const [capabilities, splashSupported, providerData] = await Promise.all([
    detectCaps(),
    checkSplash(),
    readProviders(),
  ]);

  const recommendation = selectRecommendation(capabilities, splashSupported, deps);
  const option = harnessId
    ? recommendation.harnessOptions.find((item) => item.id === harnessId)
    : resolveHarnessOption(recommendation, recommendation.recommendedHarness);

  if (!option) {
    throw new ServerError(`Unsupported harness option "${String(harnessId)}" for ${recommendation.runtime.label}.`, {
      status: 400,
      code: 'INVALID_HARNESS_OPTION',
    });
  }

  if (option.fleetClientSelfHost) {
    throw new ServerError('Use Fleet setup to wire a self-host coding-agent preset with the dedicated host API key.', {
      status: 409,
      code: 'USE_FLEET_CLIENT_SETUP',
    });
  }

  if (!Array.isArray(providerData?.providers)) throw new Error('Could not read installed provider presets');
  const providers = providerData.providers;
  const existing = findExistingPresetForOption(providers, option, recommendation);

  if (expectedRevision !== undefined && existing && (!matchingLocalRuntime(existing, recommendation)
      || (option.command ? existing.command !== option.command : existing.type !== 'api'))) {
    throw new ServerError('Review the customized endpoint and harness in Providers.', { status: 409, code: 'PRESET_CUSTOMIZED' });
  }

  if (recommendation.runtime.kind === 'vllm' && !existing) {
    throw new ServerError('Run dedicated host setup first — it creates and wires the Direct API provider with the host API key.', {
      status: 409,
      code: 'USE_FLEET_HOST_SETUP',
    });
  }

  // If the runtime is already answering, prefer the live served model id that matches the recommendation.
  const probe = await probeModels(recommendation.runtime.defaultEndpoint).catch(() => ({ reachable: false, models: null }));
  const servedModel = Array.isArray(probe?.models)
    ? probe.models.find((id) => matchesRecommendedModelId(id, recommendation)) || null
    : null;

  const assertCurrent = records => {
    const selected = findExistingPresetForOption(records, option, recommendation);
    if (presetRevision(affectedPresets(selected, records), recommendation, option, servedModel) !== expectedRevision) {
      throw new ServerError('The preset or recommended model changed. Refresh and review it again.', { status: 409, code: 'PRESET_CHANGED' });
    }
  };
  if (expectedRevision !== undefined) assertCurrent(providers);
  const plan = buildRecommendedProviderRecord(recommendation, option.id, {
    existingProvider: existing,
    servedModel,
  });

  if (!plan) {
    throw new ServerError('Could not build provider configuration for the selected preset.', {
      status: 400,
      code: 'UNSUPPORTED_PRESET',
    });
  }

  // The toolkit invokes this assertion after loading the latest records inside
  // its write queue, so an intervening edit or newly linked preset wins.
  const guards = expectedRevision === undefined ? [] : [{ assertCatalog: assertCurrent }];
  const saved = plan.mode === 'update'
    ? await doUpdate(plan.id, plan.payload, ...guards)
    : await doCreate(plan.payload, ...guards);

  if (setDefault && saved?.id) {
    await doSetActive(saved.id);
  }

  resetProviderReadinessCache();

  return {
    success: true,
    created: plan.mode === 'create',
    provider: saved,
    activeProviderSet: Boolean(setDefault && saved?.id),
    recommendationId: recommendation.id,
  };
}
