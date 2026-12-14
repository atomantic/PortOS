/** Owns user-triggered Splash install/update/start/stop without taking over an external server. */

import os from 'node:os';
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';
import { isSplashContextWindow, recommendedSplashContext, SPLASH_CONTEXT, SPLASH_MODEL, SPLASH_ORIGIN, splashModelById } from '../lib/splashRuntime.js';
import { MANAGED_RUNTIME_APPS } from '../lib/managedRuntimeApps.js';
import { createBundleDaemon } from '../lib/managedDaemon.js';
import { ServerError } from '../lib/errorHandler.js';
import { setTimeout as sleep } from 'timers/promises';
import { isPortInUse } from '../lib/platform.js';
import { clearJlistCache, execPm2, getAppStatusStrict } from './pm2.js';
import { emitToOperators } from './socketIo.js';
import {
  installPinnedSplash, probeSplashEndpoint, readInstalledSplashVersion, readPreparedSplashModels, removeSplashRelease, requireSplashModel,
  splashLaunchArgs, splashLaunchPrefix, SPLASH_UNSUPPORTED_REASON, SPLASH_VERSION, supportsManagedSplash,
} from './splashManagedRuntime.js';

export const SPLASH_APP = MANAGED_RUNTIME_APPS.splash.app;
const PORT = Number(new URL(SPLASH_ORIGIN).port);
let startTimedOut = false;
const fail = (message, status = 409, code = 'SPLASH_CONFLICT') => new ServerError(message, { status, code });
const settingsService = () => import('./settings.js');

async function configuredContextWindow({ forStart = false } = {}) {
  const { readSettingsStrict } = await settingsService();
  const { settings, corrupt } = await readSettingsStrict();
  if (corrupt && forStart) throw fail('Splash context settings could not be read.', 503, 'SPLASH_SETTINGS_UNAVAILABLE');
  const value = settings?.localLlm?.splash?.contextWindow;
  // Nothing saved: serve the window this machine's memory supports, not the 64K floor (the same table guided setup recommends).
  return isSplashContextWindow(value) ? value : recommendedSplashContext(os.totalmem() / 2 ** 30);
}

/** The chosen Splash model's served id; nothing saved, or an id no longer reviewed, means the default. */
export async function configuredSplashModel({ forStart = false } = {}) {
  const { readSettingsStrict } = await settingsService();
  const { settings, corrupt } = await readSettingsStrict();
  if (corrupt && forStart) throw fail('Splash model settings could not be read.', 503, 'SPLASH_SETTINGS_UNAVAILABLE');
  return splashModelById(settings?.localLlm?.splash?.model)?.id ?? SPLASH_MODEL;
}

function matchesLaunch(processInfo, version) {
  if (!version || !Array.isArray(processInfo.args)) return false;
  const prefix = splashLaunchPrefix(version);
  // PM2 owns the OS process identity. Its app name alone is not evidence of
  // ownership when another installation or a manually created app shares PM2.
  return prefix.every((arg, index) => processInfo.args[index] === arg);
}

const daemon = createBundleDaemon({
  appName: SPLASH_APP,
  port: PORT,
  busy: () => fail('Another Splash operation is in progress.'),
  matchesLaunch,
  pm2Unavailable: () => fail('Could not verify the PortOS PM2 process state. Retry once PM2 is available.', 503, 'SPLASH_PM2_UNAVAILABLE'),
  nameInUse: () => fail('A PM2 app named portos-splash is not owned by this PortOS installation.'),
  portInUse: () => fail(`Port ${PORT} is in use. PortOS will not replace an external server.`, 409, 'SPLASH_PORT_IN_USE'),
  unsupportedStop: () => fail('There is no PortOS-managed Splash process to stop. PortOS will not stop an external process.'),
  getAppStatusStrict, clearJlistCache, execPm2, isPortInUse, sleep,
  timeoutMs: 120_000,
  pollMs: 750,
});

export const getSplashOperation = () => daemon.operation();

export async function getSplashManagedState({ includeLogs = false } = {}) {
  if (!usesInstallSidecars()) return { managed: false, recentLogs: [], reason: ISOLATED_SIDECARS_REASON };
  const [version, requestedContextWindow, selectedModel] = await Promise.all([readInstalledSplashVersion(), configuredContextWindow(), configuredSplashModel()]);
  const [status, preparedModels] = version
    ? await Promise.all([daemon.read(version), readPreparedSplashModels(version).catch(() => [])])
    : [{ owned: false }, []];
  const { app, owned, active } = status;
  const repairRecommended = owned && ['errored', 'stopped'].includes(app.status);
  return {
    installed: Boolean(version),
    canUninstall: Boolean(version && !daemon.operation() && (app?.status === 'not_found' || repairRecommended)),
    requestedContextWindow,
    selectedModel,
    preparedModels,
    selectedModelPrepared: preparedModels.includes(selectedModel),
    version,
    targetVersion: SPLASH_VERSION,
    updateAvailable: version !== null && version !== SPLASH_VERSION,
    managed: owned && active,
    installing: daemon.operation() === 'install',
    operation: daemon.operation(),
    recentLogs: includeLogs ? await daemon.recentLogs(status) : [],
    startTimedOut: owned && startTimedOut,
    repairRecommended,
    ...(repairRecommended ? { reason: 'Splash exited. If its cache is incomplete, use Repair before retrying Start.' } : {}),
  };
}

async function withSplashOperation(state, run) {
  if (!usesInstallSidecars()) throw fail(ISOLATED_SIDECARS_REASON, 503, 'SIDECAR_UNAVAILABLE');
  if (!await supportsManagedSplash()) throw fail(SPLASH_UNSUPPORTED_REASON, 400, 'SPLASH_UNSUPPORTED');
  return daemon.withOperation(state, run);
}

function guardedProgress(onProgress) {
  return (message) => {
    try { onProgress(message); } catch { /* Progress delivery must not abort lifecycle work. */ }
  };
}

async function selectedSplashModelForSetup(expectedModel) {
  const model = requireSplashModel(await configuredSplashModel({ forStart: true }));
  if (expectedModel && model.id !== expectedModel) {
    throw fail('The Splash model selection changed. Select the recommended model on the Splash card in Runtimes.', 409, 'SPLASH_MODEL_CHANGED');
  }
  return model;
}

export function installSplashRuntime({ onProgress = () => {}, signal, expectedModel } = {}) {
  return withSplashOperation('install', async () => {
    const model = await selectedSplashModelForSetup(expectedModel);
    const version = await readInstalledSplashVersion();
    signal?.throwIfAborted();
    if (version) {
      const status = await daemon.requireStatus(version);
      signal?.throwIfAborted();
      if (status.owned && status.active) throw fail('Stop the PortOS-managed Splash server before updating it.');
      if (status.owned) await daemon.remove(status);
    }
    await installPinnedSplash({ previousVersion: version, modelId: model.id, emit: guardedProgress(onProgress), signal });
    return { success: true, message: `Splash ${SPLASH_VERSION} and ${model.label} are installed. Start Splash when ready.` };
  });
}

export function saveSplashContextWindow(contextWindow) {
  return withSplashOperation('context', async () => {
    if (!isSplashContextWindow(contextWindow)) throw fail('Choose a supported Splash context window.', 400, 'SPLASH_INVALID_CONTEXT');
    const { active } = await daemon.requireStatus();
    if (active || await daemon.hasListener()) {
      throw fail('Stop Splash before changing its context window. PortOS will not stop an external server.');
    }
    const { updateSettingsWith } = await settingsService();
    await updateSettingsWith((settings) => ({
      ...settings,
      localLlm: {
        ...settings.localLlm,
        splash: { ...settings.localLlm?.splash, contextWindow },
      },
    }), { actor: 'user' });
    return { requestedContextWindow: contextWindow };
  });
}

export function saveSplashModel(modelId) {
  return withSplashOperation('model', async () => {
    const model = requireSplashModel(modelId);
    const { active } = await daemon.requireStatus();
    if (active || await daemon.hasListener()) {
      throw fail('Stop Splash before choosing another model. PortOS will not stop an external server.');
    }
    const { updateSettingsWith } = await settingsService();
    await updateSettingsWith((settings) => ({
      ...settings,
      localLlm: {
        ...settings.localLlm,
        splash: { ...settings.localLlm?.splash, model: model.id },
      },
    }), { actor: 'user' });
    const version = await readInstalledSplashVersion();
    const preparedModels = version ? await readPreparedSplashModels(version).catch(() => []) : [];
    return { selectedModel: model.id, preparedModels, selectedModelPrepared: preparedModels.includes(model.id) };
  });
}

// Start may be called from Runtimes or guided provider setup. Only the first
// successful explicit managed start offers the preset; a later restart must
// not undo an operator disabling it. Never arm a Mind profile here.
async function offerSplashApiAfterStart(emit) {
  const { readSettingsStrict, updateSettingsWith } = await settingsService();
  const { settings, corrupt } = await readSettingsStrict();
  if (corrupt) throw new Error('Splash setup settings could not be read.');
  if (settings?.localLlm?.splash?.apiPresetOffered) return;
  const { enableSplashApiPreset } = await import('./splashApiPreset.js');
  const preset = await enableSplashApiPreset();
  // Missing or customized is not permission to re-create or edit a record.
  if (!preset) {
    emit('Splash is running. Review the Splash Direct API preset in Providers to use it.');
    return;
  }
  await updateSettingsWith((current) => ({
    ...current,
    localLlm: {
      ...current.localLlm,
      splash: { ...current.localLlm?.splash, apiPresetOffered: true },
    },
  }), { actor: 'user' });
  emitToOperators('providers:changed');
  emit('Splash Direct API is available in Providers. Persistent Mind remains unchanged.');
}

export function startSplashServer({ onProgress = () => {}, expectedModel } = {}) {
  return withSplashOperation('start', async () => {
    const version = await readInstalledSplashVersion();
    if (!version) throw fail('Install Splash and a model before starting.', 400, 'SPLASH_NOT_INSTALLED');
    const model = await selectedSplashModelForSetup(expectedModel);
    if (!(await readPreparedSplashModels(version)).includes(model.id)) {
      throw fail(`Prepare ${model.label} before starting Splash with it.`, 400, 'SPLASH_MODEL_NOT_PREPARED');
    }
    const status = await daemon.requireStatus(version);
    if (status.owned && status.active) throw fail('PortOS-managed Splash is already running or starting.');
    daemon.assertNameAvailable(status);
    await daemon.assertPortFree();
    const contextWindow = await configuredContextWindow({ forStart: true });
    if (status.owned) await daemon.remove(status);
    guardedProgress(onProgress)(`Starting Splash with cached ${model.label} weights.`);
    startTimedOut = false;
    await daemon.launch(splashLaunchArgs(version, model.id, contextWindow, PORT), { killTimeoutMs: 10_000, force: true });
    await daemon.waitUntilReady({
      identity: version,
      probe: async () => {
        const endpoint = await probeSplashEndpoint(model.id);
        return endpoint.state === 'external' && endpoint.model === model.id;
      },
      exited: () => {
        const hint = contextWindow > SPLASH_CONTEXT
          ? ' Try a smaller context window, or check the portos-splash logs for memory or SSD limits.'
          : ' Use Repair to check the local cache, or check the portos-splash logs.';
        return fail(`Splash exited during startup.${hint}`, 502, 'SPLASH_START_FAILED');
      },
      timedOut: () => {
        // Keep ownership after a slow startup so the UI still offers Stop.
        startTimedOut = true;
        return fail('Splash has not become ready yet. Check its status or stop the managed server to retry.', 504, 'SPLASH_START_TIMEOUT');
      },
    });
    const emit = guardedProgress(onProgress);
    await offerSplashApiAfterStart(emit).catch(() => {
      emit('Splash is running, but the API preset could not be enabled automatically. Review it in Providers.');
    });
    return { success: true, message: `Splash is ready with ${model.label}.` };
  });
}

export function uninstallSplashRuntime() {
  return withSplashOperation('uninstall', async () => {
    const version = await readInstalledSplashVersion();
    if (!version) throw fail('There is no PortOS-managed Splash release to uninstall.');
    const status = await daemon.requireStatus(version);
    const stoppedOwned = status.owned && ['stopped', 'errored'].includes(status.app.status);
    if ((!stoppedOwned && status.app.status !== 'not_found') || await daemon.hasListener()) {
      throw fail('Stop Splash and free its port before uninstalling. PortOS will not alter an external server.');
    }
    if (stoppedOwned) await daemon.remove(status);
    await removeSplashRelease(version);
    startTimedOut = false;
    return { success: true, message: 'Splash uninstalled. Model files were kept.' };
  });
}

export function stopSplashServer() {
  return withSplashOperation('stop', async () => {
    const version = await readInstalledSplashVersion();
    await daemon.remove(await daemon.requireStatus(version));
    return { success: true, message: 'PortOS-managed Splash stopped.' };
  });
}
