/**
 * Describe and apply the local Persistent Mind setup. Prefer an existing
 * Splash install on supported Macs; Ollama is an explicit alternative.
 * Applying a profile never starts it, installs a runtime, or pulls a model.
 */

import { SPLASH_MODEL, splashModelById } from '../lib/splashRuntime.js';
import { SPLASH_API_PRESET_ID, enableSplashApiPreset, isSplashApiPreset, splashPresetOffersInkling } from './splashApiPreset.js';
import { detectSystemCapabilities } from '../lib/systemCapabilities.js';
import {
  LOCAL_PERSISTENT_MIND_PROVIDER_ID,
  localPersistentMindRecommendation,
  matchesLocalPersistentMindModel,
} from '../lib/localPersistentMindRecommendation.js';
import { hasPersistentMindRoute, normalizePersistentMindProfile } from '../lib/persistent/persistentMindProfile.js';
import { findCommandOnPath } from '../lib/processEnv.js';
import { getNavPageForPath } from '../lib/navManifest.js';
import { isLocalInstanceHost } from '../lib/localEndpoint.js';
import { effectiveModelAccess, providerConfiguredModels, scopeModelsByAccess } from '../lib/aiToolkit/internal/modelAccess.js';
import { getProviderById, updateProvider } from './provider/providers.js';
import { listManagedBackendModels } from './localLlm.js';
import * as ollamaManager from './ollamaManager.js';
import { getConfig } from './cos/cosState.js';
import { updateConfig } from './cos/cos.js';

const STEP_IDS = Object.freeze([
  'recommendation',
  'ollama-installed',
  'ollama-running',
  'model-present',
  'provider-enabled',
  'mind-profile',
]);

const step = (id, status, detail = null, action = null) => ({
  id,
  status, // 'ready' | 'todo' | 'blocked' | 'skipped'
  detail,
  action,
});

function matchesManagedDaemon(provider) {
  if (provider?.type !== 'api') return false;
  try {
    const endpoint = new URL(provider.endpoint);
    const daemon = new URL(ollamaManager.getBaseUrl());
    const host = url => isLocalInstanceHost(url.hostname) ? 'loopback' : url.hostname;
    return isLocalInstanceHost(daemon.hostname) && endpoint.protocol === daemon.protocol && host(endpoint) === host(daemon)
      && endpoint.port === daemon.port && endpoint.pathname.replace(/\/$/, '') === '/v1';
  } catch {
    return false;
  }
}

function isModelSelectable(provider, modelId) {
  return scopeModelsByAccess([modelId], effectiveModelAccess(provider), { keep: providerConfiguredModels(provider) }).length > 0;
}

async function probeOllamaInstalled(findCommand = findCommandOnPath) {
  const resolved = await findCommand('ollama');
  return Boolean(resolved);
}

async function probeOllamaRunning() {
  const status = await ollamaManager.getStatus().catch(() => null);
  return status?.available === true;
}

function listedModelIds(models) {
  return (Array.isArray(models) ? models : [])
    .map((m) => (typeof m === 'string' ? m : m?.id || m?.name))
    .filter((id) => typeof id === 'string' && id.trim())
    .map((id) => id.trim());
}

function resolveInstalledModelId(ids, model) {
  return ids.find(id => id.toLowerCase() === model.toLowerCase())
    || ids.find(id => matchesLocalPersistentMindModel(id, model))
    || null;
}

/**
 * The id Apply may write. An explicit `modelId` is honored only when that
 * exact id is on the daemon's list, or when it names the recommended model
 * and an installed alias is already there — the installed id is what gets
 * pinned, never the unpulled spelling.
 */
function installedPinTarget(status, requestedId) {
  if (status.modelCatalog !== 'listed') return null;
  const installed = new Set(status.installedModelIds || []);
  if (!requestedId) return status.matchedModel || null;
  if (installed.has(requestedId)) return requestedId;
  if (matchesLocalPersistentMindModel(requestedId, status.recommendation.model) && status.matchedModel && installed.has(status.matchedModel)) {
    return status.matchedModel;
  }
  return null;
}

function pinRefusal(status) {
  if (status.modelCatalog === 'listed') {
    return `Pull \`${status.recommendation.model}\` before pinning the Persistent Mind profile.`;
  }
  if (status.modelCatalog === 'list-failed') {
    return 'The Ollama model list could not be read. Confirm the recommended model is installed before pinning the Persistent Mind profile.';
  }
  return 'Start Ollama and confirm the recommended model is installed before pinning the Persistent Mind profile.';
}

async function describeSplashMindSetup(profile, profileReadable, recommendation, { probeSplashEndpoint, readInstalledSplashVersion }) {
  const runtime = await probeSplashEndpoint();
  const running = runtime.state === 'external' && runtime.model === SPLASH_MODEL;
  if (!running && !await readInstalledSplashVersion()) return null;
  const provider = await getProviderById(SPLASH_API_PRESET_ID).catch(() => null);
  const providerUsable = isSplashApiPreset(provider) && splashPresetOffersInkling(provider);
  const providerEnabled = providerUsable && provider.enabled === true;
  const mindConfigured = hasPersistentMindRoute(profile);
  const mindProfileReady = running && providerEnabled && profile.enabled && profile.providerId === SPLASH_API_PRESET_ID && profile.model === SPLASH_MODEL;
  const canConfigureMind = running && providerUsable && profileReadable && !mindConfigured;
  const servedOther = runtime.state === 'external' && !running;
  const otherLabel = splashModelById(runtime.model)?.label ?? runtime.model;
  const splashDetail = running
    ? 'Splash is running and serving Inkling 2 Mini. No additional download is needed.'
    : servedOther
      ? `Splash is running ${otherLabel}, not Inkling 2 Mini. Switch its model from Splash runtime before setting up Mind.`
      : 'Splash is already installed. Start it from Splash runtime before setting up Mind.';
  const steps = [
    step('splash-running', running ? 'ready' : 'todo', splashDetail),
    step('provider-enabled', providerEnabled ? 'ready' : providerUsable ? 'todo' : 'blocked', providerEnabled
      ? 'The Splash Direct API preset is enabled.'
      : providerUsable
        ? 'The Splash Direct API preset must be enabled. Use for Persistent Mind can enable it when Splash is ready.'
        : 'The built-in Splash Direct API preset is missing or customized. Review it in Providers.'),
    step('mind-profile', mindProfileReady ? 'ready' : mindConfigured ? 'skipped' : 'todo', mindConfigured
      ? 'Your saved Persistent Mind profile stays unchanged.'
      : canConfigureMind ? 'Choose Use for Persistent Mind to pin this model without starting Mind.' : 'Once Splash and its API preset are ready, you can pin the model here.'),
  ];
  return {
    applicable: true,
    recommendation: {
      ...recommendation,
      id: 'apple-splash-inkling-mind',
      providerId: SPLASH_API_PRESET_ID,
      providerLabel: 'Splash',
      model: SPLASH_MODEL,
      modelLabel: 'Inkling 2 Mini',
      runtime: 'Splash',
      topology: 'Persistent Mind → Splash Direct API → Inkling 2 Mini',
      note: 'Uses the Splash runtime and weights you already have. You can still choose Ollama separately in the provider picker.',
    },
    steps,
    stepIds: steps.map(({ id }) => id),
    ready: running && providerEnabled,
    matchedModel: running ? SPLASH_MODEL : null,
    providerEnabled,
    mindConfigured,
    mindProfileReady,
    canConfigureMind,
  };
}

async function pinUnconfiguredMind(providerId, model) {
  const saved = await updateConfig({
    persistentMindProfile: { enabled: true, providerId, model },
  }, { requireUnconfiguredMind: true });
  return normalizePersistentMindProfile(saved?.persistentMindProfile);
}

/**
 * Describe the hardware-aware Persistent Mind setup checklist.
 *
 * @param {{ capabilities?: object, findCommand?: Function, providerId?: string, splashRuntime?: object }} [deps]
 */
export async function describeLocalPersistentMindSetup(deps = {}) {
  const [capabilities, config] = await Promise.all([
    deps.capabilities || detectSystemCapabilities(),
    getConfig().catch(() => null),
  ]);
  const profile = normalizePersistentMindProfile(config?.persistentMindProfile);
  const mindConfigured = hasPersistentMindRoute(profile);
  const recommendation = localPersistentMindRecommendation(capabilities);
  // Probe only the known loopback Splash daemon, and never on the explicit
  // Ollama apply path. A stale Apply button cannot select another runtime.
  if (recommendation?.audience === 'apple-silicon' && deps.providerId !== LOCAL_PERSISTENT_MIND_PROVIDER_ID) {
    const splashRuntime = deps.splashRuntime || await import('./splashManagedRuntime.js');
    const splash = await describeSplashMindSetup(profile, Boolean(config), recommendation, splashRuntime);
    if (splash) return splash;
  }
  if (deps.providerId === SPLASH_API_PRESET_ID) {
    return { applicable: false, recommendation: null, steps: [], ready: false, mindConfigured };
  }
  const steps = [];

  if (!recommendation) {
    steps.push(step(
      'recommendation',
      'skipped',
      `This host has a curated GPU coding-agent path (or otherwise does not use the free local Persistent Mind default). Use ${getNavPageForPath('/models/llms-runtimes')?.breadcrumb ?? 'Runtimes'} → Recommended coding-agent setup when applicable.`,
    ));
    return {
      applicable: false,
      recommendation: null,
      steps,
      stepIds: STEP_IDS,
      ready: false,
      mindConfigured,
    };
  }

  steps.push(step(
    'recommendation',
    'ready',
    `${recommendation.machine}: ${recommendation.topology}.`,
  ));

  const [cliPresent, running] = await Promise.all([
    probeOllamaInstalled(deps.findCommand || findCommandOnPath),
    probeOllamaRunning(),
  ]);
  const installed = cliPresent || running;
  steps.push(step(
    'ollama-installed',
    installed ? 'ready' : 'todo',
    cliPresent ? 'Ollama CLI is on PATH.' : running ? 'Ollama is already answering on the local endpoint.' : 'Ollama is not installed (or not on PortOS PATH).',
    installed ? null : { kind: 'install-backend', backend: 'ollama', label: 'Install Ollama' },
  ));

  if (installed) {
    steps.push(step(
      'ollama-running',
      running ? 'ready' : 'todo',
      running ? 'Ollama daemon is answering on the local endpoint.' : 'Ollama is installed but not answering yet.',
      running ? null : { kind: 'start-ollama', label: 'Start Ollama' },
    ));
  } else {
    steps.push(step(
      'ollama-running',
      'blocked',
      'Install Ollama before starting the daemon.',
    ));
  }

  let matchedModel = null;
  let installedModelIds = [];
  // A failed or skipped list is not an empty catalog. Only `listed` may say
  // the recommended model is absent.
  let modelCatalog = 'daemon-down';
  if (running) {
    try {
      const { models, error } = await listManagedBackendModels('ollama');
      if (error || !Array.isArray(models)) throw new Error(error || 'Ollama model list unavailable');
      installedModelIds = listedModelIds(models);
      matchedModel = resolveInstalledModelId(installedModelIds, recommendation.model);
      modelCatalog = 'listed';
    } catch {
      modelCatalog = 'list-failed';
    }
  }

  if (modelCatalog === 'listed') {
    steps.push(step(
      'model-present',
      matchedModel ? 'ready' : 'todo',
      matchedModel
        ? `Recommended model is present as \`${matchedModel}\`.`
        : `Pull \`${recommendation.model}\` (${recommendation.modelSize}) — tool-capable instruct build for the mind.`,
      matchedModel
        ? null
        : {
          kind: 'pull-model',
          backend: 'ollama',
          modelId: recommendation.model,
          label: `Pull ${recommendation.modelLabel}`,
        },
    ));
  } else if (modelCatalog === 'list-failed') {
    steps.push(step(
      'model-present',
      'blocked',
      'Ollama is answering, but the installed-model list could not be read.',
    ));
  } else {
    steps.push(step(
      'model-present',
      'blocked',
      'Start Ollama before pulling the recommended model.',
    ));
  }

  const provider = await getProviderById(LOCAL_PERSISTENT_MIND_PROVIDER_ID).catch(() => null);
  const preserveProviderDefault = recommendation.audience === 'apple-silicon';
  const providerUsable = Boolean(provider) && (!preserveProviderDefault || matchesManagedDaemon(provider));
  const providerEnabled = providerUsable && provider.enabled === true;
  const providerModelOk = preserveProviderDefault || (matchedModel
    ? matchesLocalPersistentMindModel(provider?.defaultModel, recommendation.model)
    : false);

  let providerStatus = 'todo';
  let providerDetail = preserveProviderDefault
    ? 'Enable the existing Ollama Direct API provider.'
    : 'Enable the built-in Ollama API provider and pin the recommended model.';
  if (!provider) {
    providerStatus = 'blocked';
    providerDetail = 'The built-in `ollama` provider record is missing.';
  } else if (!providerUsable) {
    providerStatus = 'blocked';
    providerDetail = 'The Ollama provider points somewhere other than the managed Ollama API. Review it in Providers.';
  } else if (providerEnabled && matchedModel && providerModelOk) {
    providerStatus = 'ready';
    providerDetail = preserveProviderDefault
      ? 'The Ollama Direct API provider is enabled. Your provider default stays unchanged.'
      : `Ollama provider is enabled with default \`${provider.defaultModel}\`.`;
  } else if (providerEnabled && matchedModel && !providerModelOk) {
    providerStatus = 'todo';
    providerDetail = `Ollama provider is enabled — set default model to \`${matchedModel}\`.`;
  } else if (providerEnabled && !matchedModel) {
    providerStatus = 'ready';
    providerDetail = 'Ollama provider is enabled. Pull the recommended model next (or apply after the pull).';
  }

  steps.push(step(
    'provider-enabled',
    providerStatus,
    providerDetail,
    providerUsable && providerStatus === 'todo'
      ? { kind: 'enable-provider', providerId: LOCAL_PERSISTENT_MIND_PROVIDER_ID, label: 'Enable Ollama provider' }
      : null,
  ));

  const modelSelectable = !matchedModel || !provider || isModelSelectable(provider, matchedModel);
  const canConfigureMind = Boolean(config) && !mindConfigured && Boolean(matchedModel) && providerUsable && modelSelectable;
  const mindPinned = profile.enabled === true
    && profile.providerId === LOCAL_PERSISTENT_MIND_PROVIDER_ID
    && matchesLocalPersistentMindModel(profile.model, recommendation.model);
  // A pin to weights that are not pulled fails every mind wake with
  // model-not-found, so it is not ready until the model list confirms it.
  // Daemon-down and a failed list are a different fact from "not pulled".
  const mindReady = mindPinned && installedModelIds.includes(profile.model);
  let mindDetail = 'Optionally pin Persistent Mind to the Ollama provider and recommended model.';
  if (mindReady) {
    mindDetail = `Persistent Mind profile pins \`${profile.providerId}\` / \`${profile.model}\`.`;
  } else if (mindPinned && modelCatalog === 'listed') {
    mindDetail = `Persistent Mind profile pins \`${profile.providerId}\` / \`${profile.model}\`, but that model is not pulled — mind wakes fail until it is.`;
  } else if (mindPinned && modelCatalog === 'list-failed') {
    mindDetail = `Persistent Mind profile pins \`${profile.providerId}\` / \`${profile.model}\`, but the model list could not be read. Mind wakes stay unconfirmed until the list succeeds and the model is installed.`;
  } else if (mindPinned) {
    mindDetail = `Persistent Mind profile pins \`${profile.providerId}\` / \`${profile.model}\`, but Ollama is unavailable. Mind wakes fail until the daemon is up and the model is installed.`;
  }
  const keepExisting = mindConfigured && !mindPinned;
  if (keepExisting) mindDetail = 'Persistent Mind already has a provider or model. Its configuration stays unchanged.';
  if (!modelSelectable && !mindConfigured) mindDetail = 'The installed model is hidden by this provider’s Model access settings.';
  if (!config) mindDetail = 'The Persistent Mind profile could not be read. Refresh before setting it up.';
  steps.push(step(
    'mind-profile',
    mindReady ? 'ready' : keepExisting ? 'skipped' : 'todo',
    mindDetail,
    canConfigureMind ? { kind: 'set-mind-profile', label: 'Set Persistent Mind profile', optional: true } : null,
  ));

  const requiredReady = steps
    .filter((s) => s.id !== 'mind-profile')
    .every((s) => s.status === 'ready' || s.status === 'skipped');

  return {
    applicable: true,
    recommendation,
    steps,
    stepIds: STEP_IDS,
    ready: requiredReady,
    matchedModel,
    installedModelIds,
    modelCatalog,
    providerEnabled,
    providerUsable,
    mindProfileReady: mindReady,
    mindConfigured,
    mindProfileReadable: Boolean(config),
    canConfigureMind,
  };
}

/**
 * Apply only the requested API preset. Older Ollama-only clients may omit its
 * id. A model must be available from the chosen daemon before pinning Mind.
 *
 * @param {{ providerId?: string, setMindProfile?: boolean, modelId?: string }} [options]
 */
export async function applyLocalPersistentMindSetup(options = {}) {
  const setMindProfile = options.setMindProfile === true;
  // Old callers of this Ollama-only endpoint stay on their explicit lane.
  const providerId = options.providerId ?? LOCAL_PERSISTENT_MIND_PROVIDER_ID;
  const status = await describeLocalPersistentMindSetup({ providerId });
  if (providerId === SPLASH_API_PRESET_ID) {
    if (!setMindProfile || !status.canConfigureMind || (options.modelId && options.modelId !== SPLASH_MODEL)) {
      return {
        success: false, status,
        error: status.mindConfigured
          ? 'Persistent Mind already has a provider or model. Review its profile in Settings.'
          : 'Splash and Inkling are not ready for this setup. Refresh and review the Splash API preset.',
      };
    }
    const provider = await enableSplashApiPreset(SPLASH_MODEL);
    if (!provider) return { success: false, status, error: 'Review the Splash Direct API preset in Providers.' };
    const profile = await pinUnconfiguredMind(SPLASH_API_PRESET_ID, SPLASH_MODEL);
    const nextStatus = await describeLocalPersistentMindSetup({ providerId });
    return { success: true, providerId, modelId: SPLASH_MODEL, profile, status: nextStatus };
  }

  if (!status.applicable) {
    return {
      success: false,
      error: 'This host is not on the free local Persistent Mind default path.',
      status,
    };
  }

  const requestedId = (typeof options.modelId === 'string' && options.modelId.trim())
    ? options.modelId.trim()
    : null;
  const modelId = installedPinTarget(status, requestedId);

  if (!status.providerUsable) {
    return { success: false, error: 'The managed Ollama API provider is missing or customized. Review it in Providers.', status };
  }

  if (setMindProfile && !status.mindProfileReadable) {
    return { success: false, error: 'The Persistent Mind profile could not be read. Refresh before setting it up.', status };
  }

  if (setMindProfile && status.mindConfigured) {
    return { success: false, error: 'Persistent Mind already has a provider or model. Review its profile in Settings.', status };
  }

  if (setMindProfile && !modelId) {
    return {
      success: false,
      error: pinRefusal(status),
      status,
    };
  }

  const provider = await getProviderById(LOCAL_PERSISTENT_MIND_PROVIDER_ID).catch(() => null);
  if (!provider) {
    return { success: false, error: 'Built-in ollama provider is missing.', status };
  }

  if (status.recommendation.audience === 'apple-silicon' && !matchesManagedDaemon(provider)) {
    return { success: false, error: 'The Ollama provider changed. Refresh the setup guide.', status };
  }
  if (setMindProfile && !isModelSelectable(provider, modelId)) {
    return { success: false, error: 'The installed model is hidden by this provider’s Model access settings.', status };
  }
  const providerUpdate = provider.enabled ? {} : { enabled: true };
  if (modelId) {
    const models = Array.isArray(provider.models) ? provider.models : [];
    if (status.recommendation.audience !== 'apple-silicon') providerUpdate.defaultModel = modelId;
    if (!models.includes(modelId)) providerUpdate.models = [modelId, ...models];
  }
  if (Object.keys(providerUpdate).length) await updateProvider(LOCAL_PERSISTENT_MIND_PROVIDER_ID, providerUpdate);

  let profile = null;
  if (setMindProfile) {
    profile = await pinUnconfiguredMind(LOCAL_PERSISTENT_MIND_PROVIDER_ID, modelId);
  }

  const nextStatus = await describeLocalPersistentMindSetup({ providerId });
  return {
    success: true,
    providerId: LOCAL_PERSISTENT_MIND_PROVIDER_ID,
    modelId,
    profile,
    status: nextStatus,
  };
}
