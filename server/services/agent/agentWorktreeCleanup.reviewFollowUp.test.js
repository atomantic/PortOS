import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addTask,
  buildReviewLoopFollowUpSection,
  cleanupAgentWorktree,
  execGhMock,
  findPullRequestForBranchMock,
  forceSpawnTask,
  getAgents,
  getTaskById,
  git,
  queuePendingMergeMock,
  readClaimOwnershipAgents,
  recoveryCheck,
  removeWorktree,
  resolveReviewerConfig,
  spawnReviewLoopFollowUp,
  updateTask,
  usePrCreationDefaults,
} from './agentWorktreeCleanup.testFixtures.js';

describe('cleanupAgentWorktree - PR-creation path', () => {
  usePrCreationDefaults();

  // --- requestCopilotReview flag tests (regression for the openPR && !reviewLoop bug) ---

  it('should request a Copilot review after PR creation when requestCopilotReview is true', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/7' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: true, description: 'Test' });

    expect(git.requestCopilotReview).toHaveBeenCalledWith('/mock/root/data/cos/worktrees/agent-1', 'https://github.com/test/repo/pull/7');
  });

  it('should NOT request a Copilot review when requestCopilotReview is false', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/8' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: false, description: 'Test' });

    expect(git.requestCopilotReview).not.toHaveBeenCalled();
  });

  it('should still create PR (not auto-merge) when both prCreation:always and requestCopilotReview are set — regression', async () => {
    // Regression for the bug where `openPR: taskOpenPR && !taskReviewLoop` skipped
    // PR creation when both flags were set, causing auto-merge into main with no PR/review.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/9' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: true, description: 'Test' });

    expect(git.createPR).toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
  });

  it('should record warning but still complete cleanup when Copilot review request fails', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/10' });
    git.requestCopilotReview.mockResolvedValue({ success: false, error: 'gh exited with code 1' });

    const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: true, description: 'Test' });

    expect(warnings.some(w => w.includes('Copilot review request failed'))).toBe(true);
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('should NOT record a warning when Copilot review is skipped on a non-GitHub forge', async () => {
    // Regression: GitLab MRs would previously emit a Copilot review request failure
    // warning since the helper returned { success: false, error: '...GitHub-only' }.
    // The new contract: { success: true, skipped: true } → no warning, info-level log.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://gitlab.com/group/proj/-/merge_requests/11' });
    git.requestCopilotReview.mockResolvedValue({ success: true, skipped: true });

    const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: true, description: 'Test' });

    expect(warnings.some(w => w.includes('Copilot review'))).toBe(false);
    expect(removeWorktree).toHaveBeenCalled();
  });

  // --- Review-loop follow-up spawn tests (the user-reported bug:
  //     "they are only handling one review loop and then finishing,
  //      they are not continuing the loop ... until ready to merge") ---

  it('should spawn a review-loop follow-up task after a successful Copilot review request on a GitHub PR', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/42' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-x' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      requestCopilotReview: true,
      description: 'Build the thing',
      originalTask: { id: 'task-orig', priority: 'HIGH', metadata: { app: 'sparsetree' }, description: 'Build the thing' }
    });

    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp, taskType, opts] = addTask.mock.calls[0];
    expect(taskType).toBe('internal');
    expect(opts).toEqual({ raw: true, suppressDequeue: false });
    expect(followUp.metadata.reviewLoopFollowUp).toBe(true);
    expect(followUp.metadata.reviewLoopPRUrl).toBe('https://github.com/test/repo/pull/42');
    expect(followUp.metadata.reviewLoopPRBranch).toBe('cos/task-abc123');
    expect(followUp.metadata.reviewLoopPRNumber).toBe(42);
    expect(followUp.metadata.reviewLoopPROwner).toBe('test');
    expect(followUp.metadata.reviewLoopPRRepo).toBe('repo');
    expect(followUp.metadata.existingBranch).toBeUndefined();
    expect(followUp.metadata.useWorktree).toBe(true);
    expect(followUp.metadata.openPR).toBe(false); // must not chain another PR
    expect(followUp.metadata.reviewLoop).toBe(false); // must not chain another loop
    expect(followUp.metadata.sourceTaskId).toBe('task-orig');
    expect(followUp.metadata.sourceAgentId).toBe('agent-1');
    expect(followUp.priority).toBe('HIGH');
    expect(followUp.autoApproved).toBe(true);
  });

  // Git allows a branch in exactly one worktree. The follow-up attaches its own
  // worktree to the PR branch and the CoS tick preps it a second or two after
  // this call queues it — so tearing THIS worktree down afterwards lost the race:
  // `git worktree add` failed with "is already used by worktree at …", the
  // follow-up was blocked, and the PR it existed to land was orphaned.
  it('removes the worktree BEFORE queueing the follow-up that must check out its branch', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/44' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-order' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(addTask).toHaveBeenCalledTimes(1);
    expect(removeWorktree.mock.invocationCallOrder[0])
      .toBeLessThan(addTask.mock.invocationCallOrder[0]);
    // ...but not so early that the Copilot pre-request loses the checkout it runs in.
    expect(git.requestCopilotReview.mock.invocationCallOrder[0])
      .toBeLessThan(removeWorktree.mock.invocationCallOrder[0]);
  });

  // #9909: the follow-up's `git worktree add` fails while the old checkout still
  // holds the branch. When removal did not actually release it, the PR stays
  // published but the dependent follow-up is withheld and the state is reported.
  describe('when the old worktree could not be released (#9909)', () => {
    const reviewLoopOpts = {
      prCreation: 'always', requestCopilotReview: true, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' },
    };
    // `clearAllMocks` keeps implementations, so restore what these tests override.
    afterEach(() => {
      removeWorktree.mockReset().mockResolvedValue(undefined);
      findPullRequestForBranchMock.mockReset().mockResolvedValue({ status: 'unavailable' });
    });
    const openPr = () => {
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/45' });
      git.requestCopilotReview.mockResolvedValue({ success: true });
      addTask.mockResolvedValue({ id: 'sys-rl-held' });
    };

    it('keeps the PR published but does not dispatch the follow-up into the occupied branch', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      openPr();
      removeWorktree.mockResolvedValue({
        merged: false, removed: false, cleanupIncomplete: true, uncommittedSaved: false,
        warnings: ['Worktree cleanup incomplete for /wt/agent-1 (directory still present, git registration still registered) — retryable'],
      });

      const warnings = await cleanupAgentWorktree('agent-1', true, reviewLoopOpts);

      expect(git.createPR).toHaveBeenCalledTimes(1);
      expect(addTask).not.toHaveBeenCalled();
      expect(forceSpawnTask).not.toHaveBeenCalled();
      expect(warnings.some(w => /cleanup incomplete/.test(w))).toBe(true);
      expect(warnings.some(w => w.includes('PR follow-up for https://github.com/test/repo/pull/45 deferred'))).toBe(true);
      // The deferral is the handling; the failed removal behind it reported itself, so stderr stays quiet here.
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Deferring follow-up for https://github.com/test/repo/pull/45'));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Deferring follow-up'));
    });

    it('treats a thrown removal as an unreleased branch too', async () => {
      openPr();
      removeWorktree.mockRejectedValue(new Error('EBUSY'));

      const warnings = await cleanupAgentWorktree('agent-1', true, reviewLoopOpts);

      expect(addTask).not.toHaveBeenCalled();
      expect(warnings.some(w => w.includes('Worktree cleanup failed: EBUSY'))).toBe(true);
      expect(warnings.some(w => w.includes('deferred'))).toBe(true);
    });

    it('still dispatches the follow-up when the tree was merely preserved for uncommitted work', async () => {
      openPr();
      removeWorktree.mockResolvedValue({
        merged: false, removed: false, uncommittedSaved: false,
        warnings: ['Worktree preserved — uncommitted changes detected in /wt/agent-1: src/a.js'],
      });

      await cleanupAgentWorktree('agent-1', true, reviewLoopOpts);

      expect(addTask).toHaveBeenCalledTimes(1);
    });

    it('withholds a failed run’s orphaned-PR follow-up the same way', async () => {
      findPullRequestForBranchMock.mockResolvedValue({ status: 'found', detail: 'OPEN', url: 'https://github.com/test/repo/pull/78' });
      removeWorktree.mockResolvedValue({
        merged: false, removed: false, cleanupIncomplete: true, uncommittedSaved: false,
        warnings: ['Worktree cleanup incomplete for /wt/agent-1 (directory still present, git registration removed) — retryable'],
      });

      const warnings = await cleanupAgentWorktree('agent-1', false, { prCreation: 'if-missing', description: 'Test task' });

      expect(addTask).not.toHaveBeenCalled();
      expect(warnings.some(w => w.includes('PR follow-up for https://github.com/test/repo/pull/78 deferred'))).toBe(true);
    });
  });

  it('STILL spawns the review-loop follow-up when the Copilot pre-request fails (follow-up re-requests at its turn)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/43' });
    git.requestCopilotReview.mockResolvedValue({ success: false, error: 'gh exited 1' });
    addTask.mockResolvedValue({ id: 'sys-rl-q' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    // A failed pre-request is recoverable — the follow-up requests Copilot itself at
    // its turn. Not spawning would leave the PR open with no review loop (the bug).
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['copilot']);
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('inherits the source task provider/model pins so the follow-up can actually run', async () => {
    // A follow-up needs a coding harness. On an install whose ACTIVE provider is
    // api-only, an unpinned follow-up is permanently rejected and the PR it was
    // spawned to land never merges.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/99' });
    addTask.mockResolvedValue({ id: 'sys-rl-p' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: {
        id: 'task-orig',
        metadata: { provider: 'claude-code', providerId: 'claude-code', model: 'claude-opus-5', effort: 'high' },
        description: 'X'
      }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.provider).toBe('claude-code');
    expect(followUp.metadata.providerId).toBe('claude-code');
    expect(followUp.metadata.model).toBe('claude-opus-5');
    expect(followUp.metadata.effort).toBe('high');
  });

  it('does not inherit a model pin without its provider', async () => {
    // A bare model would be honored against whatever provider resolution later
    // picks — handing e.g. a Claude model id to Codex and failing the run.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/100' });
    addTask.mockResolvedValue({ id: 'sys-rl-q' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: { id: 'task-orig', metadata: { model: 'claude-opus-5', effort: 'high' }, description: 'X' }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.model).toBeUndefined();
    expect(followUp.metadata.provider).toBeUndefined();
    // Effort is provider-agnostic, so it still travels.
    expect(followUp.metadata.effort).toBe('high');
  });

  it('leaves a jira-sprint-manager PR open — no follow-up merges behind the board', async () => {
    // That task type transitions its ticket to "In Review" and hands the PR to a
    // human; merging here would land the work while JIRA still shows it in review,
    // and nothing in this path knows the ticket key to move it to Done.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/77' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: { id: 'task-orig', metadata: { analysisType: 'jira-sprint-manager' }, description: 'X' }
    });

    expect(addTask).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('leaves a JIRA-ticketed task PR open regardless of task type', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/78' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: { id: 'task-orig', metadata: { jiraTicketId: 'PROJ-1' }, description: 'X' }
    });

    expect(addTask).not.toHaveBeenCalled();
  });

  it('leaves an explicitly leave-open PR without spawning a follow-up', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/79' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      prCompletion: 'leave-open',
      reviewers: ['copilot'],
      description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(git.requestCopilotReview).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('spawns a merge-only follow-up on non-GitHub forges when copilot was the only reviewer', async () => {
    // Copilot can't review a GitLab MR, so the review loop has nothing to run — but
    // the MR still has to land, so the follow-up degrades to merge-only rather than
    // not spawning (which left the MR open with no owner).
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://gitlab.com/group/proj/-/merge_requests/12' });
    git.requestCopilotReview.mockResolvedValue({ success: true, skipped: true });
    addTask.mockResolvedValue({ id: 'sys-rl-gl' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(addTask).toHaveBeenCalledTimes(1);
    expect(addTask.mock.calls[0][0].metadata.reviewLoopMergeOnly).toBe(true);
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('spawns a MERGE-ONLY follow-up (no reviewers) when requestCopilotReview is false', async () => {
    // Review Loop off: PortOS opened this PR and nothing else would ever merge it,
    // so the follow-up runs in merge-only mode — CI gate, then merge.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/44' });
    addTask.mockResolvedValue({ id: 'sys-rl-m' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(git.requestCopilotReview).not.toHaveBeenCalled();
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopMergeOnly).toBe(true);
    // Unpinned source task → no provider pins to inherit.
    expect(followUp.metadata.provider).toBeUndefined();
    // No reviewer may be defaulted back in — this PR was never meant to be reviewed.
    expect(followUp.metadata.reviewLoopReviewers).toEqual([]);
    expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual([]);
    expect(followUp.description).toMatch(/^\[Merge\]/);
    // Still attaches to the PR branch so it can fix a failing check before merging.
    expect(followUp.metadata.reviewLoopPRBranch).toBe('cos/task-abc123');
    expect(followUp.metadata.existingBranch).toBeUndefined();
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('queues a managed GitHub merge-only PR for the watcher instead of consuming an agent lane', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/61', cli: 'gh' });
    queuePendingMergeMock.mockResolvedValue(true);

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      requestCopilotReview: false,
      description: 'Build with deterministic merge',
      originalTask: {
        id: 'task-orig',
        priority: 'HIGH',
        metadata: { app: 'managed-app', provider: 'codex', providerId: 'codex', model: 'gpt-5.6', effort: 'high' },
        description: 'Build with deterministic merge'
      }
    });

    expect(queuePendingMergeMock).toHaveBeenCalledWith('managed-app', expect.objectContaining({
      prNumber: 61,
      prBranch: 'cos/task-abc123',
      sourceAgentId: 'agent-1',
      sourceTask: expect.objectContaining({ id: 'task-orig', priority: 'HIGH' })
    }));
    expect(addTask).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
  });

  // --- non-Copilot reviewer (--review-with claude/antigravity/codex) ---

  it('should NOT call the native GH Copilot reviewer API when the list has no copilot', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/55' });
    addTask.mockResolvedValue({ id: 'sys-rl-y' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['claude'], description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(git.requestCopilotReview).not.toHaveBeenCalled();
  });

  it('should still spawn the review-loop follow-up when a non-Copilot reviewer is selected', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/56' });
    addTask.mockResolvedValue({ id: 'sys-rl-z' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['codex'], description: 'Build with codex review',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['codex']);
    expect(followUp.metadata.reviewLoopFollowUp).toBe(true);
  });

  it('pre-requests Copilot only when it LEADS the list and forces public review into non-applying mode', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/57' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-w' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'codex', 'antigravity'],
      reviewStopMode: 'on-findings', reviewerApplies: true,
      reviewerModels: { codex: 'gpt-5.6-sol', claude: 'qwen2.5:7b' }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    expect(git.requestCopilotReview).toHaveBeenCalledTimes(1);
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['copilot', 'codex', 'antigravity']);
    expect(followUp.metadata.reviewLoopStopMode).toBe('on-findings');
    expect(followUp.metadata.reviewLoopReviewerApplies).toBe(false);
    // Only the codex entry rides along — codex is in the list, claude is not, so
    // the map is narrowed to the reviewers actually running.
    expect(followUp.metadata.reviewLoopReviewerModels).toEqual({ codex: 'gpt-5.6-sol' });
    // Back-compat mirror of the codex entry for an older prompt builder.
    expect(followUp.metadata.reviewLoopCodexModel).toBe('gpt-5.6-sol');
  });

  it('threads per-reviewer ~max round caps into the follow-up metadata', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/61' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-max' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'ollama'],
      // `nope` is not a reviewer and `codex: -1` is not a cap — both dropped.
      // An explicit 0 (loop until clean) survives.
      reviewerMaxRounds: { ollama: 1, copilot: 0, nope: 2, codex: -1 },
      description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewerMaxRounds).toEqual({ ollama: 1, copilot: 0 });
  });

  it('drops the ~max caps when the run has no review loop', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/62' });
    addTask.mockResolvedValue({ id: 'sys-rl-nomax' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', prCompletion: 'merge-on-green', reviewers: ['copilot', 'ollama'],
      reviewerMaxRounds: { ollama: 1 }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewerMaxRounds).toEqual({});
  });

  it('threads the claude model when claude is among the reviewers (Ollama-backed reviewer)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/60' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-cl' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'claude'],
      reviewerModels: { codex: 'gpt-5.6-sol', claude: 'qwen2.5:7b' }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    // claude is in the list, codex is not — map narrows to claude only.
    expect(followUp.metadata.reviewLoopReviewerModels).toEqual({ claude: 'qwen2.5:7b' });
    // No codex reviewer → no legacy codex mirror.
    expect(followUp.metadata.reviewLoopCodexModel).toBeNull();
  });

  // The two maps narrow against SEPARATE rosters (EFFORT_SELECTABLE_REVIEWERS vs
  // MODEL_SELECTABLE_REVIEWERS), and their memberships genuinely differ: `grok`
  // takes `--model` but has no effort flag (#3729), the mirror of `antigravity`,
  // which took an effort but no model until #3728. So this pins that each map is
  // narrowed independently: an effort pin on a reviewer with no model pin (and
  // vice versa) must survive this hop intact, and a pin on the roster the reviewer
  // is absent from is dropped.
  it('narrows each pin map on its own roster', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/61' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-eff' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'antigravity', 'claude', 'grok'],
      reviewerModels: { claude: 'qwen2.5:7b', grok: 'grok-code-fast-1' },
      // `codex` isn't in the reviewer list and `copilot` has no effort control at
      // all, so both drop; `grok` is listed AND effort-capable, so it survives.
      reviewerEfforts: { antigravity: 'high', claude: 'xhigh', codex: 'low', copilot: 'high', grok: 'high' },
      description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    // Only the listed, effort-capable reviewers survive the narrowing…
    expect(followUp.metadata.reviewLoopReviewerEfforts).toEqual({ antigravity: 'high', claude: 'xhigh', grok: 'high' });
    // …and the MODEL map narrows on its own roster, unaffected by the effort pins.
    expect(followUp.metadata.reviewLoopReviewerModels).toEqual({ claude: 'qwen2.5:7b', grok: 'grok-code-fast-1' });
  });

  it('drops the effort map entirely when no effort-capable reviewer is in the list', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/62' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-noeff' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot'],
      reviewerEfforts: { claude: 'high' }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    // Empty → null, so the prompt builder's "nothing configured" path is unambiguous.
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewerEfforts).toBeNull();
  });
  it('drops the model map entirely when no model-capable reviewer is in the list', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/59' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-nc' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'antigravity'],
      reviewerModels: { codex: 'gpt-5.6-sol', claude: 'qwen2.5:7b' }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewerModels).toBeNull();
    expect(followUp.metadata.reviewLoopCodexModel).toBeNull();
  });

  it('does NOT pre-request Copilot when it trails a CLI reviewer, but keeps it in the follow-up list', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/58' });
    addTask.mockResolvedValue({ id: 'sys-rl-v' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['codex', 'antigravity', 'copilot'], description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    // Copilot is not first → no stale pre-request; the follow-up requests it at its turn.
    expect(git.requestCopilotReview).not.toHaveBeenCalled();
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['codex', 'antigravity', 'copilot']);
  });

  // --- arbitrary GitHub reviewer usernames (gate-merge) ---

  it('stamps reviewLoopReviewerUsernames onto the follow-up (normalized, @-stripped)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/60' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-u' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot'],
      usernames: ['@CodeReviewbot', 'bad token', 'codereviewbot'], description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['copilot']);
    expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['CodeReviewbot']);
  });

  describe('reviewer identity preflight (#13115)', () => {
    const missing = (login) => (args) => ((args.includes(`users/${login}`) || args.includes(`users/${encodeURIComponent(`${login}[bot]`)}`))
      ? Promise.reject(Object.assign(new Error('gh: Not Found (HTTP 404)'), { ghNoAccess: true, ghStderr: 'gh: Not Found (HTTP 404)' }))
      : Promise.resolve('{}'));
    const run = (extra) => cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot'], description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' },
      ...extra
    });
    beforeEach(async () => {
      const { __resetReviewerIdentityCache } = await import('../reviewerIdentity.js');
      __resetReviewerIdentityCache();
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/61' });
      git.requestCopilotReview.mockResolvedValue({ success: true });
      addTask.mockResolvedValue({ id: 'sys-rl-id' });
    });

    it('refuses a follow-up whose REQUIRED reviewer verifiably does not exist', async () => {
      execGhMock.mockImplementation((args) => missing('ghost-reviewer')(args));
      const result = await run({ usernames: ['ghost-reviewer'] });
      expect(addTask).not.toHaveBeenCalled();
      expect(result.join(' ')).toMatch(/Required reviewer not found.*ghost-reviewer/);
    });

    it('skips a missing OPTIONAL reviewer for the run, records it, and keeps the others', async () => {
      execGhMock.mockImplementation((args) => missing('ghost-reviewer')(args));
      await run({ usernames: ['ghost-reviewer', 'real-reviewer'], optionalReviewers: ['@ghost-reviewer'] });
      const [followUp] = addTask.mock.calls[0];
      expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['real-reviewer']);
      expect(followUp.metadata.reviewLoopOptionalReviewers).toEqual([]);
      expect(followUp.metadata.reviewLoopReviewerIdentityFaults).toEqual([
        expect.objectContaining({ token: 'ghost-reviewer' })
      ]);
    });

    it('treats a failed lookup as inconclusive: the roster goes out untouched', async () => {
      execGhMock.mockRejectedValue(Object.assign(new Error('gh: HTTP 401 Bad credentials'), { ghStderr: 'gh: HTTP 401 Bad credentials' }));
      await run({ usernames: ['ghost-reviewer'] });
      const [followUp] = addTask.mock.calls[0];
      expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['ghost-reviewer']);
      expect(followUp.metadata.reviewLoopReviewerIdentityFaults).toBeUndefined();
    });

    it('blocks a required PR author and records an optional author without dropping other reviewers', async () => {
      execGhMock.mockImplementation((args) => Promise.resolve(args.includes('repos/test/repo/pulls/61') ? 'Author\n' : '{}'));
      const blocked = await run({ usernames: ['author'] });
      expect(addTask).not.toHaveBeenCalled();
      expect(blocked.join(' ')).toMatch(/Required reviewer configuration fault.*author/i);

      await run({ usernames: ['AUTHOR', 'other'], optionalReviewers: ['@author'] });
      const [followUp] = addTask.mock.calls[0];
      expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['other']);
      expect(followUp.metadata.reviewLoopReviewerIdentityFaults).toEqual([
        expect.objectContaining({ token: 'AUTHOR', reason: expect.stringContaining('PR author') })
      ]);
      const section = buildReviewLoopFollowUpSection(followUp.metadata);
      expect(section).toContain('read back pending requested reviewers and completed reviews');
      expect(section).toContain('treat the request as failed');
    });
  });

  it('spawns a username-only follow-up on a non-GitHub forge (copilot stripped, username drives the loop)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://gitlab.com/group/proj/-/merge_requests/13' });
    git.requestCopilotReview.mockResolvedValue({ success: true, skipped: true });
    addTask.mockResolvedValue({ id: 'sys-rl-uonly' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot'],
      usernames: ['CodeReviewbot'], description: 'Build',
      originalTask: { id: 'task-orig', metadata: {}, description: 'Build' }
    });

    // Copilot is GitHub-only and stripped on GitLab, but the username reviewer is
    // forge-agnostic and keeps the follow-up alive with an empty keyed list.
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual([]);
    expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['CodeReviewbot']);
  });
});

describe('spawnReviewLoopFollowUp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    addTask.mockResolvedValue({ id: 'sys-rl-x' });
    forceSpawnTask.mockResolvedValue({ success: true });
    readClaimOwnershipAgents.mockResolvedValue([]);
  });

  it('pins a missing-review followup to its inspected owner and head without resetting the task budget', async () => {
    const originalTask = { id: 'task-owner', metadata: { app: 'example' } };
    const reviewTarget = { ownerId: 'owner', ownerTaskId: originalTask.id, prUrl: 'https://github.com/o/r/pull/7', branch: 'feature', headSha: 'a'.repeat(40), worktreePath: '/worktree' };
    const request = { originalAgentId: 'owner', originalTask, prUrl: reviewTarget.prUrl, prBranch: 'feature', sourceWorkspace: '/repo', reviewTarget, reviewers: ['codex'] };
    const task = await spawnReviewLoopFollowUp(request);
    expect(task.metadata).toMatchObject({ cleanupReviewTarget: reviewTarget, resumeWorktreePath: '/worktree', reviewLoopMergeOnly: false });
    recoveryCheck.mockResolvedValueOnce('review-head-moved');
    expect(await spawnReviewLoopFollowUp(request)).toEqual({ blocked: 'review-head-moved' });
    expect(addTask).toHaveBeenCalledOnce();
  });

  it('resumes a persisted coordinator without resetting its budget or creating a descendant', async () => {
    const task = { id: 'sys-rl-original', taskType: 'internal', status: 'completed', metadata: {
      reviewLoopFollowUp: 'true', reviewLoopPRUrl: 'https://github.com/o/r/pull/7',
      reviewLoopPRBranch: 'feature', totalSpawnCount: '2',
    } };
    getTaskById.mockResolvedValue(task);
    getAgents.mockResolvedValue([]);
    updateTask.mockImplementationOnce(async (_id, patch) => Object.assign(task, { status: patch.status }));
    // Old persisted receipts omitted the marker; the live task is authoritative.
    const request = { originalTask: { id: task.id }, prUrl: task.metadata.reviewLoopPRUrl, prBranch: 'feature' };
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ id: task.id, resumed: true });
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ id: task.id, duplicate: true });
    expect(task.metadata.totalSpawnCount).toBe('2');
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(updateTask.mock.calls[0][3]).toMatchObject({ expectedStatus: 'completed', expectedMetadata: { totalSpawnCount: '2', reviewLoopPRBranch: 'feature' } });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('waits for the live owner and refuses exhausted, mismatched or manually blocked coordinators', async () => {
    const task = { id: 'sys-rl-original', taskType: 'internal', status: 'completed', metadata: {
      reviewLoopFollowUp: true, reviewLoopPRUrl: 'https://github.com/o/r/pull/7',
      reviewLoopPRBranch: 'feature', totalSpawnCount: '1',
    } };
    getTaskById.mockResolvedValue(task);
    const request = { originalTask: { id: task.id }, prUrl: task.metadata.reviewLoopPRUrl, prBranch: 'feature' };
    readClaimOwnershipAgents.mockResolvedValue([{ taskId: task.id, status: 'running' }]);
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ deferred: true });
    readClaimOwnershipAgents.mockResolvedValue(null);
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ deferred: true });
    readClaimOwnershipAgents.mockResolvedValue([]);
    task.metadata.totalSpawnCount = '5';
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ blocked: expect.stringContaining('budget') });
    task.metadata.totalSpawnCount = '1';
    task.status = 'blocked';
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ blocked: expect.stringContaining('blocked') });
    expect(await spawnReviewLoopFollowUp({ ...request, prBranch: 'other' })).toMatchObject({ blocked: expect.stringContaining('identity') });
    task.status = 'completed';
    task.metadata.prCompletion = 'leave-open';
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ blocked: expect.stringContaining('human owner') });
    expect(addTask).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('preserves resolved provider pins and explicit clears in the queued review procedure', async () => {
    const backend = 'provider:example-reviewer';
    const defaults = {
      reviewers: [backend, 'codex'],
      providerModels: { [backend]: 'example-model', 'provider:unused': 'unused-model' },
      providerEfforts: { [backend]: 'high', 'provider:unused': 'low' },
      codexModel: 'gpt-5.6-sol', codexEffort: 'low',
    };
    const spawn = async metadata => spawnReviewLoopFollowUp({
      originalAgentId: 'agent-example', originalTask: { id: 'task-example' },
      prUrl: 'https://github.com/example-owner/example-repo/pull/9',
      prBranch: 'example-branch', sourceWorkspace: '/example-workspace',
      ...resolveReviewerConfig(metadata, defaults, defaults.reviewers),
    });
    const followUp = await spawn({});
    expect(followUp.metadata.reviewLoopReviewerModels).toEqual({ [backend]: 'example-model', codex: 'gpt-5.6-sol' });
    expect(followUp.metadata.reviewLoopReviewerEfforts).toEqual({ [backend]: 'high', codex: 'low' });
    const section = buildReviewLoopFollowUpSection(followUp.metadata);
    expect(section).toContain('"backend":"provider:example-reviewer","inheritDefaults":false,"model":"example-model","effort":"high"');
    const cleared = await spawn({ reviewerModels: {}, reviewerEfforts: {} });
    expect(cleared.metadata.reviewLoopReviewerModels).toBeNull();
    expect(cleared.metadata.reviewLoopReviewerEfforts).toBeNull();
    const clearedSection = buildReviewLoopFollowUpSection(cleared.metadata);
    expect(clearedSection).toContain('"backend":"provider:example-reviewer","inheritDefaults":false,"timeoutMs":');
    expect(clearedSection).not.toContain('"model":"example-model"');
    expect(clearedSection).not.toContain('"effort":"high"');
  });

  it('should not spawn when prUrl is missing', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: null, prBranch: 'cos/x/agent-1', sourceWorkspace: '/ws'
    });
    expect(result).toBeNull();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('should not spawn when prBranch is missing', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://github.com/o/r/pull/1', prBranch: null, sourceWorkspace: '/ws'
    });
    expect(result).toBeNull();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('falls back to a merge-only follow-up for GitLab MRs when copilot was the only reviewer', async () => {
    // Copilot is GitHub-only, so nothing survives reviewer resolution here. Spawning
    // nothing used to leave the MR open forever — the follow-up now just lands it.
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://gitlab.com/group/proj/-/merge_requests/5', prBranch: 'feat/x', sourceWorkspace: '/ws'
    });
    expect(result.metadata.reviewLoopMergeOnly).toBe(true);
    expect(result.metadata.reviewLoopReviewers).toEqual([]);
    expect(addTask).toHaveBeenCalledTimes(1);
  });

  // The invariant lives here, not at the callers: "the agent reviews it itself"
  // and "these reviewers review it" are mutually exclusive, and the non-obvious
  // half is the usernames — one inherited `@login` keeps the roster non-empty
  // and quietly puts the run back on the delegated path.
  it('empties the whole roster under self-review and marks the run self-reviewing', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
      reviewers: ['codex', 'claude'], usernames: ['octocat'], optionalReviewers: ['claude'],
      selfReview: true,
    });

    expect(result.metadata.reviewLoopReviewers).toEqual([]);
    expect(result.metadata.reviewLoopReviewerUsernames).toEqual([]);
    expect(result.metadata.reviewLoopOptionalReviewers).toEqual([]);
    expect(result.metadata.reviewLoopMergeOnly).toBe(true);
    expect(result.metadata.reviewLoopSelfReview).toBe(true);
  });

  // An empty roster has always meant "nothing reviews this, land it on green
  // CI". Only the flag distinguishes that from "I am the reviewer" — collapsing
  // the two would land a self-review run's change unread.
  it('leaves a plain no-roster follow-up unmarked', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
      reviewers: [], usernames: [],
    });

    expect(result.metadata.reviewLoopMergeOnly).toBe(true);
    expect(result.metadata.reviewLoopSelfReview).toBe(false);
  });

  // `merge-on-green` is a request for NO review, not for an undelegated one.
  it('ignores the self-review flag on a merge-on-green run', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
      prCompletion: 'merge-on-green', selfReview: true,
    });

    expect(result.metadata.reviewLoopMergeOnly).toBe(true);
    expect(result.metadata.reviewLoopSelfReview).toBe(false);
  });

  // The title prefix is how the queue and recovery tooling tell the three
  // follow-up modes apart (migration 262 matches `[Review Loop]`).
  it.each([
    [{ reviewers: ['codex'], usernames: ['octocat'] }, '[Review Loop] Build widget'],
    [{ reviewers: [], selfReview: true }, '[Self-Review & Merge] Build widget'],
    [{ prCompletion: 'merge-on-green' }, '[Merge] Build widget'],
  ])('titles the follow-up by its mode (%o)', async (options, prefix) => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1', description: 'Build widget\nDetails' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
      ...options,
    });
    expect(result.description).toBe(`${prefix} (https://github.com/o/r/pull/9)`);
  });

  it('inherits execution options and effort alone without inventing a provider pin', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', description: 'X', metadata: { model: 'orphan-model', effort: 'max', executionOptions: { serviceTier: 'fast' } } },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
    });
    expect(result.metadata.executionOptions).toEqual({ serviceTier: 'fast' });
    expect(result.metadata.effort).toBe('max');
    expect(result.metadata).not.toHaveProperty('provider');
    expect(result.metadata).not.toHaveProperty('model');
  });

  it('should default priority to MEDIUM when originalTask omits it', async () => {
    await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: {}, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws'
    });
    expect(addTask.mock.calls[0][0].priority).toBe('MEDIUM');
  });

  it('leaves `app` nullish for a PortOS-local source task so it never reaches the task file', async () => {
    // `app: null` used to serialize into the task file as the bare word `null`
    // and re-parse as the app id 'null', which prepareAgentWorkspace blocks with
    // `app-unresolved` — so the PR this follow-up exists to merge sat open
    // forever. Most visible on slashdo-free providers (grok/opencode), where the
    // follow-up IS the entire merge path. generateTasksMarkdown drops nullish
    // metadata, so what matters is that nothing truthy lands here.
    await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: {}, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws'
    });
    expect(addTask.mock.calls[0][0].metadata.app).toBeUndefined();
  });

  it('carries `app` through when the source task is routed to a managed app', async () => {
    await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: { app: 'example-app' }, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws'
    });
    expect(addTask.mock.calls[0][0].metadata.app).toBe('example-app');
  });

  it('stores null fork coordinates for a same-repo PR branch', async () => {
    await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: {}, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
    });
    expect(addTask.mock.calls[0][0].metadata.forkHead).toBeNull();
  });

  // Dispatch ownership: an autonomous follow-up belongs to the auto-run-gated
  // dequeue, while an explicitly requested one must not wait for it.
  it('leaves the spawn to the dequeue by default', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: {}, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws'
    });
    expect(addTask.mock.calls[0][2]).toMatchObject({ raw: true, suppressDequeue: false });
    expect(forceSpawnTask).not.toHaveBeenCalled();
    expect(result.dispatch).toBeUndefined();
  });

  it('force-spawns an immediate dispatch and suppresses the racing dequeue', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: null,
      appResolve: true,
      originalTask: { id: 'app-pr-widget-9', metadata: { app: 'widget' }, description: 'Resolve and merge PR #9 for Widget' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'fix/save', sourceWorkspace: '/ws',
      dispatch: 'immediate'
    });
    const [followUp, taskType, opts] = addTask.mock.calls[0];
    expect(taskType).toBe('internal');
    expect(followUp.metadata).toMatchObject({ reviewLoopAppResolve: true, sourceAgentId: null });
    expect(buildReviewLoopFollowUpSection(followUp.metadata)).toContain('The user selected Resolve in App Pull Requests');
    expect(opts).toMatchObject({ raw: true, suppressDequeue: true });
    expect(forceSpawnTask).toHaveBeenCalledWith(followUp.id);
    expect(result.dispatch).toEqual({ started: true, reason: null });
  });

  it('reports why an immediate dispatch did not start, leaving the task queued', async () => {
    forceSpawnTask.mockResolvedValue({ error: 'No available agent slots (3/3)' });
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: null,
      originalTask: { id: 'app-pr-widget-9', metadata: { app: 'widget' }, description: 'Resolve and merge PR #9 for Widget' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'fix/save', sourceWorkspace: '/ws',
      dispatch: 'immediate'
    });
    expect(result.dispatch).toEqual({ started: false, reason: 'No available agent slots (3/3)' });
  });

  // A duplicate rejection persists nothing under the id we just minted, so
  // force-spawning it would answer 'Task not found' for a follow-up that is in
  // fact already queued. Report the record that exists instead.
  it('returns the already-queued task on a duplicate rejection instead of force-spawning a phantom id', async () => {
    addTask.mockResolvedValue({ id: 'sys-rl-existing', status: 'pending', duplicate: true });
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: null,
      originalTask: { id: 'app-pr-widget-9', metadata: { app: 'widget' }, description: 'Resolve and merge PR #9 for Widget' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'fix/save', sourceWorkspace: '/ws',
      dispatch: 'immediate'
    });
    expect(result).toMatchObject({ id: 'sys-rl-existing', duplicate: true });
    expect(forceSpawnTask).not.toHaveBeenCalled();
  });
});
