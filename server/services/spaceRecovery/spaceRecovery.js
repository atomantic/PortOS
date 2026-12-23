/**
 * CoS space recovery: watch free space, clear granted caches when it runs low, and keep one alert with one-click recovery.
 *
 * Two authorities. `resourceGuard.autoClearCaches` (off by default) lets a health check clear
 * allowlisted rebuildable caches. Everything else (simulators, model weights) waits for a click.
 * State lives in memory: the next health check rebuilds it. Machine-local, never federated.
 */

import { homedir } from 'os';
import { statfs } from 'fs/promises';
import { createMutex } from '../../lib/asyncMutex.js';
import { getDomainMode } from '../../lib/domainAutonomy.js';
import { formatBytes, HOUR, parseFilesystemStats } from '../../lib/fileCore.js';
import { OVERLOAD_PER_CORE, readHostPerformance } from '../../lib/hostPerformance.js';
import { normalizeResourceGuard } from '../../lib/cos/resourceGuardConfig.js';
import { cosEvents, emitLog } from '../cos/cosEvents.js';
import { addNotification, exists, removeByMetadata, NOTIFICATION_TYPES, PRIORITY_LEVELS } from '../notifications.js';
import { clearHostCache, listHostCaches } from './hostCacheCleanup.js';
import { clearSimulatorStorage, isSimulatorStorageId, listSimulatorStorage } from './simulatorStorage.js';

const GB = 1024 ** 3;
const ALERT_SOURCE = 'cos-space-recovery';
export const STORAGE_PATH = '/system-resources/storage';
// A cache that refills right away must not be cleared on every health check.
export const AUTO_CLEAR_COOLDOWN_MS = 6 * HOUR;
const PLAN_TTL_MS = HOUR;
const MIN_MODEL_BYTES = GB;
const MAX_MODEL_ROWS = 12;
const RANK = { ok: 0, low: 1, critical: 2 };

const emptyState = () => ({ level: null, freeBytes: null, totalBytes: null, checkedAt: null, plan: null, lastRecovery: null });
let state = emptyState();
let alertedLevel = null;
let lastAutoClearAt = 0;
let responding = null;
let planning = null;
// Clearing twice at once would double-count freed space and race the same folders.
const inRecovery = createMutex();

export function resetSpaceRecoveryForTests() {
  state = emptyState();
  alertedLevel = null;
  lastAutoClearAt = 0;
  responding = null;
  planning = null;
}

/** The last observed state, without touching the disk. */
export const peekSpaceRecovery = () => state;

const announce = () => cosEvents.emit('space-recovery:changed', { level: state.level });

// Caches live in the home directory, so its volume is the one clearing them helps.
const readVolume = () => statfs(homedir()).then(parseFilesystemStats).catch(() => null);

/** 'critical' below a quarter of the limit. Recovery needs 10% above it, so a value on the line cannot flap. */
function spaceLevel(freeBytes, minFreeGb, previous = null) {
  const limit = minFreeGb * GB;
  if (freeBytes < limit / 4) return 'critical';
  return freeBytes < (RANK[previous] > 0 ? limit * 1.1 : limit) ? 'low' : 'ok';
}

async function observeVolume(guard) {
  const volume = await readVolume();
  state = {
    ...state,
    level: volume ? spaceLevel(volume.freeBytes, guard.minFreeGb, state.level) : null,
    freeBytes: volume?.freeBytes ?? null,
    totalBytes: volume?.totalBytes ?? null,
    checkedAt: new Date().toISOString(),
  };
  return state;
}

/** Large installed models from the manifest PortOS already keeps, so no model store is scanned here. */
async function listLargeModels() {
  const { getTrackedModelInventory } = await import('../systemResources.js');
  const { cleanupCandidates } = await getTrackedModelInventory();
  return cleanupCandidates
    .filter((candidate) => candidate.action && candidate.estimatedBytes >= MIN_MODEL_BYTES)
    .sort((a, b) => b.estimatedBytes - a.estimatedBytes)
    .slice(0, MAX_MODEL_ROWS);
}

const sourceOr = (source, read, unavailable) => read().catch((error) => {
  console.error(`❌ Space recovery could not list ${source}: ${error.message}`);
  unavailable.push(source);
  return [];
});

async function buildPlan() {
  const unavailable = [];
  const [caches, simulators, models] = await Promise.all([
    sourceOr('caches', listHostCaches, unavailable),
    sourceOr('simulators', listSimulatorStorage, unavailable),
    sourceOr('models', listLargeModels, unavailable),
  ]);
  const ready = caches.filter((cache) => !cache.busy);
  return {
    generatedAt: new Date().toISOString(),
    // Rebuildable caches: what the one-click action clears.
    recommended: ready,
    recommendedBytes: ready.reduce((sum, cache) => sum + (cache.estimatedBytes ?? 0), 0),
    inUse: caches.filter((cache) => cache.busy),
    // Costs something to get back, so each one is a separate decision.
    review: [...simulators, ...models].sort((a, b) => (b.estimatedBytes ?? 0) - (a.estimatedBytes ?? 0)),
    unavailable,
  };
}

/** Rebuild the plan. Concurrent callers share one scan. */
export function refreshSpacePlan() {
  planning ??= Promise.all([buildPlan(), readVolume()])
    .then(([plan, volume]) => {
      state = { ...state, plan, ...(volume && { freeBytes: volume.freeBytes, totalBytes: volume.totalBytes }) };
      announce();
      return plan;
    })
    .finally(() => { planning = null; });
  return planning;
}

async function clearItems(ids, trigger) {
  return inRecovery(async () => {
    const before = await readVolume();
    const results = [];
    for (const id of ids) {
      const clear = isSimulatorStorageId(id) ? clearSimulatorStorage : clearHostCache;
      results.push(await clear(id).catch((error) => {
        console.error(`❌ Space recovery failed for ${id}: ${error.message}`);
        return { id, label: id, status: 'failed', reason: 'Could not be cleared. See the server log.' };
      }));
    }
    const after = await readVolume();
    const recovery = {
      at: new Date().toISOString(), trigger, results,
      freeBytesBefore: before?.freeBytes ?? null, freeBytesAfter: after?.freeBytes ?? null,
    };
    state = { ...state, lastRecovery: recovery, freeBytes: after?.freeBytes ?? state.freeBytes };
    return recovery;
  });
}

async function clearAlert() {
  if (alertedLevel === 'none') return;
  await removeByMetadata('source', ALERT_SOURCE);
  alertedLevel = 'none';
}

/** Raise one bell card per episode, and again only if it gets worse. Dismissing it is respected. */
async function raiseAlert(guard) {
  const { level, plan } = state;
  if ((RANK[alertedLevel] ?? 0) >= RANK[level]) return;
  // After a restart, a card from the same episode is still in the store.
  if (!(await exists(NOTIFICATION_TYPES.HEALTH_ISSUE, 'spaceLevel', level))) {
    await removeByMetadata('source', ALERT_SOURCE);
    const offer = plan.recommendedBytes > 0 ? `${formatBytes(plan.recommendedBytes)} of rebuildable caches can be cleared in one click.`
      : 'No rebuildable cache is left to clear.';
    const decisions = plan.review.length ? ` ${plan.review.length} larger item(s) need your decision.` : '';
    await addNotification({
      type: NOTIFICATION_TYPES.HEALTH_ISSUE,
      title: level === 'critical' ? 'Disk space is almost gone' : `Less than ${guard.minFreeGb} GB of disk space is free`,
      description: `${offer}${decisions}`,
      priority: level === 'critical' ? PRIORITY_LEVELS.CRITICAL : PRIORITY_LEVELS.HIGH,
      link: STORAGE_PATH,
      metadata: { source: ALERT_SOURCE, spaceLevel: level },
    });
  }
  alertedLevel = level;
}

/** Clear granted caches. Runs only while CoS may execute, and at most once per cooldown. */
async function autoClear(guard, { config, paused }) {
  if (!guard.autoClearCaches || paused || getDomainMode(config, 'cos') !== 'execute') return;
  if (Date.now() - lastAutoClearAt < AUTO_CLEAR_COOLDOWN_MS) return;
  lastAutoClearAt = Date.now();
  const ids = (await listHostCaches()).filter((cache) => !cache.busy).map((cache) => cache.id);
  if (!ids.length) return;
  const { results } = await clearItems(ids, 'auto');
  const cleared = results.filter((result) => result.status === 'cleared').map((result) => result.label);
  if (cleared.length) emitLog('success', `🧹 Low disk space: cleared ${cleared.join(', ')}`);
  state = { ...state, plan: null };
  await observeVolume(guard);
}

async function respondToLowSpace(guard, context) {
  await autoClear(guard, context);
  if (state.level === null) return;
  if (state.level === 'ok') {
    await clearAlert();
    announce();
    return;
  }
  const planAge = state.plan ? Date.now() - Date.parse(state.plan.generatedAt) : Infinity;
  if (planAge > PLAN_TTL_MS) await refreshSpacePlan();
  await raiseAlert(guard);
}

function performanceIssues({ loadPerCore, memoryPressure }) {
  return [
    memoryPressure === 'critical' && 'Memory pressure is critical, so this machine is swapping. Stop a local model or an agent.',
    loadPerCore !== null && loadPerCore >= OVERLOAD_PER_CORE
      && `CPU has been overloaded for 15 minutes (${loadPerCore} waiting tasks per core). Fewer concurrent agents would help.`,
  ].filter(Boolean).map((message) => ({ type: 'warning', category: 'performance', message }));
}

/**
 * The health-check entry point. Reads the host and returns issues right away; clearing, scanning and
 * alerting continue in the background so a slow disk cannot hold up the health check.
 */
export async function checkHostResources({ config, paused = false }) {
  const guard = normalizeResourceGuard(config?.resourceGuard);
  if (!guard.enabled) {
    // Keep the plan: the user can still scan and recover by hand.
    state = { ...state, level: null };
    await clearAlert();
    return { issues: [], disk: null, performance: null };
  }
  const [{ level, freeBytes, totalBytes }, performance] = await Promise.all([
    observeVolume(guard), guard.performanceAlerts ? readHostPerformance() : null,
  ]);
  const issues = performance ? performanceIssues(performance) : [];
  if (level === null) {
    issues.push({ type: 'warning', category: 'disk', message: 'Free disk space could not be read.' });
  } else if (level === 'ok') {
    await clearAlert();
  } else {
    issues.push({ type: 'warning', category: 'disk', message: `Low disk space: ${formatBytes(freeBytes)} free` });
    responding ??= respondToLowSpace(guard, { config, paused })
      .catch((error) => console.error(`❌ Space recovery failed: ${error.message}`))
      .finally(() => { responding = null; });
  }
  return { issues, disk: { level, freeBytes, totalBytes }, performance };
}

/** Wait for background work started by `checkHostResources`. */
export const settleSpaceRecovery = () => responding ?? Promise.resolve();

/** The user's one-click recovery. Ids are matched against the server's own list, never used as paths. */
export async function recoverSpace(ids, { config } = {}) {
  const recovery = await clearItems([...new Set(ids)], 'user');
  const guard = normalizeResourceGuard(config?.resourceGuard);
  if (guard.enabled) await observeVolume(guard);
  if (state.level === 'ok') await clearAlert();
  // A scan that started before this cleanup would list what was just removed.
  await planning?.catch(() => {});
  await refreshSpacePlan();
  return { recovery, state };
}
