/**
 * Drain the reviewer's approved pull requests that are still waiting to merge.
 *
 * An APPROVE whose CI has not settled is parked in the app's
 * `issueWatcherState.approvedPullRequests` ledger (the stored key predates this
 * module), and nothing else re-reads it. The CoS pending-merge timer calls this
 * under the same autonomy gate as the merge queue. Every merge condition lives
 * in `processPendingApprovals`; this only picks the apps that have work.
 */

import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { getActiveApps } from '../apps.js';
import { getNotifications } from '../notifications.js';
import { resolveContext } from './forgeClient.js';
import { processPendingApprovals } from './pullRequestApprovals.js';
import { approvalEntries, readState } from './state.js';

export const MAX_CONCURRENT_SWEEP_APPS = 3;

let inFlight = null;

export function sweepPendingApprovals() {
  inFlight ??= drainApps().finally(() => { inFlight = null; });
  return inFlight;
}

async function drainApps() {
  // A warning outlives its ledger entry, and is withdrawn once its PR closes.
  const [notifications, activeApps] = await Promise.all([getNotifications(), getActiveApps()]);
  const warned = new Set(notifications
    .filter((notification) => Number.isInteger(notification.metadata?.issueWatcherPrNumber))
    .map((notification) => notification.metadata.appId));
  const eligibleApps = activeApps.filter((app) => (
    approvalEntries(readState(app)).length > 0 || warned.has(app.id)
  ));
  await mapWithConcurrency(eligibleApps, MAX_CONCURRENT_SWEEP_APPS, async (app) => {
    try {
      // An unreadable forge spends no poll budget: the next tick retries.
      const ctx = await resolveContext(app);
      if (!ctx) return;
      await processPendingApprovals(app, ctx);
    } catch (err) {
      console.error(`❌ pr-reviewer: pending approval sweep failed for ${app.name}: ${err.message}`);
    }
  });
}
