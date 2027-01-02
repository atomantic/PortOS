/**
 * The ownership inputs a branch-reconcile pass hands `reconcile`: the merge
 * queue's branches, the live owner ids and the trusted claim registry (#21499).
 */
import { githubCiCheckpoint } from '../lib/agent/agentOutcome.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { TASK_BLOCKED_WAIT_CATEGORY } from '../lib/taskBlockCategories.js';
import { getActiveAgentIds } from './agent/agentState.js';
import { readClaimOwnershipAgents } from './cos/cosClaimOwnership.js';
import { buildActiveOwnerIds } from './branchRetirementDecision.js';

/**
 * The branches of this app's claims that wait for GitHub CI (githubCiWait.js).
 * No live run owns them, but their task resumes and lands them. A wait that
 * ended in a hold for the user does not count.
 */
async function readGithubWaitBranches(app) {
  const { getAllTasks } = await import('./cos/cosTaskViews.js');
  const { user, cos } = await getAllTasks();
  return [...user.tasks, ...cos.tasks].filter(({ status, metadata }) => metadata?.githubCiWait
    && [app.id, app.name].includes(metadata.app || PORTOS_APP_ID)
    && (status === 'blocked' ? metadata.blockedCategory === TASK_BLOCKED_WAIT_CATEGORY : status !== 'completed'))
    .flatMap(({ metadata }) => githubCiCheckpoint(metadata.taskOutcome?.recovery)?.targets.map(target => target.branch) ?? []);
}

/**
 * The branches queued for the merge queue (#12258) and those that wait for
 * GitHub CI, which reconcile counts as owned. Undefined when there are none (no
 * hint), null when the app record or the task list is unreadable (reconcile
 * then holds every branch).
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
  const waiting = await readGithubWaitBranches(app).catch(() => null);
  if (!waiting) return null;
  const mergeQueue = await import('./mergeQueue.js');
  const { readPendingMergePrs } = mergeQueue;
  if (!readPendingMergePrs(app)?.length) return waiting.length ? new Set(waiting) : undefined;
  const nudged = nudge
    ? await mergeQueue.nudgeLocalPendingMergePrs(app.id).catch(() => ({ ok: false, reason: 'pending-merge-nudge-unavailable' }))
    : { ok: true };
  const current = rereadApp ? await (await import('./apps.js')).getAppById(app.id).catch(() => null) : app;
  if (!nudged?.ok) {
    const { emitLog } = await import('./cos/cosEvents.js');
    emitLog('warn', `branch-reconcile pending merge held for ${app.name}: ${nudged?.reason || 'unavailable'}`, { appId: app.id });
  }
  return current ? new Set([...readPendingMergePrs(current).map(entry => entry?.prBranch).filter(Boolean), ...waiting]) : null;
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
