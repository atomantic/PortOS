/** Owns user-triggered Splash install/update/start/stop without taking over an external server. */

import os from 'node:os';
import { join } from 'node:path';
import { lstat, mkdir } from 'node:fs/promises';
import { splashSlotSaveSchema } from '../lib/schema/splashSlot.js';
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';
import { isLocalSplashModelId, isSplashSlotModelId, isSplashCacheDiskGib, isSplashContextWindow, recommendedSplashContext, splashPresetTargets, SPLASH_CONTEXT, SPLASH_MODEL, SPLASH_ORIGIN,
  SPLASH_COMPANION_CONTEXT, SPLASH_COMPANION_MEMORY_GIB, SPLASH_COMPANION_MIN_HOST_GIB, SPLASH_COMPANION_MODEL, SPLASH_COMPANION_ORIGIN } from '../lib/splashRuntime.js';
import { MANAGED_RUNTIME_APPS, SPLASH_COMPANION_APP } from '../lib/managedRuntimeApps.js';
import { createBundleDaemon } from '../lib/managedDaemon.js';
import { ServerError } from '../lib/errorHandler.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { isPortInUse } from '../lib/platform.js';
import { clearJlistCache, execPm2, getAppStatusStrict } from './pm2.js';
import { emitToOperators } from './socketIo.js';
import { isPreparedSplashLocalModel, listSplashLocalModels, presentSplashLocalModel, readSplashLocalCandidate, requireSplashLocalModel } from './splashLocalModels.js';
import { pruneSplashLocalArtifacts } from './splashLocalCleanup.js';
import {
  installPinnedSplash, probeSplashEndpoint, readInstalledSplashVersion, readPreparedSplashModels, removeSplashRelease, requireSplashModel,
  splashLaunchArgs, splashLaunchPrefix, splashRoot, SPLASH_UNSUPPORTED_REASON, SPLASH_VERSION, supportsManagedSplash,
} from './splashManagedRuntime.js';

export const SPLASH_APP = MANAGED_RUNTIME_APPS.splash.app;
const PORT = Number(new URL(SPLASH_ORIGIN).port);
const COMPANION_PORT = Number(new URL(SPLASH_COMPANION_ORIGIN).port);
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

async function configuredCacheDiskGib({ forStart = false } = {}) {
  const { readSettingsStrict } = await settingsService();
  const { settings, corrupt } = await readSettingsStrict();
  if (corrupt && forStart) throw fail('Splash SSD cache settings could not be read.', 503, 'SPLASH_SETTINGS_UNAVAILABLE');
  const value = settings?.localLlm?.splash?.cacheDiskGib;
  return isSplashCacheDiskGib(value) ? value : 'auto';
}

/** Keep a missing local selection visible. Never silently launch different weights. */
export async function configuredSplashModel({ forStart = false } = {}) {
  const { readSettingsStrict } = await settingsService();
  const { settings, corrupt } = await readSettingsStrict();
  if (corrupt && forStart) throw fail('Splash model settings could not be read.', 503, 'SPLASH_SETTINGS_UNAVAILABLE');
  const id = settings?.localLlm?.splash?.model;
  return isSplashSlotModelId(id) ? id : SPLASH_MODEL;
}

function matchesLaunch(processInfo, version) {
  if (!version || !Array.isArray(processInfo.args)) return false;
  const prefix = splashLaunchPrefix(version);
  // PM2 owns the OS process identity. Its app name alone is not evidence of
  // ownership when another installation or a manually created app shares PM2.
  return prefix.every((arg, index) => processInfo.args[index] === arg);
}

const bundleDaemon = (appName, port) => createBundleDaemon({
  appName,
  port,
  busy: () => fail('Another Splash operation is in progress.'),
  matchesLaunch: (processInfo, version) => {
    if (!matchesLaunch(processInfo, version)) return false;
    if (port === PORT) return true; // Older primary launches keep their existing ownership contract.
    const index = processInfo.args.lastIndexOf('--port');
    return index >= 0 && processInfo.args[index + 1] === String(port);
  },
  pm2Unavailable: () => fail('Could not verify the PortOS PM2 process state. Retry once PM2 is available.', 503, 'SPLASH_PM2_UNAVAILABLE'),
  nameInUse: () => fail(`A PM2 app named ${appName} is not owned by this PortOS installation.`),
  portInUse: () => fail(`Port ${port} is in use. PortOS will not replace an external server.`, 409, 'SPLASH_PORT_IN_USE'),
  unsupportedStop: () => fail('There is no matching PortOS-managed Splash process to stop. PortOS will not stop an external process.'),
  getAppStatusStrict, clearJlistCache, execPm2, isPortInUse, sleep,
  timeoutMs: 120_000,
  pollMs: 750,
});
const daemon = bundleDaemon(SPLASH_APP, PORT);
const companionDaemon = bundleDaemon(SPLASH_COMPANION_APP, COMPANION_PORT);

// Extra slots have stable PM2 identities and separate persistent KV caches.
// Cache each port's daemon handle so per-instance operations share one lock.
const slotDaemons = new Map();
const slotDaemon = (port) => {
  const key = Number(port);
  let target = slotDaemons.get(key);
  if (!target) {
    target = bundleDaemon(`portos-splash-slot-${key}`, key);
    slotDaemons.set(key, target);
  }
  return target;
};

// Two-tier bundle reader-writer lock:
// - Exclusive write lock for shared bundle mutations (version-changing install,
//   upgrade, uninstall) rejects when any bundle write or instance read is active.
// - Shared read lock for instance-scoped operations (primary, companion, extra
//   slots) allows concurrent independent instances while excluding bundle writes.
let bundleWriteOperation = null;
let bundleReaders = 0;

export const getSplashBundleOperation = () => bundleWriteOperation;

async function withBundleRead(run) {
  if (bundleWriteOperation) throw fail('Another Splash operation is in progress.');
  bundleReaders += 1;
  try {
    return await run();
  } finally {
    bundleReaders -= 1;
  }
}

async function withBundleWrite(state, run) {
  if (bundleWriteOperation || bundleReaders > 0) throw fail('Another Splash operation is in progress.');
  bundleWriteOperation = state;
  try {
    return await run();
  } finally {
    bundleWriteOperation = null;
  }
}

async function configuredSplashSlots() {
  const { readSettingsStrict } = await settingsService();
  const { settings, corrupt } = await readSettingsStrict();
  if (corrupt) throw fail('Splash instance settings could not be read.', 503, 'SPLASH_SETTINGS_UNAVAILABLE');
  return settings?.localLlm?.splash?.slots || [];
}

async function requireSlot(port) {
  const slot = (await configuredSplashSlots()).find(item => item.port === port);
  if (!slot) throw fail('Splash instance not found.', 404, 'SPLASH_SLOT_NOT_FOUND');
  return slot;
}

async function writeSlots(mutate) {
  const { updateSettingsWith } = await settingsService();
  return updateSettingsWith(current => ({
    ...current,
    localLlm: {
      ...current.localLlm,
      splash: {
        ...current.localLlm?.splash,
        slots: mutate(current.localLlm?.splash?.slots || []),
      },
    },
  }), { actor: 'user' });
}

async function assertExtraSlotsStopped(version) {
  for (const slot of await configuredSplashSlots()) {
    const target = slotDaemon(slot.port);
    const status = await target.requireStatus(version);
    target.assertNameAvailable(status);
    if (status.active || await target.hasListener()) {
      throw fail(`Stop Splash instance "${slot.name}" before changing the shared installation.`);
    }
    if (status.owned) await target.remove(status);
  }
}

export async function readSplashLocalCandidates(installedVersion) {
  const version = installedVersion === undefined ? await readInstalledSplashVersion() : installedVersion;
  const local = await listSplashLocalModels().catch(() => null);
  return local && await Promise.all(local.map(async model => ({
    ...presentSplashLocalModel(model),
    prepared: await isPreparedSplashLocalModel(splashRoot(), version, model),
  })));
}

// Monotonic generation bumped after Splash config/install mutations so a slow
// status GET snapshot can never revert a concurrent save, removal, or uninstall.
let splashConfigGeneration = 0;

async function syncSplashTargetsToGraph(targets, options = {}) {
  const list = Array.isArray(targets) ? targets : [];
  if (list.length === 0 && !options.reconcileAbsent && !(options.disablePorts?.length > 0) && !(options.portMoves?.length > 0)) {
    return { ok: true };
  }
  try {
    const { syncSplashServiceInstances } = await import('./provider/providerServices.js');
    await syncSplashServiceInstances(list, options);
    return { ok: true };
  } catch (err) {
    console.log(`ℹ️ Splash: skipped provider graph sync (${err.message})`);
    return { ok: false, error: err?.message || 'Provider graph sync failed.' };
  }
}

function describeSlotRecovery({ port, state, endpointState, endpointIndeterminate = false, prepared, localSelected, localModelAvailable }) {
  if (state === 'port-in-use') {
    if (endpointState === 'unrecognized' && !endpointIndeterminate) {
      return {
        detail: `Another HTTP service is using port ${port}. PortOS will not stop it. Edit this instance to choose a free port (linked Splash presets move automatically), or remove the saved configuration.`,
        startBlockedReason: `Port ${port} is in use by another process. Edit to reassign the port before starting.`,
        canEdit: true,
        canRemove: true,
      };
    }
    return {
      detail: `Port ${port} is occupied, but PortOS could not verify whether the listener is a stalled Splash server or another process. PortOS keeps this configuration to protect served model files. Stop the listener or wait for it to respond, then refresh.`,
      startBlockedReason: `Port ${port} is occupied by an unverified listener. Stop it or refresh once it responds.`,
      canEdit: false,
      canRemove: false,
    };
  }
  if (state === 'not-ready') {
    return {
      detail: `A server on port ${port} is not ready or its model list could not be verified. PortOS keeps this configuration while it recovers to protect served model files. Wait for it to finish starting or stop it, then refresh.`,
      startBlockedReason: `A server on port ${port} is not ready.`,
      canEdit: false,
      canRemove: false,
    };
  }
  if (state === 'external') {
    return {
      detail: `An unmanaged Splash server is running on port ${port}. PortOS does not control it and keeps this configuration while it runs to protect served model files. Stop the external Splash server, then refresh to edit, move, or remove this instance.`,
      startBlockedReason: `An external server is already running on port ${port}.`,
      canEdit: false,
      canRemove: false,
    };
  }
  if (state === 'unknown') {
    return {
      detail: 'PortOS could not read PM2 status for this instance. Refresh to retry once PM2 is available.',
      startBlockedReason: 'PM2 status is unavailable. Refresh to retry.',
      canEdit: false,
      canRemove: false,
    };
  }
  if (state === 'stopped') {
    const startBlockedReason = localSelected && !localModelAvailable
      ? 'The selected local GGUF is unavailable. Edit this instance to choose an installed model.'
      : !prepared
        ? 'Prepare this instance model first before starting.'
        : null;
    return { detail: null, startBlockedReason, canEdit: true, canRemove: true };
  }
  return { detail: null, startBlockedReason: null, canEdit: false, canRemove: false };
}

async function readSplashSlotsSnapshot() {
  const version = await readInstalledSplashVersion();
  const slots = await configuredSplashSlots();
  const prepared = version ? await readPreparedSplashModels(version) : [];
  const candidates = await readSplashLocalCandidates(version);
  const primary = await configuredSplashModel({ forStart: true });
  return {
    primaryModel: primary, companionSupported: os.totalmem() / 2 ** 30 >= SPLASH_COMPANION_MIN_HOST_GIB,
    localModels: candidates,
    supported: true, installed: version === SPLASH_VERSION, prepared, operation: bundleWriteOperation,
    slots: await Promise.all(slots.map(async slot => {
      const target = slotDaemon(slot.port);
      const [status, endpoint, listening] = await Promise.all([
        target.read(version), probeSplashEndpoint(slot.model, { port: slot.port }), target.hasListener(),
      ]);
      const localModel = candidates?.find(model => model.id === slot.model);
      const localSelected = isLocalSplashModelId(slot.model);
      const localModelAvailable = Boolean(localModel);
      const state = endpoint.state === 'external' ? (status.owned ? 'running' : 'external')
        : status.active ? 'starting'
          : status.app === null ? 'unknown'
            : endpoint.state === 'not-ready' ? 'not-ready'
              : listening ? 'port-in-use' : 'stopped';
      const slotPrepared = localSelected ? Boolean(localModel?.prepared) : prepared.includes(slot.model);
      const guidance = describeSlotRecovery({
        port: slot.port,
        state,
        endpointState: endpoint.state,
        endpointIndeterminate: Boolean(endpoint.indeterminate),
        prepared: slotPrepared,
        localSelected,
        localModelAvailable,
      });
      return {
        ...slot, ...(localSelected ? { localModelAvailable, modelLabel: localModel?.label || slot.name } : {}),
        endpoint: `http://127.0.0.1:${slot.port}/v1`,
        managed: status.owned, active: Boolean(status.active),
        operation: target.operation(),
        state,
        servedModel: endpoint.model || null, prepared: slotPrepared,
        ...guidance,
        recentLogs: status.owned && !status.active ? await target.recentLogs(status) : [],
      };
    })),
  };
}

export async function getSplashSlots() {
  const supported = usesInstallSidecars() && await supportsManagedSplash();
  if (!supported) return { supported, slots: [] };
  const generation = splashConfigGeneration;
  const result = await readSplashSlotsSnapshot();
  await syncSplashTargetsToGraph(result.installed ? splashPresetTargets(result) : [], {
    reconcileAbsent: true,
    shouldApply: () => generation === splashConfigGeneration,
  });
  return result;
}

const splashPresetUnavailable = () => new ServerError(
  'Splash instance changed or unavailable. Check its configuration and try again.',
  { status: 409, code: 'SPLASH_PRESET_UNAVAILABLE' },
);

/**
 * Hold the Splash bundle read lock and per-instance lock across authoritative
 * target validation, guarded provider-graph sync, and preset creation so a
 * concurrent slot removal, model edit, or uninstall cannot race with or be
 * undone by a stale preset-creation snapshot.
 *
 * @param {{port: number, model: string}} selection
 * @param {(context: {target: object, status: object}) => Promise<T>} run
 * @returns {Promise<T>}
 * @template T
 */
export async function withSplashPresetTarget({ port, model }, run) {
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber <= 0) throw splashPresetUnavailable();
  const supported = usesInstallSidecars() && await supportsManagedSplash();
  if (!supported) throw splashPresetUnavailable();

  const runUnderLock = async () => {
    let targetDaemon = null;
    if (portNumber === PORT) targetDaemon = daemon;
    else if (portNumber === COMPANION_PORT) targetDaemon = companionDaemon;
    else {
      const configured = await configuredSplashSlots();
      if (!configured.some(item => item.port === portNumber)) throw splashPresetUnavailable();
      targetDaemon = slotDaemon(portNumber);
    }

    try {
      return await targetDaemon.withOperation('preset', async () => {
        const generation = splashConfigGeneration;
        const status = await readSplashSlotsSnapshot();
        const target = splashPresetTargets(status).find(item => item.port === portNumber);
        if (!target || target.model !== model || target.unavailable || status.operation) {
          throw splashPresetUnavailable();
        }
        await syncSplashTargetsToGraph([target], {
          shouldApply: () => generation === splashConfigGeneration,
        });
        if (generation !== splashConfigGeneration) throw splashPresetUnavailable();
        return run({ target, status });
      });
    } catch (err) {
      if (err instanceof ServerError && err.code === 'SPLASH_CONFLICT') throw splashPresetUnavailable();
      throw err;
    }
  };

  try {
    return await withBundleRead(runUnderLock);
  } catch (err) {
    if (err instanceof ServerError && err.code === 'SPLASH_CONFLICT') throw splashPresetUnavailable();
    throw err;
  }
}

async function assertNoLiveUnmanagedSplash(target, existingSlot, action) {
  if (!await target.hasListener()) return;
  const endpoint = await probeSplashEndpoint(existingSlot.model, { port: existingSlot.port });
  if (endpoint.state === 'unrecognized' && !endpoint.indeterminate) return;
  if (endpoint.state === 'external' || endpoint.state === 'not-ready') {
    throw fail(
      `An unmanaged Splash server is still running on port ${existingSlot.port}. Stop it before ${action} this instance so PortOS can continue protecting its model files.`,
    );
  }
  throw fail(
    `Port ${existingSlot.port} is occupied, but PortOS could not verify that the listener is unrelated to Splash. Stop the listener or wait for it to respond before ${action} this instance.`,
  );
}

export function saveSplashSlot(input) {
  const { previousPort, ...slot } = splashSlotSaveSchema.parse(input);
  const moving = previousPort !== undefined && previousPort !== slot.port;
  const lockedInstances = moving
    ? [{ port: previousPort, daemon: slotDaemon(previousPort) }, { port: slot.port, daemon: slotDaemon(slot.port) }]
    : [{ port: slot.port, daemon: slotDaemon(slot.port) }];
  return withInstanceOperations(lockedInstances, 'slot-save', async () => {
    if (isLocalSplashModelId(slot.model)) await requireSplashLocalModel(slot.model);
    if (slot.maxMemoryGib > Math.floor(os.totalmem() / 2 ** 30)) throw fail('A Splash instance memory budget cannot exceed host memory.', 400);
    const version = await readInstalledSplashVersion();
    let previousTarget = null;
    let previousStatus = null;
    if (moving) {
      const previousSlot = await requireSlot(previousPort);
      const existing = await configuredSplashSlots();
      if (existing.some(item => item.port === slot.port)) {
        throw fail(`Port ${slot.port} is already assigned to another Splash instance.`, 409, 'SPLASH_PORT_IN_USE');
      }
      previousTarget = slotDaemon(previousPort);
      previousStatus = await previousTarget.requireStatus(version);
      if (previousStatus.owned && previousStatus.active) {
        throw fail('Stop this instance before moving it to another port.');
      }
      await assertNoLiveUnmanagedSplash(previousTarget, previousSlot, 'moving');
    }
    const target = slotDaemon(slot.port);
    const status = await target.requireStatus(version);
    target.assertNameAvailable(status);
    if (status.active || await target.hasListener()) throw fail('Stop this instance and free its port before changing its settings.');
    if (previousStatus?.owned) await previousTarget.remove(previousStatus);
    if (status.owned) await target.remove(status);
    await writeSlots(slots => {
      const matchPort = moving ? previousPort : slot.port;
      const index = slots.findIndex(item => item.port === matchPort);
      const next = slots.filter(item => item.port !== slot.port && (!moving || item.port !== previousPort));
      if (index >= 0) next.splice(Math.min(index, next.length), 0, slot);
      else next.push(slot);
      return next;
    });
    splashConfigGeneration += 1;
    let migration = { status: 'ok', migratedPresetIds: [], skippedPresetIds: [], error: null };
    const syncResult = await syncSplashTargetsToGraph(
      [{ port: slot.port, name: slot.name, model: slot.model }],
      moving
        ? {
            disablePorts: [previousPort],
            portMoves: [{ fromPort: previousPort, toPort: slot.port }],
            onPresetMigration: (report) => {
              const migratedPresetIds = Array.isArray(report?.migratedPresetIds) ? report.migratedPresetIds : [];
              const skippedPresetIds = Array.isArray(report?.skippedPresetIds) ? report.skippedPresetIds : [];
              const error = typeof report?.error === 'string' && report.error.trim() ? report.error.trim() : null;
              const status = report?.status
                || (skippedPresetIds.length > 0
                  ? (migratedPresetIds.length > 0 ? 'partial' : 'failed')
                  : (error ? 'failed' : 'ok'));
              migration = { status, migratedPresetIds, skippedPresetIds, error };
            },
          }
        : {},
    );
    if (moving && !syncResult.ok) {
      migration = {
        ...migration,
        status: migration.migratedPresetIds.length > 0 ? 'partial' : 'failed',
        error: migration.error || syncResult.error || 'Provider graph sync failed.',
      };
    }
    emitToOperators('providers:changed');
    return moving
      ? {
          slot,
          migrationStatus: migration.status,
          ...(migration.error ? { migrationError: migration.error } : {}),
          migratedPresets: migration.migratedPresetIds.length,
          migratedPresetIds: migration.migratedPresetIds,
          skippedPresetIds: migration.skippedPresetIds,
        }
      : { slot };
  });
}

export function removeSplashSlot(port) {
  return withInstanceOperation(slotDaemon(port), 'slot-remove', async () => {
    const existingSlot = await requireSlot(port);
    const version = await readInstalledSplashVersion();
    const target = slotDaemon(port);
    const status = await target.requireStatus(version);
    if (status.owned && status.active) throw fail('Stop this instance before removing it.');
    await assertNoLiveUnmanagedSplash(target, existingSlot, 'removing');
    // Only clean up a stopped PM2 entry owned by PortOS; never signal unmanaged processes.
    if (status.owned) await target.remove(status);
    await writeSlots(slots => slots.filter(item => item.port !== port));
    splashConfigGeneration += 1;
    await syncSplashTargetsToGraph([], { disablePorts: [port] });
    // Retain shared downloaded weights and the slot's recoverable cache.
    emitToOperators('providers:changed');
    return { removed: true };
  });
}

export function prepareSplashSlot(port, { onProgress = () => {}, signal } = {}) {
  return withInstanceOperation(slotDaemon(port), 'slot-prepare', async () => {
    const slot = await requireSlot(port);
    const version = await readInstalledSplashVersion();
    if (version !== SPLASH_VERSION) throw fail('Install or update primary Splash before preparing an instance.', 400);
    const target = slotDaemon(port);
    await target.assertPortFree();
    await installPinnedSplash({ previousVersion: version, modelId: slot.model, emit: guardedProgress(onProgress), signal });
    return { prepared: true };
  });
}

export function startSplashSlot(port) {
  return withInstanceOperation(slotDaemon(port), 'slot-start', async () => {
    const slot = await requireSlot(port);
    const version = await readInstalledSplashVersion();
    if (version !== SPLASH_VERSION) throw fail('Install or update primary Splash before starting an instance.', 400);
    const target = slotDaemon(port);
    const local = isLocalSplashModelId(slot.model) ? await requireSplashLocalModel(slot.model) : null;
    const prepared = local ? await isPreparedSplashLocalModel(splashRoot(), version, local) : (await readPreparedSplashModels(version)).includes(slot.model);
    if (!prepared) throw fail('Prepare this instance model first.', 400, 'SPLASH_MODEL_NOT_PREPARED');
    const status = await target.requireStatus(version);
    target.assertNameAvailable(status);
    if (status.active) throw fail('This Splash instance is already running.');
    await target.assertPortFree();
    if (status.owned) await target.remove(status);
    const cache = join(splashRoot(), 'slot-cache', String(port), slot.model);
    await mkdir(cache, { recursive: true, mode: 0o700 });
    await target.launch([
      ...splashLaunchArgs(version, slot.model, slot.contextWindow, port, slot.cacheDiskGib, local),
      '--max-memory', `${slot.maxMemoryGib}G`, '--cache-dir', cache, '--disable-ane',
    ], { killTimeoutMs: 10_000, force: true });
    try {
      await target.waitUntilReady({
        identity: version,
        probe: async () => {
          const endpoint = await probeSplashEndpoint(slot.model, { port });
          return endpoint.state === 'external' && endpoint.model === slot.model;
        },
        exited: () => fail(`Splash instance on port ${port} exited during startup. Check its server logs.`, 502, 'SPLASH_START_FAILED'),
        timedOut: () => fail('Splash instance has not become ready yet; check status before retrying.', 504, 'SPLASH_START_TIMEOUT'),
      });
      return { success: true };
    } finally {
      emitToOperators('providers:changed');
    }
  });
}

export function stopSplashSlot(port) {
  return withInstanceOperation(slotDaemon(port), 'slot-stop', async () => {
    await requireSlot(port);
    const target = slotDaemon(port);
    await target.remove(await target.requireStatus(await readInstalledSplashVersion()));
    emitToOperators('providers:changed');
    return { success: true };
  });
}

async function assertCompanionStoppedForBundleChange(version) {
  await assertExtraSlotsStopped(version);
  const companion = await companionDaemon.requireStatus(version);
  if (companion.active || await companionDaemon.hasListener()) {
    throw fail('Stop the Splash Glimmer companion before changing the shared Splash installation.');
  }
  if (companion.owned) await companionDaemon.remove(companion);
}

async function waitForPortFree(targetDaemon, { timeoutMs = 10_000, pollMs = 250 } = {}) {
  const deadline = performance.now() + timeoutMs;
  while (await targetDaemon.hasListener()) {
    if (performance.now() >= deadline) return false;
    await sleep(pollMs);
  }
  return true;
}


export const getSplashOperation = () => daemon.operation();

async function primaryPreparation(version, selectedModel) {
  const preparedModels = version ? await readPreparedSplashModels(version).catch(() => []) : [];
  if (version && isLocalSplashModelId(selectedModel)) {
    // A missing source must not prevent the operator switching away from it.
    const local = await requireSplashLocalModel(selectedModel).catch(() => null);
    if (await isPreparedSplashLocalModel(splashRoot(), version, local)) preparedModels.push(selectedModel);
  }
  return { selectedModel, preparedModels, selectedModelPrepared: preparedModels.includes(selectedModel) };
}

export async function getSplashManagedState({ includeLogs = false } = {}) {
  if (!usesInstallSidecars()) return { managed: false, recentLogs: [], reason: ISOLATED_SIDECARS_REASON };
  const [version, requestedContextWindow, selectedModel, requestedCacheDiskGib] = await Promise.all([readInstalledSplashVersion(), configuredContextWindow(), configuredSplashModel(), configuredCacheDiskGib()]);
  const [status, preparation] = await Promise.all([
    version ? daemon.read(version) : { owned: false },
    primaryPreparation(version, selectedModel),
  ]);
  const { app, owned, active } = status;
  const repairRecommended = owned && ['errored', 'stopped'].includes(app.status);
  return {
    installed: Boolean(version),
    canUninstall: Boolean(version && !daemon.operation() && !bundleWriteOperation && bundleReaders === 0 && (app?.status === 'not_found' || repairRecommended)),
    requestedContextWindow,
    requestedCacheDiskGib,
    ...preparation,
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

async function assertSplashSupported() {
  if (!usesInstallSidecars()) throw fail(ISOLATED_SIDECARS_REASON, 503, 'SIDECAR_UNAVAILABLE');
  if (!await supportsManagedSplash()) throw fail(SPLASH_UNSUPPORTED_REASON, 400, 'SPLASH_UNSUPPORTED');
}

async function withInstanceOperation(targetDaemon, state, run) {
  await assertSplashSupported();
  return withBundleRead(() => targetDaemon.withOperation(state, run));
}

async function withInstanceOperations(entries, state, run) {
  await assertSplashSupported();
  const ordered = [...new Map(entries.map(item => [item.port, item.daemon])).entries()]
    .sort(([a], [b]) => a - b)
    .map(([, target]) => target);
  return withBundleRead(() => {
    const acquire = (index) => (
      index >= ordered.length
        ? run()
        : ordered[index].withOperation(state, () => acquire(index + 1))
    );
    return acquire(0);
  });
}

async function withExclusiveBundleOperation(state, run) {
  await assertSplashSupported();
  return withBundleWrite(state, () => daemon.withOperation(state, run));
}

/** Coordinate Ollama deletion with preparation/launch so a served GGUF cannot disappear. */
export async function deleteOllamaModelWithSplashCleanup(name, remove) {
  if (!usesInstallSidecars() || !await supportsManagedSplash()) return remove();
  const root = splashRoot();
  const exists = await lstat(root).then(info => info.isDirectory(), error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (!exists || !await readSplashLocalCandidate(name)) return remove();
  return withExclusiveBundleOperation('model-delete', async () => {
    const model = await readSplashLocalCandidate(name);
    if (!model) return remove();
    const slots = await configuredSplashSlots();
    const primary = await configuredSplashModel({ forStart: true });
    if (primary === model.id || slots.some(slot => slot.model === model.id)) {
      throw fail('This model is configured in Splash. Stop that instance and select another model before deleting.', 409, 'SPLASH_MODEL_IN_USE');
    }
    // A running process can temporarily differ from its saved selection. Verify
    // reachable listeners before removing the source or a model-specific cache.
    for (const port of [PORT, COMPANION_PORT, ...slots.map(slot => slot.port)]) {
      if (!await isPortInUse(port)) continue;
      const endpoint = await probeSplashEndpoint(model.id, { port });
      if (endpoint.state !== 'external' || [model.id, `local/${model.id}`].includes(endpoint.model)) {
        throw fail('Could not verify that Splash has released this model. Stop the instance or retry when it is ready.', 409, 'SPLASH_MODEL_IN_USE');
      }
    }
    const result = await remove();
    if (!result.success) return result;
    emitToOperators('splash:slots:changed');
    try {
      // Aliases with identical weight/projector digests share one staging path.
      if (!(await listSplashLocalModels()).some(candidate => candidate.id === model.id)) {
        await pruneSplashLocalArtifacts(root, model.id);
      }
    } catch (error) {
      console.warn(`⚠️ Splash cache cleanup after model deletion failed: ${error.message}`);
      return { ...result, cleanupWarning: 'Model deleted, but Splash cache cleanup could not be verified.' };
    }
    return result;
  });
}

function guardedProgress(onProgress) {
  return (message) => {
    try { onProgress(message); } catch { /* Progress delivery must not abort lifecycle work. */ }
  };
}

async function resolveSplashModel(id) {
  if (!isLocalSplashModelId(id)) return requireSplashModel(id);
  await requireSplashLocalModel(id);
  // Operation messages may be broadcast. Keep inventory labels in the operator-only list.
  return { id, label: 'local GGUF' };
}

async function selectedSplashModelForSetup(expectedModel) {
  const id = await configuredSplashModel({ forStart: true });
  if (expectedModel && id !== expectedModel) {
    throw fail('The Splash model selection changed. Select the recommended model on the Splash card in Runtimes.', 409, 'SPLASH_MODEL_CHANGED');
  }
  return resolveSplashModel(id);
}

export async function installSplashRuntime({ onProgress = () => {}, signal, expectedModel } = {}) {
  await assertSplashSupported();
  return daemon.withOperation('install', async () => {
    const version = await readInstalledSplashVersion();
    const runInstall = async () => {
      const model = await selectedSplashModelForSetup(expectedModel);
      signal?.throwIfAborted();
      if (version) {
        const status = await daemon.requireStatus(version);
        signal?.throwIfAborted();
        if (status.owned && status.active) throw fail('Stop the PortOS-managed Splash server before updating it.');
        if (version !== SPLASH_VERSION) await assertCompanionStoppedForBundleChange(version);
        if (status.owned) await daemon.remove(status);
      }
      await installPinnedSplash({ previousVersion: version, modelId: model.id, emit: guardedProgress(onProgress), signal });
      splashConfigGeneration += 1;
      return { success: true, message: `Splash ${SPLASH_VERSION} and ${model.label} are installed. Start Splash when ready.` };
    };
    return version === SPLASH_VERSION ? withBundleRead(runInstall) : withBundleWrite('install', runInstall);
  });
}

async function restorePreviousSplashAfterFailedUpgrade({ version, model, primaryWasRunning, companionWasRunning, emit }) {
  if (!version || await readInstalledSplashVersion().catch(() => null) !== version) return;
  if (primaryWasRunning) {
    emit('Update failed; restarting previous Splash release.');
    await launchPrimarySplashUnlocked(version, model, emit).catch((err) => {
      console.error(`❌ Splash: could not restart previous release after failed update: ${err.message}`);
    });
  }
  if (companionWasRunning) {
    emit('Restarting previous Splash Glimmer companion.');
    await launchCompanionSplashUnlocked(version).catch((err) => {
      console.error(`❌ Splash companion: could not restart previous release after failed update: ${err.message}`);
    });
  }
}

/**
 * Upgrade the PortOS-managed Splash runtime in place. If PortOS owns a running
 * Splash server (or Glimmer companion), it is stopped before installing the
 * pinned release and restarted automatically once ready. External servers on
 * the port are never stopped or replaced.
 */
export function upgradeSplashRuntime({ onProgress = () => {}, signal, expectedModel } = {}) {
  return withExclusiveBundleOperation('upgrade', async () => {
    const emit = guardedProgress(onProgress);
    const model = await selectedSplashModelForSetup(expectedModel);
    const version = await readInstalledSplashVersion();
    signal?.throwIfAborted();
    let primaryWasRunning = false;
    let companionWasRunning = false;
    if (version) {
      const status = await daemon.requireStatus(version);
      signal?.throwIfAborted();
      daemon.assertNameAvailable(status);
      primaryWasRunning = status.owned && status.active;
      let companion = null;
      if (version !== SPLASH_VERSION) {
        await assertExtraSlotsStopped(version);
        companion = await companionDaemon.requireStatus(version);
        signal?.throwIfAborted();
        companionDaemon.assertNameAvailable(companion);
        if (!companion.owned && (companion.active || await companionDaemon.hasListener())) {
          throw fail('Stop the Splash Glimmer companion before changing the shared Splash installation.');
        }
        companionWasRunning = companion.owned && companion.active;
      }
      if (companionWasRunning) {
        emit('Stopping the Splash Glimmer companion before updating.');
        await companionDaemon.remove(companion);
        await waitForPortFree(companionDaemon);
      } else if (companion?.owned) {
        await companionDaemon.remove(companion);
      }
      if (primaryWasRunning) {
        emit('Stopping Splash before updating.');
        await daemon.remove(status);
        await waitForPortFree(daemon);
      } else if (status.owned) {
        await daemon.remove(status);
      }
    }
    try {
      await installPinnedSplash({ previousVersion: version, modelId: model.id, emit, signal });
      splashConfigGeneration += 1;
    } catch (err) {
      if ((primaryWasRunning || companionWasRunning) && !signal?.aborted) {
        await restorePreviousSplashAfterFailedUpgrade({ version, model, primaryWasRunning, companionWasRunning, emit });
      }
      throw err;
    }

    let companionPrepareError = null;
    if (companionWasRunning) {
      try {
        const prepared = await readPreparedSplashModels(SPLASH_VERSION);
        if (!prepared.includes(SPLASH_COMPANION_MODEL)) {
          emit('Preparing Muse Glimmer for the updated Splash release.');
          await installPinnedSplash({ previousVersion: SPLASH_VERSION, modelId: SPLASH_COMPANION_MODEL, emit, signal });
        }
      } catch (err) {
        companionPrepareError = err;
      }
    }

    if (primaryWasRunning) {
      emit(`Restarting Splash ${SPLASH_VERSION} with ${model.label}.`);
      try {
        await launchPrimarySplashUnlocked(SPLASH_VERSION, model, emit);
      } catch (err) {
        throw fail(
          `Splash ${SPLASH_VERSION} was installed, but Splash could not be restarted: ${err.message}`,
          err instanceof ServerError ? err.status : 502,
          err instanceof ServerError ? err.code : 'SPLASH_RESTART_FAILED',
        );
      }
    }

    if (companionWasRunning) {
      if (companionPrepareError) {
        throw fail(
          `Splash ${SPLASH_VERSION} was installed${primaryWasRunning ? ' and restarted' : ''}, but the Splash Glimmer companion could not be prepared: ${companionPrepareError.message}`,
          companionPrepareError instanceof ServerError ? companionPrepareError.status : 502,
          companionPrepareError instanceof ServerError ? companionPrepareError.code : 'SPLASH_COMPANION_RESTART_FAILED',
        );
      }
      emit('Restarting the Splash Glimmer companion.');
      try {
        await launchCompanionSplashUnlocked(SPLASH_VERSION);
      } catch (err) {
        throw fail(
          `Splash ${SPLASH_VERSION} was installed${primaryWasRunning ? ' and restarted' : ''}, but the Splash Glimmer companion could not be restarted: ${err.message}`,
          err instanceof ServerError ? err.status : 502,
          err instanceof ServerError ? err.code : 'SPLASH_COMPANION_RESTART_FAILED',
        );
      }
    }

    return {
      success: true,
      version: SPLASH_VERSION,
      previousVersion: version,
      restarted: primaryWasRunning,
      companionRestarted: companionWasRunning,
      message: primaryWasRunning
        ? `Splash updated to ${SPLASH_VERSION} and restarted with ${model.label}.`
        : `Splash ${SPLASH_VERSION} and ${model.label} are installed. Start Splash when ready.`,
    };
  });
}

export function saveSplashContextWindow(contextWindow) {
  return withInstanceOperation(daemon, 'context', async () => {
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

export function saveSplashCacheDisk(cacheDiskGib) {
  return withInstanceOperation(daemon, 'cache-disk', async () => {
    if (!isSplashCacheDiskGib(cacheDiskGib)) throw fail('Choose a supported Splash SSD cache quota.', 400, 'SPLASH_INVALID_CACHE_DISK');
    const { active } = await daemon.requireStatus();
    if (active || await daemon.hasListener()) {
      throw fail('Stop Splash before changing its SSD cache quota. PortOS will not stop an external server.');
    }
    const { updateSettingsWith } = await settingsService();
    await updateSettingsWith((settings) => ({
      ...settings,
      localLlm: {
        ...settings.localLlm,
        splash: { ...settings.localLlm?.splash, cacheDiskGib },
      },
    }), { actor: 'user' });
    return { requestedCacheDiskGib: cacheDiskGib };
  });
}

export function saveSplashModel(modelId) {
  return withInstanceOperation(daemon, 'model', async () => {
    const model = await resolveSplashModel(modelId);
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
    splashConfigGeneration += 1;
    await syncSplashTargetsToGraph([{ port: PORT, name: 'Splash (primary)', model: model.id }]);
    emitToOperators('providers:changed');
    const version = await readInstalledSplashVersion();
    return primaryPreparation(version, model.id);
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

async function launchPrimarySplashUnlocked(version, model, emit) {
  if (model.id === SPLASH_COMPANION_MODEL && (await companionDaemon.requireStatus(version)).active) {
    throw fail('The companion already serves Glimmer. Stop it before starting Glimmer in primary Splash.');
  }
  const local = isLocalSplashModelId(model.id) ? await requireSplashLocalModel(model.id) : null;
  const prepared = local ? await isPreparedSplashLocalModel(splashRoot(), version, local) : (await readPreparedSplashModels(version)).includes(model.id);
  if (!prepared) {
    throw fail(`Prepare ${model.label} before starting Splash with it.`, 400, 'SPLASH_MODEL_NOT_PREPARED');
  }
  const status = await daemon.requireStatus(version);
  if (status.owned && status.active) throw fail('PortOS-managed Splash is already running or starting.');
  daemon.assertNameAvailable(status);
  await daemon.assertPortFree();
  const [contextWindow, cacheDiskGib] = await Promise.all([configuredContextWindow({ forStart: true }), configuredCacheDiskGib({ forStart: true })]);
  if (status.owned) await daemon.remove(status);
  emit(`Starting Splash with cached ${model.label} weights.`);
  startTimedOut = false;
  await daemon.launch(splashLaunchArgs(version, model.id, contextWindow, PORT, cacheDiskGib, local), { killTimeoutMs: 10_000, force: true });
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
  if (!local) await offerSplashApiAfterStart(emit).catch(() => {
    emit('Splash is running, but the API preset could not be enabled automatically. Review it in Providers.');
  });
}

export function startSplashServer({ onProgress = () => {}, expectedModel } = {}) {
  return withInstanceOperation(daemon, 'start', async () => {
    const version = await readInstalledSplashVersion();
    if (!version) throw fail('Install Splash and a model before starting.', 400, 'SPLASH_NOT_INSTALLED');
    const model = await selectedSplashModelForSetup(expectedModel);
    await launchPrimarySplashUnlocked(version, model, guardedProgress(onProgress));
    emitToOperators('providers:changed');
    return { success: true, message: `Splash is ready with ${model.label}.` };
  });
}

export function uninstallSplashRuntime() {
  return withExclusiveBundleOperation('uninstall', async () => {
    const version = await readInstalledSplashVersion();
    if (!version) throw fail('There is no PortOS-managed Splash release to uninstall.');
    const status = await daemon.requireStatus(version);
    const stoppedOwned = status.owned && ['stopped', 'errored'].includes(status.app.status);
    if ((!stoppedOwned && status.app.status !== 'not_found') || await daemon.hasListener()) {
      throw fail('Stop Splash and free its port before uninstalling. PortOS will not alter an external server.');
    }
    await assertCompanionStoppedForBundleChange(version);
    if (stoppedOwned) await daemon.remove(status);
    await removeSplashRelease(version);
    startTimedOut = false;
    splashConfigGeneration += 1;
    await syncSplashTargetsToGraph([], { reconcileAbsent: true });
    emitToOperators('providers:changed');
    return { success: true, message: 'Splash uninstalled. Model files were kept.' };
  });
}

export function stopSplashServer() {
  return withInstanceOperation(daemon, 'stop', async () => {
    const version = await readInstalledSplashVersion();
    await daemon.remove(await daemon.requireStatus(version));
    emitToOperators('providers:changed');
    return { success: true, message: 'PortOS-managed Splash stopped.' };
  });
}

/** The opt-in second slot does not change the primary's model, lifecycle or preset. */
export async function getSplashCompanionStatus({ includeLogs = false } = {}) {
  const supported = usesInstallSidecars() && await supportsManagedSplash() && os.totalmem() / 2 ** 30 >= SPLASH_COMPANION_MIN_HOST_GIB;
  if (!supported) return { supported, endpoint: null, state: 'unsupported' };
  const version = await readInstalledSplashVersion();
  const installed = version === SPLASH_VERSION;
  if (!installed) return {
    supported, installed, version, endpoint: null, state: 'stopped', canStart: false, canInstall: false,
    reason: `Install or update the primary Splash runtime to ${SPLASH_VERSION} first.`,
  };
  const [pm2, models, probe] = await Promise.all([
    companionDaemon.read(version), readPreparedSplashModels(version),
    probeSplashEndpoint(SPLASH_COMPANION_MODEL, { companion: true }),
  ]);
  const prepared = models.includes(SPLASH_COMPANION_MODEL);
  const managed = pm2.owned && pm2.active;
  const answer = probe.state !== 'missing' && probe.state !== 'unavailable';
  const busy = Boolean(companionDaemon.operation() || bundleWriteOperation);
  return {
    supported, installed, version, managed, prepared, model: SPLASH_COMPANION_MODEL,
    state: managed ? (probe.state === 'external' ? 'running' : 'starting') : answer ? 'external' : 'stopped',
    endpoint: `${SPLASH_COMPANION_ORIGIN}/v1`,
    canStart: prepared && !managed && !answer && !busy,
    canInstall: !prepared && !managed && !answer && !busy,
    recentLogs: includeLogs ? await companionDaemon.recentLogs(pm2) : [],
  };
}

async function requireCompanionVersion() {
  if (os.totalmem() / 2 ** 30 < SPLASH_COMPANION_MIN_HOST_GIB) throw fail(
    `The second Splash process requires at least ${SPLASH_COMPANION_MIN_HOST_GIB} GiB of unified memory.`);
  const version = await readInstalledSplashVersion();
  if (version !== SPLASH_VERSION) throw fail('Install or update the primary Splash runtime before using the Glimmer companion.');
  return version;
}

export function prepareSplashCompanion({ onProgress = () => {}, signal } = {}) {
  return withInstanceOperation(companionDaemon, 'companion-prepare', async () => {
    const version = await requireCompanionVersion();
    const status = await companionDaemon.requireStatus(version);
    if (status.active) throw fail('Stop the Splash companion before preparing its model.');
    await companionDaemon.assertPortFree();
    // Same version: no binary update, and no change to the primary model.
    await installPinnedSplash({ previousVersion: version, modelId: SPLASH_COMPANION_MODEL, emit: guardedProgress(onProgress), signal });
  });
}

async function launchCompanionSplashUnlocked(version) {
  if (!(await readPreparedSplashModels(version)).includes(SPLASH_COMPANION_MODEL)) throw fail('Prepare Muse Glimmer before starting the companion.');
  const status = await companionDaemon.requireStatus(version);
  companionDaemon.assertNameAvailable(status);
  if (status.active) throw fail('The Splash companion already runs.');
  await companionDaemon.assertPortFree();
  const primary = await probeSplashEndpoint(SPLASH_COMPANION_MODEL);
  if (primary.model === SPLASH_COMPANION_MODEL) throw fail('Primary Splash already serves Glimmer. Select another model there before using both instances.');
  if (status.owned) await companionDaemon.remove(status);
  await companionDaemon.launch([
    ...splashLaunchArgs(version, SPLASH_COMPANION_MODEL, SPLASH_COMPANION_CONTEXT, COMPANION_PORT),
    // Keep the companion on Metal; it must not contend for the primary's ANE split on startup.
    '--max-memory', `${SPLASH_COMPANION_MEMORY_GIB}G`, '--disable-ane',
  ], { killTimeoutMs: 10_000, force: true });
  await companionDaemon.waitUntilReady({
    identity: version,
    probe: async () => {
      const result = await probeSplashEndpoint(SPLASH_COMPANION_MODEL, { companion: true });
      return result.state === 'external' && result.model === SPLASH_COMPANION_MODEL;
    },
    exited: () => fail('The Splash Glimmer companion exited. Check its logs.', 502, 'SPLASH_COMPANION_START_FAILED'),
    timedOut: () => fail('The Splash companion did not become ready. Check its logs or stop it.', 504, 'SPLASH_COMPANION_TIMEOUT'),
  });
}

export function startSplashCompanion() {
  return withInstanceOperation(companionDaemon, 'companion-start', async () => {
    const version = await requireCompanionVersion();
    await launchCompanionSplashUnlocked(version);
    emitToOperators('providers:changed');
  });
}

export function stopSplashCompanion() {
  return withInstanceOperation(companionDaemon, 'companion-stop', async () => {
    const version = await readInstalledSplashVersion();
    await companionDaemon.remove(await companionDaemon.requireStatus(version));
    emitToOperators('providers:changed');
  });
}
