/**
 * Shared git checkout flags and actions used by both the per-app Git tab and
 * the aggregated cross-app Git Checkouts cards.
 */

import toast from '../../../ui/Toast';
import {
  updateBranches,
  pushAllBranches,
  rebaseAndPushDefaultBranch,
  resetToDefaultBranch,
  cleanupMergedBranches,
} from '../../../../services/apiGit.js';
import {
  addCosTask,
  forceCosEvaluate,
  triggerCosOnDemandTask,
} from '../../../../services/apiAgents.js';

export function deriveGitCheckoutFlags(gitInfo, branches = []) {
  const safeBranches = Array.isArray(branches) ? branches : [];
  const isRepo = Boolean(gitInfo?.isRepo);
  const isClean = gitInfo?.status?.clean === true;
  const onDefaultBranch = Boolean(gitInfo?.branch && gitInfo?.baseBranch && gitInfo.branch === gitInfo.baseBranch);
  const originComparison = gitInfo?.originComparison;
  const aheadOfOrigin = (originComparison?.ahead ?? 0) > 0;
  const notAheadOfOrigin = originComparison != null && originComparison.ahead === 0;
  const syncedWithOrigin = notAheadOfOrigin && originComparison.behind === 0;

  // Untracked files are the ones a reset KEEPS, so they must not be counted in
  // what it says it will discard — the dialog claims both things two rows apart.
  const dirtyCount = gitInfo?.status?.files?.filter((f) => f.status !== 'untracked').length || 0;
  // Treat missing status/files as potentially dirty so a partial payload never
  // disables recovery.
  const hasTrackedChanges = gitInfo?.status?.clean === false
    ? (Array.isArray(gitInfo.status.files) ? dirtyCount > 0 : true)
    : !isClean;

  // Exclude branches held by another linked worktree to match server `pushAll`.
  const pushableBranches = safeBranches.filter((b) => !b.worktree && b.tracking && b.ahead > 0);
  const hasPushableBranches = pushableBranches.length > 0;
  const localMergedCount = safeBranches.filter((b) => b.merged).length;
  const localWorktreeMergedCount = safeBranches.filter((b) => b.merged && b.worktree).length;

  // Require an explicit empty pendingOperations array before treating reset as
  // a no-op: an empty cherry-pick or other paused sequencer operation leaves a
  // clean, synced tree that still needs Reset to origin to clear.
  const noPendingOperations = Array.isArray(gitInfo?.pendingOperations) && gitInfo.pendingOperations.length === 0;
  const nothingForPullRequest = isClean && onDefaultBranch && notAheadOfOrigin;
  const nothingToReset = !hasTrackedChanges && onDefaultBranch && syncedWithOrigin && noPendingOperations;

  const pushTitle = hasPushableBranches
    ? `Push ${pushableBranches.length} branch${pushableBranches.length === 1 ? '' : 'es'} with unpushed commits (${pushableBranches.map((b) => b.name).join(', ')})`
    : 'Nothing to push — no local branches are ahead of origin';
  const pullRequestTitle = nothingForPullRequest
    ? `No local changes or commits on ${gitInfo.baseBranch} to open a PR for`
    : 'Have an agent commit, push, review, and merge the current repository work through a pull request';
  const resetTitle = nothingToReset
    ? (isClean
      ? `Already clean and synced with origin/${gitInfo.baseBranch}`
      : `Already synced with origin/${gitInfo.baseBranch} (reset keeps untracked files)`)
    : "Discard local changes and match origin's default branch";

  return {
    isRepo,
    isClean,
    onDefaultBranch,
    aheadOfOrigin,
    notAheadOfOrigin,
    syncedWithOrigin,
    dirtyCount,
    hasTrackedChanges,
    pushableBranches,
    hasPushableBranches,
    noPendingOperations,
    nothingForPullRequest,
    nothingToReset,
    localMergedCount,
    localWorktreeMergedCount,
    pushTitle,
    pullRequestTitle,
    resetTitle,
  };
}

export async function runFetchBranches(repoPath) {
  const result = await updateBranches(repoPath).catch(() => null);
  if (result) {
    const parts = [];
    for (const [key, val] of Object.entries(result)) {
      if (key !== 'currentBranch' && val) {
        parts.push(`${key}: ${val}`);
      }
    }
    const outcomes = Object.entries(result)
      .filter(([key]) => key !== 'currentBranch')
      .map(([, value]) => value);
    const message = `Branch update results — ${parts.join(', ')}`;
    if (outcomes.includes('failed')) toast.error(message);
    else if (outcomes.some((value) => typeof value === 'string' && value.startsWith('skipped-'))) toast(message);
    else toast.success(message);
  }
  return result;
}

export async function runPushAllBranches(repoPath) {
  const result = await pushAllBranches(repoPath).catch(() => null);
  if (result?.success) {
    toast.success(`Pushed ${result.pushed} branch${result.pushed === 1 ? '' : 'es'}`);
  } else if (result) {
    const entries = Object.entries(result.results || {});
    const names = (matches) => entries.filter(([, v]) => matches(v)).map(([name]) => name).join(', ');
    const parts = [
      ['Push failed for', names((v) => !v.success && !v.timedOut && !v.notAttempted)],
      ['Push timed out for', names((v) => v.timedOut)],
      ['Not attempted', names((v) => v.notAttempted)],
      // Only worth repeating when the run stopped early.
      ...(entries.some(([, v]) => v.timedOut) ? [['Pushed', names((v) => v.success)]] : []),
    ];
    toast.error(parts.filter(([, list]) => list).map(([label, list]) => `${label}: ${list}`).join('. '));
  }
  return result;
}

export async function runRebaseAndPush(repoPath) {
  const result = await rebaseAndPushDefaultBranch(repoPath, { silent: true }).catch((error) => {
    toast.error(error.message || 'Rebase & push failed');
    return null;
  });
  if (result?.success) toast.success(`Rebased and pushed ${result.branch}`);
  else if (result?.error) toast.error(result.error);
  return result;
}

export async function queueAppPullRequestAgent({ appId, appName, repoPath }) {
  const result = await addCosTask({
    app: appId,
    description: `Open a PR for pending Git work in ${appName}`,
    workflow: 'app-checkout-pr',
    prCompletion: 'review-then-merge',
    prompt: `Deliver pending work from the managed app repository at ${repoPath}. Inspect the current checkout's staged, unstaged and untracked work and commits not integrated into the default branch. Fetch origin and check whether that work is already integrated. If so, report that no PR is needed. This button is the user's explicit request to deliver the pending checkout work; untracked files are candidates, not automatically out of scope. Validate project-generated scaffolds against the actual build schemes, tests, existing helpers and repository history. If a requested helper is needed but broken, adapt and verify it rather than merely refusing to commit it. If the only pending files are obsolete or superseded, explain why no PR is needed and leave those files untouched. Preserve backups and active or unrelated work, including existing stashes and other branches. If the work belongs to an active session or its intended scope cannot be verified, stop without publishing it.
For an intended submodule update, preserve the exact prepared commit pointer in the parent repository; do not modify or push the submodule repository.
Use a named feature branch, never a direct push to the default branch. Commit only the intended changes, run the repository's verification, then push the feature branch and create or update a PR against the selected app's origin default branch. Run the configured review and merge only after review and current-head required CI pass. Do not force push, reset the user's checkout, change protections, drop stashes, or bypass gates. If delivery is blocked, preserve the work and report the branch or PR, the first failed step, and the specific decision or prerequisite needed to continue.`,
  }, { silent: true }).catch((err) => {
    toast.error(`Could not queue pull request agent: ${err.message}`);
    return null;
  });
  if (result) {
    toast.success(`Pull request agent queued for ${appName} — check Chief of Staff → Tasks`);
    await forceCosEvaluate({ silent: true, hostControlOptional: true }).catch(() => null);
  }
  return result;
}

export async function queueBranchReconcileAgent({ appId, appName }) {
  const result = await triggerCosOnDemandTask('branch-reconcile', appId, { silent: true }).catch((err) => {
    toast.error(`Could not queue branch reconcile: ${err.message}`);
    return null;
  });
  if (result) {
    toast.success(`Branch reconcile queued for ${appName} — check Chief of Staff → Tasks`);
    await forceCosEvaluate({ silent: true, hostControlOptional: true }).catch(() => null);
  }
  return result;
}

export async function runResetToDefault(repoPath) {
  const result = await resetToDefaultBranch(repoPath, { silent: true }).catch((err) => {
    toast.error(`Reset failed: ${err.message}`);
    return null;
  });
  if (result?.success) {
    // The server's counts, not the pre-click snapshot the dialog previewed.
    const from = result.previousBranch && result.previousBranch !== result.branch
      ? ` from ${result.previousBranch}`
      : '';
    toast.success(`Reset to origin/${result.branch}${from} — discarded ${result.discardedFiles} file change${result.discardedFiles === 1 ? '' : 's'}`);
    if (result.clearedOperations?.length) {
      toast(`Also cleared an in-progress ${result.clearedOperations.join(' and ')}`, { icon: '🧹' });
    }
    if (result.previousHead) {
      toast(`Previous state was ${result.previousHead.slice(0, 7)} — git reset --hard ${result.previousHead.slice(0, 7)} to undo`, { icon: '↩️' });
    }
    if (!result.fetched) {
      toast('Could not reach origin — reset to the last fetched state', { icon: '⚠️' });
    }
  }
  return result;
}

export async function runCleanupMergedBranches(repoPath, { branchName = null } = {}) {
  const result = await cleanupMergedBranches(repoPath, { silent: true, ...(branchName && { branches: [branchName] }) }).catch((err) => {
    toast.error(`${branchName ? `Delete ${branchName}` : 'Cleanup'} failed: ${err.message}`);
    return null;
  });
  if (!result) return null;

  const deleted = Array.isArray(result.deleted) ? result.deleted : [];
  const skipped = Array.isArray(result.skipped) ? result.skipped : [];
  const count = deleted.length;
  const removedWorktrees = deleted.filter((d) => d.worktree === 'removed').length;
  // Each entry already reads "<branch> (local: <why it survived>)" — the
  // answer to "why is this branch still here?", which a bare count isn't.
  const preserved = `${skipped.slice(0, 2).join('; ')}${skipped.length > 2 ? ` (+${skipped.length - 2} more)` : ''}`;
  if (count === 0) {
    if (branchName) {
      toast.error(skipped.length > 0 ? `Not deleted — ${preserved}` : `Not deleted — ${branchName} is no longer a merged branch`);
    } else {
      toast(
        skipped.length > 0 ? `No branches deleted — preserved ${preserved}` : 'No merged branches to clean up',
        { icon: skipped.length > 0 ? '⚠️' : 'ℹ️' },
      );
    }
    return { result, deleted, skipped, count, removedWorktrees };
  }
  if (branchName) {
    toast.success(`Deleted ${branchName}${removedWorktrees > 0 ? ' and its worktree' : ''}`);
  } else {
    const worktreeSuffix = removedWorktrees > 0
      ? ` and ${removedWorktrees} worktree${removedWorktrees === 1 ? '' : 's'}`
      : '';
    toast.success(`Cleaned up ${count} merged branch${count === 1 ? '' : 'es'}${worktreeSuffix}`);
  }
  if (skipped.length > 0) toast(`Preserved ${preserved}`, { icon: '⚠️' });
  return { result, deleted, skipped, count, removedWorktrees };
}
