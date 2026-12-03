import { observeCleanupTarget, verifyCleanupCompletion, recordCleanupCompletion } from './cleanupOnlyCompletion.js';
import { getAppById } from './apps.js';
import { getTaskById } from './cos/cosTaskStore.js';
import { getActiveAgentIds } from './agent/agentState.js';
import { readClaimOwnershipAgents } from './cos/cosClaimOwnership.js';
import { reconcile, buildActiveOwnerIds, describeIdleReconcilePark } from './branchReconcile.js';
import { emitLog } from './cos/cosEvents.js';
import { isFalsyMeta } from '../lib/metadataFlags.js';
import { sameCheckoutPath } from '../lib/pathContainment.js';

/** Finish deterministic cleanup without requiring another provider dispatch. */
export async function settleBranchReconcileRun(agent) {
  const type = agent?.metadata?.taskAnalysisType || agent?.metadata?.analysisType || agent?.metadata?.selfImprovementType;
  if (type !== 'branch-reconcile') return null;
  const task = await getTaskById(agent.taskId);
  // The task holds the resolved per-app toggles. Missing records cannot grant cleanup.
  if (!task?.metadata || isFalsyMeta(task.metadata.cleanupMerged)) return null;
  const app = agent.metadata.taskApp ? await getAppById(agent.metadata.taskApp) : null;
  if (!app?.repoPath) {
    // A missing target is an explained refusal, not a defect: record it and stop.
    const { recordBranchReconcileOutcome } = await import('./branchReconcileOutcome.js');
    await recordBranchReconcileOutcome(agent.metadata.taskApp || null, {
      status: 'incomplete', reason: 'no-managed-app-target',
      nextAction: 'Run branch reconciliation against a managed app.',
    });
    emitLog('warn', 'Branch reconciliation skipped: no managed app target', { taskId: agent.taskId });
    return null;
  }
  const agents = await readClaimOwnershipAgents();
  if (!Array.isArray(agents)) throw new Error('Branch reconciliation ownership state unavailable');
  // Branches queued for the pr-watcher merge coordinator count as owned (#12258).
  const { readPendingMergePrs } = await import('./prWatcher.js');
  const pendingMergeBranches = new Set(readPendingMergePrs(app).map((entry) => entry?.prBranch).filter(Boolean));
  const result = await reconcile(app.repoPath, {
    appId: app.id,
    cleanup: true,
    reapSuperseded: !isFalsyMeta(task.metadata.reapSuperseded),
    pendingMergeBranches,
    activeAgentIds: buildActiveOwnerIds(new Set(getActiveAgentIds()), agents),
    claimOwners: { agents, readAgents: readClaimOwnershipAgents },
    forgeAccount: app.forgeAccount || null
  });
  const { recordBranchReconcileOutcome } = await import('./branchReconcileOutcome.js');
  const unverifiedRetirements = [];
  const dirtySuperseded = (result.superseded || []).filter(row => row.holdReason === 'worktree-dirty');
  const { recordRepoCleanupRecovery, recordCleanupOutcome } = await import('./cos/cosAgentLifecycle.js');
  for (const target of task.metadata.reconcileRetirements || []) {
    const release = target.release;
    const retained = dirtySuperseded.some(row => row.branch === release.branch && row.tip === release.head
      && sameCheckoutPath(row.worktreePath, release.path));
    const verdict = retained ? { status: 'blocked', reason: 'worktree-dirty' } : await observeCleanupTarget(app.repoPath, release);
    const verified = verdict.status === 'verified';
    if (verified && target.cognition?.ownerAgentId && target.cognition.observation) {
      await recordRepoCleanupRecovery(target.cognition.ownerAgentId, target.release.branch, target.cognition.observation,
        { phase: 'completed', taskId: task.id });
    }
    await recordCleanupOutcome(agent.id, { ...release, status: verified ? 'verified' : 'blocked', reason: verdict.reason,
      ...(retained && { delivery: 'superseded' }) });
    if (!verified && !retained) unverifiedRetirements.push({ ...target.release, reason: verdict.reason });
  }
  const inFlightBranches = new Set((result.inFlight || []).map(branch => branch.branch));
  const holds = describeIdleReconcilePark([...(result.skipped || []), ...unverifiedRetirements], [], {
    wip: result.wip, detachedWorktrees: result.detachedWorktrees,
    superseded: result.superseded, claimMarkersHeld: result.claimMarkersHeld,
    // Actionable branches are counted separately; the helper deduplicates all
    // remaining checkout projections and includes retained claim reservations.
    worktreeInventory: result.worktreeInventory?.filter(tree => !inFlightBranches.has(tree.branch)) ?? null,
  });
  const scanIncomplete = result.forgeUnavailable || result.prStateUnavailable
    || result.worktreeInventory == null || result.orphanRemotes?.remoteUnavailable;
  if (unverifiedRetirements.length || (dirtySuperseded.length && !scanIncomplete)) {
    await recordBranchReconcileOutcome(app.id, {
      status: 'incomplete', reason: unverifiedRetirements.length ? 'cleanup-local-target-unverified' : 'superseded-checkout-dirty',
      remaining: [...holds.remaining, ...(result.inFlight || []).map(row => ({ branch: row.branch, reason: 'actionable' }))],
      nextAction: unverifiedRetirements.length
        ? 'Inspect the remaining checkout or local branch and rerun branch reconciliation.'
        : 'Preserve local edits. Recheck checkout eligibility when the worktree changes.',
    });
  }
  const uncertain = unverifiedRetirements.length > 0 || scanIncomplete;
  const remaining = inFlightBranches.size + holds.remaining.length;
  // Branches left to live owners are the normal outcome; only an incomplete scan is an anomaly.
  emitLog(uncertain ? 'warn' : 'info',
    `Branch reconciliation completion: cleaned ${result.cleaned.length}, superseded ${result.reapedSuperseded?.length || 0}, remaining ${remaining}${dirtySuperseded.length ? `; superseded checkouts retained as worktree-dirty: ${dirtySuperseded.length}` : ''}${uncertain ? '; scan incomplete' : ''}`,
    { appId: app.id, analysisType: type, counts: holds.counts, skipCauses: holds.skipCauses });
  return result;
}

/** Settle cleanup from current local state without claiming delivery or deleting anything. */
export async function settleRetirementReviewRun(agent) {
  if (agent?.metadata?.recoveryOrigin?.subsystem !== 'repository-cleanup') return null;
  const task = await getTaskById(agent.taskId);
  const verdict = await verifyCleanupCompletion(task);
  if (!verdict) {
    const { recordCleanupOutcome } = await import('./cos/cosAgentLifecycle.js');
    await recordCleanupOutcome(agent.id, { status: 'blocked', reason: 'cleanup-target-unverified' });
    return { verified: false };
  }
  await recordCleanupCompletion(agent, verdict);
  return { verified: verdict.status === 'verified' };
}
