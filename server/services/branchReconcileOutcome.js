/** Current branch/checkout inventory and bounded recent-retirement display history. */
import { sameRetirementCheckout, reconcileInventoryRows } from './branchReconcileInventoryPrune.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { cosEvents } from './cos/cosEvents.js';
import { getAppById } from './apps.js';
import { ensureExecutionRecord, loadSchedule, resolveExecutionRecord, updateSchedule } from './taskScheduleStore.js';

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
  const schedule = await loadSchedule();
  return resolveExecutionRecord(schedule, 'branch-reconcile', appId)?.branchReconcileOutcome ?? null;
}

/** Re-read inside the schedule writer so a stale API read cannot overwrite a scan. */
export async function getBranchReconcileInventory(appId) {
  const app = await getAppById(appId);
  if (!app) return null;
  if (!app.repoPath) return getBranchReconcileOutcome(appId);
  return updateSchedule(async schedule => {
    const record = resolveExecutionRecord(schedule, 'branch-reconcile', appId);
    const outcome = record?.branchReconcileOutcome;
    if (!Array.isArray(outcome?.remaining)) return { result: outcome ?? null, changed: false };
    const remaining = await reconcileInventoryRows(app.repoPath, outcome.remaining);
    const changed = JSON.stringify(remaining) !== JSON.stringify(outcome.remaining);
    if (changed) record.branchReconcileOutcome = { ...outcome, remaining, updatedAt: new Date().toISOString() };
    return { result: record.branchReconcileOutcome, changed };
  });
}

export async function annotateMissingCheckouts(status) {
  const outcomes = status?.tasks?.['branch-reconcile']?.reconcileOutcomes;
  if (!outcomes) return status;
  const current = await mapWithConcurrency(Object.keys(outcomes), 8, async appId =>
    [appId, await getBranchReconcileInventory(appId)]);
  status.tasks['branch-reconcile'].reconcileOutcomes = Object.fromEntries(current.filter(([, outcome]) => outcome));
  return status;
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
