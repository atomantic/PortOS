/** Current branch/checkout inventory and bounded recent-retirement display history. */
import { isDeepStrictEqual } from 'node:util';
import { sameRetirementCheckout, reconcileInventoryRows } from './branchReconcileInventoryPrune.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { cosEvents } from './cos/cosEvents.js';
import { getAppById } from './apps.js';
import { ensureExecutionRecord, loadSchedule, readScheduleSnapshot, resolveExecutionRecord, updateSchedule } from './taskScheduleStore.js';

/** A fresh scan replaces inventory; omitted historical rows grant no authority. */
export async function recordBranchReconcileOutcome(appId, { status, reason, remaining, nextAction, remoteInventory }) {
  return updateSchedule(async schedule => {
    if (!await getAppById(appId)) return { result: null, changed: false };
    const record = ensureExecutionRecord(schedule, 'branch-reconcile', appId);
    const now = new Date().toISOString();
    record.branchReconcileOutcome = { ...record.branchReconcileOutcome, status, reason, nextAction, updatedAt: now,
      ...(remoteInventory !== undefined && { remoteInventory }),
      remaining: remaining === undefined ? record.branchReconcileOutcome?.remaining ?? null : remaining,
      observedAt: remaining === undefined ? record.branchReconcileOutcome?.observedAt ?? null : now };
    return { result: record.branchReconcileOutcome, changed: true };
  });
}

/** Add one freshly observed cleanup target without replacing other inventory. */
export async function recordBranchReconcileCheckout(appId, release) {
  return updateSchedule(async schedule => {
    if (!await getAppById(appId)) return { result: null, changed: false };
    const record = ensureExecutionRecord(schedule, 'branch-reconcile', appId);
    const previous = record.branchReconcileOutcome || {};
    record.branchReconcileOutcome = { ...previous, status: 'incomplete', reason: 'retirement-pending',
      updatedAt: new Date().toISOString(), remaining: [...(previous.remaining || []).filter(row =>
        release.path ? row.path !== release.path : row.path || row.branch !== release.branch),
      { reason: 'retirement-pending', ...release }] };
    return { result: record.branchReconcileOutcome, changed: true };
  });
}

/** Drop only this registration’s active reconciliation tracking, not its Git work. */
export async function removeAppBranchReconcileTracking(appId) {
  return updateSchedule(async schedule => {
    const perApp = schedule.executions['task:branch-reconcile']?.perApp;
    const changed = Boolean(perApp && Object.hasOwn(perApp, appId));
    if (changed) delete perApp[appId];
    return { result: changed, changed };
  });
}

export async function getBranchReconcileOutcome(appId) {
  return readOutcome(await loadSchedule(), appId);
}

function readOutcome(schedule, appId) {
  return resolveExecutionRecord(schedule, 'branch-reconcile', appId)?.branchReconcileOutcome ?? null;
}

function hasInventory(outcome) {
  return Array.isArray(outcome?.remaining) && outcome.remaining.length > 0;
}

async function observeInventory(app, outcome) {
  if (!app.repoPath || !hasInventory(outcome)) return null;
  const observed = outcome.remaining;
  const remaining = await reconcileInventoryRows(app.repoPath, observed);
  return isDeepStrictEqual(remaining, observed) ? null : { observed, remaining };
}

function persistInventories(updates) {
  return updateSchedule(schedule => {
    const current = new Map();
    let changed = false;
    for (const [appId, { observed, remaining }] of updates) {
      const record = resolveExecutionRecord(schedule, 'branch-reconcile', appId);
      const outcome = record?.branchReconcileOutcome ?? null;
      // A scan may replace the rows while Git is being observed. Keep its result.
      if (isDeepStrictEqual(outcome?.remaining, observed)) {
        record.branchReconcileOutcome = { ...outcome, remaining, updatedAt: new Date().toISOString() };
        changed = true;
      }
      current.set(appId, record?.branchReconcileOutcome ?? null);
    }
    return { result: current, changed };
  });
}

export async function getBranchReconcileInventory(appId) {
  const app = await getAppById(appId);
  if (!app) return null;
  const outcome = readOutcome(await readScheduleSnapshot(), appId);
  const change = await observeInventory(app, outcome);
  return change ? (await persistInventories([[appId, change]])).get(appId) : outcome;
}

/** Rows whose checkout or branch no longer exists: unresolved history, not current work. */
const isHistoricalRow = row => Boolean(row.checkoutMissing || row.branchMissing);

/**
 * Read-only: observes Git for the recorded inventories and annotates missing
 * checkouts in memory. Persisting is left to an explicit refresh or a scheduled
 * reconcile, so a GET never writes task-schedule.json.
 */
async function observeOutcomes(outcomes) {
  const targets = Object.entries(outcomes ?? {}).filter(([, outcome]) => hasInventory(outcome));
  if (!targets.length) return { ...outcomes };
  const snapshot = await readScheduleSnapshot();
  const observations = await mapWithConcurrency(targets, 8, async ([appId]) => {
    const app = await getAppById(appId);
    const outcome = app ? readOutcome(snapshot, appId) : null;
    return { appId, outcome, change: app ? await observeInventory(app, outcome) : null };
  });
  const current = new Map(Object.entries(outcomes));
  for (const { appId, outcome, change } of observations) {
    current.set(appId, outcome && change ? { ...outcome, remaining: change.remaining } : outcome);
  }
  return Object.fromEntries([...current].filter(([, outcome]) => outcome));
}

export async function annotateMissingCheckouts(status) {
  const outcomes = status?.tasks?.['branch-reconcile']?.reconcileOutcomes;
  if (outcomes) status.tasks['branch-reconcile'].reconcileOutcomes = await observeOutcomes(outcomes);
  return status;
}

/** Counts and status without the per-row checkout and remote inventory arrays. */
function summarizeOutcome({ remaining, remoteInventory, retired, ...rest }) {
  const rows = Array.isArray(remaining) ? remaining : null;
  return {
    ...rest,
    remainingCount: rows ? rows.filter(row => !isHistoricalRow(row) && row.reason !== 'remote-branch-held').length : null,
    historicalCount: rows ? rows.filter(isHistoricalRow).length : 0,
    remoteCount: (remoteInventory?.reported?.length ?? 0) + (rows ? rows.filter(row => row.reason === 'remote-branch-held').length : 0),
    retiredCount: Array.isArray(retired) ? retired.length : 0,
  };
}

export function compactBranchReconcileOutcomes(status) {
  const task = status?.tasks?.['branch-reconcile'];
  if (task?.reconcileOutcomes) {
    task.reconcileOutcomes = Object.fromEntries(Object.entries(task.reconcileOutcomes)
      .map(([appId, outcome]) => [appId, summarizeOutcome(outcome)]));
  }
  return status;
}

/** Full per-app inventories on demand, optionally for one app, annotated in memory. */
export async function getBranchReconcileOutcomes({ appId } = {}) {
  const schedule = await readScheduleSnapshot();
  const perApp = schedule.executions?.['task:branch-reconcile']?.perApp ?? {};
  const stored = Object.fromEntries(Object.entries(perApp)
    .filter(([id, record]) => record?.branchReconcileOutcome && (appId === undefined || id === appId))
    .map(([id, record]) => [id, record.branchReconcileOutcome]));
  return observeOutcomes(stored);
}

const RETIRED_CHECKOUTS_KEPT = 20;

/** Display history is bounded and never authorizes or gates cleanup. */
export async function recordHeldCheckoutRetirement(appId, receipt) {
  const outcome = await updateSchedule(async schedule => {
    if (!await getAppById(appId)) return { result: null, changed: false };
    const record = ensureExecutionRecord(schedule, 'branch-reconcile', appId);
    const previous = record.branchReconcileOutcome || {};
    const retiredAt = new Date().toISOString();
    const { branch, ...details } = receipt;
    const row = { ...details, ...(branch && { branch }), archiveDir: receipt.archiveDir ?? null, retiredAt };
    record.branchReconcileOutcome = { ...previous, updatedAt: retiredAt,
      remaining: (previous.remaining || []).filter(entry => receipt.branchDeleted !== true && Boolean(receipt.branch)
        || !sameRetirementCheckout(entry, receipt)),
      retired: [row, ...(previous.retired || [])].slice(0, RETIRED_CHECKOUTS_KEPT) };
    return { result: record.branchReconcileOutcome, changed: true };
  });
  if (outcome && receipt.branchDeleted === true) cosEvents.emit('checkout:retired', { appId, ...receipt });
  return outcome;
}

export async function recordWorkspaceCheckoutRetirement(repoPath, receipt) {
  if (!repoPath || (!receipt?.path && !receipt?.branch)) return null;
  const schedule = await loadSchedule();
  const perApp = schedule?.executions?.['task:branch-reconcile']?.perApp;
  let updated = null;
  for (const [appId, record] of Object.entries(perApp || {})) {
    if (!record?.branchReconcileOutcome?.remaining?.some(row => sameRetirementCheckout(row, receipt))) continue;
    const app = await getAppById(appId).catch(() => null);
    if (app?.repoPath !== repoPath) continue;
    updated = await recordHeldCheckoutRetirement(appId, receipt);
  }
  return updated;
}
