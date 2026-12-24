/**
 * Drain the reviewer's approved pull requests that are still waiting to merge.
 *
 * An APPROVE whose CI has not settled is parked in the app's
 * `issueWatcherState.approvedPullRequests` ledger (the stored key predates this
 * module), and nothing else re-reads it. The CoS pending-merge timer calls this
 * under the same autonomy gate as the merge queue. Every merge condition lives
 * in `processPendingApprovals`; this only picks the apps that have work.
 */

import { getActiveApps } from '../apps.js';
import { getNotifications } from '../notifications.js';
import { resolveContext } from './forgeClient.js';
import { processPendingApprovals } from './pullRequestApprovals.js';
import { approvalEntries, readState } from './state.js';

let inFlight = null;

export function sweepPendingApprovals() {
  inFlight ??= drainApps().finally(() => { inFlight = null; });
  return inFlight;
}

async function drainApps() {
  // A warning outlives its ledger entry, and is withdrawn once its PR closes.
  const warned = new Set((await getNotifications())
    .filter((notification) => Number.isInteger(notification.metadata?.issueWatcherPrNumber))
    .map((notification) => notification.metadata.appId));
  for (const app of await getActiveApps()) {
    if (!approvalEntries(readState(app)).length && !warned.has(app.id)) continue;
    // An unreadable forge spends no poll budget: the next tick retries.
    const ctx = await resolveContext(app);
    if (!ctx) continue;
    await processPendingApprovals(app, ctx).catch((err) => {
      console.error(`❌ pr-reviewer: pending approval sweep failed for ${app.name}: ${err.message}`);
    });
  }
}
