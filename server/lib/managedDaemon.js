/** Shared entry points for PM2 daemon lifecycle, on-demand launch and idle reaping. */

import { MANAGED_RUNTIME_APPS } from './managedRuntimeApps.js';
import { createDaemonLogFiles, createDaemonWatcher, createPm2ExitTail, waitForDaemonReady } from './daemonWatcher.js';
import { ServerError } from './errorHandler.js';
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from './runtimeEnv.js';
import { _resetIdleDaemonsForTests as resetIdleDaemons } from './idleDaemonReaper.js';
import { createOnDemandDaemon, resetOnDemandSubscriptionsForTests } from './onDemandDaemon.js';

export { createDaemonLogBuffer, createDaemonLogFiles, createDaemonWatcher, createPm2ExitTail, pm2ArgValue, waitForDaemonReady } from './daemonWatcher.js';
export { createBundleDaemon, createOnDemandDaemon } from './onDemandDaemon.js';
export {
  DEFAULT_PRESSURE_CALM_DOWN_MS, DEFAULT_PRESSURE_DEAD_BAND_BYTES,
  DEFAULT_PRESSURE_THRESHOLD_BYTES, DEFAULT_SUSTAINED_PRESSURE_MS,
  evaluateMemoryPressurePolicy, formatReleaseTime, getLastPressureReleaseTime,
  getPressureHistory, idleWindowMs, markDaemonUsed, reapIdleDaemons, recordPressureSample,
  registerIdleDaemon, setLastPressureReleaseTime, startIdleReaper, stopIdleReaper,
} from './idleDaemonReaper.js';

export const LLAMA_APP = MANAGED_RUNTIME_APPS.llama.app;
export const MTPLX_APP = MANAGED_RUNTIME_APPS.mtplx.app;
export const SLOTSTREAM_APP = MANAGED_RUNTIME_APPS.slotstream.app;

export function _resetIdleDaemonsForTests() {
  resetOnDemandSubscriptionsForTests();
  resetIdleDaemons();
}

// The HTTP start budget catches immediate exits. A cold checkpoint can still
// be loading then, so wakes, tuning trials and restores get a longer budget.
const DEFAULT_TIMINGS = {
  startupWait: 8_000, startupPoll: 1500, portRelease: 5000,
  relaunchReadyTimeout: 300_000, relaunchPoll: 1000,
};

/**
 * Compose a PM2 watcher with an optional idle stop/wake policy. llama.cpp
 * unloads in process and serializes its own operations. All starts supplied
 * here must be unlocked because a wake or relaunch already owns the slot.
 */
export function createRuntimeDaemon({
  appName, label, codePrefix, defaultPort, parseConfigFromArgs, probe, isPortInUse, pm2, sleep,
  start, onStopped, wake, timings, state, preserveConfigOnReadFailure, stopFailedRestore = false,
  endpointFor = (config) => `http://127.0.0.1:${config?.port ?? defaultPort}/v1`,
}) {
  const defaults = { ...DEFAULT_TIMINGS, ...timings };
  const budget = { ...defaults };
  const logs = createDaemonLogFiles(appName);
  const getConfig = () => state.currentConfig;
  const execPm2 = (...args) => pm2.execPm2(...args);
  const clearStatusCache = () => pm2.clearJlistCache();
  let lastExitError = null;
  const watcher = createDaemonWatcher({
    appName, defaultPort, endpointFor, parseConfigFromArgs, probe, isPortInUse, sleep, getConfig,
    setConfig: (config) => { state.currentConfig = config; },
    getLastExitError: () => lastExitError,
    setLastExitError: (error) => { lastExitError = error; },
    getAppStatus: (...args) => pm2.getAppStatusStrict(...args),
    getSavedProcessNames: () => pm2.getSavedProcessNames(),
    clearStatusCache, execPm2, preserveConfigOnReadFailure,
    getPortReleaseTimeoutMs: () => budget.portRelease,
  });
  const stop = async () => {
    if (!usesInstallSidecars()) throw new ServerError(ISOLATED_SIDECARS_REASON, { status: 503, code: 'SIDECAR_UNAVAILABLE' });
    return watcher.stop({ label, onStopped });
  };
  const readiness = {
    label, probe, sleep, clearStatusCache,
    getStatusStrict: () => pm2.getAppStatusStrict(appName),
    exitTail: createPm2ExitTail({ appName, execPm2, appendLog: watcher.appendLog }),
  };
  const onDemand = wake && createOnDemandDaemon({
    ...wake, ...readiness, appName, start, stop, endpointFor, getConfig, parseConfigFromArgs,
    getRelaunchReadyTimeoutMs: () => budget.relaunchReadyTimeout,
    getRelaunchPollMs: () => budget.relaunchPoll,
  });
  if (onDemand && usesInstallSidecars()) onDemand.registerIdle();

  const unavailable = () => Promise.resolve({ ready: false, reason: ISOLATED_SIDECARS_REASON });
  const waitForReady = (endpoint) => {
    if (!usesInstallSidecars()) return unavailable();
    if (onDemand) return onDemand.waitForReady(endpoint);
    return waitForDaemonReady({ ...readiness, endpoint, timeoutMs: budget.relaunchReadyTimeout, pollMs: budget.relaunchPoll });
  };

  const resetLogs = () => {
    watcher.resetLogs();
    lastExitError = null;
  };
  const readyAfterStart = (result) => result.online ? { ready: true } : waitForReady(result.endpoint);

  async function restorePrevious(previous, failure) {
    await watcher.waitForPortRelease(previous.port ?? defaultPort);
    const restored = await start(previous).catch((err) => {
      console.error(`❌ managed daemon: ${label}: could not restore the previous configuration: ${err.message}`);
      return null;
    });
    const back = restored && await readyAfterStart(restored);
    // The restore clears the launch log. MTPLX also reports the failed trial
    // on the card, even if the replacement process starts cleanly.
    if (failure) {
      lastExitError = failure;
      watcher.appendLog(`Tuning launch failed (${failure}) — ${back?.ready ? 'restored' : 'could not restore'} the previous configuration.`);
    }
    if (!restored) return null;
    if (back.ready) return restored.config;
    console.error(`❌ managed daemon: ${label}: restored configuration never answered (${back.reason})`);
    if (stopFailedRestore) await stop().catch(() => {});
    return null;
  }

  async function relaunch(next, previous, { describeFailure, rememberFailure } = {}) {
    await stop();
    await watcher.waitForPortRelease(next.port ?? defaultPort);
    const started = await start(next).catch((error) => ({ error }));
    const ready = started.error ? null : await readyAfterStart(started);
    if (ready?.ready) return { ok: true, config: started.config };
    const rejected = started.error?.message ?? null;
    const reason = started.error ? (describeFailure?.(started.error) ?? rejected) : ready.reason;
    console.error(`❌ managed daemon: ${label}: relaunch failed (${reason}) — restoring the previous configuration`);
    if (!started.error) await stop().catch(() => {});
    const config = await restorePrevious(previous, rememberFailure && reason);
    return { ok: false, rejected, reason, config };
  }

  return {
    ...watcher, stop, resetLogs, endpointFor, waitForReady, relaunch, restorePrevious, onDemand,
    assertPortFree: (options) => watcher.assertPortFree({ label, codePrefix, ...options }),
    assertStoppedForUninstall: (savedPort) => watcher.assertStoppedForUninstall({ label, codePrefix, savedPort }),
    ensureRunning: onDemand && (() => usesInstallSidecars() ? onDemand.ensureRunning() : unavailable()),
    async getEndpoint() {
      if (!usesInstallSidecars()) return null;
      if (!getConfig()) await watcher.readLaunch();
      return watcher.endpoint();
    },
    launch: ({ waitMs, ...options }) => watcher.launch({
      ...options, label, codePrefix, logs, pollMs: budget.startupPoll,
      waitMs: Number.isFinite(waitMs) ? waitMs : budget.startupWait,
    }),
    resetForTests(options = {}) {
      for (const [key, value] of Object.entries(defaults)) {
        budget[key] = Number.isFinite(options[key]) ? options[key] : value;
      }
      const { idleMinutes = 0, keepLoaded = null, logFiles } = options;
      onDemand?.setIdleMinutesOverrideForTests(idleMinutes);
      onDemand?.setKeepLoadedOverrideForTests(keepLoaded);
      logs.setForTests(logFiles);
      state.currentConfig = null;
      resetLogs();
    },
  };
}

/** Private runtime installs exclude removals. Only explicitly shared installs fan out progress. */
export function createRuntimeInstallation(label, setInstalling) {
  let active = null;
  return {
    busy: () => Boolean(active),
    async change(work, onProgress) {
      if (active) {
        if (onProgress && active.listeners) {
          active.listeners.push(onProgress);
          return active.result;
        }
        const message = onProgress ? `${label} is being uninstalled.` : `${label} already has an installation change in progress.`;
        throw new ServerError(message, { status: 409 });
      }
      const listeners = onProgress ? [onProgress] : null;
      if (listeners) setInstalling?.(true);
      const emit = (event) => { for (const listener of listeners) listener(event); };
      const result = Promise.resolve().then(() => work(listeners ? emit : undefined)).finally(() => {
        active = null;
        if (listeners) setInstalling?.(false);
      });
      active = { listeners, result };
      return result;
    },
  };
}
