import { afterEach, describe, expect, it } from 'vitest';
import {
  addTask,
  cleanupAgentWorktree,
  execGitMock,
  findMergeRequestForBranchMock,
  findPullRequestForBranchMock,
  forceSpawnTask,
  getAgent,
  getTaskById,
  git,
  mockWorktreeAgent,
  removeWorktree,
  resolveForgeForRepoMock,
  updateAgent,
  usePrCreationDefaults,
  validatePublication,
  verifyPrClaimMock,
} from './agentWorktreeCleanup.testFixtures.js';

describe('cleanupAgentWorktree - PR-creation path', () => {
  usePrCreationDefaults();

  it.each([true, false])('preserves only an accepted runtime prerequisite when accepted=%s', async accepted => {
    getAgent.mockResolvedValue({ ...mockWorktreeAgent(), result: { success: false,
      taskOutcome: { status: 'blocked', recovery: { mode: 'runtime' } } } });
    getTaskById.mockResolvedValue({ id: 'task-runtime', metadata: accepted ? {
      runtimeVerificationId: 'task-runtime:agent-runtime', runtimeVerification: { agentId: 'agent-runtime' },
    } : {} });
    await cleanupAgentWorktree('agent-runtime', false, { originalTask: { id: 'task-runtime', metadata: { discardWorktree: true } } });
    if (accepted) expect(removeWorktree).not.toHaveBeenCalled();
    else expect(removeWorktree).toHaveBeenCalled();
    expect(git.push).not.toHaveBeenCalled();
  });

  it('preserves the checkout while its own branch waits for GitHub checks, even when discard is requested', async () => {
    const startedAt = '2026-01-01T00:00:00.000Z';
    const agent = mockWorktreeAgent();
    const recovery = { mode: 'github-ci', targets: [{ branch: agent.metadata.worktreeBranch }] };
    getAgent.mockResolvedValue({ ...agent, taskId: 'ci-task', startedAt,
      result: { success: false, taskOutcome: { status: 'blocked', recovery } } });
    getTaskById.mockResolvedValue({ id: 'ci-task', metadata: {
      githubCiWait: { sourceAgentId: 'ci-agent', sourceStartedAt: startedAt },
      taskOutcome: { status: 'blocked', recovery },
    } });
    await cleanupAgentWorktree('ci-agent', false, { originalTask: { id: 'ci-task', metadata: { discardWorktree: true } } });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it.each([
    ['waiting', 'blocked', true], ['ready', 'pending', true], ['ready', 'in_progress', true],
    ['waiting', 'blocked', false], ['ready', 'completed', true],
  ])('preserves only the exact accepted investigator checkout at %s/%s (bound=%s)', async (phase, status, bound) => {
    const startedAt = '2026-01-01T00:00:00.000Z';
    getAgent.mockResolvedValue({ ...mockWorktreeAgent({ instanceId: 'fixture-local' }), id: 'waiting-agent',
      taskId: 'waiting-task', startedAt, result: { success: false,
        taskOutcome: { status: 'blocked', recovery: { mode: 'dependency-wait' } } } });
    getTaskById.mockResolvedValue({ id: 'waiting-task', taskType: 'internal', status, metadata: {
      blockedSystemRecovery: true, preserveOriginalBudget: true, investigationDependencyWait: {
        version: 1, phase, sourceAgentId: bound ? 'waiting-agent' : 'another-generation', sourceStartedAt: startedAt,
        instanceId: 'fixture-local',
      },
    } });
    // Deliberately stale caller data must not discard a server-accepted wait.
    await cleanupAgentWorktree('waiting-agent', false, { originalTask: { id: 'waiting-task', metadata: { discardWorktree: true } } });
    if (bound && status !== 'completed') expect(removeWorktree).not.toHaveBeenCalled();
    else expect(removeWorktree).toHaveBeenCalled();
    expect(git.push).not.toHaveBeenCalled();
  });

  it('publishes only after PortOS validation succeeds and persists that distinct outcome', async () => {
    validatePublication.mockResolvedValue({ status: 'passed', head: 'verified-head' });
    git.push.mockImplementation(async () => {
      expect(updateAgent).toHaveBeenLastCalledWith('validated-publication', { metadata: { publicationValidation: { status: 'passed', head: 'verified-head' } } });
    });
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });
    await cleanupAgentWorktree('validated-publication', true, {
      prCreation: 'always', prCompletion: 'leave-open', originalTask: { metadata: { app: 'portos-default' } },
    });
    expect(git.push).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(String), { skipHook: true });
    expect(git.createPR).toHaveBeenCalledOnce();
    git.push.mockReset();
  });

  it('preserves work in sibling cleanup when recording validation cannot start', async () => {
    updateAgent.mockRejectedValueOnce(new Error('agent store unavailable'));
    const task = { metadata: { app: 'portos-default' } };
    const warnings = await cleanupAgentWorktree('unrecordable-publication', true, { prCreation: 'always', originalTask: task });
    expect(warnings.join(' ')).toContain('could not be recorded');
    await cleanupAgentWorktree('unrecordable-publication', true, { originalTask: { metadata: { discardWorktree: true } } });
    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('preserves a blocked publication across later cleanup attempts without pushing or removing work', async () => {
    getAgent.mockResolvedValue(mockWorktreeAgent());
    validatePublication.mockResolvedValue({ status: 'blocked', reason: 'pregate-nonzero', exitCode: 1 });
    const warnings = await cleanupAgentWorktree('blocked-publication', true, {
      prCreation: 'always', originalTask: { metadata: { app: 'portos-default' } },
    });
    expect(warnings.join(' ')).toContain('pregate-nonzero');
    expect(updateAgent).toHaveBeenLastCalledWith('blocked-publication', { metadata: { publicationValidation: expect.objectContaining({ status: 'blocked' }) } });
    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
    getAgent.mockResolvedValue(mockWorktreeAgent({ publicationValidation: { status: 'blocked', reason: 'pregate-nonzero' } }));
    await cleanupAgentWorktree('blocked-publication', true, { originalTask: { metadata: { discardWorktree: true } } });
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(validatePublication).toHaveBeenCalledTimes(1);
  });

  it('cleans an already merged exact head after a cleanup-only incomplete result without a cognitive follow-up', async () => {
    findPullRequestForBranchMock.mockResolvedValue({ status: 'found', detail: 'MERGED',
      headRefOid: '1'.repeat(40), url: 'https://github.com/test/repo/pull/78' });
    execGitMock.mockResolvedValue({ exitCode: 0, stdout: `${'1'.repeat(40)}\n`, stderr: '' });
    removeWorktree.mockResolvedValue({ removed: true, merged: false, warnings: [] });
    const warnings = await cleanupAgentWorktree('agent-1', false, { prCreation: 'if-missing',
      originalTask: { id: 'original', metadata: { prCompletion: 'review-then-merge' } } });
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
    expect(addTask).not.toHaveBeenCalled();
    expect(forceSpawnTask).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
    findPullRequestForBranchMock.mockReset().mockResolvedValue({ status: 'unavailable' });
    execGitMock.mockReset().mockResolvedValue({ exitCode: 128, stdout: '', stderr: '' });
  });

  it('retires a failed GitLab run whose exact head is already merged as delivered without asking GitHub', async () => {
    resolveForgeForRepoMock.mockResolvedValue({ cli: 'glab', env: null });
    findMergeRequestForBranchMock.mockResolvedValue({ status: 'found', detail: 'merged', headRefOid: '2'.repeat(40),
      url: 'https://gitlab.example.com/team/repo/-/merge_requests/2' });
    execGitMock.mockResolvedValue({ exitCode: 0, stdout: `${'2'.repeat(40)}\n`, stderr: '' });
    removeWorktree.mockResolvedValue({ removed: true, merged: false, warnings: [] });
    try {
      const warnings = await cleanupAgentWorktree('agent-1', false, { prCreation: 'if-missing',
        originalTask: { id: 'original', metadata: { prCompletion: 'review-then-merge' } } });
      expect(findPullRequestForBranchMock).not.toHaveBeenCalled();
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
      expect(addTask).not.toHaveBeenCalled();
      expect(warnings).toEqual([]);
    } finally {
      resolveForgeForRepoMock.mockResolvedValue({ cli: 'gh', env: process.env, host: 'github.com', owner: null, account: null });
      findMergeRequestForBranchMock.mockResolvedValue({ status: 'unavailable' });
      execGitMock.mockReset().mockResolvedValue({ exitCode: 128, stdout: '', stderr: '' });
    }
  });

  it.each([true, false])('verifies a server-created draft before completing cleanup: %s', async ok => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });
    verifyPrClaimMock.mockResolvedValue({ ok, branch: 'cos/task-abc123', category: ok ? null : 'pr-disposition' });
    const originalTask = { metadata: { prCompletion: 'draft', openPR: true } };
    const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', originalTask });
    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ draft: true }));
    expect(verifyPrClaimMock).toHaveBeenCalledWith(expect.objectContaining({ task: originalTask, prExpected: true }));
    expect(addTask).not.toHaveBeenCalled();
    if (ok) expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
    else {
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(warnings.join(' ')).toContain('Draft PR disposition could not be verified');
    }
  });

  it('should run PR flow when prCreation is always and success is true', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

    expect(git.push).toHaveBeenCalledWith('/mock/root/data/cos/worktrees/agent-1', 'cos/task-abc123', { skipHook: false });
    expect(git.createPR).toHaveBeenCalledWith('/mock/root/data/cos/worktrees/agent-1', {
      title: 'Test task',
      body: expect.stringContaining('Summary'),
      base: 'main',
      head: 'cos/task-abc123'
    });
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
  });

  it('passes saved scanner observations independently of a truncated successful audit summary', async () => {
    const securityScan = { source: 'runner', sequence: 4, status: 'failed', exitCode: 2 };
    const securityScanControl = { status: 'interrupted', cleanup: 'unconfirmed' };
    getAgent.mockResolvedValue(mockWorktreeAgent({ securityScan, securityScanControl }));
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });
    const agentOutput = 'Summary '.repeat(512) + '\n…[truncated]';
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', agentOutput });
    expect(git.generatePRDescription).toHaveBeenCalledWith(expect.any(String), 'main', 'cos/task-abc123', agentOutput, securityScan, securityScanControl);
  });

  it('should call removeWorktree with merge: false after successful push and PR', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/2' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(removeWorktree).toHaveBeenCalledWith(
      'agent-1',
      '/mock/workspace',
      'cos/task-abc123',
      { merge: false }
    );
  });

  it('should preserve worktree when push fails (no removeWorktree call)', async () => {
    git.push.mockRejectedValue(new Error('push rejected'));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

    expect(git.push).toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should preserve worktree when createPR returns { success: false }', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: false, error: 'PR already exists' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

    expect(git.createPR).toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  describe('createPR fails with "No commits between"', () => {
    const PUSHED = '2'.repeat(40);
    const noCommits = () => {
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: false, error: 'GraphQL: No commits between main and cos/task-abc123 (createPullRequest)' });
    };
    const pushedHead = (stdout) => execGitMock.mockResolvedValueOnce({ exitCode: stdout ? 0 : 128, stdout, stderr: '' });
    afterEach(() => execGitMock.mockReset().mockResolvedValue({ exitCode: 128, stdout: '', stderr: '' }));

    it('silently cleans up the worktree and deletes the remote branch at the head it pushed', async () => {
      noCommits();
      pushedHead(`${PUSHED}\n`);
      git.deleteBranch.mockResolvedValueOnce({ branch: 'cos/task-abc123', results: { remote: 'deleted' } });

      const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

      expect(git.createPR).toHaveBeenCalled();
      expect(execGitMock).toHaveBeenCalledWith(['rev-parse', '--verify', 'refs/heads/cos/task-abc123^{commit}'],
        '/mock/root/data/cos/worktrees/agent-1', { ignoreExitCode: true });
      // Agent made no changes — delete remote branch and clean up silently without a warning
      expect(git.deleteBranch).toHaveBeenCalledWith('/mock/workspace', 'cos/task-abc123', { remote: true, expectedRemoteHead: PUSHED });
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
      expect(warnings).toHaveLength(0);
    });

    it('keeps a remote branch that moved after the agent pushed and reports it', async () => {
      noCommits();
      pushedHead(`${PUSHED}\n`);
      git.deleteBranch.mockResolvedValueOnce({ branch: 'cos/task-abc123', results: { remote: 'failed: remote branch head changed' } });

      const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

      expect(git.deleteBranch).toHaveBeenCalledWith('/mock/workspace', 'cos/task-abc123', { remote: true, expectedRemoteHead: PUSHED });
      expect(warnings).toEqual(['Remote branch cos/task-abc123 kept: failed: remote branch head changed']);
      // The empty local worktree still goes; only origin's moved branch survives.
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
    });

    it('never deletes the remote branch without the pushed head to lease on', async () => {
      noCommits();
      pushedHead('');

      const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

      expect(git.deleteBranch).not.toHaveBeenCalled();
      expect(warnings).toEqual(['Remote branch cos/task-abc123 kept: pushed head unavailable']);
    });
  });

  it('should use auto-merge path when prCreation is never (success)', async () => {
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never' });

    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: true });
  });

  it('should use auto-merge path when prCreation is not provided (defaults to never)', async () => {
    await cleanupAgentWorktree('agent-1', true);

    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: true });
  });

  it('should skip PR flow when prCreation is always but success is false', async () => {
    await cleanupAgentWorktree('agent-1', false, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    // Falls through to auto-merge path with merge: false (failure cleanup). A
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
  });

  it('should use baseBranch as PR base (not devBranch, since worktrees are created from baseBranch)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/3' });
    git.getRepoBranches.mockResolvedValue({ baseBranch: 'main', devBranch: 'develop' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test' });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      base: 'main'
    }));
  });

  it('should fall back to "main" when getRepoBranches fails', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/4' });
    git.getRepoBranches.mockRejectedValue(new Error('not a git repo'));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test' });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      base: 'main'
    }));
  });

  it('should preserve worktree when createPR throws', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockRejectedValue(new Error('network error'));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test' });

    // PR creation failed — worktree preserved for manual intervention
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should truncate long descriptions to 100 chars for PR title', async () => {
    const longDesc = 'A'.repeat(200);
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/5' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: longDesc });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      title: 'A'.repeat(100)
    }));
  });

  it('should use only first line of multiline description for PR title', async () => {
    const multilineDesc = '[Improvement: grace] Error Handling\n\nAnalyze the codebase:\n\nRepository: /Users/foo/grace';
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/7' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: multilineDesc });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      title: '[Improvement: grace] Error Handling'
    }));
  });

  it('should use default description when none provided', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/6' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      title: 'CoS automated task',
      body: expect.stringContaining('Chief of Staff')
    }));
  });

  // --- Early-exit guard tests ---

  it('should no-op when agent is not a worktree agent', async () => {
    getAgent.mockResolvedValue({ metadata: { isWorktree: false } });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should no-op when agent state is null', async () => {
    getAgent.mockResolvedValue(null);

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should no-op for persistent worktree agents', async () => {
    getAgent.mockResolvedValue(mockWorktreeAgent({ isPersistentWorktree: true }));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should no-op when sourceWorkspace or worktreeBranch is missing', async () => {
    getAgent.mockResolvedValue(mockWorktreeAgent({ sourceWorkspace: null }));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  // #3733: a slashdo-free harness now opens its own PR, so cleanup's job flips
  // from "create the PR" to "make sure one exists". Getting this wrong in either
  // direction is expensive — a duplicate PR, or a branch nobody ever reviews.
  describe('prCreation: if-missing safety net', () => {
    const netOpts = { prCreation: 'if-missing', description: 'Test task' };

    it('stands down when the agent already opened its own PR', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: true, branch: 'cos/task-abc123' });
      git.push.mockResolvedValue(undefined);

      await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.push).not.toHaveBeenCalled();
      expect(git.createPR).not.toHaveBeenCalled();
      expect(addTask).not.toHaveBeenCalled();
    });

    it('opens the PR itself when the forge confirms the agent opened none', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: false, category: 'pr-missing', branch: 'cos/task-abc123' });
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/42' });

      const warnings = await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).toHaveBeenCalled();
      expect(warnings.some(w => w.includes('was told to open its own pull request'))).toBe(true);
    });

    it('stands down on an unreachable forge — a duplicate PR is worse than a flagged one', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: false, category: 'forge-unreachable', branch: 'cos/task-abc123' });

      const warnings = await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).not.toHaveBeenCalled();
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123',
        { merge: true });
      expect(warnings.some(w => w.includes('Could not confirm a pull request'))).toBe(true);
    });

    it('continues cleanup without warnings when the agent opened its PR', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: true, branch: 'cos/task-abc123' });

      const warnings = await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123',
        { merge: true });
      expect(warnings).toEqual([]);
    });

    it('treats the no-branch sentinel as uncertain — it is NOT a confirmed PR', async () => {
      // `verifyPrClaim` returns `{ok:true, branch:null}` when it could not name a
      // branch (detached HEAD — e.g. an agent that left an aborted rebase
      // behind). Reading that third `ok:true` shape as "the agent opened its PR"
      // stood cleanup down AND, because the stand-down was not marked uncertain,
      // let `removeWorktree` force-delete a branch that was never pushed and has
      // no PR — losing the commits outright.
      verifyPrClaimMock.mockResolvedValue({ ok: true, branch: null });

      const warnings = await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).not.toHaveBeenCalled();
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123',
        { merge: true });
      expect(warnings.some(w => w.includes('Could not confirm a pull request'))).toBe(true);
    });

    it('treats a thrown verification as uncertain, not as "no PR"', async () => {
      // Failing open here would open a duplicate PR on every transient error.
      verifyPrClaimMock.mockRejectedValue(new Error('boom'));

      await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).not.toHaveBeenCalled();
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123',
        { merge: true });
    });

    it('stands down when the branch holds no commits — there was nothing to open a PR for', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: true, branchProvenEmpty: true, branch: 'cos/task-abc123' });

      await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).not.toHaveBeenCalled();
    });

    // The failed-run half of the net hands its orphaned PR to the same follow-up,
    // so it needs the same ordering guarantee as the success path: the follow-up
    // checks the branch out, and the teardown below has to release it first.
    it('releases the branch before handing a failed run’s orphaned PR to a follow-up', async () => {
      findPullRequestForBranchMock.mockResolvedValue({ status: 'found', detail: 'OPEN', url: 'https://github.com/test/repo/pull/77' });
      addTask.mockResolvedValue({ id: 'sys-rl-orphan' });

      const warnings = await cleanupAgentWorktree('agent-1', false, netOpts);

      expect(addTask).toHaveBeenCalledTimes(1);
      expect(addTask.mock.calls[0][0].metadata.reviewLoopPRUrl).toBe('https://github.com/test/repo/pull/77');
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      expect(removeWorktree.mock.invocationCallOrder[0])
        .toBeLessThan(addTask.mock.invocationCallOrder[0]);
      expect(warnings.some(w => w.includes('a follow-up was queued to land it'))).toBe(true);
    });

    it('hands a failed run’s open GitLab MR to a follow-up without asking GitHub', async () => {
      resolveForgeForRepoMock.mockResolvedValueOnce({ cli: 'glab', env: null });
      findMergeRequestForBranchMock.mockResolvedValueOnce({ status: 'found', detail: 'opened',
        url: 'https://gitlab.example.com/team/repo/-/merge_requests/1' });
      addTask.mockResolvedValue({ id: 'sys-rl-glab-orphan' });

      const warnings = await cleanupAgentWorktree('agent-1', false, netOpts);

      expect(findMergeRequestForBranchMock).toHaveBeenCalledWith('cos/task-abc123', '/mock/root/data/cos/worktrees/agent-1');
      expect(findPullRequestForBranchMock).not.toHaveBeenCalled();
      expect(addTask).toHaveBeenCalledTimes(1);
      expect(addTask.mock.calls[0][0].metadata.reviewLoopPRUrl).toBe('https://gitlab.example.com/team/repo/-/merge_requests/1');
      expect(warnings.some(w => w.includes('a follow-up was queued to land it'))).toBe(true);
    });

    it('still creates the PR outright when the net is off (a lean session hands off)', async () => {
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/43' });

      await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

      expect(verifyPrClaimMock).not.toHaveBeenCalled();
      expect(git.createPR).toHaveBeenCalled();
    });
  });
});
