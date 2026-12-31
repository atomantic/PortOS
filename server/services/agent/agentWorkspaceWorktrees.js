/** Provision requested, persistent feature-agent and conflict-isolating worktrees. */

import { isAuditTaskType } from '../../lib/auditCatalog.js';
import { isLegacyDeepAudit } from '../../lib/auditWorkflow.js';
import { basename, join, resolve } from 'node:path';
import { execGit } from '../../lib/execGit.js';
import { verifyEmptyContributionCheckout } from './contributionStartupRetry.js';
import { pathsEqual } from '../worktree/paths.js';
import { existsSync } from 'node:fs';
import { emitLog } from '../cos/cosEvents.js';
import { protectedAgentIds } from './agentState.js';
import { PATHS } from '../../lib/fileUtils.js';
import { getRepoBranches, isRepo, notGitRepoMessage } from '../git/status.js';
import { ensureLatest } from '../git/sync.js';
import { detectConflicts } from '../taskConflict.js';
import { PINNED_HEAD_MOVED, createWorktree, adoptWorktree, findAdoptableWorktreeForBranch, isBranchCheckedOutElsewhereError, listWorktrees, releaseIdleSiblingNextHolder, releaseOwnerlessForeignHolder, unlinkWorktreeDependencies, mergeBaseIntoFeatureWorktree } from '../worktreeManager.js';
import { resolveTaskRemoteBranch } from '../../lib/taskTargetBranch.js';
import { isNonCommittingCoordinatorTask, resolveTaskHookType } from '../taskTypeHooks.js';
import { claimBranchAdmission } from '../../lib/claimContinuation.js';

import { blockTask, WORKTREE_BUSY_COOLDOWN_MS, WORKTREE_BUSY_MAX_ATTEMPTS, resolveTaskPinnedHead, refusePinnedAttach } from './agentWorkspaceAdmission.js';

/**
 * Take over the worktree that already holds `branchName`, for a task whose whole
 * purpose is to run ON that branch (a merge/review-loop follow-up, a resume).
 *
 * Resolved before `createWorktree`, so both a resume and a review-loop follow-up
 * share one answer to "which tree holds this branch?". Routinely that holder is a
 * cleanup's tree seconds from teardown, but a tree `removeWorktree` REFUSED to
 * delete (uncommitted changes) holds the branch until a human intervenes. Adoption
 * is the shorter path in both cases and preserves whatever the previous run left
 * behind.
 *
 * `findAdoptableWorktreeForBranch` refuses every holder PortOS doesn't own
 * outright, so this can never move the user's checkout or a live agent's tree.
 * The one caller-gated exception is `allowLiveClaim`: a non-committing
 * coordinator follow-up (`isNonCommittingCoordinatorTask` — a review-loop
 * resolve-and-merge or a PR-remediation follow-up) may take over a `claim-*`
 * holder too, but only after branch/repository admission verifies that no
 * running or paused claim owner still controls publication and cleanup.
 *
 * @returns {Promise<{ worktreeInfo: object, adoptedFrom: string }|{ refused: string }|null>}
 */
async function adoptWorktreeHoldingBranch({ agentId, workspacePath, branchName, preferredPath = null, taskId, allowLiveClaim = false, deepResume = false, adopt = true, reviewTarget = null, mergeGuardTarget = null, preserveLockfiles = false, contributionHead = null, contributionStartupRetry = null }) {
  // Fail CLOSED on an unreadable agent list: an empty protected set would read as
  // "nothing is running", which is the one wrong answer here — it would move a
  // live run's directory. The caller's timed pause is the safe outcome instead.
  const { getAgents } = await import('../cos/cosAgentLifecycle.js');
  const agents = await getAgents().catch(err => {
    emitLog('warn', `🌳 Skipping worktree adoption for task ${taskId} — could not read the agent list: ${err.message}`, { taskId });
    return null;
  });
  if (!Array.isArray(agents)) return { refused: 'ownership-unreadable' };
  const worktrees = await listWorktrees(workspacePath).catch(() => null);
  // A branch the primary checkout holds is never adopted, released or waited out:
  // `createWorktree` attaches detached at its head instead.
  if (worktrees?.some(wt => resolve(wt.path) === resolve(workspacePath) && wt.branch?.replace(/^refs\/heads\//, '') === branchName)) return null;
  const admission = claimBranchAdmission({
    branchName, preferredPath: allowLiveClaim ? preferredPath : null,
    agentId, sourceWorkspace: workspacePath, agents, worktrees,
  });
  if (!admission.admit) return { refused: admission.reason };
  const activeAgentIds = protectedAgentIds(agents);

  const holder = adopt && await findAdoptableWorktreeForBranch(workspacePath, branchName, { activeAgentIds, agents, requestingAgentId: agentId, preferredPath, allowLiveClaim });
  if (contributionStartupRetry && (!holder || !pathsEqual(holder.path, contributionStartupRetry.worktreePath)
    || !await verifyEmptyContributionCheckout({ workspacePath: holder.path, branch: branchName, baseSha: contributionStartupRetry.baseSha }).catch(() => false))) {
    return { refused: 'pristine startup retry checkout changed or could not be found' };
  }
  if (!holder) {
    // Not adoptable, but a coordinator follow-up may still free the branch from an
    // idle `/do:next` sibling tree by detaching it in place — `createWorktree`
    // then attaches normally instead of waiting out a holder that never leaves.
    if (allowLiveClaim) {
      const activeWorkspacePaths = agents
        .filter(a => activeAgentIds.has(a.id))
        .map(a => a.workspacePath || a.metadata?.workspacePath);
      const released = await releaseIdleSiblingNextHolder(workspacePath, branchName, { activeWorkspacePaths, agents, requestingAgentId: agentId, allowUntracked: true }).catch(err => {
        emitLog('warn', `🌳 Could not release ${branchName} for task ${taskId}: ${err.message}`, { taskId });
        return null;
      });
      if (released) emitLog('info', `🌳 Released ${branchName} from idle worktree ${released.path} for task ${taskId}`, { taskId, branch: branchName });
    }
    return null;
  }

  if (contributionHead) {
    const checked = await Promise.all([
      execGit(['rev-parse', '--verify', 'HEAD^{commit}'], holder.path),
      execGit(['status', '--porcelain=v1', '--untracked-files=all'], holder.path),
      execGit(['ls-remote', '--exit-code', 'origin', 'refs/heads/' + branchName], holder.path),
    ]).catch(() => null);
    if (!checked || checked[0].stdout.trim() !== contributionHead || checked[1].stdout.trim()
      || checked[2].stdout.trim() !== contributionHead + '\trefs/heads/' + branchName) return { refused: 'published contribution checkout changed; preserve and inspect it' };
  }
  if (mergeGuardTarget) {
    const { validatePendingMergeRecovery } = await import('../pendingMergeRecovery.js');
    const refused = await validatePendingMergeRecovery({ target: mergeGuardTarget, workspacePath: holder.path, requireCheckout: true, launchTaskId: taskId });
    if (refused) return { refused };
  }
  if (reviewTarget) {
    const { validateCleanupReviewTarget } = await import('../cos/cosMergeHandoff.js');
    const refused = await validateCleanupReviewTarget({ target: reviewTarget, workspacePath: holder.path, requireCheckout: true, launchTaskId: taskId });
    if (refused) return { refused };
  }
  const adoptionOptions = contributionStartupRetry
    ? [{ pristineHead: contributionStartupRetry.baseSha, preserveLockfiles: true }]
    : deepResume || preserveLockfiles ? [{ ...(deepResume && { deepResume }), ...(preserveLockfiles && { preserveLockfiles }) }] : [];
  const worktreeInfo = await adoptWorktree(agentId, workspacePath, holder.path, branchName, ...adoptionOptions).catch(err => {
    if (err.code === 'DEEP_RESUME_PRESERVED') return { refused: err.message };
    emitLog('warn', `🌳 Could not adopt ${holder.path} holding ${branchName} for task ${taskId}: ${err.message}`, { taskId });
    return null;
  });
  if (worktreeInfo?.refused) return { refused: worktreeInfo.refused, ...(!contributionStartupRetry ? { deepPreserved: true } : {}) };
  return worktreeInfo ? { worktreeInfo, adoptedFrom: holder.agentId } : null;
}

/**
 * Free the branch from an ownerless foreign worktree so `createWorktree` can
 * attach. Fails closed: an unreadable agent list is "somebody may own it".
 * @returns {Promise<boolean>} true when the holder was released
 */
async function releaseOwnerlessForeignHolderForTask({ workspacePath, branchName, agentId, taskId }) {
  const { getAgents } = await import('../cos/cosAgentLifecycle.js');
  const agents = await getAgents().catch(() => null);
  if (!Array.isArray(agents)) return false;
  const activeIds = protectedAgentIds(agents);
  const released = await releaseOwnerlessForeignHolder(workspacePath, branchName, {
    agents,
    requestingAgentId: agentId,
    activeWorkspacePaths: agents.filter(a => activeIds.has(a.id)).map(a => a.workspacePath || a.metadata?.workspacePath),
  }).catch(err => {
    emitLog('warn', `🌳 Could not release ${branchName} from its foreign worktree for task ${taskId}: ${err.message}`, { taskId });
    return null;
  });
  if (released) emitLog('info', `🌳 Released ${branchName} from ownerless worktree ${released.path} for task ${taskId}`, { taskId, branch: branchName });
  return Boolean(released);
}

/**
 * Provision a worktree that the task explicitly needs, including a safe
 * adoption of a surviving branch holder. This is shared by read-only public
 * review stages and ordinary delivery agents: read-only describes what the
 * model may do inside the tree, not whether the tree itself may be shared with
 * the live checkout.
 */
export async function prepareRequestedWorktree({
  agentId,
  workspacePath,
  task,
  existingBranch,
  forkHead,
  allowSharedWorkspaceFallback,
  contributionStartupRetry = null,
}) {
  // Fail before any git fetch/branch work: a non-git directory can never host a
  // worktree, and the raw `fatal: not a git repository` says nothing actionable.
  if (!(await isRepo(workspacePath))) {
    const reason = notGitRepoMessage(task.metadata?.app || basename(workspacePath));
    emitLog('warn', `🌳 ${reason}`, { taskId: task.id });
    await blockTask(task, reason, 'worktree-failed');
    return { outcome: 'blocked', reason };
  }
  const reviewTarget = task.metadata?.cleanupReviewTarget;
  const mergeGuardTarget = task.metadata?.pendingMergeGuardTarget;
  const pinnedHead = existingBranch ? resolveTaskPinnedHead(task.metadata) : null;
  if (pinnedHead === '') {
    return refusePinnedAttach(task, workspacePath, `Task ${task.id} must attach at a reviewed head commit but records none; refusing to check out ${existingBranch}`);
  }
  const hookType = resolveTaskHookType(task);
  const isolateDependencies = hookType === 'dependency-updates'
    || (Boolean(task.metadata?.contributionExecution) && isAuditTaskType(hookType));
  // Detecting the base branch and resolving the branch holder are independent
  // reads (a git-branches lookup vs. an agent-liveness + worktree-list check) —
  // kick both off before awaiting either so their I/O overlaps instead of
  // serializing on the spawn hot path.
  const detectedBasePromise = getRepoBranches(workspacePath).catch(() => ({ baseBranch: null }));
  // Resolve the branch holder ONCE before creation. `resumeWorktreePath` is a
  // cache of that answer, not a separate ownership rule: if it is gone or
  // stale, discovery finds the actual holder. This gives resume retries the
  // same safe adoption path review-loop follow-ups use, rather than cutting a
  // fresh branch merely because a cached path could not be moved.
  const resumeWorktreePath = existingBranch ? task.metadata?.resumeWorktreePath : null;
  // Coordinator follow-ups may recover a claim directory only after its owner
  // releases it. Review-only posture never grants another run's merge ownership.
  const takeoverPromise = existingBranch
    ? adoptWorktreeHoldingBranch({
      agentId,
      workspacePath,
      branchName: existingBranch,
      preferredPath: resumeWorktreePath,
      taskId: task.id,
      allowLiveClaim: isNonCommittingCoordinatorTask(task) || Boolean(task.metadata?.contributionFollowUp && pinnedHead),
      deepResume: isLegacyDeepAudit(task.metadata),
      // A pinned attach never adopts a surviving tree: neither its contents nor
      // its remote tip are proven to be the reviewed commit; only a fresh attach
      // can prove both. Releasing an idle sibling holder in place stays allowed.
      adopt: !pinnedHead || Boolean(task.metadata?.contributionFollowUp),
      contributionHead: task.metadata?.contributionFollowUp ? pinnedHead : null,
      contributionStartupRetry,
      reviewTarget,
      mergeGuardTarget,
      preserveLockfiles: isolateDependencies,
    })
    : Promise.resolve(null);

  const { baseBranch: detectedBase } = await detectedBasePromise;
  if (existingBranch) {
    emitLog('info', `🌳 Worktree requested for task ${task.id} on existing branch ${existingBranch}`, {
      taskId: task.id, app: task.metadata?.app, branch: existingBranch
    });
  } else {
    emitLog('info', `🌳 Worktree requested for task ${task.id} — creating isolated worktree from ${detectedBase || 'default branch'}`, {
      taskId: task.id, app: task.metadata?.app, baseBranch: detectedBase
    });
  }

  const takeover = await takeoverPromise;
  const attempt = (Number(task.metadata?.worktreeBusyAttempts) || 0) + 1;
  if (takeover?.refused) {
    if (takeover.deepPreserved) {
      await blockTask(task, takeover.refused, 'deep-audit-partial');
      return { outcome: 'blocked', reason: takeover.refused };
    }
    const reason = `Branch ownership prevents worktree takeover (${takeover.refused}); retrying after a short cooldown`;
    await blockTask(task, reason, attempt <= WORKTREE_BUSY_MAX_ATTEMPTS ? 'worktree-busy' : 'worktree-failed',
      attempt <= WORKTREE_BUSY_MAX_ATTEMPTS ? {
        cooldownUntil: new Date(Date.now() + WORKTREE_BUSY_COOLDOWN_MS).toISOString(),
        worktreeBusyAttempts: attempt,
      } : {});
    return { outcome: 'blocked', reason };
  }

  if (contributionStartupRetry && !takeover?.worktreeInfo) {
    const reason = 'Pristine startup retry checkout could not be safely adopted. Original checkout preserved; create a fresh contribution task.';
    await blockTask(task, reason, 'worktree-failed');
    return { outcome: 'blocked', reason };
  }
  // The failure reason decides whether the task is unrunnable or merely early.
  let worktreeError = null;
  const create = () => createWorktree(agentId, workspacePath, task.id, {
    baseBranch: task.metadata?.contributionExecution?.baseBranch || detectedBase || undefined,
    ...(!existingBranch && task.metadata?.contributionExecution?.baseSha ? { baseCommit: task.metadata.contributionExecution.baseSha } : {}),
    existingBranch: resolveTaskRemoteBranch(task.metadata) || undefined,
    ...(task.metadata?.existingBranch && task.metadata?.resumedFromAgentId ? { resumeBranch: existingBranch } : {}),
    // Fork coordinates select the remote head, independent of the local branch name.
    forkHead: forkHead || undefined,
    trustedForkHeadSha: forkHead ? task.metadata.trustedForkHeadSha : undefined,
    expectedHeadSha: pinnedHead || reviewTarget?.headSha || mergeGuardTarget?.headSha || undefined,
    planId: task.metadata?.planId || undefined,
    linkDependencies: !isolateDependencies,
  });
  let worktreeInfo = takeover?.worktreeInfo || await create().catch(err => {
    worktreeError = err;
    return null;
  });
  // A foreign checkout (a terminal session's own worktree) that holds the branch
  // is never reaped by anything, so waiting out the cooldown cannot free it. If it
  // is ownerless, clean and fully pushed, detach it in place and retry at once.
  if (!worktreeInfo && existingBranch && isBranchCheckedOutElsewhereError(worktreeError?.message)
    && await releaseOwnerlessForeignHolderForTask({ workspacePath, branchName: existingBranch, agentId, taskId: task.id })) {
    worktreeError = null;
    worktreeInfo = await create().catch(err => {
      worktreeError = err;
      return null;
    });
  }
  // A branch still checked out in another worktree is a transient the timed
  // `worktree-busy` pause below retries (and reports at info). Only a failure
  // nothing retries is a fault worth stderr.
  const retriesBusyBranch = Boolean(worktreeError) && !allowSharedWorkspaceFallback
    && worktreeError.code !== PINNED_HEAD_MOVED
    && isBranchCheckedOutElsewhereError(worktreeError.message) && attempt <= WORKTREE_BUSY_MAX_ATTEMPTS;
  if (worktreeError && !retriesBusyBranch) {
    emitLog('warn', `🌳 Worktree creation failed for task ${task.id}: ${worktreeError.message}`, { taskId: task.id });
  }

  if (worktreeInfo) {
    if (task.metadata?.contributionFollowUp && (worktreeInfo.detached || worktreeInfo.branchName !== existingBranch)) {
      return refusePinnedAttach(task, workspacePath, 'Contribution follow-up cannot attach to its exact feature branch.');
    }
    if (task.metadata?.contributionFollowUp && takeover?.worktreeInfo) {
      const checks = await Promise.all([execGit(['rev-parse', '--verify', 'HEAD^{commit}'], worktreeInfo.worktreePath),
        execGit(['status', '--porcelain=v1', '--untracked-files=all'], worktreeInfo.worktreePath)]).catch(() => null);
      if (!checks || checks[0].stdout.trim() !== pinnedHead || checks[1].stdout.trim()) return refusePinnedAttach(task, workspacePath, 'Contribution follow-up checkout changed during adoption.');
    }
    if (contributionStartupRetry && (worktreeInfo.detached || worktreeInfo.branchName !== contributionStartupRetry.branch
      || !await verifyEmptyContributionCheckout({ workspacePath: worktreeInfo.worktreePath, branch: contributionStartupRetry.branch, baseSha: contributionStartupRetry.baseSha }).catch(() => false))) {
      const reason = 'Startup retry checkout changed during adoption; retained without running.';
      await blockTask(task, reason, 'worktree-failed');
      return { outcome: 'blocked', reason };
    }
    const nextWorkspacePath = worktreeInfo.worktreePath;
    // An adopted tree may predate the dependency-update opt-out. Detach only
    // the source-checkout links; preserve a real install already in the tree.
    if (isolateDependencies && takeover?.worktreeInfo) {
      await unlinkWorktreeDependencies(workspacePath, nextWorkspacePath);
    }
    const origin = worktreeInfo.adopted
      ? `adopted from ${takeover?.adoptedFrom || task.metadata?.resumedFromAgentId || 'the interrupted run'}`
      : `base: ${worktreeInfo.baseBranch}`;
    emitLog('success', `🌳 Agent ${agentId} will work in worktree: ${worktreeInfo.branchName} (${origin})`, {
      agentId, worktreePath: nextWorkspacePath, branchName: worktreeInfo.branchName, baseBranch: worktreeInfo.baseBranch
    });
    return { outcome: 'ready', workspacePath: nextWorkspacePath, worktreeInfo };
  }

  if (worktreeError?.code === PINNED_HEAD_MOVED) {
    if (forkHead) {
      return refusePinnedAttach(task, workspacePath, 'The fork got new commits after Resolve & merge was pressed, so PortOS did not run them. Delete this task, then press Resolve & merge again on the app\'s PRs / MRs tab.');
    }
    return refusePinnedAttach(task, workspacePath, `Branch ${existingBranch} moved after review (${worktreeError.message}); refusing to run unreviewed commits`);
  }

  if (allowSharedWorkspaceFallback) {
    // Reached here only for a resume pointer on a task that never asked for
    // isolation. Blocking would be STRICTER than the task's own contract — it
    // would have run in the shared workspace before the pointer existed — so
    // degrade to that instead. The resume is lost (the leftover work stays on
    // disk for the next attempt), but the task still runs.
    emitLog('warn', `🌳 Worktree creation failed for task ${task.id}; resuming is not possible, continuing in the shared workspace`, { taskId: task.id });
    return { outcome: 'ready', workspacePath, worktreeInfo: null };
  }

  if (retriesBusyBranch) {
    // The branch is checked out in ANOTHER worktree. Routinely that other
    // worktree is the previous agent's, still being torn down by the very
    // cleanup that spawned this task, so waiting it out lands the pull
    // request a permanent block would have stranded. `worktree-busy` is a
    // TIMED PAUSE (lib/taskBlockCategories.js): the cooldown sweeper revives
    // it, and the pause keeps `existingBranch` so the revived attempt still
    // attaches to the PR branch instead of cutting a fresh one off main.
    const reason = `Branch ${existingBranch || 'for this task'} is still checked out in another worktree; retrying after a short cooldown`;
    emitLog('info', `🌳 ${reason} (attempt ${attempt}/${WORKTREE_BUSY_MAX_ATTEMPTS})`, { taskId: task.id, branch: existingBranch || null });
    await blockTask(task, `${reason}. ${worktreeError?.message || ''}`.trim(), 'worktree-busy', {
      cooldownUntil: new Date(Date.now() + WORKTREE_BUSY_COOLDOWN_MS).toISOString(),
      worktreeBusyAttempts: attempt,
    });
    return { outcome: 'blocked', reason };
  }

  // Isolation was explicitly requested (or is required to reach an existing
  // branch), so falling back to the shared workspace would run the agent
  // against the live checkout. Fail closed: block the task rather than touch
  // the working tree behind the user's back.
  const reason = `Worktree creation failed for task ${task.id}; refusing to run in the shared workspace because isolation was required`;
  emitLog('warn', `🌳 ${reason}`, { taskId: task.id });
  await blockTask(task, `Worktree creation failed — isolation was required${worktreeError?.message ? `: ${worktreeError.message}` : ''}`, 'worktree-failed');
  return { outcome: 'blocked', reason };
}

/**
 * A feature-agent run works in that agent's persistent worktree instead of a
 * fresh one.
 * @returns {Promise<{ workspacePath: string, worktreeInfo: object }|null>}
 */
export async function adoptFeatureAgentWorktree(task) {
  if (!task.metadata?.featureAgentRun || !task.metadata?.featureAgentId || task.metadata.featureAgentWorkspace === 'task') return null;
  const { getFeatureAgent } = await import('../featureAgents.js');
  const fa = await getFeatureAgent(task.metadata.featureAgentId).catch(() => null);
  if (!fa?.git?.branchName) return null;
  const faWorktreePath = join(PATHS.cos, 'feature-agents', fa.id, 'worktree');
  if (!existsSync(faWorktreePath)) return null;
  const pullResult = await ensureLatest(faWorktreePath, { allowRebase: false }).catch(err => ({
    success: false, error: err.message
  }));
  if (pullResult.success && !pullResult.upToDate && !pullResult.skipped) {
    emitLog('info', `📥 Pulled latest for feature agent ${fa.name} (branch: ${pullResult.branch})`, {
      featureAgentId: fa.id, taskId: task.id, workspace: faWorktreePath, branch: pullResult.branch
    });
  } else if (!pullResult.success) {
    emitLog('warn', `⚠️ Feature agent worktree pull error: ${pullResult.error}`, {
      featureAgentId: fa.id, taskId: task.id, workspace: faWorktreePath
    });
  }
  if (fa.git.autoMergeBase) {
    await mergeBaseIntoFeatureWorktree(fa.id, fa.git.baseBranch).catch(err => {
      emitLog('warn', `🌳 Feature agent base merge failed: ${err.message}`, { featureAgentId: fa.id });
    });
  }
  emitLog('info', `🌳 Feature agent ${fa.name} using persistent worktree: ${fa.git.branchName}`, {
    featureAgentId: fa.id, worktreePath: faWorktreePath
  });
  return {
    workspacePath: faWorktreePath,
    worktreeInfo: {
      worktreePath: faWorktreePath,
      branchName: fa.git.branchName,
      baseBranch: fa.git.baseBranch || 'main',
      isPersistentWorktree: true
    },
  };
}

/**
 * Cut a worktree for a shared-checkout task only when conflict detection finds
 * another running agent in the same checkout. Creation failure keeps the task
 * in the shared checkout.
 * @returns {Promise<object|null>} the new worktree's info, or null to stay put
 */
export async function provisionConflictWorktree({ agentId, task, workspacePath }) {
  const { getAgents } = await import('../cos/cosAgentLifecycle.js');
  const runningAgents = (await getAgents()).filter(a => a.status === 'running');

  const conflictResult = await detectConflicts(task, workspacePath, runningAgents).catch(err => {
    emitLog('warn', `Conflict detection failed: ${err.message}`, { taskId: task.id });
    return { hasConflict: false, recommendation: 'proceed' };
  });

  if (conflictResult.recommendation === 'proceed') {
    emitLog('debug', `No conflicts for task ${task.id}, using shared workspace`, { taskId: task.id });
  }
  if (conflictResult.recommendation !== 'worktree') return null;

  emitLog('info', `🌳 Same-workspace conflict for task ${task.id} with agents ${(conflictResult.conflictingAgents || []).join(', ')} — creating worktree`, {
    taskId: task.id,
    conflictingAgents: conflictResult.conflictingAgents,
    reason: conflictResult.reason
  });
  const worktreeInfo = await createWorktree(agentId, workspacePath, task.id, {
    planId: task.metadata?.planId || undefined,
    linkDependencies: resolveTaskHookType(task) !== 'dependency-updates',
  }).catch(err => {
    emitLog('warn', `🌳 Worktree creation failed, using shared workspace: ${err.message}`, { taskId: task.id });
    return null;
  });
  if (worktreeInfo) {
    emitLog('success', `🌳 Agent ${agentId} will work in worktree: ${worktreeInfo.branchName}`, {
      agentId, worktreePath: worktreeInfo.worktreePath, branchName: worktreeInfo.branchName
    });
  }
  return worktreeInfo;
}
