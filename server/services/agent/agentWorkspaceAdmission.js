/** Admit pinned and claimed agent workspaces or persist the reason dispatch must wait. */

import { existsSync } from 'node:fs';
import { emitLog } from '../cos/cosEvents.js';
import { updateTask } from '../cos/cosTaskStore.js';
import { isTruthyMeta } from './agentState.js';
import { PATHS } from '../../lib/fileUtils.js';
import { listWorktrees } from '../worktreeManager.js';
import { resolveTaskTargetBranch, resolveTaskRemoteBranch } from '../../lib/taskTargetBranch.js';
import { prHeldForOperator, resolvePrCompletion } from '../../lib/prDisposition.js';
import { claimContinuationAdmission, claimContinuationWorkspace } from '../../lib/claimContinuation.js';

/**
 * Park a task this module refuses to spawn, so the refusal is durable and
 * visible rather than a log line the scheduler reprints every tick.
 *
 * An un-persisted `blocked` outcome leaves the task `pending`: it is
 * re-dequeued, re-prepped and re-rejected forever, and the thing that would fix
 * it ("set the Repository Path in Apps") is only reachable from that task's own
 * log. Blocking puts it in the Blocked list carrying the instruction and leaves
 * it revivable once the config is fixed. Best-effort — the caller's block
 * outcome must stand even if the write fails.
 */
export async function blockTask(task, reason, blockedCategory, extraMetadata = {}) {
  // A prepared contribution pin is not an admitted execution until the spawn
  // CAS succeeds. The store retains any older durable pin without letting a
  // preflight refusal synthesize a new one.
  const { contributionExecution: _preparedContribution, ...metadata } = task.metadata || {};
  await updateTask(task.id, {
    status: 'blocked',
    metadata: {
      ...metadata,
      blockedReason: reason,
      blockedCategory,
      blockedAt: new Date().toISOString(),
      ...extraMetadata,
    },
  }, task.taskType || 'user').catch(() => {});
}

// How long a task waits for another worktree to release the branch it needs, and
// how many times it may wait. The producer of that contention is a cleanup
// tearing down the previous agent's worktree, which finishes in seconds — but a
// worktree `removeWorktree` REFUSED to delete (uncommitted changes) holds the
// branch until a human clears it, so the wait has to be bounded. Past the cap the
// task takes the ordinary `worktree-failed` block and the orphaned-PR notifier
// raises its card.
export const WORKTREE_BUSY_COOLDOWN_MS = 2 * 60 * 1000;

export const WORKTREE_BUSY_MAX_ATTEMPTS = 5;

/**
 * The commit a task's branch attach is pinned to, '' when the task needs a pin
 * but carries none, null when it is unpinned. A PR remediation agent runs the
 * PR's own tests, so it may only attach at the head PortOS screened.
 */
export function resolveTaskPinnedHead(metadata) {
  if (metadata?.contributionFollowUp) return metadata.contributionFollowUp.headSha || '';
  if (!isTruthyMeta(metadata?.prRemediationFollowUp)) return null;
  return typeof metadata.prRemediationHeadSha === 'string' ? metadata.prRemediationHeadSha.trim() : '';
}

/**
 * Refuse a pinned attach for good: block the task and give the PR back to its
 * opener. Not a timed pause — a new push needs a new review, which queues a
 * new task pinned to that head.
 */
export async function refusePinnedAttach(task, workspacePath, reason) {
  emitLog('warn', `🌳 ${reason}`, { taskId: task.id });
  await blockTask(task, reason, 'pr-head-moved');
  if (task.metadata?.contributionFollowUp) return { outcome: 'blocked', reason };
  const { handBackPrRemediation } = await import('../prRemediationFollowUp.js');
  await handBackPrRemediation({ task, workspacePath }).catch(err => {
    emitLog('warn', `Could not hand back the PR for task ${task.id}: ${err.message}`, { taskId: task.id });
  });
  return { outcome: 'blocked', reason };
}

/**
 * Re-check, at launch, that the claim worktree a cached continuation pointer names
 * is still free to enter. The pointer was written when the previous run died;
 * another owner may have taken the checkout since. Every read fails closed — an
 * unreadable agent list or worktree list is "unknown", never "nobody is there".
 * Read-only: nothing here rebases, commits, pushes, moves or removes.
 */
async function admitClaimContinuation({ task, agentId, sourceWorkspace, claimWorkspace }) {
  const { getAgents } = await import('../cos/cosAgentLifecycle.js');
  const [agents, worktrees] = await Promise.all([
    getAgents().catch(() => null),
    listWorktrees(sourceWorkspace).catch(() => null),
  ]);
  return claimContinuationAdmission({ metadata: task.metadata, agentId, sourceWorkspace, worktrees, agents });
}

/**
 * Refuse a launch whose recovery target or remediation pin no longer matches the
 * task, before any checkout is touched.
 * @returns {Promise<object|null>} the blocked outcome, or null to proceed
 */
export async function refuseUnsafeLaunchTarget({ task, workspacePath }) {
  const guardTarget = task.metadata?.pendingMergeGuardTarget;
  if (guardTarget) {
    const { validatePendingMergeRecovery } = await import('../pendingMergeRecovery.js');
    const refused = guardTarget.repoPath !== workspacePath || resolveTaskTargetBranch(task.metadata) !== guardTarget.branch || prHeldForOperator(task)
      || resolvePrCompletion(task.metadata) !== guardTarget.prCompletion
      ? 'recovery-target-task-changed' : await validatePendingMergeRecovery({ target: guardTarget, workspacePath, launchTaskId: task.id });
    if (refused) {
      await blockTask(task, refused, 'pr-head-moved');
      return { outcome: 'blocked', reason: refused };
    }
  }
  const recoveryTarget = task.metadata?.cleanupReviewTarget;
  if (recoveryTarget) {
    const { validateCleanupReviewTarget } = await import('../cos/cosMergeHandoff.js');
    const refused = recoveryTarget.repoPath !== workspacePath || resolveTaskTargetBranch(task.metadata) !== recoveryTarget.branch || prHeldForOperator(task)
      ? 'review-target-task-changed' : await validateCleanupReviewTarget({ target: recoveryTarget, workspacePath, launchTaskId: task.id });
    if (refused) {
      await blockTask(task, refused, 'pr-head-moved');
      return { outcome: 'blocked', reason: refused };
    }
  }
  const remediationPin = resolveTaskPinnedHead(task.metadata);
  if (remediationPin !== null && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(remediationPin)
    || !resolveTaskRemoteBranch(task.metadata))) {
    return refusePinnedAttach(task, workspacePath, `Task ${task.id} has no valid reviewed head and branch; refusing an unpinned remediation workspace`);
  }
  return null;
}

/**
 * A relaunched claim keeps the `claim-*` directory the previous run cut. Moving
 * it (the ordinary adopt path) would rename it to `agent-<id>` and break the
 * claim prompt's own cleanup path, so it is used where it sits.
 *
 * The pointer is a cached answer, not authority: confirm the holder, the branch
 * and the absence of another live owner NOW, and wait (bounded) when that cannot
 * be established rather than entering someone's checkout.
 *
 * @returns {Promise<{ workspacePath: string, worktreeInfo: object }|object|null>}
 *   the claim checkout, a blocked outcome, or null when the task continues no claim
 */
export async function admitClaimWorkspace({ task, agentId, workspacePath }) {
  const claimWorkspace = claimContinuationWorkspace({
    metadata: task.metadata,
    pathExists: existsSync,
    worktreesRoot: PATHS.worktrees,
  });
  if (!claimWorkspace) return null;
  const { branchName } = claimWorkspace.worktreeInfo;
  const admission = await admitClaimContinuation({ task, agentId, sourceWorkspace: workspacePath, claimWorkspace });
  if (admission.admit) {
    emitLog('info', `🌳 Agent ${agentId} is continuing the claim worktree ${branchName}`, {
      agentId, taskId: task.id, worktreePath: claimWorkspace.workspacePath, branchName,
    });
    return { workspacePath: claimWorkspace.workspacePath, worktreeInfo: claimWorkspace.worktreeInfo };
  }
  const attempt = (Number(task.metadata?.worktreeBusyAttempts) || 0) + 1;
  const detail = `The claim worktree for ${branchName} cannot be confirmed free (${admission.reason}); nothing in it was touched`;
  if (attempt <= WORKTREE_BUSY_MAX_ATTEMPTS) {
    emitLog('info', `🌳 ${detail}; retrying after a short cooldown (attempt ${attempt}/${WORKTREE_BUSY_MAX_ATTEMPTS})`, { taskId: task.id, branch: branchName, reason: admission.reason });
    await blockTask(task, `${detail}; retrying after a short cooldown`, 'worktree-busy', {
      cooldownUntil: new Date(Date.now() + WORKTREE_BUSY_COOLDOWN_MS).toISOString(),
      worktreeBusyAttempts: attempt,
    });
    return { outcome: 'blocked', reason: detail };
  }
  emitLog('warn', `🌳 ${detail}; giving up after ${WORKTREE_BUSY_MAX_ATTEMPTS} attempts`, { taskId: task.id, branch: branchName, reason: admission.reason });
  await blockTask(task, `${detail}. Resolve who owns the checkout, then re-run this task.`, 'worktree-failed');
  return { outcome: 'blocked', reason: detail };
}
