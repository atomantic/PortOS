/**
 * Opt-in, idle-gated unattended software maintenance scheduler (Settings → Software).
 *
 * Mirrors `server/services/autoUpdateScheduler.js` under ETHOS.md §4 (default-off
 * capability grants; standing consent once configured; no human sign-off per step;
 * never makes an LLM provider call and never runs restarting runtime updates like
 * `node` or `pm2`).
 *
 * Every gate must pass on the same tick before any host software is mutated:
 *   1. Master `settings.softwareAutoMaintenance.enabled` is `true` and at least one
 *      supported category toggle is enabled.
 *   2. Interval gate: `minIntervalHours` has elapsed for regular updates
 *      (`upgradeSafeHomebrewFormulae`, `updateYtDlp`, `updateHarnesses`), or the
 *      shorter 60-minute retry cooldown has elapsed for `autoRepairHomebrewFallout`.
 *   3. Host idle gate via `getSystemActivity()` (never interrupting active CoS
 *      agents, renders, media jobs, LLM runs, backups, or self-updates).
 *   4. Lock gate via `softwareJobLock`, preventing collision with manual software
 *      jobs or PortOS self-updates.
 *
 * Every automated action dispatches through the exact same service action a manual
 * click uses (`startHomebrewJob`, `ytDlpJobs` + `updateYtDlp`, `runHarnessAction`),
 * preserving every guard, live socket progress stream, and `software-maintenance-history.json`
 * history record.
 *
 * Storage: `ephemeral-file` — `data/cache/software-auto-maintenance.json` is
 * machine-local, never federated, and safe to delete. Losing it only resets
 * cooldown baselines and last-skip display; the next tick starts fresh.
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWrite, readJSONFile } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { registerShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';
import { PATHS } from '../../lib/paths.js';
import {
  SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MAX,
  SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MIN,
  resolveSoftwareAutoMaintenanceConfig,
  storableSoftwareAutoMaintenanceConfig,
} from '../../lib/sharedSchemas.js';
import { describeActivityBlockers } from '../../lib/systemIdle.js';
import { createSettingsGatedScheduler } from '../createSettingsGatedScheduler.js';
import { getSettings } from '../settings.js';
import { emitToOperatorsOn } from '../socketIo.js';

/** How often the scheduler looks for an idle maintenance window once armed. */
export const SOFTWARE_AUTO_MAINTENANCE_POLL_INTERVAL_MS = 15 * 60 * 1000;
/** Shorter retry cooldown for broken pgvector / pyenv fallout auto-repair (60 minutes). */
export const HOMEBREW_REPAIR_COOLDOWN_MS = 60 * 60 * 1000;

const RESTARTING_RUNTIME_FORMULA_RE = /^(?:node(?:@\d+)?|pm2)$/i;
const runtimeFilePath = () => join(PATHS.data, 'cache', 'software-auto-maintenance.json');
const queueRuntimeWrite = createFileWriteQueue();

let ioRef = null;
let statusTimer = null;
let configSignature = null;
let tickInFlight = false;
let lastLoggedSkip = null;
const failingRuntimeWrites = new Set();

const EMPTY_RUNTIME = Object.freeze({
  armedAt: null,
  lastRunAt: null,
  lastCheckedAt: null,
  lastAttemptAt: null,
  lastRepairRunAt: null,
  lastSkip: null,
  lastOutcome: null,
});

function normalizeRuntime(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const strOrNull = (val) => (typeof val === 'string' && val ? val : null);
  const skip = source.lastSkip && typeof source.lastSkip === 'object' && !Array.isArray(source.lastSkip)
    ? {
      reason: strOrNull(source.lastSkip.reason) || 'unknown',
      detail: strOrNull(source.lastSkip.detail),
      at: strOrNull(source.lastSkip.at),
    }
    : null;
  return {
    armedAt: strOrNull(source.armedAt),
    lastRunAt: strOrNull(source.lastRunAt),
    lastCheckedAt: strOrNull(source.lastCheckedAt),
    lastAttemptAt: strOrNull(source.lastAttemptAt),
    lastRepairRunAt: strOrNull(source.lastRepairRunAt),
    lastSkip: skip,
    lastOutcome: strOrNull(source.lastOutcome),
  };
}

function invalidateStatus() {
  if (!ioRef || statusTimer) return;
  statusTimer = setTimeout(() => {
    statusTimer = null;
    try {
      emitToOperatorsOn(ioRef, 'software:auto-maintenance:changed', {});
    } catch (err) {
      console.error(`❌ Software auto-maintenance status notify failed: ${err.message}`);
    }
  }, 100);
  statusTimer.unref?.();
}

/** Write without creating missing parents so a removed test data root stays removed. */
async function writeRuntimeFile(path, data) {
  const cacheDir = dirname(path);
  try {
    await mkdir(cacheDir);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  await atomicWrite(path, data, { createParent: false });
  return data;
}

export async function getSoftwareAutoMaintenanceRuntime() {
  const stored = await readJSONFile(runtimeFilePath(), null).catch(() => null);
  return normalizeRuntime(stored);
}

async function recordSoftwareAutoMaintenanceRuntime(patch) {
  return queueRuntimeWrite(async () => {
    const path = runtimeFilePath();
    const current = normalizeRuntime(await readJSONFile(path, null).catch(() => null));
    const next = normalizeRuntime({ ...current, ...patch });
    await writeRuntimeFile(path, next);
    return next;
  });
}

async function writeRuntime(patch, operation, writer = recordSoftwareAutoMaintenanceRuntime) {
  return Promise.resolve().then(() => writer(patch)).then(
    () => {
      invalidateStatus();
      if (failingRuntimeWrites.delete(operation)) {
        console.log(`✅ Software auto-maintenance runtime write recovered (${operation})`);
      }
      return true;
    },
    (err) => {
      if (!failingRuntimeWrites.has(operation)) {
        failingRuntimeWrites.add(operation);
        console.error(`❌ Software auto-maintenance runtime write failed (${operation}): ${err?.code || err?.message || String(err)}`);
      }
      return false;
    },
  );
}

/**
 * Baseline timestamp for the regular `minIntervalHours` gate.
 * Uses the latest of `lastRunAt`, `lastCheckedAt`, and `armedAt` so a freshly
 * enabled scheduler waits out one interval rather than firing immediately, and
 * an already-current sweep does not re-probe Homebrew/npm every 15 minutes.
 */
export function maintenanceBaselineAt(runtime, now = Date.now()) {
  const candidates = [runtime?.lastRunAt, runtime?.lastCheckedAt, runtime?.armedAt]
    .map((value) => (typeof value === 'string' ? Date.parse(value) : NaN))
    .filter((value) => Number.isFinite(value));
  return candidates.length ? Math.max(...candidates) : now;
}

/**
 * Whether the shorter 60-minute retry cooldown for Homebrew fallout auto-repair
 * has elapsed (true immediately when no repair has run yet).
 */
export function repairCooldownDue(runtime, now = Date.now()) {
  const lastAt = typeof runtime?.lastRepairRunAt === 'string' ? Date.parse(runtime.lastRepairRunAt) : NaN;
  if (!Number.isFinite(lastAt)) return true;
  return now - lastAt >= HOMEBREW_REPAIR_COOLDOWN_MS;
}

/**
 * Strictly filter outdated Homebrew packages to safe formulae only:
 * `kind === 'formula' && risk === 'safe'`. Never `breaking`, `caution`,
 * `pinned`, `cask`, or restarting runtimes (`node`, `pm2`).
 */
export function selectSafeHomebrewFormulae(packages) {
  if (!Array.isArray(packages)) return [];
  const names = [];
  const seen = new Set();
  for (const pkg of packages) {
    if (!pkg || pkg.kind !== 'formula' || pkg.risk !== 'safe' || pkg.ignored) continue;
    if (typeof pkg.name !== 'string' || !pkg.name || seen.has(pkg.name)) continue;
    if (RESTARTING_RUNTIME_FORMULA_RE.test(pkg.name)) continue;
    seen.add(pkg.name);
    names.push(pkg.name);
  }
  return names;
}

/**
 * Whether detected Homebrew problems include fallout that `startHomebrewJob({ kind: 'repair' })`
 * can repair automatically (broken pgvector or broken pyenv Python).
 */
export function hasRepairableHomebrewFallout(problems) {
  if (!Array.isArray(problems)) return false;
  return problems.some((problem) => {
    if (!problem || typeof problem !== 'object') return false;
    if (problem.id === 'postgres-extensions') return true;
    if (typeof problem.id === 'string' && problem.id.startsWith('python:')) {
      if (typeof problem.repair === 'string') return problem.repair.startsWith('Repair');
      return /pyenv/i.test(`${problem.label || ''} ${problem.id}`);
    }
    return false;
  });
}

function commandBasename(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return '';
  const base = cmd.trim().replaceAll('\\', '/').split('/').pop() || '';
  return base.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
}

/**
 * Whether any currently running CoS agent is executing on `harness`.
 */
export function isHarnessBusyWithCosAgent(harness, runningAgents) {
  if (!harness || !Array.isArray(runningAgents) || runningAgents.length === 0) return false;
  const harnessIds = new Set(
    [harness.id, harness.vendor, harness.command]
      .filter((v) => typeof v === 'string' && v)
      .map((v) => v.toLowerCase()),
  );
  const providerIds = new Set(
    (Array.isArray(harness.providers) ? harness.providers : [])
      .map((p) => p?.id)
      .filter(Boolean),
  );
  return runningAgents.some((agent) => {
    if (!agent || agent.status !== 'running') return false;
    const meta = agent.metadata || {};
    const agentHarness = typeof meta.harnessId === 'string' ? meta.harnessId.toLowerCase() : '';
    if (agentHarness && harnessIds.has(agentHarness)) return true;
    const agentCmd = commandBasename(meta.providerCommand);
    if (agentCmd && harnessIds.has(agentCmd)) return true;
    const agentProviderId = meta.providerId || agent.providerId;
    if (agentProviderId && providerIds.has(agentProviderId)) return true;
    return false;
  });
}

/**
 * Filter listed harnesses to those eligible for unattended updates: installed,
 * enabled, updatable, update available, and not running an active CoS agent.
 */
export function selectUpdatableHarnesses(harnesses, { enablement = [], runningAgents = [], canUpdateRuntime = () => true } = {}) {
  const eligible = [];
  const skippedActive = [];
  for (const harness of Array.isArray(harnesses) ? harnesses : []) {
    if (!harness || harness.installed !== true || harness.updateAvailable !== true || !harness.latestVersion) continue;
    const hasEnabledProvider = Array.isArray(harness.providers) && harness.providers.some((provider) => provider?.enabled === true);
    const explicitlyDisabled = Array.isArray(enablement)
      && enablement.some((entry) => entry?.id === harness.vendor && entry.source === 'setting' && !entry.enabled);
    if (!hasEnabledProvider || explicitlyDisabled) continue;
    if (!canUpdateRuntime(harness)) continue;
    if (isHarnessBusyWithCosAgent(harness, runningAgents)) {
      skippedActive.push(harness);
      continue;
    }
    eligible.push(harness);
  }
  return { eligible, skippedActive };
}

function anyRegularCategoryEnabled(config, { homebrewSupported, splashSupported }) {
  return (config.upgradeSafeHomebrewFormulae && homebrewSupported)
    || config.updateYtDlp
    || config.updateHarnesses
    || (config.updateSplash && splashSupported);
}

async function runYtDlpUpdateThroughRunner({ io, deps }) {
  if (deps.runYtDlpUpdate) return deps.runYtDlpUpdate({ io });
  const [{ ytDlpJobs, updateYtDlp }, { runtimeUpdateEvents }] = await Promise.all([
    import('../ytdlpUpdate.js'),
    import('../runtimeUpdateEvents.js'),
  ]);
  return new Promise((resolve, reject) => {
    try {
      ytDlpJobs.start({
        kind: 'ytdlp-update',
        current: 'yt-dlp',
        work: (onProgress, lease) => {
          onProgress({ event: 'start', message: 'Preparing yt-dlp update…' });
          return updateYtDlp({ onProgress }, lease);
        },
        completeMessage: ({ note, version }) => `yt-dlp ${note || `update completed${version ? ` (${version})` : ''}`}`,
        failureMessage: 'yt-dlp update failed',
        emit: (frame) => emitToOperatorsOn(io, 'ytdlp:update', frame),
        onSettled: (terminal) => {
          emitToOperatorsOn(io, 'software:changed', { reason: 'yt-dlp' });
          if (terminal?.event === 'complete') runtimeUpdateEvents.emit('changed');
          resolve({ ok: terminal?.event === 'complete', message: terminal?.message || null });
        },
      });
      emitToOperatorsOn(io, 'software:changed', { reason: 'yt-dlp' });
    } catch (err) {
      reject(err);
    }
  });
}

async function defaultCanUpdateHarness(harness) {
  const { buildRuntimeActionCommand, getProviderRuntime } = await import('../provider/providerRuntimeInstaller.js');
  const runtime = getProviderRuntime(harness.id);
  if (!runtime || !buildRuntimeActionCommand(runtime.id, 'update')) return false;
  return Boolean(runtime.selfUpdate) || harness.installable === true;
}

const isBusyError = (err) => err?.code === 'SOFTWARE_JOB_BUSY' || err?.code === 'SYSTEM_BUSY';
const homebrewService = async (deps) => deps.homebrew || await import('../homebrewUpgrades.js');
const intervalRemainingDetail = (config, elapsedMs) => {
  const remainingMinutes = Math.max(1, Math.ceil((config.minIntervalMs - elapsedMs) / 60_000));
  return `${remainingMinutes} minute(s) left of the ${config.minIntervalHours}h interval`;
};

/** Homebrew exists only on macOS; `findBrew` is imported lazily so other platforms never load it. */
async function resolveHomebrewSupport({ deps, platform }) {
  const brewPath = deps.findBrew !== undefined
    ? deps.findBrew({ platform })
    : (platform === 'darwin' ? (await import('../homebrewUpgrades.js')).findBrew({ platform }) : null);
  return platform === 'darwin' && Boolean(brewPath);
}

/** Managed Splash requires macOS 26.4+, Apple M3+, and install sidecars. */
async function resolveSplashSupport({ deps, platform }) {
  if (deps.supportsManagedSplash !== undefined) {
    return Boolean(await Promise.resolve(deps.supportsManagedSplash({ platform })).catch(() => false));
  }
  if (platform !== 'darwin') return false;
  const [{ usesInstallSidecars }, { supportsManagedSplash }] = await Promise.all([
    import('../../lib/runtimeEnv.js'),
    import('../splashManagedRuntime.js'),
  ]);
  return usesInstallSidecars() && await supportsManagedSplash().catch(() => false);
}

/**
 * The single Homebrew lock-handoff: confirm the lane is free, drop our coordination
 * lock so `startHomebrewJob`'s own idle check does not see our render slot, then launch.
 * Resolves `null` on success, else `{ busy, message }` (busy = another job/activity holds the lane).
 */
async function launchHomebrewJob({ deps, jobLock, releaseLock, startOptions }) {
  const homebrewSvc = await homebrewService(deps);
  try {
    jobLock.assertSoftwareJobAvailable('homebrew', { usesHomebrew: true });
    releaseLock();
    await homebrewSvc.startHomebrewJob({ ...startOptions, acknowledgeBusy: false });
    return null;
  } catch (err) {
    return { busy: isBusyError(err), message: err.message };
  }
}

/** Category 2: yt-dlp update (non-restarting). */
async function runYtDlpCategory({ io, deps, result }) {
  const readYtDlpStatus = deps.getYtDlpUpdateStatus || (await import('../ytdlpUpdate.js')).getYtDlpUpdateStatus;
  const ytStatus = await readYtDlpStatus().catch(() => null);
  if (!ytStatus) {
    result.errors.push('yt-dlp: could not read update status');
    return;
  }
  if (!(ytStatus.installed && ytStatus.updateAvailable && ytStatus.canUpdate && !ytStatus.job)) return;
  console.log(`⬆️ Software auto-maintenance: updating yt-dlp (${ytStatus.version || 'unknown'} → ${ytStatus.latestVersion || 'latest'})`);
  const outcome = await runYtDlpUpdateThroughRunner({ io, deps }).catch((err) => ({ ok: false, message: err.message }));
  if (outcome.ok) result.actions.push('yt-dlp');
  else result.errors.push(`yt-dlp: ${outcome.message || 'update failed'}`);
}

/** Category 3: coding-agent CLI harnesses (installed, enabled, updatable, no active CoS agent on that harness). */
async function runHarnessesCategory({ io, deps, result }) {
  const { actions, errors, skippedHarnesses } = result;
  const listHarnessesFn = deps.listHarnesses || (await import('../harnesses.js')).listHarnesses;
  const listEnablementFn = deps.listHarnessEnablement || (await import('../harnessEnablement.js')).listHarnessEnablement;
  const getAgentsFn = deps.getAgents || (await import('../cos/cosAgentLifecycle.js')).getAgents;
  const canUpdateFn = deps.canUpdateHarness || defaultCanUpdateHarness;
  const runHarnessFn = deps.runHarnessAction || (await import('../harnessActionStream.js')).runHarnessAction;

  const [harnesses, enablement, agents] = await Promise.all([
    listHarnessesFn({ fresh: true }).catch(() => null),
    listEnablementFn().catch(() => null),
    getAgentsFn().catch(() => null),
  ]);
  if (agents === null) {
    errors.push('harnesses: could not verify active CoS agents');
    return;
  }
  if (!Array.isArray(enablement)) {
    errors.push('harnesses: could not verify harness enablement');
    return;
  }
  if (!Array.isArray(harnesses)) {
    errors.push('harnesses: could not list harnesses');
    return;
  }
  const runningAgents = agents.filter((agent) => agent?.status === 'running');
  const updatableById = new Map();
  for (const harness of harnesses) {
    if (harness?.id) updatableById.set(harness.id, Boolean(await Promise.resolve(canUpdateFn(harness)).catch(() => false)));
  }
  const { eligible, skippedActive } = selectUpdatableHarnesses(harnesses, {
    enablement,
    runningAgents,
    canUpdateRuntime: (harness) => updatableById.get(harness.id) === true,
  });
  for (const busyHarness of skippedActive) {
    skippedHarnesses.push(busyHarness.id);
    console.log(`⏭️ Software auto-maintenance: skipped ${busyHarness.label || busyHarness.id} (active CoS agent running)`);
  }
  for (const harness of eligible) {
    // Re-check active CoS agents immediately before each individual harness update.
    const currentAgents = await getAgentsFn().catch(() => null);
    if (currentAgents === null) {
      errors.push(`harness:${harness.id}: could not verify active CoS agents`);
      continue;
    }
    if (isHarnessBusyWithCosAgent(harness, currentAgents.filter((agent) => agent?.status === 'running'))) {
      skippedHarnesses.push(harness.id);
      console.log(`⏭️ Software auto-maintenance: skipped ${harness.label || harness.id} (active CoS agent started)`);
      continue;
    }
    console.log(`⬆️ Software auto-maintenance: updating harness ${harness.id} (${harness.version || 'unknown'} → ${harness.latestVersion})`);
    const outcome = await runHarnessFn({ runtime: harness.id, action: 'update', io })
      .catch((err) => ({ ok: false, frame: { message: err.message } }));
    if (outcome?.ok) actions.push(`harness:${harness.id}`);
    else errors.push(`harness:${harness.id}: ${outcome?.frame?.message || 'update failed'}`);
  }
}

const EXTERNAL_OCCUPIED_SPLASH_STATES = new Set(['external', 'unrecognized', 'not-ready', 'starting', 'running']);

/**
 * Category 3b: PortOS-managed Splash runtime update.
 * Re-verifies that Splash is idle (no local-endpoint inference in flight, no
 * concurrent operation, and host still idle) immediately before stopping,
 * updating, and restarting it. External servers on Splash's port are never touched.
 */
async function runSplashCategory({ io, deps, result }) {
  const readSplashStatus = deps.getSplashRuntimeStatus
    || (async () => (await import('../splashRuntimeStatus.js')).getSplashRuntimeStatus({ includeLogs: false }));
  const status = await readSplashStatus().catch(() => null);
  if (!status) {
    result.errors.push('splash: could not read status');
    return;
  }
  if (!status.supported || !status.installed || !status.updateAvailable) return;
  if (status.operation || status.installing) {
    result.skippedSplash = 'another Splash operation is in progress';
    console.log('⏭️ Software auto-maintenance: skipped Splash (operation in progress)');
    return;
  }
  if (status.state === 'external' || (!status.managed && EXTERNAL_OCCUPIED_SPLASH_STATES.has(status.state))) {
    result.skippedSplash = 'an external Splash server is using the port';
    console.log('⏭️ Software auto-maintenance: skipped Splash (external server on port)');
    return;
  }
  const isEndpointBusy = deps.isLocalEndpointBusy || (await import('../../lib/localLlmConcurrency.js')).isLocalEndpointBusy;
  const { SPLASH_ORIGIN, SPLASH_COMPANION_ORIGIN } = await import('../../lib/splashRuntime.js');
  if (isEndpointBusy(SPLASH_ORIGIN) || isEndpointBusy(SPLASH_COMPANION_ORIGIN)) {
    result.skippedSplash = 'Splash is currently serving a request';
    console.log('⏭️ Software auto-maintenance: skipped Splash (endpoint busy)');
    return;
  }
  const getActivity = deps.getSystemActivity || (await import('../activeProcessing.js')).getSystemActivity;
  const freshProcessing = await getActivity().catch(() => null);
  if (!freshProcessing?.activity) {
    result.skippedSplash = 'could not verify system activity';
    return;
  }
  if (!freshProcessing.activity.idle) {
    result.skippedSplash = describeActivityBlockers(freshProcessing.activity.blockers);
    console.log(`⏭️ Software auto-maintenance: skipped Splash (${result.skippedSplash})`);
    return;
  }

  const upgradeSplash = deps.upgradeSplashRuntime || (await import('../splashServerManager.js')).upgradeSplashRuntime;
  const recordHistory = deps.recordSoftwareMaintenance || (await import('../softwareHistory.js')).recordSoftwareMaintenance;
  const resetReadiness = deps.resetProviderReadinessCache || (await import('../provider/providerReadiness.js')).resetProviderReadinessCache;
  const syncProviderModels = deps.syncRuntimeProviderModels || (await import('../localRuntimeProviderSync.js')).syncRuntimeProviderModels;
  const runtimeUpdateEvents = deps.runtimeUpdateEvents || (await import('../runtimeUpdateEvents.js')).runtimeUpdateEvents;

  console.log(`⬆️ Software auto-maintenance: updating Splash (${status.version || 'unknown'} → ${status.targetVersion || 'latest'})`);
  emitToOperatorsOn(io, 'software:changed', { reason: 'splash' });
  const onProgress = (message) => {
    if (!message) return;
    const text = `Splash: ${message}`;
    emitToOperatorsOn(io, 'localLlm:progress', {
      event: 'progress',
      runtime: 'splash',
      message: text,
      operation: { id: null, action: 'upgrade', message: text },
    });
  };
  try {
    const outcome = await upgradeSplash({ onProgress });
    emitToOperatorsOn(io, 'software:changed', { reason: 'splash' });
    resetReadiness();
    runtimeUpdateEvents.emit('changed');
    const doneMessage = outcome?.restarted ? 'Splash: update complete and restarted.' : 'Splash: update complete.';
    emitToOperatorsOn(io, 'localLlm:progress', {
      event: 'complete',
      runtime: 'splash',
      message: doneMessage,
      operation: null,
      lastError: null,
    });
    if (outcome?.restarted) {
      void Promise.resolve(syncProviderModels({ kind: 'splash', io, waitForReady: null })).catch(() => {});
    }
    await recordHistory({
      area: 'software',
      component: 'Splash',
      kind: 'splash-upgrade',
      before: status.version || null,
      after: outcome?.version || status.targetVersion || null,
      note: outcome?.restarted ? 'Stopped and restarted Splash automatically' : null,
    });
    result.actions.push('splash');
  } catch (err) {
    const message = err?.message || 'update failed';
    emitToOperatorsOn(io, 'software:changed', { reason: 'splash' });
    resetReadiness();
    runtimeUpdateEvents.emit('changed');
    emitToOperatorsOn(io, 'localLlm:progress', {
      event: 'error',
      runtime: 'splash',
      message: `Splash: ${message}`,
      operation: null,
      lastError: message,
    });
    await recordHistory({
      area: 'software',
      component: 'Splash',
      kind: 'splash-upgrade',
      before: status.version || null,
      after: status.version || null,
      error: message,
    });
    result.errors.push(`splash: ${message}`);
  }
}

/**
 * Category 4: Homebrew fallout repair takes priority over safe formula upgrades on the
 * shared Homebrew lane so we never upgrade more formulae onto broken DB/Python.
 * Resolves a `{ busy, message }` stand-down request when the lane was busy before any
 * other action succeeded, otherwise records outcomes on `result`.
 */
async function runHomebrewCategory({ config, homebrewSupported, needsRepair, io, deps, jobLock, releaseLock, result }) {
  const { actions, errors } = result;
  let label;
  let startOptions;
  let onStarted;
  if (needsRepair) {
    label = 'homebrew-repair';
    startOptions = { kind: 'repair', io };
    onStarted = () => {
      result.repairStarted = true;
      actions.push('homebrew-repair');
      console.log('🔧 Software auto-maintenance: started Homebrew fallout repair');
    };
  } else if (config.upgradeSafeHomebrewFormulae && homebrewSupported) {
    const status = await (await homebrewService(deps)).getHomebrewStatus({ fresh: true }).catch(() => null);
    if (!status) {
      errors.push('homebrew: could not read status');
      return null;
    }
    const safeFormulae = status.supported ? selectSafeHomebrewFormulae(status.packages) : [];
    if (safeFormulae.length === 0) return null;
    label = 'homebrew';
    startOptions = { kind: 'upgrade', names: safeFormulae, acknowledgeRisk: false, io };
    onStarted = () => {
      actions.push(`homebrew-upgrade:${safeFormulae.join(',')}`);
      console.log(`🍺 Software auto-maintenance: started safe Homebrew upgrade (${safeFormulae.join(', ')})`);
    };
  } else {
    return null;
  }
  const failure = await launchHomebrewJob({ deps, jobLock, releaseLock, startOptions });
  if (!failure) {
    onStarted();
    return null;
  }
  if (failure.busy && actions.length === 0) return failure;
  errors.push(`${label}: ${failure.message}`);
  return null;
}

/** Persist the outcome of a tick that launched at least one action. */
async function recordRunOutcome({ result, doneIso, saveRuntime }) {
  const { actions, errors, repairStarted } = result;
  lastLoggedSkip = null;
  const hasRegularActions = actions.some((action) => action !== 'homebrew-repair');
  const summary = errors.length
    ? `completed (${actions.join(', ')}); errors: ${errors.join('; ')}`
    : `completed (${actions.join(', ')})`;
  await writeRuntime({
    ...(repairStarted ? { lastRepairRunAt: doneIso } : {}),
    ...(hasRegularActions ? { lastRunAt: doneIso, lastCheckedAt: doneIso } : {}),
    lastAttemptAt: doneIso,
    lastSkip: null,
    lastOutcome: summary,
  }, 'run-record', saveRuntime);
}

/** Both the regular interval and the repair retry cooldown are still running. */
function cooldownDetail({ config, runtime, now, elapsedMs, regularEnabled, repairEnabled }) {
  const waitParts = [];
  if (regularEnabled) waitParts.push(intervalRemainingDetail(config, elapsedMs));
  if (repairEnabled) {
    const lastRepairMs = Date.parse(runtime.lastRepairRunAt);
    const repairRemaining = Math.max(1, Math.ceil((HOMEBREW_REPAIR_COOLDOWN_MS - (now - lastRepairMs)) / 60_000));
    waitParts.push(`${repairRemaining} minute(s) left on repair retry cooldown`);
  }
  return waitParts.join('; ');
}

/**
 * Gate preamble: category support, interval/cooldown and host-idle checks. Resolves
 * `{ exit }` (the tick result to return) when any gate stands down, else the due flags.
 */
async function evaluateTickGates({ config, deps, platform, nowFn, readRuntime, saveRuntime, standDown }) {
  const [homebrewSupported, splashSupported] = await Promise.all([
    resolveHomebrewSupport({ deps, platform }),
    resolveSplashSupport({ deps, platform }),
  ]);
  const repairEnabled = config.autoRepairHomebrewFallout && homebrewSupported;
  const regularEnabled = anyRegularCategoryEnabled(config, { homebrewSupported, splashSupported });

  if (!repairEnabled && !regularEnabled) {
    const detail = (config.autoRepairHomebrewFallout || config.upgradeSafeHomebrewFormulae) && !homebrewSupported
      ? 'Homebrew maintenance runs on macOS with Homebrew installed'
      : config.updateSplash && !splashSupported
        ? 'Splash maintenance requires macOS 26.4 or later and an Apple M3 or newer'
        : 'enable at least one maintenance category';
    return { exit: await standDown('no-categories-enabled', detail) };
  }

  const runtime = normalizeRuntime(await readRuntime());
  const now = nowFn();
  if (!runtime.armedAt) {
    const armedAt = new Date(now).toISOString();
    const armed = await writeRuntime({ armedAt }, 'arm', saveRuntime);
    if (!armed) {
      return { exit: await standDown('runtime-persistence-unavailable', 'could not persist the arming timestamp') };
    }
    runtime.armedAt = armedAt;
  }

  const repairDue = repairEnabled && repairCooldownDue(runtime, now);
  const elapsedMs = now - maintenanceBaselineAt(runtime, now);
  const regularDue = regularEnabled && elapsedMs >= config.minIntervalMs;

  if (!repairDue && !regularDue) {
    return { exit: await standDown('cooldown', cooldownDetail({ config, runtime, now, elapsedMs, regularEnabled, repairEnabled })) };
  }

  const getActivity = deps.getSystemActivity || (await import('../activeProcessing.js')).getSystemActivity;
  const processing = await getActivity().catch(() => null);
  if (!processing?.activity) {
    return { exit: await standDown('activity-unknown', 'could not read the activity snapshot') };
  }
  if (!processing.activity.idle) {
    return { exit: await standDown('busy', describeActivityBlockers(processing.activity.blockers)) };
  }
  return { homebrewSupported, splashSupported, regularEnabled, repairDue, regularDue, elapsedMs };
}

/** Repair-only tick (regular updates not due): launch the Homebrew repair job and record it. */
async function runRepairOnly({ io, deps, jobLock, releaseLock, nowFn, saveRuntime, standDown }) {
  const failure = await launchHomebrewJob({ deps, jobLock, releaseLock, startOptions: { kind: 'repair', io } });
  if (failure?.busy) return await standDown('busy', failure.message);
  if (failure) {
    console.error(`❌ Software auto-maintenance Homebrew repair failed to start: ${failure.message}`);
    await writeRuntime({ lastOutcome: `failed: ${failure.message}` }, 'outcome', saveRuntime);
    return { ran: false, reason: 'launch-failed', detail: failure.message };
  }
  lastLoggedSkip = null;
  const repairIso = new Date(nowFn()).toISOString();
  console.log('🔧 Software auto-maintenance: started Homebrew fallout repair');
  await writeRuntime({
    lastRepairRunAt: repairIso,
    lastAttemptAt: repairIso,
    lastSkip: null,
    lastOutcome: 'started (homebrew-repair)',
  }, 'repair-record', saveRuntime);
  return { ran: true, actions: ['homebrew-repair'] };
}

/** Turn the category results of a regular tick into the persisted record and the tick result. */
async function finishRegularTick({ result, nowFn, saveRuntime, standDown }) {
  const { actions, errors, skippedHarnesses, skippedSplash } = result;
  const doneIso = new Date(nowFn()).toISOString();
  if (actions.length > 0) {
    await recordRunOutcome({ result, doneIso, saveRuntime });
    return { ran: true, actions, skippedHarnesses, errors };
  }

  if (errors.length > 0) {
    const detail = errors.join('; ');
    console.error(`❌ Software auto-maintenance failed: ${detail}`);
    await writeRuntime({ lastAttemptAt: doneIso, lastOutcome: `failed: ${detail}` }, 'outcome', saveRuntime);
    return { ran: false, reason: 'launch-failed', detail, skippedHarnesses };
  }

  if (skippedHarnesses.length > 0) {
    return await standDown('harness-busy', `active CoS agent using ${skippedHarnesses.join(', ')}`);
  }

  if (skippedSplash) {
    return await standDown('splash-busy', skippedSplash);
  }

  await writeRuntime({ lastCheckedAt: doneIso }, 'checked', saveRuntime);
  return await standDown('up-to-date', 'all enabled software categories are current');
}

/**
 * One scheduler tick. Enforces every gate on the same tick and never throws.
 *
 * @param {object} [options]
 * @param {object|null} [options.io] - overrides the captured Socket.IO server.
 * @param {object} [options.deps] - test-only dependency overrides.
 */
export async function runSoftwareAutoMaintenanceTick({ io = ioRef, deps = {} } = {}) {
  const readSettings = deps.getSettings || getSettings;
  const settings = await readSettings().catch(() => null);
  const config = resolveSoftwareAutoMaintenanceConfig(settings?.softwareAutoMaintenance);
  if (!config.enabled) return { ran: false, reason: 'disabled' };

  if (tickInFlight) return { ran: false, reason: 'tick-in-progress' };
  tickInFlight = true;

  const nowFn = deps.now || Date.now;
  const readRuntime = deps.readRuntime || getSoftwareAutoMaintenanceRuntime;
  const saveRuntime = deps.writeRuntime || recordSoftwareAutoMaintenanceRuntime;
  const platform = deps.platform ?? process.platform;

  const standDown = async (reason, detail) => {
    const line = detail ? `${reason}: ${detail}` : reason;
    if (reason !== lastLoggedSkip) {
      console.log(`🕒 Software auto-maintenance standing by — ${line}`);
      lastLoggedSkip = reason;
    }
    await writeRuntime({
      lastSkip: { reason, detail: detail || null, at: new Date(nowFn()).toISOString() },
    }, 'skip', saveRuntime);
    return { ran: false, reason, detail: detail || null };
  };

  let lock = null;
  try {
    const gates = await evaluateTickGates({ config, deps, platform, nowFn, readRuntime, saveRuntime, standDown });
    if (gates.exit) return gates.exit;
    const { homebrewSupported, splashSupported, regularEnabled, repairDue, regularDue, elapsedMs } = gates;

    const jobLock = deps.softwareJobLock || await import('../softwareJobLock.js');
    try {
      lock = jobLock.acquireSoftwareJob('software-auto-maintenance', {
        label: 'Automatic software maintenance',
        usesHomebrew: false,
      });
    } catch (err) {
      return await standDown('busy', err.message);
    }

    const releaseLock = () => {
      if (!lock) return;
      lock.release();
      lock = null;
    };

    // Check Homebrew fallout first (60m retry cooldown). When regular updates are
    // also due on this tick, run the awaited non-Homebrew categories (yt-dlp,
    // harnesses, Splash) before launching the async Homebrew repair job so persistent
    // fallout can never starve them and no two jobs race the shared Homebrew lock.
    let needsRepair = false;
    if (repairDue) {
      const status = await (await homebrewService(deps)).getHomebrewStatus({ fresh: false }).catch(() => null);
      needsRepair = Boolean(status?.supported && hasRepairableHomebrewFallout(status.problems));
    }

    if (!regularDue) {
      if (needsRepair) {
        return await runRepairOnly({ io, deps, jobLock, releaseLock, nowFn, saveRuntime, standDown });
      }
      if (regularEnabled) return await standDown('cooldown', intervalRemainingDetail(config, elapsedMs));
      return await standDown('up-to-date', 'no Homebrew fallout detected');
    }

    const result = { actions: [], errors: [], skippedHarnesses: [], skippedSplash: null, repairStarted: false };
    if (config.updateYtDlp) await runYtDlpCategory({ io, deps, result });
    if (config.updateHarnesses) await runHarnessesCategory({ io, deps, result });
    if (config.updateSplash && splashSupported) await runSplashCategory({ io, deps, result });
    const busy = await runHomebrewCategory({ config, homebrewSupported, needsRepair, io, deps, jobLock, releaseLock, result });
    if (busy) return await standDown('busy', busy.message);

    return await finishRegularTick({ result, nowFn, saveRuntime, standDown });
  } finally {
    if (lock) lock.release();
    tickInFlight = false;
  }
}

/** Status payload served by `GET /api/update/software/auto`. */
export async function getSoftwareAutoMaintenanceStatus({ deps = {} } = {}) {
  const readSettings = deps.getSettings || getSettings;
  const readRuntime = deps.readRuntime || getSoftwareAutoMaintenanceRuntime;
  const now = (deps.now || Date.now)();
  const platform = deps.platform ?? process.platform;

  const [settings, runtime] = await Promise.all([
    readSettings().catch(() => null),
    readRuntime(),
  ]);
  const config = storableSoftwareAutoMaintenanceConfig(settings?.softwareAutoMaintenance);
  const resolved = resolveSoftwareAutoMaintenanceConfig(settings?.softwareAutoMaintenance);
  const [homebrewSupported, splashSupported] = await Promise.all([
    resolveHomebrewSupport({ deps, platform }),
    resolveSplashSupport({ deps, platform }),
  ]);
  const regularEnabled = anyRegularCategoryEnabled(resolved, { homebrewSupported, splashSupported });

  const processing = config.enabled
    ? await (deps.getSystemActivity || (await import('../activeProcessing.js')).getSystemActivity)().catch(() => null)
    : null;

  const baselineAt = maintenanceBaselineAt(runtime, now);
  const nextRunAt = config.enabled && regularEnabled && (runtime.armedAt || runtime.lastRunAt || runtime.lastCheckedAt)
    ? new Date(baselineAt + resolved.minIntervalMs).toISOString()
    : null;
  const lastRepairMs = typeof runtime.lastRepairRunAt === 'string' ? Date.parse(runtime.lastRepairRunAt) : NaN;
  const nextRepairAt = config.enabled && config.autoRepairHomebrewFallout && homebrewSupported && Number.isFinite(lastRepairMs)
    ? new Date(lastRepairMs + HOMEBREW_REPAIR_COOLDOWN_MS).toISOString()
    : null;

  return {
    config,
    bounds: {
      minIntervalHours: {
        min: SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MIN,
        max: SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MAX,
      },
      repairCooldownMinutes: HOMEBREW_REPAIR_COOLDOWN_MS / 60_000,
    },
    platform: {
      isMacOs: platform === 'darwin',
      homebrewSupported,
      splashSupported,
    },
    runtime,
    nextRunAt,
    nextRepairAt,
    activity: processing?.activity ?? null,
  };
}

const scheduler = createSettingsGatedScheduler({
  id: 'portos-software-auto-maintenance',
  label: 'Automatic software maintenance',
  resyncLabel: 'Software auto-maintenance schedule',
  source: 'softwareAutoMaintenance',
  cancelOnInitialDisable: true,
  toRegistration: (settings) => {
    const config = resolveSoftwareAutoMaintenanceConfig(settings?.softwareAutoMaintenance);
    const nextConfigSignature = JSON.stringify(config);
    if (configSignature !== nextConfigSignature) {
      configSignature = nextConfigSignature;
      invalidateStatus();
    }
    return config.enabled ? { intervalMs: SOFTWARE_AUTO_MAINTENANCE_POLL_INTERVAL_MS } : null;
  },
  run: () => runSoftwareAutoMaintenanceTick().catch((err) => {
    console.error(`❌ Software auto-maintenance tick failed: ${err.message}`);
  }),
  onDisabled: () => console.log('🕒 Automatic software maintenance: off'),
  onRegistered: (_, settings) => {
    const { minIntervalHours } = resolveSoftwareAutoMaintenanceConfig(settings?.softwareAutoMaintenance);
    console.log(`🕒 Automatic software maintenance: on (${minIntervalHours}h minimum interval)`);
  },
});

export async function syncSoftwareAutoMaintenanceSchedule(settings) {
  return Boolean(await scheduler.reconcile(settings));
}

export async function startSoftwareAutoMaintenanceScheduler(io) {
  ioRef = io || null;
  return syncSoftwareAutoMaintenanceSchedule();
}

export function stopSoftwareAutoMaintenanceScheduler() {
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = null;
  scheduler.stop();
}

registerShutdownHook('softwareAutoMaintenance:stop', stopSoftwareAutoMaintenanceScheduler);

export function __resetSoftwareAutoMaintenanceForTests() {
  stopSoftwareAutoMaintenanceScheduler();
  configSignature = null;
  tickInFlight = false;
  lastLoggedSkip = null;
  ioRef = null;
  failingRuntimeWrites.clear();
}

export const __testing = { EMPTY_RUNTIME, runtimeFilePath };
