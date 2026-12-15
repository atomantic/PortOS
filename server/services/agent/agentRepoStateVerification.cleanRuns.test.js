import { describe, expect, it, vi } from 'vitest';
import {
  addNotification,
  addTask,
  agentState,
  bindCompletionRetirementEvents,
  BRANCH,
  CREATED_AT,
  emitLog,
  EventEmitter,
  execGh,
  execGit,
  existsSync,
  findPullRequestForBranch,
  getAgentRecord,
  getAllTasks,
  getAppById,
  getPullRequestState,
  getTaskById,
  HEAD,
  inspectOrQueueCompletedReview,
  listRemoteHeads,
  listWorktrees,
  loadSchedule,
  localBranch,
  observeCompletedTask,
  openView,
  queuedTasks,
  readBranchCompletionPolicies,
  readCheckoutPathPresence,
  readClaimOwnershipAgents,
  readCompletedCheckoutIdentity,
  readGitCommonDirectory,
  readLocalBranchPresence,
  readMergedDelivery,
  readMergedPrDelivery,
  recordAbsentCheckoutRetirement,
  recordBranchReconcileCheckout,
  recordCleanupOutcome,
  recordCompletionCleanup,
  recordRepoStateVerification,
  RELEASE,
  releaseRetryHold,
  replayAgentCompletionCleanup,
  REPO_STATE_SKIPS,
  resumeAgentCompletionRetirement,
  retireInventoriedCheckout,
  retirementCheckoutIdentityFromPointer,
  retryCompletionCheckoutCapture,
  run,
  sweepRepoStateVerifications,
  task,
  updateTask,
  verifyCleanupClaimDisposition,
  WORKTREE,
} from './agentRepoStateVerification.testFixtures.js';

describe('verifyAgentRepoState — clean runs', () => {
  it.each(['pending', 'captured', 'lost-record'])('retries failed-run identity capture without promoting delivery or cleanup: %s', async scenario => {
    const state = { ...agentState({ checkoutCapture: { status: 'pending' }, repoStateVerification: { status: 'pending' } }),
      id: 'agent-1', status: 'completed', startedAt: CREATED_AT, result: { success: false, executionSuccess: false, orphaned: true } };
    retryCompletionCheckoutCapture.mockResolvedValue(scenario !== 'pending');
    if (scenario === 'captured') getAgentRecord.mockResolvedValue({ ...state,
      metadata: { ...state.metadata, checkoutCapture: { status: 'captured' }, completedCheckouts: [RELEASE] } });
    expect(await run({ success: false, agentState: state })).toMatchObject({
      skipReason: scenario === 'captured' ? REPO_STATE_SKIPS.FAILED_RUN : 'checkout-capture-pending',
    });
    expect(state.result).toEqual({ success: false, executionSuccess: false, orphaned: true });
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it('retains unresolved verification after an explicit retry without adopting its task or touching Git', async () => {
    getTaskById.mockResolvedValue({ ...task(), status: 'pending' });
    const state = { ...agentState({ repoStateVerification: { status: 'pending' } }), result: { cleanupPending: true } };
    expect(await run({ success: false, agentState: state })).toMatchObject({ skipReason: 'cleanup-owner-changed' });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(recordRepoStateVerification).not.toHaveBeenCalled();
  });

  it('settles an exhausted original cleanup owner after merge verification without another dispatch', async () => {
    const blocked = { ...task(), status: 'blocked', metadata: { ...task().metadata,
      blockedCategory: 'task-recovery-exhausted', deliveryDecisionAgentId: 'agent-1',
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1', failureCount: '3', totalSpawnCount: '3', lastSpawnedAt: CREATED_AT } };
    const completed = { version: 1, agentId: 'agent-1', repoPath: '/repo', branch: BRANCH, path: WORKTREE,
      head: HEAD, startedAt: CREATED_AT, capturedAt: CREATED_AT };
    const state = { ...agentState({ completedCheckouts: [completed], completionCleanup: { version: 1, status: 'pending' },
      reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7', branch: BRANCH },
      completionTaskDispatch: { taskId: 'task-1', taskType: 'user', expected: [['lastSpawnedAt', CREATED_AT], ['totalSpawnCount', 3]] } }),
      id: 'agent-1', taskId: 'task-1', status: 'completed',
      result: { success: false, executionSuccess: true, cleanupPending: true } };
    const original = structuredClone(blocked);
    getTaskById.mockResolvedValue(blocked);
    state.metadata.isPersistentWorktree = true;
    expect(await run({ success: false, agentState: state, task: blocked })).toMatchObject({ verified: false });
    expect(updateTask).not.toHaveBeenCalled();
    expect(releaseRetryHold).not.toHaveBeenCalled();
    delete state.metadata.isPersistentWorktree;
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/7', detail: { state: 'MERGED' } });
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    readCompletedCheckoutIdentity.mockResolvedValue(completed);
    expect(await run({ success: false, agentState: state, task: blocked })).toMatchObject({ skipReason: 'cleanup-budget-exhausted' });
    expect(addTask).not.toHaveBeenCalled();
    existsSync.mockReturnValue(false);
    localBranch(false);
    listWorktrees.mockResolvedValue([]);
    for (const [key, value] of [['blocker', 'operator hold'], ['blockedCategory', 'task-approval'], ['totalSpawnCount', '4'],
      ['deliveryRecoveryAgentId', 'another-owner']]) {
      const prior = blocked.metadata[key]; blocked.metadata[key] = value;
      expect(await run({ success: false, agentState: state, task: blocked })).toMatchObject({ skipReason: 'cleanup-owner-changed' });
      expect(updateTask).not.toHaveBeenCalled();
      if (prior === undefined) delete blocked.metadata[key]; else blocked.metadata[key] = prior;
    }
    updateTask.mockResolvedValueOnce({ statusChanged: true });
    expect(await run({ success: false, agentState: state, task: blocked })).toMatchObject({ skipReason: 'cleanup-task-settlement-unverified' });
    expect(await run({ success: false, agentState: state, task: blocked })).toMatchObject({ verified: true });
    expect(updateTask).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', {
      expectedStatus: 'blocked', expectedTask: { description: blocked.description, priority: blocked.priority, metadata: blocked.metadata },
      recoveryOwner: { id: 'agent-1', startedAt: CREATED_AT }, preserveRetryBudget: true,
    });
    expect(blocked).toEqual(original);
    expect(state.result).toEqual({ success: false, executionSuccess: true, cleanupPending: true });
    expect(addTask).not.toHaveBeenCalled();
    expect(releaseRetryHold).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it('transfers a cleanup handoff that cannot retire a human leave-open branch', async () => {
    updateTask.mockResolvedValueOnce({ status: 'in_progress' });
    const pending = { ...task({ prCompletion: 'leave-open' }), status: 'in_progress', metadata: {
      ...task({ prCompletion: 'leave-open' }).metadata, deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1',
    } };
    getTaskById.mockResolvedValue(pending);
    existsSync.mockReturnValue(true);
    localBranch(true);
    const state = { ...agentState(), result: { cleanupPending: true } };
    expect(await run({ success: false, agentState: state, task: pending })).toMatchObject({ skipReason: 'cleanup-transferred-to-recovery' });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(releaseRetryHold).toHaveBeenCalledOnce();
  });

  it('keeps a merged delivery policy hold in service recovery without retrying the review task', async () => {
    const pending = { ...task({ prCompletion: 'review-then-merge', reviewLoopFollowUp: 'true' }), status: 'in_progress' };
    pending.metadata = { ...pending.metadata, deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1', totalSpawnCount: '2' };
    getTaskById.mockResolvedValue(pending);
    const state = { ...agentState({ repoStateVerification: { status: 'pending' } }),
      result: { success: false, executionSuccess: true, cleanupPending: true } };
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/7', detail: 'MERGED' });
    // The forge or checkout cannot be read: merged delivery is unknown, not refused.
    readMergedDelivery.mockResolvedValue(null);
    // Repeated completion sweeps must retain ownership and the original budget.
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await run({ task: pending, success: false, agentState: state })).toMatchObject({
        verified: false, skipReason: 'delivery-evidence-unavailable', recoveryTaskId: null,
      });
    }
    expect(recordBranchReconcileCheckout).toHaveBeenCalledWith('demo-app', RELEASE);
    expect(recordRepoStateVerification).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({
      status: 'pending', reasons: ['delivery-evidence-unavailable'],
    }));
    expect(updateTask).not.toHaveBeenCalled();
    expect(releaseRetryHold).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    // Once the hold clears, the same service owner retries retirement, not delivery.
    readMergedDelivery.mockResolvedValue(true);
    retireInventoriedCheckout.mockResolvedValue({ ok: true, branchDeleted: true, archiveDir: null });
    expect(await run({ task: pending, success: false, agentState: state })).toMatchObject({ verified: true });
    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    expect(releaseRetryHold).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('transfers unsupported cleanup verification back to bounded recovery', async () => {
    updateTask.mockResolvedValueOnce({ status: 'in_progress' });
    const state = { ...agentState({ isPersistentWorktree: true, repoStateVerification: { status: 'pending' } }),
      result: { success: false, cleanupPending: true } };
    expect(await run({ success: false, agentState: state })).toMatchObject({ skipReason: 'cleanup-transferred-to-recovery' });
    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'in_progress',
      metadata: expect.objectContaining({ failureCount: 1, retryPendingCleanup: 'agent-1' }) }), 'user', expect.any(Object));
    expect(releaseRetryHold).toHaveBeenCalledOnce();
    expect(recordRepoStateVerification).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({ status: 'completed', reasons: ['cleanup-transferred-to-recovery'] }));
  });

  it.each(['OPEN', 'CLOSED'])('transfers a definitive %s undelivered PR out of the cleanup hold', async prState => {
    updateTask.mockResolvedValueOnce({ status: 'in_progress' });
    const pending = { ...task({ openPR: false, claimFlow: true }), status: 'in_progress' };
    pending.metadata = { ...pending.metadata, deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' };
    getTaskById.mockResolvedValue(pending);
    localBranch(true);
    existsSync.mockReturnValue(true);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: prState, url: 'https://github.com/example/repo/pull/7' });
    const state = { ...agentState(), result: { success: false, cleanupPending: true } };
    expect(await run({ task: pending, prExpected: false, success: false, agentState: state })).toMatchObject({ skipReason: 'cleanup-transferred-to-recovery' });
    expect(releaseRetryHold).toHaveBeenCalledOnce();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['parked', 'unverified', 'wrong-issue', 'open-pr'])('retains only an independently verified parked swarm checkout: %s', async scenario => {
    const branch = 'claim/issue-42';
    const capture = { version: 1, agentId: 'agent-swarm', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch, path: '/tree/42', head: HEAD };
    const delivered = { ...capture, branch: 'claim/issue-43', path: '/tree/43' };
    const outcome = { status: 'incomplete', recovery: { mode: 'cleanup' } };
    const state = { id: 'agent-swarm', taskId: 'task-1', status: 'completed', startedAt: CREATED_AT,
      result: { executionSuccess: true, deliveryRecoveryOwned: true, cleanupPending: true, taskOutcome: outcome },
      metadata: { isWorktree: false, workspacePath: '/repo', configClaimFlow: true, claimPicksOwnBranch: true,
        claimBranches: [branch, delivered.branch], completedCheckouts: [capture, delivered], repoStateVerification: { status: 'pending' } } };
    const pending = { ...task({ claimFlow: true }), status: 'in_progress', metadata: { ...task({ claimFlow: true }).metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: state.id } };
    getTaskById.mockResolvedValue(pending);
    listWorktrees.mockResolvedValue([capture, delivered].map(row => ({ branch: `refs/heads/${row.branch}`, path: row.path, head: row.head })));
    readCompletedCheckoutIdentity.mockImplementation(async ({ branch: name }) => name === branch ? capture : delivered);
    readCheckoutPathPresence.mockResolvedValue(true);
    localBranch(true);
    findPullRequestForBranch.mockImplementation(async name => name === delivered.branch
      ? { status: 'found', detail: 'MERGED', url: 'https://github.com/example/repo/pull/43' }
      : scenario === 'open-pr' ? { status: 'found', detail: 'OPEN', url: 'https://github.com/example/repo/pull/42' }
        : { status: 'none', url: null, detail: null });
    verifyCleanupClaimDisposition.mockResolvedValue(scenario === 'unverified' ? { status: 'unverified' }
      : { status: 'verified', issues: [{ issue: scenario === 'wrong-issue' ? 43 : 42, disposition: 'operator-blocked' }] });
    updateTask.mockResolvedValue({ status: 'in_progress' });
    const result = await run({ agentId: state.id, task: pending, agentState: state, success: false });
    if (scenario === 'parked') {
      expect(result.branches).toMatchObject([{ branch, verified: false, skipReason: 'cleanup-delivery-unverified' },
        { branch: delivered.branch, verified: false }]);
      expect(recordRepoStateVerification).toHaveBeenLastCalledWith(state.id, expect.objectContaining({ status: 'pending' }));
      expect(updateTask).not.toHaveBeenCalled();
      expect(releaseRetryHold).not.toHaveBeenCalled();
    } else {
      expect(result.skipReason).toBe('cleanup-transferred-to-recovery');
      expect(releaseRetryHold).toHaveBeenCalledOnce();
    }
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it.each(['follow-up', 'capture'])('immediately finalizes receipt-retired delivery after %s, including duplicate observations', async event => {
    const completed = { version: 1, agentId: 'agent-1', repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD,
      startedAt: CREATED_AT, capturedAt: CREATED_AT };
    const state = { ...agentState({ instanceId: 'fixture-local', completedCheckouts: [completed],
      reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' }, repoStateVerification: { status: 'pending' },
      completionCleanup: { version: 1 } }), id: 'agent-1', taskId: 'task-1', status: 'completed',
      result: { success: false, executionSuccess: true, cleanupPending: true } };
    getAgentRecord.mockResolvedValue(state);
    // The old source SHA is not an ancestor after squash; only the actual merge is.
    execGit.mockImplementation(async args => ({ exitCode: args[0] === 'merge-base' ? (args[2] === '3'.repeat(40) ? 0 : 1) : 1, stdout: '' }));
    const followUp = { id: 'delivery-follow-up', status: 'completed', metadata: { reviewLoopFollowUp: 'true',
      sourceAgentId: 'agent-1', sourceTaskId: 'task-1', reviewLoopPRBranch: BRANCH } };
    queuedTasks([followUp]);
    const events = new EventEmitter();
    const unbind = bindCompletionRetirementEvents(events);
    const name = event === 'capture' ? 'agent:checkout-captured' : 'tasks:changed';
    const payload = event === 'capture' ? { agentId: 'agent-1' } : { type: 'internal', task: followUp, previousStatus: 'in_progress' };
    events.emit(name, payload);
    events.emit(name, payload);
    await vi.waitFor(() => expect(recordRepoStateVerification).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({ status: 'completed' })));
    unbind();
    expect(updateTask).toHaveBeenCalledOnce();
    expect(updateTask).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    expect(recordRepoStateVerification).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({ status: 'completed' }));
    expect(addTask).not.toHaveBeenCalled();
    expect(inspectOrQueueCompletedReview).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(state.result).toEqual({ success: false, executionSuccess: true, cleanupPending: true });
  });

  it.each(['verified', 'startup', 'duplicate', 'live-owner', 'live-path', 'live-ref'])(
    'settles only physical cleanup from its own seed and current inventory: %s', async scenario => {
      const physical = { dev: '1', ino: '2', birthtimeNs: '3' };
      const seed = { version: 1, agentId: 'unknown-source', startedAt: CREATED_AT,
        seededAt: '2026-01-01T00:00:01.000Z', repoPath: '/repo', branch: BRANCH, path: WORKTREE,
        repository: physical, checkout: physical,
        incarnation: { pointer: physical, gitdir: { ...physical, path: '/repo/.git/worktrees/original' } } };
      const state = { id: seed.agentId, taskId: 'no-change-investigation', status: 'completed', startedAt: CREATED_AT,
        completedAt: '2026-01-01T00:01:00.000Z', result: { success: false, validationPassed: false, taskOutcome: { status: 'blocked' } },
        metadata: { instanceId: 'fixture-local', sourceWorkspace: '/repo', workspacePath: WORKTREE, worktreeBranch: BRANCH,
          checkoutSeeds: [seed], completedCheckouts: [], checkoutCapture: { status: 'pending', unknown: true, targets: [] },
          repoStateVerification: { status: 'pending' }, completionCleanup: { status: 'pending' } } };
      const checkoutIdentity = retirementCheckoutIdentityFromPointer(physical);
      const receipt = { path: WORKTREE, branch: BRANCH, head: HEAD, checkoutIdentity,
        branchDeleted: true, retiredAt: '2026-01-01T00:02:00.000Z', archiveDir: null };
      if (scenario === 'live-owner') readClaimOwnershipAgents.mockResolvedValue([{ status: 'running', metadata: {
        sourceWorkspace: '/repo', worktreeBranch: BRANCH } }]);
      if (scenario === 'live-path') readCheckoutPathPresence.mockResolvedValue(true);
      if (scenario === 'live-ref') readLocalBranchPresence.mockResolvedValue(true);
      getAgentRecord.mockResolvedValue(state); readBranchCompletionPolicies.mockResolvedValue([state]);
      if (scenario === 'startup' || scenario === 'duplicate') {
        // A receipt written before restart settles without waiting for retryAt.
        state.metadata.completionCleanup.retryAt = '2999-01-01T00:00:00Z';
        recordAbsentCheckoutRetirement.mockImplementationOnce(async () => {
          state.metadata.checkoutCapture.status = 'retired';
          state.metadata.completionCleanup.status = state.metadata.repoStateVerification.status = 'completed';
          return true;
        });
        if (scenario === 'startup') {
          await sweepRepoStateVerifications();
          expect(loadSchedule).not.toHaveBeenCalled();
        } else {
          const events = new EventEmitter(), unbind = bindCompletionRetirementEvents(events);
          try {
            const observe = events.listeners('checkout:retired')[0];
            await observe({ appId: 'demo-app', ...receipt });
            await observe({ appId: 'demo-app', ...receipt });
          } finally { unbind(); }
        }
      } else {
        const events = new EventEmitter(), unbind = bindCompletionRetirementEvents(events);
        try { await events.listeners('checkout:retired')[0]({ appId: 'demo-app', ...receipt }); } finally { unbind(); }
      }
      const settled = ['verified', 'startup', 'duplicate'].includes(scenario);
      expect(recordAbsentCheckoutRetirement).toHaveBeenCalledTimes(settled ? 1 : 0);
      if (settled) expect(recordAbsentCheckoutRetirement).toHaveBeenCalledWith(state.id, state, { path: WORKTREE, branch: BRANCH });
      expect(state.metadata.completedCheckouts).toEqual([]);
      expect(state.result).toEqual({ success: false, validationPassed: false, taskOutcome: { status: 'blocked' } });
      expect(addTask).not.toHaveBeenCalled(); expect(updateTask).not.toHaveBeenCalled();
      expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    });

  it.each(['startup', 'direct', 'wrong-parent', 'wrong-task', 'own-seed', 'live-owner', 'live-source-path', 'wrong-branch'])(
    'settles only a primary continuation of an already retired inherited scope: %s', async scenario => {
      const physical = { dev: '1', ino: '2', birthtimeNs: '3' };
      const seed = { version: 1, agentId: 'parent', startedAt: CREATED_AT, seededAt: '2026-01-01T00:00:01.000Z',
        repoPath: '/repo', branch: BRANCH, path: WORKTREE, repository: physical, checkout: physical,
        incarnation: { pointer: physical, gitdir: { ...physical, path: '/repo/.git/worktrees/parent' } } };
      const parent = { id: 'parent', taskId: 'old-claim', status: 'completed', startedAt: CREATED_AT,
        completedAt: '2026-01-01T00:01:00.000Z', result: { success: false }, metadata: {
          instanceId: 'fixture-local', sourceWorkspace: '/repo', workspacePath: WORKTREE, worktreeBranch: BRANCH,
          checkoutSeeds: [seed], completedCheckouts: [{ version: 1, agentId: 'parent', startedAt: CREATED_AT,
            capturedAt: '2026-01-01T00:00:59.000Z', repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD,
            incarnation: seed.incarnation }], completionCleanup: { status: 'completed' }, repoStateVerification: { status: 'completed' } } };
      const child = { id: 'child', taskId: 'old-claim', status: 'completed', startedAt: '2026-01-01T00:04:00.000Z',
        completedAt: '2026-01-01T00:05:00.000Z', result: { success: false, executionSuccess: true, taskOutcome: { status: 'incomplete' } },
        metadata: { instanceId: 'fixture-local', isWorktree: false, workspacePath: '/repo', resumedFromAgentId: 'parent',
          claimBranches: [BRANCH], checkoutCapture: { status: 'pending', unknown: true, targets: [] },
          completionCleanup: { status: 'pending' }, repoStateVerification: { status: 'pending' } } };
      const receipt = { path: WORKTREE, branch: BRANCH, head: HEAD, checkoutIdentity: retirementCheckoutIdentityFromPointer(physical),
        branchDeleted: true, archiveDir: null, retiredAt: '2026-01-01T00:02:00.000Z' };
      if (scenario === 'wrong-parent') child.metadata.resumedFromAgentId = 'missing';
      if (scenario === 'wrong-task') parent.taskId = 'other-task';
      if (scenario === 'own-seed') child.metadata.checkoutSeeds = [seed];
      if (scenario === 'wrong-branch') child.metadata.claimBranches = ['unrelated'];
      if (scenario === 'live-source-path') readCheckoutPathPresence.mockResolvedValue(true);
      if (scenario === 'live-owner') readClaimOwnershipAgents.mockResolvedValue([{ status: 'running', metadata: { sourceWorkspace: '/repo', worktreeBranch: BRANCH } }]);
      loadSchedule.mockResolvedValue({ executions: { 'task:branch-reconcile': { perApp: { app: { branchReconcileOutcome: { retired: [receipt] } } } } } });
      getAgentRecord.mockImplementation(async id => id === child.id ? child : id === parent.id ? parent : null);
      readBranchCompletionPolicies.mockResolvedValue([parent, child]);
      if (scenario === 'direct') await resumeAgentCompletionRetirement(child.id);
      else await sweepRepoStateVerifications();
      expect(recordAbsentCheckoutRetirement).toHaveBeenCalledTimes(['startup', 'direct', 'own-seed'].includes(scenario) ? 1 : 0);
      if (['startup', 'direct', 'own-seed'].includes(scenario)) expect(recordAbsentCheckoutRetirement).toHaveBeenCalledWith(child.id, child, {
        path: WORKTREE, branch: BRANCH, inheritedFromAgentId: parent.id });
      expect(child.result).toEqual({ success: false, executionSuccess: true, taskOutcome: { status: 'incomplete' } });
      expect(child.metadata.checkoutSeeds).toEqual(scenario === 'own-seed' ? [seed] : undefined);
      expect(addTask).not.toHaveBeenCalled(); expect(updateTask).not.toHaveBeenCalled(); expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    });

  it.each(['deep-held-history', 'deep-held-stamp-failed'])(
    'reaches a vanished own-seed checkout beyond the startup batch: %s', async scenario => {
      const physical = { dev: '1', ino: '2', birthtimeNs: '3' };
      const create = index => {
        const id = `seeded-${index}`, branch = `feature/seeded-${index}`, path = `/repo/worktrees/${id}`;
        const seed = { version: 1, agentId: id, startedAt: CREATED_AT, seededAt: '2026-01-01T00:00:01.000Z',
          repoPath: '/repo', branch, path, repository: physical, checkout: physical,
          incarnation: { pointer: { ...physical, ino: String(index + 10) }, gitdir: { ...physical, path: `/repo/.git/worktrees/${id}` } } };
        const agent = { id, taskId: `failed-${index}`, status: 'completed', startedAt: CREATED_AT,
          completedAt: '2026-01-01T00:01:00.000Z', result: { success: false, validationPassed: false },
          metadata: { instanceId: 'fixture-local', sourceWorkspace: '/repo', workspacePath: path, worktreeBranch: branch,
            checkoutSeeds: [seed], completedCheckouts: [], checkoutCapture: { status: 'pending', unknown: true },
            repoStateVerification: { status: 'pending' }, completionCleanup: { status: 'pending', retryAt: '2999-01-01T00:00:00Z' } } };
        return { agent, receipt: { path, branch, head: HEAD, checkoutIdentity: retirementCheckoutIdentityFromPointer(seed.incarnation.pointer),
          branchDeleted: true, archiveDir: null, retiredAt: '2026-01-01T00:02:00.000Z' } };
      };
      const deepHeld = scenario.startsWith('deep-held');
      const rows = Array.from({ length: 13 }, (_, index) => create(index));
      const target = rows.at(-1).agent;
      if (scenario === 'ineligible-history') for (const [index, { agent }] of rows.slice(0, -1).entries()) {
        if (index % 3 !== 1) agent.metadata.checkoutSeeds = [];
        if (index % 3 === 1) agent.metadata.worktreeBranch = 'mismatched-branch';
      }
      const receipts = rows.filter((_, index) => deepHeld || index % 3 !== 2 || index === rows.length - 1).map(row => row.receipt);
      loadSchedule.mockResolvedValue({ executions: { 'task:branch-reconcile': { perApp: { 'demo-app': {
        branchReconcileOutcome: { retired: receipts, retirementReceiptEvidence: {} } } } } } });
      readBranchCompletionPolicies.mockResolvedValue(rows.map(row => row.agent));
      readCheckoutPathPresence.mockImplementation(async path => deepHeld && path !== target.metadata.workspacePath);
      recordAbsentCheckoutRetirement.mockImplementation(async (_id, agent) => {
        agent.metadata.checkoutCapture.status = 'retired';
        agent.metadata.completionCleanup.status = agent.metadata.repoStateVerification.status = 'completed';
        return true;
      });
      let stampFailed = false;
      recordCompletionCleanup.mockImplementation(async (id, _startedAt, patch) => {
        if (scenario === 'deep-held-stamp-failed' && !stampFailed) {
          stampFailed = true;
          throw new Error('synthetic attempt write unavailable');
        }
        const row = rows.find(row => row.agent.id === id);
        row.agent.metadata.completionCleanup = { ...row.agent.metadata.completionCleanup, ...patch };
        return true;
      });
      try {
        await sweepRepoStateVerifications();
        expect(loadSchedule).not.toHaveBeenCalled();
        if (deepHeld) {
          expect(recordAbsentCheckoutRetirement).not.toHaveBeenCalled();
          await sweepRepoStateVerifications();
          expect(loadSchedule).not.toHaveBeenCalled();
        }
        expect(recordAbsentCheckoutRetirement).toHaveBeenCalledExactlyOnceWith(target.id, target, expect.any(Object));
        if (!deepHeld) expect(recordCompletionCleanup).not.toHaveBeenCalled();
        if (scenario === 'deep-held-stamp-failed') expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('synthetic attempt write unavailable'));
        expect(addTask).not.toHaveBeenCalled(); expect(updateTask).not.toHaveBeenCalled();
      } finally {
        recordAbsentCheckoutRetirement.mockReset().mockResolvedValue(true);
        recordCompletionCleanup.mockReset().mockResolvedValue(true);
      }
    });

  it.each(['sweep', 'retired', 'still-owner', 'live-owner', 'live-path', 'captured-path-present', 'live-ref', 'registered'])(
    'settles a handed-off cleanup run once its own checkout is gone, preserving its result: %s', async scenario => {
      const pointer = { dev: '1', ino: '2', birthtimeNs: '3' };
      // Capture canonicalizes the checkout path; both spellings must be gone.
      const capturedPath = scenario === 'captured-path-present' ? `/private${WORKTREE}` : WORKTREE;
      const result = { success: false, executionSuccess: true, validationPassed: true, cleanupPending: true,
        deliveryRecoveryOwned: true, taskOutcome: { status: 'incomplete', recovery: { mode: 'cleanup' } } };
      const handedOff = { id: 'handed-off', taskId: 'task-1', status: 'completed', startedAt: CREATED_AT,
        completedAt: '2026-01-01T00:02:00.000Z', result: structuredClone(result), metadata: { instanceId: 'fixture-local',
          isWorktree: true, sourceWorkspace: '/repo', workspacePath: WORKTREE, worktreeBranch: BRANCH,
          checkoutCapture: { status: 'captured' }, repoStateVerification: { status: 'pending' }, completionCleanup: { status: 'pending' },
          completedCheckouts: [{ version: 1, agentId: 'handed-off', startedAt: CREATED_AT, capturedAt: '2026-01-01T00:01:00.000Z',
            repoPath: '/repo', branch: BRANCH, path: capturedPath, head: HEAD, incarnation: { pointer } }] } };
      getAgentRecord.mockImplementation(async id => id === handedOff.id ? handedOff : null);
      readBranchCompletionPolicies.mockResolvedValue([handedOff]);
      // Another run delivered and completed the task; only `still-owner` keeps this run as its cleanup owner.
      getTaskById.mockResolvedValue({ ...task(), status: scenario === 'still-owner' ? 'in_progress' : 'completed', metadata: {
        ...task().metadata, ...(scenario === 'still-owner' && { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: handedOff.id }) } });
      // A current owner must still prove delivery; absence alone never settles it.
      if (scenario === 'still-owner') execGit.mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });
      if (scenario === 'live-owner') readClaimOwnershipAgents.mockResolvedValue([{ status: 'running',
        metadata: { sourceWorkspace: '/repo', worktreeBranch: BRANCH } }]);
      if (scenario === 'live-path') readCheckoutPathPresence.mockResolvedValue(true);
      if (scenario === 'captured-path-present') readCheckoutPathPresence.mockImplementation(async path => path === capturedPath);
      if (scenario === 'live-ref') readLocalBranchPresence.mockResolvedValue(true);
      if (scenario === 'registered') listWorktrees.mockResolvedValue([{ branch: `refs/heads/${BRANCH}`, path: '/repo/elsewhere', head: HEAD }]);
      if (scenario === 'retired') {
        const events = new EventEmitter(), unbind = bindCompletionRetirementEvents(events);
        try {
          await events.listeners('checkout:retired')[0]({ appId: 'demo-app', path: capturedPath, branch: BRANCH, head: HEAD,
            checkoutIdentity: retirementCheckoutIdentityFromPointer(pointer) });
        } finally { unbind(); }
      } else await sweepRepoStateVerifications();
      const settled = ['sweep', 'retired'].includes(scenario);
      expect(recordAbsentCheckoutRetirement).toHaveBeenCalledTimes(settled ? 1 : 0);
      if (settled) expect(recordAbsentCheckoutRetirement).toHaveBeenCalledWith(handedOff.id, handedOff, { path: WORKTREE, branch: BRANCH });
      expect(handedOff.result).toEqual(result);
      expect(addTask).not.toHaveBeenCalled(); expect(updateTask).not.toHaveBeenCalled();
      expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    });

  it.each(['verified', 'changed-generation', 'forge-unavailable'])(
    'settles an older successful capture on a matching wake with verified merged delivery: %s', async scenario => {
      const pointer = { dev: '1', ino: '2', birthtimeNs: '3' };
      const completed = { version: 1, agentId: 'agent-1', repoPath: '/repo', branch: BRANCH, path: WORKTREE,
        head: '4'.repeat(40), startedAt: CREATED_AT, capturedAt: CREATED_AT, incarnation: { pointer } };
      const state = { ...agentState({ instanceId: 'fixture-local', completedCheckouts: [completed],
        reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' }, repoStateVerification: { status: 'pending' },
        completionCleanup: { status: 'completed', version: 1 } }), id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT,
        result: { success: true, executionSuccess: true } };
      getAgentRecord.mockResolvedValue(state);
      readBranchCompletionPolicies.mockResolvedValue([state]);
      execGh.mockResolvedValue(openView({ state: 'MERGED' }));
      if (scenario === 'forge-unavailable') readMergedPrDelivery.mockRejectedValue(new Error('forge unavailable'));
      const events = new EventEmitter();
      const unbind = bindCompletionRetirementEvents(events);
      try {
        await events.listeners('checkout:retired')[0]({ appId: 'demo-app', path: WORKTREE, branch: BRANCH, head: HEAD,
          checkoutIdentity: retirementCheckoutIdentityFromPointer(scenario === 'changed-generation' ? { ...pointer, ino: '9' } : pointer) });
      } finally { unbind(); }
      if (scenario === 'verified' || scenario === 'changed-generation') {
        expect(recordRepoStateVerification).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({ status: 'completed' }));
      } else {
        expect(recordRepoStateVerification.mock.calls.some(([, row]) => row.status === 'completed')).toBe(false);
      }
        expect(addTask).not.toHaveBeenCalled();
      expect(retireInventoriedCheckout).not.toHaveBeenCalled();
      expect(state.result).toEqual({ success: true, executionSuccess: true });
    });

  it.each([{ delivered: true }, { delivered: false }, { delivered: true, restart: true }])('reconciles an eventual merge after a terminal pre-merge report with exact proof (%j)', async ({ delivered, restart }) => {
    const capture = { version: 1, agentId: 'agent-1', repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD,
      startedAt: CREATED_AT, capturedAt: CREATED_AT };
    const originalResult = { success: false, executionSuccess: true, deliveryRecoveryOwned: true,
      taskOutcome: { status: 'incomplete', reason: 'Main moved during three guard rounds.' } };
    const state = { ...agentState({ instanceId: 'fixture-local', completedCheckouts: [capture],
      completionCleanup: { status: 'completed', stages: { worktree: { status: 'done', value: [] } } } }),
      id: 'agent-1', taskId: 'task-1', status: 'completed', result: originalResult };
    getAgentRecord.mockResolvedValue(state);
    getTaskById.mockResolvedValue({ ...task(), status: 'completed' });
    execGit.mockResolvedValue({ exitCode: 1, stdout: '' });
    if (!delivered) readMergedPrDelivery.mockRejectedValue(new Error('forge unavailable'));
    const followUp = { id: 'follow-up', status: 'completed', metadata: { reviewLoopFollowUp: 'true',
      sourceAgentId: 'agent-1', sourceTaskId: 'task-1', reviewLoopPRBranch: BRANCH,
      reviewLoopPRUrl: 'https://github.com/example/repo/pull/7',
      mergedReviewFollowUp: { status: 'verified', prUrl: 'https://github.com/example/repo/pull/7' } } };
    queuedTasks([followUp]);
    if (restart) {
      readBranchCompletionPolicies.mockResolvedValueOnce([state]);
      await sweepRepoStateVerifications();
    } else await observeCompletedTask(followUp);
    if (delivered) expect(recordRepoStateVerification).toHaveBeenCalledWith('agent-1', expect.objectContaining({ deliveryVerified: true }));
    else expect(recordRepoStateVerification).not.toHaveBeenCalled();
    expect(state.result).toEqual(originalResult);
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it('replays a failed no-PR run cleanup at owner release without promoting its original result', async () => {
    const state = { id: 'failed-no-pr', taskId: 'failed-task', status: 'completed',
      result: { success: false, executionSuccess: true, taskOutcome: { status: 'blocked' } },
      metadata: { completionCleanup: { status: 'pending' } } };
    getAgentRecord.mockResolvedValue(state);
    getTaskById.mockResolvedValue({ id: 'failed-task', taskType: 'internal', status: 'blocked', metadata: { failureCount: 3 } });
    const before = JSON.stringify(state);
    expect(await resumeAgentCompletionRetirement(state.id)).toMatchObject({ cleanupReplayed: true,
      verified: false, skipReason: 'original-result-preserved' });
    expect(replayAgentCompletionCleanup).toHaveBeenCalledWith(state);
    expect(recordRepoStateVerification).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(JSON.stringify(state)).toBe(before);
  });

  it('waits out a pre-release owner-active audit and immediately verifies again after release', async () => {
    const completed = { version: 1, agentId: 'agent-1', repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD,
      startedAt: CREATED_AT, capturedAt: CREATED_AT };
    const state = { ...agentState({ instanceId: 'fixture-local', completedCheckouts: [completed],
      reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' }, repoStateVerification: { status: 'pending' } }),
      id: 'agent-1', taskId: 'task-1', status: 'completed', result: { success: false, cleanupPending: true } };
    getAgentRecord.mockResolvedValue(state);
    const followUp = { id: 'follow-up', status: 'completed', metadata: { reviewLoopFollowUp: true,
      sourceAgentId: 'agent-1', sourceTaskId: 'task-1', reviewLoopPRBranch: BRANCH } };
    queuedTasks([followUp]);
    let releaseFirst, entered;
    const reached = new Promise(resolve => { entered = resolve; });
    getAllTasks.mockImplementationOnce(() => { entered(); return new Promise(resolve => { releaseFirst = resolve; }); });
    const preRelease = run({ agentState: state, success: false });
    await reached;
    const afterRelease = observeCompletedTask(followUp);
    releaseFirst({ user: { tasks: [] }, cos: { tasks: [{ ...followUp, status: 'pending', metadata: { ...followUp.metadata, app: 'demo-app' } }] } });
    expect(await preRelease).toMatchObject({ skipReason: 'follow-up-pending' });
    expect(await afterRelease).toMatchObject({ verified: true });
    expect(updateTask).toHaveBeenCalledOnce();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('does not wake a different task or another instance from follow-up metadata', async () => {
    const followUp = { status: 'completed', metadata: { reviewLoopFollowUp: true, sourceAgentId: 'agent-1', sourceTaskId: 'task-1' } };
    for (const state of [{ taskId: 'another-task', metadata: { instanceId: 'fixture-local' } },
      { taskId: 'task-1', metadata: { instanceId: 'another-instance' } }]) {
      getAgentRecord.mockResolvedValue(state);
      await observeCompletedTask(followUp);
    }
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('ignores the exact cleanup task itself while preserving a different pending owner', async () => {
    const own = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      existingBranch: BRANCH, deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const state = { ...agentState(), result: { success: false, cleanupPending: true } };
    queuedTasks([own]);
    expect((await run({ success: false, agentState: state, task: own })).skipReason).not.toBe('follow-up-pending');
    queuedTasks([own, { ...own, id: 'other-task' }]);
    expect(await run({ success: false, agentState: state, task: own })).toMatchObject({ skipReason: 'follow-up-pending' });
  });

  it('ignores independent repositories with the same branch and deduplicates app reads per audit', async () => {
    getAppById.mockImplementation(async id => ({ id, repoPath: id === 'demo-app' ? '/repo' : '/other' }));
    readGitCommonDirectory.mockImplementation(async path => `${path}/.git`);
    queuedTasks(['first', 'second'].map(id => ({ id, status: 'pending', metadata: { app: 'other-app', existingBranch: BRANCH } })));
    expect((await run()).skipReason).not.toBe(REPO_STATE_SKIPS.FOLLOW_UP_PENDING);
    expect(getAppById.mock.calls.filter(([id]) => id === 'other-app')).toHaveLength(1);
    expect(readGitCommonDirectory).toHaveBeenCalledWith('/other');
  });

  it.each(['/alias', '/linked-worktree'])('preserves another app sharing the common directory through %s', async repoPath => {
    getAppById.mockImplementation(async id => ({ id, repoPath: id === 'demo-app' ? '/repo' : repoPath }));
    queuedTasks([{ status: 'pending', metadata: { app: 'alias-app', existingBranch: BRANCH } }]);
    expect(await run()).toMatchObject({ skipReason: REPO_STATE_SKIPS.FOLLOW_UP_PENDING });
    expect(readGitCommonDirectory).toHaveBeenCalledWith(repoPath);
  });

  it.each(['missing-scope', 'missing-app', 'app-read-failed', 'missing-path', 'unreadable-target', 'unreadable-candidate'])('holds when ownership identity is unknown: %s', async failure => {
    getAppById.mockImplementation(async id => {
      if (id === 'demo-app') return { id, repoPath: '/repo' };
      if (failure === 'app-read-failed') throw new Error('unreadable');
      if (failure === 'missing-app') return null;
      return { id, repoPath: failure === 'missing-path' ? undefined : '/other' };
    });
    readGitCommonDirectory.mockImplementation(async path => !path
      || path === (failure === 'unreadable-target' ? '/repo' : failure === 'unreadable-candidate' ? '/other' : '') ? null : `${path}/.git`);
    queuedTasks([{ status: 'pending', metadata: { app: failure === 'missing-scope' ? undefined : 'other-app', existingBranch: BRANCH } }]);
    expect(await run()).toMatchObject({ skipReason: REPO_STATE_SKIPS.GATE_UNREADABLE });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each([[], ['Branch preserved by ordinary cleanup']])('settles a merged, absent checkout cleanup handoff without a backup receipt despite warnings %j', async cleanupWarnings => {
    const state = { ...agentState({ reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' },
      repoStateVerification: { status: 'pending' } }), result: { success: false, cleanupPending: true } };
    expect(await run({ success: false, agentState: state, cleanupWarnings })).toMatchObject({ verified: true, skipReason: null });
    expect(updateTask).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', {
      expectedStatus: 'in_progress', expectedMetadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' },
    });
    expect(recordCleanupOutcome).toHaveBeenLastCalledWith('agent-1', {
      status: 'verified', reason: 'already-absent-merged', branch: BRANCH, path: WORKTREE,
      prUrl: 'https://github.com/example/repo/pull/7', committedIntegrationVerified: true,
    });
    expect(recordRepoStateVerification).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({ status: 'completed' }));
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['absent', 'present'])('verifies a cleanup-owning capture-pending run by forge delivery once its seed checkout is %s', async scenario => {
    const physical = { dev: '1', ino: '2', birthtimeNs: '3' };
    const seed = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, seededAt: CREATED_AT, repoPath: '/repo', branch: BRANCH,
      path: WORKTREE, repository: physical, checkout: physical, incarnation: { pointer: physical, gitdir: { ...physical, path: '/repo/.git/worktrees/a' } } };
    const state = { ...agentState({ reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' }, checkoutSeeds: [seed],
      completedCheckouts: [], checkoutCapture: { status: 'pending', unknown: true, targets: [] }, repoStateVerification: { status: 'pending' }, completionCleanup: { status: 'pending' } }),
      id: 'agent-1', status: 'completed', result: { success: false, cleanupPending: true } };
    if (scenario === 'present') readCheckoutPathPresence.mockResolvedValue(true);
    const result = await run({ success: false, agentState: state });
    if (scenario === 'absent') {
      expect(result).toMatchObject({ verified: true, skipReason: null });
      expect(updateTask).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    } else {
      expect(result).toMatchObject({ verified: false, skipReason: 'checkout-capture-pending' });
      expect(updateTask).not.toHaveBeenCalled();
    }
  });

  it('settles captured merged delivery even when the original task did not request opening a PR', async () => {
    const captured = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD };
    const state = { ...agentState({ completedCheckouts: [captured], repoStateVerification: { status: 'pending' } }),
      id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT, result: { success: false, cleanupPending: true } };
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/7', detail: 'MERGED' });
    expect(await run({ task: task({ openPR: 'false' }), prExpected: false, success: false, agentState: state }))
      .toMatchObject({ verified: true });
    expect(readMergedPrDelivery).toHaveBeenCalledWith('/repo', BRANCH, 'https://github.com/example/repo/pull/7',
      expect.objectContaining({ exactDeliveredHead: HEAD }));
    expect(updateTask).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each([['present', true], ['unreadable', null]])('keeps cleanup pending when the merged remote branch is %s', async (_label, remote) => {
    const state = { ...agentState({ reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' },
      repoStateVerification: { status: 'pending' } }), result: { success: false, cleanupPending: true } };
    listRemoteHeads.mockResolvedValue(remote === null ? null : new Map([[BRANCH, HEAD]]));
    expect(await run({ success: false, agentState: state })).toMatchObject({ verified: false,
      skipReason: remote ? 'remote-branch-present' : 'remote-branch-unverified' });
    expect(updateTask).not.toHaveBeenCalled();
    expect(recordCleanupOutcome).not.toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'verified' }));
  });

  it.each(['advanced', 'rebased'])('settles absent merged delivery after a follow-up %s the captured head without a retirement receipt', async scenario => {
    const captured = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: '4'.repeat(40) };
    const state = { ...agentState({ completedCheckouts: [captured], repoStateVerification: { status: 'pending' },
      reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' } }),
    id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT,
    result: { success: false, cleanupPending: true } };
    // Neither local ancestry (rebases rewrite it) nor a removal receipt is
    // needed to settle a merged PR whose checkout and refs are already gone.
    execGit.mockImplementation(async () => ({ exitCode: scenario === 'rebased' ? 1 : 0, stdout: '' }));
    expect(await run({ success: false, agentState: state })).toMatchObject({ verified: true });
    expect(readMergedPrDelivery).toHaveBeenCalledExactlyOnceWith('/repo', BRANCH,
      'https://github.com/example/repo/pull/7', expect.objectContaining({ exactDeliveredHead: captured.head }));
    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['bound', 'wrong-source', 'wrong-branch', 'wrong-app'])('uses the server delivery follow-up target to settle a rebased parent: %s', async scenario => {
    const captured = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: '4'.repeat(40) };
    const state = { ...agentState({ completedCheckouts: [captured], repoStateVerification: { status: 'pending' } }),
      id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT, result: { success: false, cleanupPending: true } };
    const source = { ...task({ deliveryFollowUpTaskId: 'follow-up', deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' }),
      status: 'in_progress' };
    const followUp = { id: 'follow-up', status: 'completed', metadata: { reviewLoopFollowUp: 'true', sourceTaskId: source.id,
      sourceAgentId: scenario === 'wrong-source' ? 'another-agent' : state.id,
      reviewLoopPRBranch: scenario === 'wrong-branch' ? 'another-branch' : BRANCH,
      app: scenario === 'wrong-app' ? 'another-app' : source.metadata.app,
      reviewLoopPRUrl: 'https://github.com/example/repo/pull/7' } };
    getTaskById.mockImplementation(async id => id === 'follow-up' ? followUp : source);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: followUp.metadata.reviewLoopPRUrl, detail: 'MERGED' });
    execGit.mockResolvedValue({ exitCode: 1, stdout: '' });
    const result = await run({ task: source, success: false, agentState: state });
    if (scenario === 'bound') expect(result).toMatchObject({ verified: true, skipReason: null });
    else expect(result.verified).toBe(false);
    if (scenario === 'bound') expect(updateTask).toHaveBeenCalledWith(source.id,
      expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    else expect(updateTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['contained', 'not-contained', 'lookup-unavailable', 'remote-branch'])('settles an unpublished no-change checkout only when its captured head is in the default branch: %s', async scenario => {
    const captured = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD };
    const state = { ...agentState({ completedCheckouts: [captured], repoStateVerification: { status: 'pending' } }),
      id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT, result: { success: false, cleanupPending: true } };
    findPullRequestForBranch.mockResolvedValue(scenario === 'lookup-unavailable' ? { status: 'unavailable' } : { status: 'none', url: null, detail: null });
    // An unmerged remote branch may hold work beyond the contained local capture.
    if (scenario === 'remote-branch') listRemoteHeads.mockResolvedValue(new Map([[BRANCH, 'f'.repeat(40)]]));
    execGit.mockImplementation(async args => ({ exitCode: args[0] === 'merge-base' && args[2] === HEAD
      && args[3] === 'refs/remotes/origin/main' && scenario !== 'not-contained' ? 0 : 1, stdout: '' }));
    const result = await run({ success: false, agentState: state });
    if (scenario === 'contained') {
      expect(result).toMatchObject({ verified: true, skipReason: null });
      expect(recordCleanupOutcome).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({
        status: 'verified', reason: 'already-absent-integrated', committedIntegrationVerified: true }));
      expect(updateTask).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    } else {
      expect(result).toMatchObject({ verified: false, skipReason: 'absent-checkout-integration-unverified' });
      expect(updateTask).not.toHaveBeenCalled();
    }
    expect(readMergedPrDelivery).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['contained', 'not-contained', 'other-refusal', 'remote-branch', 'wrong-capture', 'uncaptured'])('settles a merged contributor-fork PR from captured-head ancestry only when proven: %s', async scenario => {
    const captured = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: scenario === 'wrong-capture' ? '/other-instance' : '/repo', branch: BRANCH, path: WORKTREE, head: HEAD };
    const state = { ...agentState({ completedCheckouts: scenario === 'uncaptured' ? [] : [captured], repoStateVerification: { status: 'pending' },
      reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' } }),
    id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT, result: { success: false, cleanupPending: true } };
    readMergedPrDelivery.mockRejectedValue(new Error(scenario === 'other-refusal' ? 'merged-pr-forge-unavailable' : 'merged-pr-not-matching'));
    if (scenario === 'remote-branch') listRemoteHeads.mockResolvedValue(new Map([[BRANCH, 'f'.repeat(40)]]));
    execGit.mockImplementation(async args => ({ exitCode: args[0] === 'merge-base' && args[2] === HEAD
      && args[3] === 'refs/remotes/origin/main' && scenario !== 'not-contained' ? 0 : 1, stdout: '' }));
    const result = await run({ success: false, agentState: state });
    if (scenario === 'contained') {
      expect(result).toMatchObject({ verified: true, skipReason: null });
      expect(recordCleanupOutcome).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({
        status: 'verified', reason: 'already-absent-integrated', committedIntegrationVerified: true }));
      expect(updateTask).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    } else {
      expect(result.verified).toBe(false);
      expect(updateTask).not.toHaveBeenCalled();
    }
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['wrong-head', 'foreign-repository', 'uncaptured', 'ambiguous', 'open', 'unavailable'])('retains an unrequested-PR handoff when captured delivery is %s', async failure => {
    const captured = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD };
    if (failure === 'wrong-head') captured.head = 'f'.repeat(40);
    if (failure === 'foreign-repository') captured.repoPath = '/other-instance';
    const completedCheckouts = failure === 'uncaptured' ? [] : failure === 'ambiguous' ? [captured, { ...captured }] : [captured];
    const state = { ...agentState({ completedCheckouts, repoStateVerification: { status: 'pending' } }),
      id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT, result: { success: false, cleanupPending: true } };
    findPullRequestForBranch.mockResolvedValue(failure === 'unavailable' ? { status: 'unavailable' }
      : { status: 'found', url: 'https://github.com/example/repo/pull/7', detail: failure === 'open' ? 'OPEN' : 'MERGED' });
    expect(await run({ task: task({ openPR: false }), prExpected: false, success: false, agentState: state }))
      .toMatchObject({ verified: false, skipReason: 'absent-checkout-integration-unverified' });
    expect(updateTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each([true, false])('settles absent merged delivery before local objects are fetched (captured: %s)', async captured => {
    const completedCheckouts = captured ? [{ version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD }] : [];
    const state = { ...agentState({ completedCheckouts, repoStateVerification: { status: 'pending' },
      reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' } }),
      id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT,
      result: { success: false, cleanupPending: true } };
    execGit.mockRejectedValue(new Error('fatal: Not a valid commit name'));
    expect(await run({ success: false, agentState: state })).toMatchObject({ verified: true, skipReason: null });
    expect(recordCleanupOutcome).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({
      status: 'verified', reason: 'already-absent-merged', committedIntegrationVerified: true }));
    expect(updateTask).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    expect(execGit).not.toHaveBeenCalledWith(expect.arrayContaining(['merge-base']), expect.anything(), expect.anything());
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'unmerged'])('keeps absent checkout delivery unverified when merge proof is %s', async scenario => {
    if (scenario === 'unavailable') readMergedPrDelivery.mockRejectedValue(new Error('forge unavailable'));
    if (scenario === 'unmerged') getPullRequestState.mockResolvedValueOnce({ status: 'known', state: 'OPEN' });
    expect(await run({ agentState: agentState({ reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' } }) }))
      .toMatchObject({ verified: false, skipReason: 'absent-checkout-integration-unverified' });
    expect(recordCleanupOutcome).not.toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'verified' }));
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['write-refused', 'checkout-reappeared', 'ref-reappeared', 'owner-changed'])('does not settle absent checkout delivery when %s', async scenario => {
    if (scenario === 'write-refused') recordCleanupOutcome.mockResolvedValueOnce(false);
    if (scenario === 'checkout-reappeared') readCheckoutPathPresence.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    if (scenario === 'ref-reappeared') readLocalBranchPresence.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    if (scenario === 'owner-changed') readClaimOwnershipAgents.mockResolvedValueOnce([]).mockResolvedValueOnce(null);
    const state = { ...agentState({ reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' } }),
      result: { success: false, cleanupPending: true } };
    expect(await run({ success: false, agentState: state })).toMatchObject({ verified: false, skipReason: 'absent-checkout-settlement-unverified' });
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it.each([['broken leaf symlink', true], ['unreadable EACCES leaf', null]])('never treats %s as absent or verified cleanup', async (_name, presence) => {
    readCheckoutPathPresence.mockResolvedValue(presence);
    const result = await run();
    expect(result.verified).toBe(false);
    expect(result.observed?.worktreePresent).toBe(presence);
    expect(recordCleanupOutcome).not.toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'verified' }));
    expect(addTask).not.toHaveBeenCalled();
  });

  it('keeps a reused branch with a different checkout out of recovery across owner completion', async () => {
    listWorktrees.mockResolvedValue([{ ...RELEASE, path: '/repo/new-owner' }]);
    readClaimOwnershipAgents.mockResolvedValue([{ id: 'new-owner', status: 'running' }]);
    for (let i = 0; i < 70; i++) expect(await run()).toMatchObject({ skipReason: 'checkout-changed', recoveryTaskId: null });
    readClaimOwnershipAgents.mockResolvedValue([{ id: 'new-owner', status: 'completed', result: { success: true } }]);
    expect(await run()).toMatchObject({ skipReason: 'checkout-changed', recoveryTaskId: null });
    expect(addTask).not.toHaveBeenCalled();
    expect(readMergedDelivery).not.toHaveBeenCalled();
  });

  it('ignores a legacy incarnation mismatch while retaining the recorded head check', async () => {
    listWorktrees.mockResolvedValue([RELEASE]);
    readCompletedCheckoutIdentity.mockResolvedValue({ head: 'f'.repeat(40), incarnation: { pointer: { ino: 'new' } } });
    expect(await run({ agentState: agentState({ completedCheckouts: [{ ...RELEASE, incarnation: { pointer: { ino: 'old' } } }] }) })).toMatchObject({ skipReason: 'checkout-changed' });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('does not associate a stored foreign-repository PR number with this repository', async () => {
    localBranch(true);
    existsSync.mockReturnValue(true);
    await run({ agentState: agentState({ reviewLoopMergeTarget: { url: 'https://github.com/foreign/repo/pull/7' } }) });
    expect(getPullRequestState).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('files nothing when the worktree, branch and PR all landed', async () => {
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });

    const result = await run();

    expect(result.verified).toBe(true);
    expect(result.skipReason).toBeNull();
    expect(result.issues).toEqual([]);
    expect(addTask).not.toHaveBeenCalled();
    expect(addNotification).not.toHaveBeenCalled();
  });

  it('reads the PR state from the list call rather than a second forge round trip', async () => {
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'merged' });
    localBranch(true);
    const result = await run();
    expect(result.observed.prState).toBe('MERGED');
    expect(findPullRequestForBranch).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('uses the current cleanup task when its openPR setting is %s', async openPR => {
    const previous = task({ openPR: !openPR });
    const current = { ...task({ openPR, deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' }), status: 'in_progress' };
    const state = { ...agentState(), result: { cleanupPending: true } };
    getTaskById.mockResolvedValue(current);
    localBranch(true);
    findPullRequestForBranch.mockResolvedValue({ status: 'unavailable' });

    const result = await run({ task: previous, agentState: state, success: false });

    expect(findPullRequestForBranch).toHaveBeenCalledTimes(openPR ? 1 : 0);
    expect(result.observed.unreadable).toEqual(openPR ? ['pull-request'] : []);
  });

  it('honors a legacy explicit branch probe request when openPR is disabled', async () => {
    localBranch(true);
    await run({ task: task({ openPR: false }), prExpected: true });
    expect(findPullRequestForBranch).toHaveBeenCalledTimes(1);
  });
});
