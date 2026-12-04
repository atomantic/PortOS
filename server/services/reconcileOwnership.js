/**
 * The ownership inputs a branch-reconcile pass hands `reconcile`: the merge
 * queue's branches, the live owner ids and the trusted claim registry (#21499).
 */
import { getActiveAgentIds } from './agent/agentState.js';
import { readClaimOwnershipAgents } from './cos/cosClaimOwnership.js';
import { buildActiveOwnerIds } from './branchRetirementDecision.js';

/**
 * The branches queued for the pr-watcher merge coordinator (#12258), which
 * reconcile counts as owned. Undefined when nothing is queued (no hint), null
 * when the app record is unreadable (reconcile then holds every branch).
 * `nudge` first wakes the exact local successor of each saved receipt:
 * conflict recovery may have persisted a new owner. `rereadApp` (implied by
 * `nudge`) reads the queue from a fresh app record rather than the one passed.
 *
 * @param {object|null} app - the app record; null is an unreadable one
 * @param {{ nudge?: boolean, rereadApp?: boolean }} [opts]
 * @returns {Promise<Set<string>|null|undefined>}
 */
export async function readPendingMergeBranches(app, { nudge = false, rereadApp = nudge } = {}) {
  if (!app) return null;
  const prWatcher = await import('./prWatcher.js');
  const { readPendingMergePrs } = prWatcher;
  if (!readPendingMergePrs(app)?.length) return undefined;
  const nudged = nudge
    ? await prWatcher.nudgeLocalPendingMergePrs(app.id).catch(() => ({ ok: false, reason: 'pending-merge-nudge-unavailable' }))
    : { ok: true };
  const current = rereadApp ? await (await import('./apps.js')).getAppById(app.id).catch(() => null) : app;
  if (!nudged?.ok) {
    const { emitLog } = await import('./cos/cosEvents.js');
    emitLog('warn', `branch-reconcile pending merge held for ${app.name}: ${nudged?.reason || 'unavailable'}`, { appId: app.id });
  }
  return current ? new Set(readPendingMergePrs(current).map(entry => entry?.prBranch).filter(Boolean)) : null;
}

/**
 * Everything a reconcile pass needs to know about who owns what. The pending
 * merge queue is read first, so a nudged successor registers before the owners
 * are read. An unreadable claim registry yields null `activeAgentIds` and
 * `claimOwners` with the read's `ownersError`; each caller decides how to stop.
 *
 * @param {object} app
 * @param {{ nudge?: boolean, rereadApp?: boolean, readLiveIds?: () => Set<string> }} [opts] - as `readPendingMergeBranches`; `readLiveIds` defaults to the runtime's active agent ids
 * @returns {Promise<{ pendingMergeBranches: Set<string>|null|undefined, activeAgentIds: Set<string>|null, claimOwners: { agents: object[], readAgents: () => Promise<object[]> }|null, ownersError?: Error|null }>}
 */
export async function readReconcileOwnership(app, { nudge = false, rereadApp = nudge, readLiveIds = () => new Set(getActiveAgentIds()) } = {}) {
  const pendingMergeBranches = await readPendingMergeBranches(app, { nudge, rereadApp });
  let ownersError = null;
  const agents = await readClaimOwnershipAgents().catch(error => {
    ownersError = error;
    return null;
  });
  if (!Array.isArray(agents)) return { pendingMergeBranches, activeAgentIds: null, claimOwners: null, ownersError };
  return {
    pendingMergeBranches,
    activeAgentIds: buildActiveOwnerIds(readLiveIds(), agents),
    claimOwners: { agents, readAgents: readClaimOwnershipAgents },
  };
}
