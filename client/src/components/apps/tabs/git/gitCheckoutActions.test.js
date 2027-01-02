import { describe, it, expect, vi, beforeEach } from 'vitest';

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('../../../ui/Toast', () => ({ default: toast }));
vi.mock('../../../../services/apiGit.js', () => ({
  updateBranches: vi.fn(),
  pushAllBranches: vi.fn(),
  rebaseAndPushDefaultBranch: vi.fn(),
  resetToDefaultBranch: vi.fn(),
  cleanupMergedBranches: vi.fn(),
}));
vi.mock('../../../../services/apiAgents.js', () => ({
  addCosTask: vi.fn(),
  forceCosEvaluate: vi.fn(),
  triggerCosOnDemandTask: vi.fn(),
}));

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
import {
  deriveGitCheckoutFlags,
  runFetchBranches,
  runPushAllBranches,
  runRebaseAndPush,
  queueAppPullRequestAgent,
  queueBranchReconcileAgent,
  runResetToDefault,
  runCleanupMergedBranches,
} from './gitCheckoutActions.js';

beforeEach(() => {
  vi.clearAllMocks();
  forceCosEvaluate.mockResolvedValue({ success: true });
});

describe('deriveGitCheckoutFlags', () => {
  it('marks a clean, synced default branch with no pending operations as no-op for PR and reset', () => {
    const flags = deriveGitCheckoutFlags({
      isRepo: true,
      branch: 'main',
      baseBranch: 'main',
      status: { clean: true, files: [] },
      originComparison: { ahead: 0, behind: 0 },
      pendingOperations: [],
    }, [
      { name: 'main', current: true, tracking: 'origin/main', ahead: 0, behind: 0, merged: false },
      { name: 'feat/done', current: false, tracking: null, ahead: 0, behind: 0, merged: true, worktree: true },
    ]);

    expect(flags.nothingForPullRequest).toBe(true);
    expect(flags.nothingToReset).toBe(true);
    expect(flags.hasPushableBranches).toBe(false);
    expect(flags.localMergedCount).toBe(1);
    expect(flags.localWorktreeMergedCount).toBe(1);
  });

  it('keeps reset enabled when pendingOperations is missing or non-empty and counts only tracked dirt', () => {
    const flags = deriveGitCheckoutFlags({
      isRepo: true,
      branch: 'main',
      baseBranch: 'main',
      status: {
        clean: false,
        files: [
          { path: 'a.js', status: 'modified' },
          { path: 'tmp.txt', status: 'untracked' },
        ],
      },
      originComparison: { ahead: 2, behind: 0 },
      pendingOperations: ['rebase'],
    }, [
      { name: 'feat/local', current: false, tracking: 'origin/feat/local', ahead: 1, worktree: false },
      { name: 'feat/wt', current: false, tracking: 'origin/feat/wt', ahead: 3, worktree: true },
    ]);

    expect(flags.dirtyCount).toBe(1);
    expect(flags.aheadOfOrigin).toBe(true);
    expect(flags.nothingForPullRequest).toBe(false);
    expect(flags.nothingToReset).toBe(false);
    expect(flags.pushableBranches.map((b) => b.name)).toEqual(['feat/local']);
  });
});

describe('git checkout action runners', () => {
  it('toasts branch fetch outcomes accurately', async () => {
    updateBranches.mockResolvedValueOnce({ currentBranch: 'main', main: 'updated' });
    await runFetchBranches('/repo');
    expect(toast.success).toHaveBeenCalledWith('Branch update results — main: updated');

    updateBranches.mockResolvedValueOnce({ currentBranch: 'main', main: 'failed' });
    await runFetchBranches('/repo');
    expect(toast.error).toHaveBeenCalledWith('Branch update results — main: failed');

    updateBranches.mockResolvedValueOnce({ currentBranch: 'main', main: 'skipped-dirty' });
    await runFetchBranches('/repo');
    expect(toast).toHaveBeenCalledWith('Branch update results — main: skipped-dirty');
  });

  it('toasts push-all summaries including failures and timeouts', async () => {
    pushAllBranches.mockResolvedValueOnce({ success: true, pushed: 2 });
    await runPushAllBranches('/repo');
    expect(toast.success).toHaveBeenCalledWith('Pushed 2 branches');

    pushAllBranches.mockResolvedValueOnce({
      success: false,
      results: {
        a: { success: true },
        b: { success: false, timedOut: true },
        c: { success: false, notAttempted: true },
      },
    });
    await runPushAllBranches('/repo');
    expect(toast.error).toHaveBeenCalledWith('Push timed out for: b. Not attempted: c. Pushed: a');
  });

  it('runs rebase and push and surfaces success or error', async () => {
    rebaseAndPushDefaultBranch.mockResolvedValueOnce({ success: true, branch: 'main' });
    await runRebaseAndPush('/repo');
    expect(toast.success).toHaveBeenCalledWith('Rebased and pushed main');

    rebaseAndPushDefaultBranch.mockRejectedValueOnce(new Error('conflict'));
    await runRebaseAndPush('/repo');
    expect(toast.error).toHaveBeenCalledWith('conflict');
  });

  it('queues pull request and branch reconcile agents and triggers evaluation', async () => {
    addCosTask.mockResolvedValue({ id: 'task-1' });
    await queueAppPullRequestAgent({ appId: 'app-a', appName: 'Alpha', repoPath: '/repos/alpha' });
    expect(addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      app: 'app-a',
      workflow: 'app-checkout-pr',
      prCompletion: 'review-then-merge',
    }), { silent: true });
    expect(forceCosEvaluate).toHaveBeenCalledTimes(1);

    triggerCosOnDemandTask.mockResolvedValue({ success: true });
    await queueBranchReconcileAgent({ appId: 'app-a', appName: 'Alpha' });
    expect(triggerCosOnDemandTask).toHaveBeenCalledWith('branch-reconcile', 'app-a', { silent: true });
    expect(forceCosEvaluate).toHaveBeenCalledTimes(2);
  });

  it('toasts reset recovery SHA, cleared ops, and offline fetch notice', async () => {
    resetToDefaultBranch.mockResolvedValue({
      success: true,
      branch: 'main',
      previousBranch: 'feat/old',
      previousHead: 'abcdef1234567890',
      discardedFiles: 2,
      clearedOperations: ['rebase'],
      fetched: false,
    });
    await runResetToDefault('/repo');
    expect(toast.success).toHaveBeenCalledWith('Reset to origin/main from feat/old — discarded 2 file changes');
    expect(toast).toHaveBeenCalledWith('Also cleared an in-progress rebase', { icon: '🧹' });
    expect(toast).toHaveBeenCalledWith('Previous state was abcdef1 — git reset --hard abcdef1 to undo', { icon: '↩️' });
    expect(toast).toHaveBeenCalledWith('Could not reach origin — reset to the last fetched state', { icon: '⚠️' });
  });

  it('reports deleted and preserved branches during cleanup', async () => {
    cleanupMergedBranches.mockResolvedValue({
      deleted: [{ name: 'feat/a', local: 'deleted', remote: 'deleted', worktree: 'removed' }],
      skipped: ['feat/b (dirty)'],
    });
    const outcome = await runCleanupMergedBranches('/repo');
    expect(outcome.count).toBe(1);
    expect(outcome.removedWorktrees).toBe(1);
    expect(toast.success).toHaveBeenCalledWith('Cleaned up 1 merged branch and 1 worktree');
    expect(toast).toHaveBeenCalledWith('Preserved feat/b (dirty)', { icon: '⚠️' });
  });
});
