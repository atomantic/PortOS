/**
 * Claim-branch ownership outside the run that holds it (#10089).
 *
 * A claim run cuts its own `claim/…` checkout, so its registered workspace stays
 * the source repository and nothing on disk names the owner. Two calls close
 * that gap:
 *   - `updateClaimOwnership` — the claim run binds the concrete branch it is
 *     about to check out (an epic's child, a split slice, a picked issue), or
 *     releases one it hands off before it ends. The run's completion releases
 *     everything; nothing here infers inactivity.
 *   - `checkReconcileOwnership` — a branch-reconcile worker re-reads the live
 *     owners immediately before it edits, rebases, pushes, merges, moves or
 *     removes a checkout, because ownership can be acquired after the scan that
 *     dispatched it. Anything unreadable or changed refuses. When the caller
 *     names its agent, a successful check also RESERVES the branch on that run's
 *     record under the binding lock, so a claim run cannot bind or adopt it
 *     while the worker mutates it; the run's completion releases it.
 */
import { resolve } from 'node:path';
import { bindClaimBranch, ownsClaimBranch, releaseClaimBranch, reserveReconcileBranch, reconcileAssignedTarget, reconcileMergeTarget, claimCheckoutOwnerReason } from '../../lib/claimContinuation.js';
import { withGitMutationLifetime } from '../../lib/gitMutationLifetime.js';

import { withClaimOwnershipLock, readClaimOwnershipAgents } from './cosClaimOwnershipState.js';

const normalize = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && normalize(a) === normalize(b);
const branchOf = (wt) => String(wt?.branch || '').replace(/^refs\/heads\//, '');

export { withClaimOwnershipLock, readClaimOwnershipAgents } from './cosClaimOwnershipState.js';

// Match merge admission's pre-start budget, across BOTH queues. A deadline is
// cancellation only until the state callback starts; afterwards it diagnoses
// pending work while both locks stay owned through real settlement.
export const CLAIM_OWNERSHIP_QUEUE_TIMEOUT_MS = 15_000;
const retryAfterMs = 5000;

export async function ownershipTransaction(operation, done, work) {
  const { withStateLock, loadState, saveState } = await import('./cosState.js');
  const queuedAt = performance.now();
  let started = false;
  let cancelled = false;
  let phase = 'ownershipQueue';
  let phaseStartedAt = queuedAt;
  const timings = { ownershipQueue: 0, stateQueue: 0, ownerRead: 0, ownershipCheck: 0, persistence: 0 };
  const elapsed = since => Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(performance.now() - since)));
  const finishPhase = () => { timings[phase] = elapsed(phaseStartedAt); };
  const enter = name => { finishPhase(); phase = name; phaseStartedAt = performance.now(); };
  const report = status => {
    // A queue-timeout or pending report means the lock was held past its budget, which only happens
    // during the event-loop stalls #12852 reopens on — an anomaly, so it stays on stderr; settled is routine.
    const log = status === 'failed' ? console.error : status === 'settled' ? console.log : console.warn;
    log(`🔒 Claim ownership operation=${operation} status=${status} phase=${phase} phaseMs=${elapsed(phaseStartedAt)} totalMs=${elapsed(queuedAt)} ownershipQueueMs=${timings.ownershipQueue} stateQueueMs=${timings.stateQueue} ownerReadMs=${timings.ownerRead} ownershipCheckMs=${timings.ownershipCheck} persistenceMs=${timings.persistence}`);
  };
  const refuse = reason => ({ [done]: false, reason });
  return new Promise((resolve, reject) => {
    const expire = () => {
      cancelled = true;
      finishPhase();
      report('queue-timeout');
      resolve({ ...refuse(phase === 'ownershipQueue' ? 'ownership-queue-timeout' : 'state-queue-timeout'), retryAfterMs });
    };
    const fenced = () => {
      if (cancelled) return true;
      // A busy event loop can resume the queue before its overdue timer fires.
      if (performance.now() - queuedAt >= CLAIM_OWNERSHIP_QUEUE_TIMEOUT_MS) { expire(); return true; }
      return false;
    };
    const timer = setTimeout(() => {
      if (!started) expire();
      else report('pending');
    }, CLAIM_OWNERSHIP_QUEUE_TIMEOUT_MS);
    const queued = withClaimOwnershipLock(() => {
      if (fenced()) return;
      enter('stateQueue');
      return withStateLock(async () => {
        if (fenced()) return;
        started = true;
        enter('ownerRead');
        const agents = await readClaimOwnershipAgents();
        if (!agents) return refuse('ownership-unreadable');
        const state = await loadState();
        if (JSON.stringify(Object.values(state.agents ?? {})) !== JSON.stringify(agents)) return refuse('ownership-stale');
        // Do not alter loadState's shared pre-image before persistence starts.
        const next = { ...state, agents: { ...state.agents } };
        enter('ownershipCheck');
        return work(next, async () => {
          enter('persistence');
          await saveState(next);
        });
      }, `claimOwnership.${operation}`);
    });
    queued.then(result => {
      if (!cancelled) { finishPhase(); report('settled'); resolve(result); }
    }, error => {
      if (!cancelled) { finishPhase(); report('failed'); reject(error); }
    }).finally(() => clearTimeout(timer));
  });
}

const agentRepoPath = agent => agent?.sourceWorkspace || agent?.metadata?.sourceWorkspace || agent?.workspacePath || agent?.metadata?.workspacePath;

/**
 * @param {{ agentId: string, action: 'bind'|'release', branch: string, handoff?: true }} input
 * @returns {Promise<{ bound: true, branch: string }|{ released: true, branch: string }|{ bound?: false, released?: false, reason: string }>}
 */
export async function updateClaimOwnership({ agentId, action, branch, handoff }) {
  const done = action === 'bind' ? 'bound' : 'released';
  const { cosEvents } = await import('./cosEvents.js');
  return ownershipTransaction(action === 'bind' ? 'bind' : 'release', done, async (state, save) => {
    const agent = state.agents?.[agentId];
    if (!agent || agent.id !== agentId) return { [done]: false, reason: 'owner-unknown' };
    const repoPath = agentRepoPath(agent);
    if (!repoPath) return { [done]: false, reason: 'ownership-unreadable' };
    const meta = agent.metadata || {};
    return withGitMutationLifetime(async () => {
      const patch = action === 'bind'
        ? bindClaimBranch(agent, branch, Object.values(state.agents))
        : releaseClaimBranch(agent, branch, { handoff: handoff === true });
      if (patch.refused) return { [done]: false, reason: patch.refused };
      const reserved = Array.isArray(meta.reconcileReservations)
        && meta.reconcileReservations.some(target => target?.branch === branch);
      if (action === 'release' && handoff !== true && ownsClaimBranch(agent, branch)
        && !reserved) {
        // Completion can only retire a checkout if the run still owns its branch.
        const { listWorktrees } = await import('../worktreeManager.js');
        const trees = await listWorktrees(repoPath).catch(() => null);
        if (trees?.some(tree => branchOf(tree) === branch)) return { released: false, reason: 'checkout-present' };
      }
      const updated = { ...agent, metadata: { ...agent.metadata, ...patch } };
      state.agents[agentId] = updated;
      await save();
      cosEvents.emit('agent:updated', state.agents[agentId]);
      return { [done]: true, branch };
    });
  });
}

/**
 * Completion hold as the reconcile classifier sees it. The classifier hands an
 * unshipped review-then-merge branch (no PR ever recorded) to a coordinator to
 * open its PR, so the recheck must not refuse that same branch on the hold the
 * classifier released. The Recheck carries no PR URL, so only an exact forge
 * read showing no open (or closed-unmerged) PR releases it: once the coordinator
 * opens one, the before-merge recheck sees it and the review hold gates the
 * merge again.
 * @returns {Promise<string|null>}
 */
async function readReconcileCompletionHold(input, deps = {}) {
  const policy = await import('../branchCompletionPolicy.js');
  const reason = await (deps.readStrictCompletionHold ?? policy.readBranchCompletionHold)(input);
  if (reason !== 'pr-completion-review-required' || input.prUrl) return reason;
  const detail = await (deps.readCompletionHoldDetail ?? policy.readBranchCompletionHoldDetail)(input);
  if (detail?.reason !== reason || detail.unshipped !== true) return reason;
  const readUnshipped = deps.readBranchUnshipped ?? (await import('../branchReconcile/forgeShipment.js')).readBranchUnshipped;
  const unshipped = await readUnshipped(input.repoPath, input.branch, { forgeAccount: input.forgeAccount ?? null }).catch(() => null);
  return unshipped === true ? null : reason;
}

// The first admission of a run records the branch on it. From then on the
// activity in the checkout is that run's own work.
const hasReserved = (agents, agentId, branch) => {
  const own = agentId && agents.find(agent => agent?.id === agentId);
  return Boolean(own) && (ownsClaimBranch(own, branch)
    || Boolean(own.metadata?.reconcileReservations?.some?.(target => target?.branch === branch)));
};

/**
 * Whether a branch-reconcile worker may mutate `branch` right now. Admits only
 * when the checkout it was dispatched at still holds the branch, no live
 * owner (agent, lock, or registered/possible claim run) holds it, and nobody
 * works in it (the scan's own activity rule, #26389). A run that already
 * reserved the branch is not refused for activity: that is its own.
 *
 * With `agentId` the admission is also an acquire: under the same lock `bind`
 * takes, the branch is recorded on that coordinator's run record, so every other
 * caller (claim `bind`, continuation, adoption, a later reconcile scan) sees a
 * live owner until the run ends or releases it. Without `agentId` the answer is
 * read-only. A named run that is not a live registered agent is refused: the
 * reservation could not be recorded.
 *
 * @param {{ appId: string, branch: string, prUrl?: string, worktreePath?: string, agentId?: string }} input
 * @param {object} [deps] - injected for tests
 * @returns {Promise<{ admitted: true }|{ admitted: false, reason: string, retryAt?: string }>}
 */
export async function checkReconcileOwnership(input, deps = {}) {
  const { appId, branch, prUrl, worktreePath, agentId } = input;
  const getAppById = deps.getAppById ?? (await import('../apps.js')).getAppById;
  const listWorktrees = deps.listWorktrees ?? (await import('../worktreeManager.js')).listWorktrees;
  const getAgents = deps.getAgents ?? readClaimOwnershipAgents;
  const readCompletionHold = deps.readCompletionHold ?? (holdInput => readReconcileCompletionHold(holdInput, deps));
  const getActiveAgentIds = deps.getActiveAgentIds ?? (await import('../agent/agentState.js')).getActiveAgentIds;
  const { buildActiveOwnerIds, resolveLiveOwnerReason } = await import('../branchRetirementDecision.js');
  const { isWorktreeLockHeld, readBranchHandoverHold } = await import('../branchReconcile/checkoutActivity.js');
  const readActivityHold = deps.readActivityHold ?? readBranchHandoverHold;

  const app = await getAppById(appId).catch(() => null);
  const repoPath = app?.repoPath;
  if (!repoPath) return { admitted: false, reason: 'app-unknown' };
  // The git read stays outside the lock; only the agent registry — the half a
  // concurrent bind changes — is re-read where the reservation is decided.
  const worktrees = await listWorktrees(repoPath).catch(() => null);
  const holder = Array.isArray(worktrees) ? worktrees.find(wt => branchOf(wt) === branch) || null : null;
  // Read before the lock too: a process listing can take seconds.
  const registered = await getAgents().catch(() => null);
  // Only an assigned coordinator can use the operator's handoff. The
  // transaction below verifies this snapshot against the task before saving.
  const assignment = agentId && deps.reserve !== false && Array.isArray(registered)
    ? registered.find(agent => agent.id === agentId)?.metadata?.reconcileAssignment : null;
  const manualReconcile = assignment?.manualReconcile === true && assignment.appId === appId
    && assignment.targets?.some(target => target.branch === branch);
  const activity = Array.isArray(worktrees) && Array.isArray(registered) && !hasReserved(registered, agentId, branch)
    ? await readActivityHold({ repoPath, branch, checkoutPath: holder?.path || null, agents: registered, ...(manualReconcile && { manualReconcile }) }) : null;

  const admit = async () => {
    const agents = await getAgents().catch(() => null);
    if (!Array.isArray(worktrees) || !Array.isArray(agents)) return { admitted: false, reason: 'ownership-unreadable' };
    const completionHold = await readCompletionHold({ repoPath, branch, prUrl, forgeAccount: app.forgeAccount ?? null })
      .catch(() => 'pr-completion-policy-unavailable');
    if (completionHold) return { admitted: false, reason: completionHold };
    if (worktreePath && !samePath(holder?.path, worktreePath)) return { admitted: false, reason: 'holder-changed' };
    const others = agentId ? agents.filter((a) => a?.id !== agentId) : agents;
    const reason = resolveLiveOwnerReason({
      branch, path: holder?.path || null, locked: isWorktreeLockHeld(holder ?? {}),
      activeAgentIds: buildActiveOwnerIds(new Set(getActiveAgentIds().filter((id) => id !== agentId)), others),
    }) || claimCheckoutOwnerReason({ branchName: branch, holderPath: holder?.path || null, sourceWorkspace: repoPath, agents: others });
    if (reason) return { admitted: false, reason };
    return activity ? { admitted: false, reason: activity.reason, retryAt: activity.retryAt } : { admitted: true };
  };
  if (!agentId || deps.reserve === false) return withGitMutationLifetime(admit)
    .catch(() => ({ admitted: false, reason: 'ownership-unreadable' }));

  const { cosEvents } = await import('./cosEvents.js');
  // Decided inside the lock a bind takes, so no bind can land between
  // "admitted" and "reserved".
  return ownershipTransaction('reserve', 'admitted', async (state, save) => withGitMutationLifetime(async () => {
    const admission = await admit();
    if (!admission.admitted) return admission;
    const agent = state.agents?.[agentId];
    if (!agent || agent.id !== agentId) return { admitted: false, reason: 'owner-unknown' };
    let reservation = null;
    if (manualReconcile || agent.metadata?.reconcileAssignment) {
      const { getTaskById } = await import('./cosTaskStore.js');
      const task = await getTaskById(agent.taskId).catch(() => null);
      const proof = reconcileAssignedTarget(agent, task, { branch, workspacePath: holder?.path || null }, { bindCheckout: true });
      const { getOriginInfo } = await import('../../lib/gitRemote.js');
      const origin = await getOriginInfo(repoPath).catch(() => null);
      if (!proof || (manualReconcile && proof.assignment.manualReconcile !== true) || proof.assignment.appId !== appId || !samePath(proof.assignment.repoPath, repoPath)
        || origin?.host !== proof.assignment.origin.host || origin?.fullName !== proof.assignment.origin.fullName) {
        return { admitted: false, reason: 'reconcile-target-unverified' };
      }
      const reconcileReservations = [...(agent.metadata.reconcileReservations || []).filter(target => target.branch !== branch),
        { branch, workspacePath: proof.target.workspacePath }];
      const reservedAgent = { ...agent, metadata: { ...agent.metadata, reconcileReservations } };
      reservation = { reconcileReservations,
        reconcileMergeReservation: reconcileMergeTarget(reservedAgent, task, proof.target)?.target || null };
    }
    const patch = { ...reserveReconcileBranch(agent, branch), ...reservation };
    if (!Object.keys(patch).length) return admission;
    if (patch.refused) return { admitted: false, reason: patch.refused };
    state.agents[agentId] = { ...agent, metadata: { ...agent.metadata, ...patch } };
    await save();
    cosEvents.emit('agent:updated', state.agents[agentId]);
    return admission;
  }).catch(() => ({ admitted: false, reason: 'ownership-unreadable' })));
}

/** Read-only snapshot publication gate. Registered review work remains owned
 * even between checkouts; neither an absent process nor a missing tree releases
 * it. The safety reader must not default corrupt runtime state to an empty list.
 */
export async function checkSnapshotPublicationOwnership({ appId, branch, prUrl }, deps = {}) {
  const readAgents = deps.readAgentsStateForSafetyCheck
    || (await import('./cosState.js')).readAgentsStateForSafetyCheck;
  const snapshot = await readAgents().catch(() => null);
  if (snapshot?.trusted !== true || !snapshot.agents || typeof snapshot.agents !== 'object' || Array.isArray(snapshot.agents)) {
    return { admitted: false, reason: 'ownership-unreadable' };
  }
  const entries = Object.entries(snapshot.agents);
  if (entries.some(([id, agent]) => !agent || agent.id !== id || !['running', 'paused', 'completed'].includes(agent.status))) {
    return { admitted: false, reason: 'ownership-unreadable' };
  }
  const agents = entries.map(([, agent]) => agent);
  if (prUrl && agents.some(agent => agent.status !== 'completed'
    && agent.metadata?.reviewLoopMergeTarget?.url === prUrl
    && agent.metadata.reviewLoopMergeTarget.branch === branch)) {
    return { admitted: false, reason: 'review-owner-active' };
  }
  // Publication keeps the strict hold: the reconcile-only unshipped release
  // exists for a coordinator that opens the PR through the review workflow.
  // Publication edits no branch, so recent activity in its checkout is no refusal.
  const readCompletionHold = deps.readCompletionHold ?? (await import('../branchCompletionPolicy.js')).readBranchCompletionHold;
  return checkReconcileOwnership({ appId, branch, prUrl }, { ...deps, readCompletionHold, readActivityHold: async () => null, getAgents: async () => agents });
}
