import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PATHS,
  addTask,
  existsSyncMock,
  forceSpawnTask,
  getAgent,
  getAgentRecord,
  getAgents,
  getAllTasks,
  getTaskById,
  git,
  join,
  listWorktrees,
  recordTaskResumePointer,
  releaseRetryHold,
  resolveResumePointer,
  resumePointerMetadata,
  updateAgent,
  updateTask,
} from './agentWorktreeCleanup.testFixtures.js';

const DEAD_BRANCH = 'cos/task-1/agent-x';
const DEAD_TREE = join(PATHS.worktrees, 'agent-x');

describe('resolveResumePointer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    git.getDefaultBranch.mockResolvedValue('main');
    git.getWorktreeBranches.mockResolvedValue(new Set());
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    existsSyncMock.mockReturnValue(false);
  });

  // The incident shape: PortOS merges with `--rebase` by default, so a landed
  // branch has NEW SHAs and still reads as "ahead" of the default branch. Pointing
  // a retry at it would have it build on already-merged work.
  it('returns null for a rebase/squash-merged branch even though it reads as ahead', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    git.getBranchComparison.mockResolvedValue({ ahead: 6, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toBeNull();
  });

  it('fails OPEN (no resume) when the merged check errors', async () => {
    git.hasBranchMergeEvidence.mockRejectedValue(new Error('git exploded'));

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toBeNull();
  });

  it('returns null when the branch is still checked out in a worktree that is not the dead agent’s', async () => {
    // A dirty tree makes removeWorktree preserve the WORKTREE too, so the branch
    // stays claimed. `git worktree add` would fail "already checked out", which is
    // worse for the retry than starting clean.
    git.getWorktreeBranches.mockResolvedValue(new Set([DEAD_BRANCH]));
    git.getBranchComparison.mockResolvedValue({ ahead: 5, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
  });

  it('still resumes when a DIFFERENT branch is checked out elsewhere', async () => {
    git.getWorktreeBranches.mockResolvedValue(new Set(['main', 'cos/task-9/agent-z']));
    git.getBranchComparison.mockResolvedValue({ ahead: 2, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: null
    });
  });

  it('returns the branch when it holds commits the default branch does not', async () => {
    git.getBranchComparison.mockResolvedValue({ ahead: 3, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: null
    });
    expect(git.getBranchComparison).toHaveBeenCalledWith('/repo', 'main', DEAD_BRANCH);
  });

  it('returns null when the branch holds nothing to resume', async () => {
    git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toBeNull();
  });

  it('returns null for an absent branch (empty comparison), not a phantom resume', async () => {
    // An absent branch makes the rev-range invalid, so getBranchComparison comes
    // back with ahead: 0 rather than throwing.
    git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', 'cos/gone')).resolves.toBeNull();
  });

  it('returns null when git errors — never claims a resume it cannot substantiate', async () => {
    git.getBranchComparison.mockRejectedValue(new Error('not a git repository'));

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toBeNull();
  });

  it('returns null without touching git when the workspace or branch is missing', async () => {
    await expect(resolveResumePointer(null, DEAD_BRANCH)).resolves.toBeNull();
    await expect(resolveResumePointer('/repo', null)).resolves.toBeNull();
    expect(git.getBranchComparison).not.toHaveBeenCalled();
  });

  it('falls back to main when the default branch cannot be detected', async () => {
    git.getDefaultBranch.mockRejectedValue(new Error('no remote'));
    git.getBranchComparison.mockResolvedValue({ ahead: 1, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: null
    });
    expect(git.getBranchComparison).toHaveBeenCalledWith('/repo', 'main', DEAD_BRANCH);
  });

  // --- Worktree adoption (the server-restart shape) ---

  // Each adoption case varies exactly one of these; the rest is the shape of "a
  // worktree survived on this branch".
  function scriptSurvivingTree({ merged = false, ahead = 0, branch = DEAD_BRANCH, porcelain = ' M a.js\n' } = {}) {
    existsSyncMock.mockReturnValue(true);
    git.hasBranchMergeEvidence.mockResolvedValue(merged);
    git.getBranchComparison.mockResolvedValue({ ahead, commits: [], stats: {} });
    git.getBranch.mockResolvedValue(branch);
    git.getStatusPorcelain.mockResolvedValue(porcelain);
  }

  // The restart case: the run is killed mid-edit, so it has ZERO commits (the
  // branch reads as merged) and everything it did is uncommitted. Discarding that
  // tree is exactly the "redo the work" bug — adopt it instead.
  it('adopts the dead agent’s surviving worktree when it holds uncommitted work, even with no commits', async () => {
    scriptSurvivingTree({ merged: true, ahead: 0 });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: DEAD_TREE
    });
  });

  it('adopts a surviving worktree whose branch holds unmerged commits even when the tree is clean', async () => {
    scriptSurvivingTree({ merged: false, ahead: 2, porcelain: '' });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: DEAD_TREE
    });
  });

  // The landed-work guard has to survive the adopt path too, or a run reaped just
  // after its PR merged would hand its replacement the merged tree to build on.
  it('does NOT adopt when the branch’s commits already landed', async () => {
    scriptSurvivingTree({ merged: true, ahead: 4 });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
  });

  it('does NOT adopt a directory that has been repurposed onto another branch', async () => {
    scriptSurvivingTree({ ahead: 3, branch: 'some/other-branch' });
    git.getWorktreeBranches.mockResolvedValue(new Set());

    // Falls through to the branch-attach shape rather than handing over the tree.
    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: null
    });
  });

  it('returns null for a clean surviving worktree with nothing to contribute', async () => {
    scriptSurvivingTree({ merged: true, ahead: 0, porcelain: '' });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
  });

  // Same classifier removeWorktree uses to decide a tree is safe to delete — the
  // two must agree, or a tree it would have discarded reads as resumable work.
  it('treats lockfile-only churn as nothing to resume', async () => {
    scriptSurvivingTree({ merged: true, ahead: 0, porcelain: ' M package-lock.json\n' });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
  });

  // The ordinary shape — run finished, branch landed, tree already reaped — must
  // not pay for the branch comparison (two git subprocesses, one a whole-branch diff).
  it('bails before the branch comparison when nothing survived and the branch is merged', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
    expect(git.getBranchComparison).not.toHaveBeenCalled();
  });
});

describe('resolveTaskResumePatch / recordTaskResumePointer', () => {
  const agentMetadata = {
    isWorktree: true, sourceWorkspace: '/repo',
    worktreeBranch: DEAD_BRANCH, workspacePath: DEAD_TREE
  };

  beforeEach(() => {
    vi.clearAllMocks();
    git.getDefaultBranch.mockResolvedValue('main');
    git.getWorktreeBranches.mockResolvedValue(new Set());
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    git.getBranchComparison.mockResolvedValue({ ahead: 2, commits: [], stats: {} });
    existsSyncMock.mockReturnValue(false);
  });

  it('stamps the branch, the prior agent, and a null worktree path for a branch-only resume', async () => {
    const task = { id: 'task-1', taskType: 'user', metadata: {} };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: {
        existingBranch: DEAD_BRANCH,
        resumedFromAgentId: 'agent-x',
        resumeWorktreePath: null
      }
    }, 'user');
  });

  it('stamps the worktree path when the dead agent’s tree survived', async () => {
    existsSyncMock.mockReturnValue(true);
    git.getBranch.mockResolvedValue(DEAD_BRANCH);
    git.getStatusPorcelain.mockResolvedValue(' M a.js\n');
    const task = { id: 'task-1', taskType: 'user', metadata: {} };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: expect.objectContaining({ resumeWorktreePath: DEAD_TREE })
    }, 'user');
  });

  // The agent's own recorded path wins over the <worktrees>/<agentId> convention,
  // so an app-repo agent whose tree lives elsewhere is still found.
  it('looks for the tree at the path the agent recorded', async () => {
    existsSyncMock.mockReturnValue(true);
    git.getBranch.mockResolvedValue(DEAD_BRANCH);
    git.getStatusPorcelain.mockResolvedValue(' M a.js\n');

    await recordTaskResumePointer({
      task: { id: 'task-1', metadata: {} }, agentId: 'agent-x',
      agentMetadata: { ...agentMetadata, workspacePath: '/elsewhere/tree' }
    });

    expect(git.getBranch).toHaveBeenCalledWith('/elsewhere/tree');
  });

  it('records nothing when there is no leftover work', async () => {
    git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });

    await recordTaskResumePointer({ task: { id: 'task-1', metadata: {} }, agentId: 'agent-x', agentMetadata });

    expect(updateTask).not.toHaveBeenCalled();
  });

  // Attempt 1 left a resumable branch; attempt 2 landed it and then died. Leaving
  // the spent pointer would attach attempt 3 to the merged branch.
  it('CLEARS a spent pointer when a resuming task has nothing left to resume', async () => {
    git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });
    const task = { id: 'task-1', taskType: 'user', metadata: { resumedFromAgentId: 'agent-w', existingBranch: 'cos/old' } };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: { existingBranch: undefined, resumedFromAgentId: undefined, resumeWorktreePath: undefined, claimResumeInPlace: undefined }
    }, 'user');
  });

  // ...but a run that was never EVALUATED must not clear it. A resuming task whose
  // retry couldn't get a worktree (agentWorkspacePrep's degrade path) still has its
  // predecessor's tree sitting on disk for the attempt after this one.
  it('leaves the pointer alone when the run had no worktree to evaluate', async () => {
    const task = { id: 'task-1', taskType: 'user', metadata: { resumedFromAgentId: 'agent-w', existingBranch: 'cos/old' } };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata: { isWorktree: false } });

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('skips agents that never had a worktree, and persistent feature-agent worktrees', async () => {
    const task = { id: 'task-1', metadata: {} };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata: { isWorktree: false } });
    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata: { ...agentMetadata, isPersistentWorktree: true } });

    expect(updateTask).not.toHaveBeenCalled();
  });

  // Reasoning agents run in a worktree whose edits are deliberately thrown away —
  // resuming one would resurrect code the discard guarantee exists to drop.
  it('points a relaunched claim at the claim worktree the previous run already cut', async () => {
    const claimPath = '/mock/root/data/cos/worktrees/claim-portos-issue-42';
    listWorktrees.mockResolvedValue([
      { path: claimPath, branch: 'refs/heads/claim/issue-42' },
    ]);
    getAgents.mockResolvedValue([{ id: 'agent-old', status: 'paused', metadata: { workspacePath: '/repo' } }]);
    const task = {
      id: 'task-1', taskType: 'user',
      metadata: { claimFlow: true, claimTarget: '42' },
    };

    await recordTaskResumePointer({
      task, agentId: 'agent-old',
      agentMetadata: { isWorktree: false, workspacePath: '/repo' },
    });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: {
        existingBranch: 'claim/issue-42',
        resumedFromAgentId: 'agent-old',
        resumeWorktreePath: claimPath,
        claimResumeInPlace: true,
      },
    }, 'user');
  });

  it('leaves a claim relaunch clean when another paused agent is already in that worktree', async () => {
    const claimPath = '/mock/root/data/cos/worktrees/claim-portos-issue-42';
    listWorktrees.mockResolvedValue([{ path: claimPath, branch: 'refs/heads/claim/issue-42' }]);
    getAgents.mockResolvedValue([{ id: 'agent-other', status: 'paused', metadata: { workspacePath: claimPath } }]);

    await recordTaskResumePointer({
      task: { id: 'task-1', metadata: { claimFlow: true, claimTarget: '42' } },
      agentId: 'agent-old',
      agentMetadata: { isWorktree: false, workspacePath: '/repo' },
    });

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('skips throwaway (discardWorktree) tasks', async () => {
    const task = { id: 'task-1', metadata: { discardWorktree: true } };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata });

    expect(updateTask).not.toHaveBeenCalled();
  });
});

// The shared post-cleanup gate every spawn mode calls (#3368, #3373). Direct-CLI
// and TUI runs used to skip this entirely, so a failed run's preserved branch was
// never pointed at and its retry redid the work from scratch. It now also RELEASES
// the retry hold the failure verdict armed, so the task becomes spawnable and
// pointed in one write.
describe('releaseRetryHold', () => {
  const agentMetadata = {
    isWorktree: true, sourceWorkspace: '/repo',
    worktreeBranch: DEAD_BRANCH, workspacePath: DEAD_TREE
  };
  const task = () => ({ id: 'task-1', taskType: 'user', metadata: {} });

  beforeEach(() => {
    vi.clearAllMocks();
    git.getDefaultBranch.mockResolvedValue('main');
    git.getWorktreeBranches.mockResolvedValue(new Set());
    git.getBranch.mockResolvedValue(DEAD_BRANCH);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    git.getBranchComparison.mockResolvedValue({ ahead: 2, commits: [], stats: {} });
    existsSyncMock.mockReturnValue(false);
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'pending' });
    getAgentRecord.mockResolvedValue({ metadata: agentMetadata });
  });

  it.each([true, false])('retains a Deep checkpoint pointer after cleanup even when success=%s, without auto-resuming', async success => {
    const selected = { ...task(), metadata: { auditDepth: 'deep' } };
    getTaskById.mockResolvedValue({ id: selected.id, status: 'in_progress', metadata: {
      auditDepth: 'deep', retryPendingCleanup: 'agent-x',
    } });
    await releaseRetryHold({ agentId: 'agent-x', task: selected, success, agentMetadata });
    expect(updateTask).toHaveBeenCalledWith('task-1', {
      status: 'blocked', metadata: expect.objectContaining({ existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: null, retryPendingCleanup: undefined, blockedCategory: 'deep-audit-partial' }),
    }, 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-x' } });
    updateTask.mockClear();
    getTaskById.mockResolvedValue({ id: selected.id, status: 'in_progress', metadata: {
      retryPendingCleanup: 'agent-new',
    } });
    await releaseRetryHold({ agentId: 'agent-x', task: selected, success, agentMetadata });
    expect(updateTask).not.toHaveBeenCalled();
  });

  // The direct-CLI / TUI shape: neither spawn path holds the agent record, so the
  // helper has to read it for the worktree fields — via the transcript-free
  // `getAgentRecord`, since a long TUI run's output.txt is megabytes.
  it('never lets an older completion replace the current decision owner resume pointer', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: {
      blockedCategory: 'task-approval', blockedAt: 'now', deliveryDecisionAgentId: 'agent-new',
    } });
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('fences runtime pointer preparation to the caller’s observed task and inactive owner', async () => {
    const observed = { ...task(), description: 'Original', priority: 'HIGH', status: 'blocked', metadata: {
      blockedCategory: 'runtime-verification', blockedAt: 'now', deliveryDecisionAgentId: 'agent-x', totalSpawnCount: '1',
    } };
    getTaskById.mockResolvedValue({ ...observed, description: 'Concurrent edit' });
    const recoveryOwner = { id: 'agent-x', startedAt: 'start', requireInactive: true };
    await releaseRetryHold({ agentId: 'agent-x', task: observed, success: false, agentMetadata: {}, recoveryOwner });
    expect(updateTask).toHaveBeenCalledWith('task-1', expect.anything(), 'user', expect.objectContaining({
      recoveryOwner, expectedTask: { description: observed.description, priority: observed.priority, metadata: observed.metadata },
    }));
  });

  it.each(['task-approval', 'task-recovery-exhausted', 'task-blocked-wait'])('records a first attempt resume pointer for %s without dispatching it', async blockedCategory => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: { blockedCategory, blockedAt: 'now', deliveryDecisionAgentId: 'agent-x' } });
    git.getWorktreeBranches.mockResolvedValue(new Set([DEAD_BRANCH]));
    existsSyncMock.mockReturnValue(true);
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
    expect(updateTask).toHaveBeenCalledWith('task-1', { metadata: expect.objectContaining({
      existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: DEAD_TREE,
    }) }, 'user', { expectedStatus: 'blocked', expectedMetadata: { blockedCategory, blockedAt: 'now', deliveryDecisionAgentId: 'agent-x' } });
  });

  it.each(['internal-dependency', 'internal-dependency-unverified'])('records a resume pointer for %s when deliveryDecisionAgentId matches', async blockedCategory => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: { blockedCategory, blockedAt: 'now', deliveryDecisionAgentId: 'agent-x' } });
    git.getWorktreeBranches.mockResolvedValue(new Set([DEAD_BRANCH]));
    existsSyncMock.mockReturnValue(true);
    const patch = await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
    expect(patch).toEqual({
      existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: DEAD_TREE,
    });
    expect(updateTask).toHaveBeenCalledWith('task-1', { metadata: patch }, 'user', {
      expectedStatus: 'blocked', expectedMetadata: { blockedCategory, blockedAt: 'now', deliveryDecisionAgentId: 'agent-x' },
    });
  });

  it('retains an already-merged checkout for runtime verification and never makes it pending', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: {
      blockedCategory: 'runtime-verification', blockedAt: 'now', deliveryDecisionAgentId: 'agent-x',
    } });
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    git.getBranch.mockResolvedValue(DEAD_BRANCH);
    existsSyncMock.mockReturnValue(true);
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
    expect(updateTask).toHaveBeenCalledWith('task-1', { metadata: {
      existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: DEAD_TREE,
      runtimeVerificationReadyAgentId: 'agent-x',
    } }, 'user', expect.objectContaining({ expectedStatus: 'blocked' }));
    updateTask.mockClear();
    git.getBranch.mockResolvedValue('another-owner');
    await expect(releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata }))
      .rejects.toThrow('checkout identity');
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('records the pointer for a failed run whose task is still pending', async () => {
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(getAgentRecord).toHaveBeenCalledWith('agent-x');
    expect(getAgent).not.toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: { existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: null }
    }, 'user');
  });

  // A task that exhausted its retry budget is waiting on a human — a pointer there
  // is dead metadata `updateTask` has to strip again on the next terminal write.
  it('records nothing when the task is already blocked', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked' });

    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('records nothing on a successful run', async () => {
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: true });

    expect(getTaskById).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  // "I couldn't read the status" is not "the status is pending" — guessing would
  // stamp a pointer on a blocked task, which a later reviveBlockedTask would then
  // resurrect as a live pointer to a branch nobody vetted.
  it('records nothing when the task status is unreadable', async () => {
    getTaskById.mockRejectedValue(new Error('read failed'));

    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('records nothing when the task was deleted mid-run', async () => {
    getTaskById.mockResolvedValue(null);

    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(updateTask).not.toHaveBeenCalled();
  });

  // Records written before the status field existed read as pending.
  it('treats a status-less legacy task record as pending', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1' });

    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(updateTask).toHaveBeenCalled();
  });

  // The runner path already holds the agent record; passing it spares a re-read.
  it('uses caller-supplied agent metadata instead of re-reading the record', async () => {
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

    expect(getAgentRecord).not.toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalled();
  });

  it('is a no-op without an agent id or a task id', async () => {
    await releaseRetryHold({ agentId: '', task: task(), success: false });
    await releaseRetryHold({ agentId: 'agent-x', task: { metadata: {} }, success: false });

    expect(getTaskById).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  // The #3373 shape. The failure verdict left the task `in_progress` + held; the
  // flip to `pending` and the pointer MUST be the same write, or a dequeue between
  // them claims the retry with no pointer and restarts from scratch.
  describe('a held task (#3373)', () => {
    const heldTask = { id: 'task-1', status: 'in_progress', metadata: { retryPendingCleanup: 'agent-x', retryPendingSince: new Date().toISOString() } };

    it('joins the exact existing merge coordinator instead of starting a competing original-task retry', async () => {
      const original = { ...heldTask, description: 'Deliver the change', priority: 'MEDIUM',
        metadata: { ...heldTask.metadata, app: 'demo', failureCount: 1, totalSpawnCount: 1 } };
      getTaskById.mockResolvedValue(original);
      getAllTasks.mockResolvedValueOnce({ cos: { tasks: [{ id: 'follow-up', status: 'in_progress', metadata: {
        reviewLoopFollowUp: 'true', sourceAgentId: 'agent-x', sourceTaskId: original.id,
        reviewLoopPRBranch: DEAD_BRANCH, reviewLoopPRUrl: 'https://github.com/example/repo/pull/7', app: 'demo', prCompletion: 'merge-on-green',
      } }] } });
      getAgentRecord.mockResolvedValue({ id: 'agent-x', taskId: original.id, status: 'completed',
        result: { success: false, executionSuccess: true }, metadata: agentMetadata });
      await releaseRetryHold({ agentId: 'agent-x', task: original, success: false, agentMetadata });
      expect(updateTask).toHaveBeenCalledOnce();
      expect(updateTask).toHaveBeenCalledWith(original.id, { status: 'in_progress', metadata: expect.objectContaining({
        deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-x', deliveryFollowUpTaskId: 'follow-up',
        retryPendingCleanup: undefined,
      }) }, 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.objectContaining({ metadata: original.metadata }) }));
      expect(updateAgent).toHaveBeenCalledWith('agent-x', { result: { success: false, executionSuccess: true, cleanupPending: true } });
      expect(addTask).not.toHaveBeenCalled();
      expect(forceSpawnTask).not.toHaveBeenCalled();
    });

    it('refuses ambiguous same-deliverable follow-up ownership without releasing another retry', async () => {
      getTaskById.mockResolvedValue({ ...heldTask, metadata: { ...heldTask.metadata, app: 'demo' } });
      const metadata = { reviewLoopFollowUp: true, sourceAgentId: 'agent-x', sourceTaskId: heldTask.id,
        reviewLoopPRBranch: DEAD_BRANCH, reviewLoopPRUrl: 'https://github.com/example/repo/pull/7', app: 'demo' };
      getAllTasks.mockResolvedValueOnce({ cos: { tasks: [
        { id: 'one', status: 'pending', metadata }, { id: 'two', status: 'in_progress', metadata },
      ] } });
      await expect(releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata }))
        .rejects.toThrow('Multiple delivery follow-up owners');
      expect(updateTask).not.toHaveBeenCalled();
      expect(updateAgent).not.toHaveBeenCalled();
    });

    it('does not join a different source generation or app merely because the branch matches', async () => {
      getTaskById.mockResolvedValue({ ...heldTask, metadata: { ...heldTask.metadata, app: 'demo' } });
      getAllTasks.mockResolvedValueOnce({ cos: { tasks: [{ id: 'other', status: 'in_progress', metadata: {
        reviewLoopFollowUp: true, sourceAgentId: 'other-agent', sourceTaskId: heldTask.id,
        reviewLoopPRBranch: DEAD_BRANCH, reviewLoopPRUrl: 'https://github.com/example/repo/pull/7', app: 'other-app',
      } }] } });
      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
      expect(updateTask).toHaveBeenCalledWith(heldTask.id, expect.objectContaining({ status: 'pending' }), 'user', expect.any(Object));
      expect(updateAgent).not.toHaveBeenCalled();
    });

    it('flips to pending WITH the pointer and the cleared marker in one updateTask', async () => {
      getTaskById.mockResolvedValue(heldTask);

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).toHaveBeenCalledTimes(1);
      expect(updateTask).toHaveBeenCalledWith('task-1', {
        status: 'pending',
        metadata: {
          existingBranch: DEAD_BRANCH,
          resumedFromAgentId: 'agent-x',
          resumeWorktreePath: null,
          retryPendingCleanup: undefined,
          retryPendingSince: undefined,
        }
      }, 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-x' } });
    });

    // Nothing survived cleanup — the task still has to become spawnable, it just
    // starts clean. Releasing the hold is NOT conditional on having a pointer.
    it('still releases the hold when there is nothing left to resume', async () => {
      getTaskById.mockResolvedValue(heldTask);
      git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).toHaveBeenCalledWith('task-1', {
        status: 'pending',
        metadata: { retryPendingCleanup: undefined, retryPendingSince: undefined }
      }, 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-x' } });
    });

    // A hold armed before the marker carried an id (legacy shape) is releasable by
    // whoever finds it, and the markdown round-trip stores booleans as strings.
    it('recognizes an unattributed hold after a markdown round-trip', async () => {
      getTaskById.mockResolvedValue({ ...heldTask, metadata: { retryPendingCleanup: 'true' } });

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'true' } });
    });

    // The whole point of stamping the owner: attempt A's slow cleanup lands after
    // attempt B failed and armed ITS hold. Releasing here would make the task
    // spawnable while B's cleanup is still resolving B's pointer.
    it('does not release a hold armed by a later attempt', async () => {
      getTaskById.mockResolvedValue({ ...heldTask, metadata: { retryPendingCleanup: 'agent-later' } });

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).not.toHaveBeenCalled();
    });

    // The orphan sweep got there first and already requeued + cleared the hold, or
    // the retry has since spawned. Either way this run no longer owns the task.
    it('writes nothing when the hold is gone and the task is in_progress again', async () => {
      getTaskById.mockResolvedValue({ id: 'task-1', status: 'in_progress', metadata: {} });

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).not.toHaveBeenCalled();
    });

    // A late release must never REOPEN a task that has since gone terminal —
    // user-terminated, budget-exhausted, or completed by a recovery path.
    it('never flips a blocked or completed task, even one carrying a stale marker', async () => {
      getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: { retryPendingCleanup: 'agent-x' } });
      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      getTaskById.mockResolvedValue({ id: 'task-1', status: 'completed', metadata: { retryPendingCleanup: 'agent-x' } });
      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).not.toHaveBeenCalled();
    });

    // The hold stays on disk, so the orphan sweep can finish the transition.
    it('leaves the task held when the release write fails', async () => {
      getTaskById.mockResolvedValue(heldTask);
      updateTask.mockResolvedValueOnce({ error: 'Task file not found' });

      await expect(releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata }))
        .resolves.toEqual({});
    });
  });
});

describe('resumePointerMetadata', () => {
  it('sets the three keys a retry needs to resume', () => {
    expect(resumePointerMetadata({ branchName: 'cos/b', worktreePath: '/t' }, 'agent-x', { metadata: {} })).toEqual({
      existingBranch: 'cos/b', resumedFromAgentId: 'agent-x', resumeWorktreePath: '/t'
    });
  });

  // Attempt 1 left a resumable branch; attempt 2 landed it. Leaving the stale
  // pointer would attach attempt 3 to already-merged work.
  it('clears a pointer this mechanism wrote once there is nothing left to resume', () => {
    expect(resumePointerMetadata(null, 'agent-y', { metadata: { resumedFromAgentId: 'agent-x' } })).toEqual({
      existingBranch: undefined, resumedFromAgentId: undefined, resumeWorktreePath: undefined, claimResumeInPlace: undefined
    });
  });

  // The review-loop follow-up sets existingBranch itself and has no resumedFrom
  // marker — clearing it would strand the follow-up off its own PR branch.
  it('leaves a foreign existingBranch alone', () => {
    expect(resumePointerMetadata(null, 'agent-y', { metadata: { existingBranch: 'cos/pr-branch' } })).toEqual({});
  });
});
