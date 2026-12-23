import { describe, expect, it, vi } from 'vitest';
import {
  acknowledgeSwarmCleanupRefill,
  addTask,
  agentState,
  AsyncLocalStorage,
  AsyncResource,
  bindCompletionRetirementEvents,
  BRANCH,
  completedCleanup,
  cosEvents,
  CREATED_AT,
  currentGitMutationLifetime,
  emitLog,
  EventEmitter,
  execGh,
  execGit,
  findPullRequestForBranch,
  getAgentRecord,
  getAppById,
  getPullRequestState,
  getTaskById,
  HEAD,
  inspectOrQueueCompletedReview,
  listRemoteHeads,
  listWorktrees,
  loadSchedule,
  localBranch,
  manualCleanupResult,
  openView,
  readBranchCompletionPolicies,
  readCheckoutPathPresence,
  readClaimOwnershipAgents,
  readCompletedCheckoutIdentity,
  readCompletionData,
  readLocalBranchPresence,
  readMergedPrDelivery,
  recordAbsentCheckoutRetirement,
  recordCleanupOutcome,
  recordCompletionAuditState,
  recordCompletionCleanup,
  recordRepoStateVerification,
  recordSwarmCleanupContinuationAttempt,
  RELEASE,
  replayAgentCompletionCleanup,
  resumeAgentCompletionRetirement,
  resumeDeferredRepoStateVerifications,
  retireInventoriedCheckout,
  retirementCheckoutIdentityFromPointer,
  run,
  settleAbsentTaskCompletion,
  sweepRepoStateVerifications,
  task,
  tmpdir,
  updateTask,
  withGitMutationLifetime,
  WORKTREE,
} from './agentRepoStateVerification.testFixtures.js';

it('rechecks a completed agent outside the closed spawn Git lifetime while preserving caller context', async () => {
  const caller = new AsyncLocalStorage();
  const agent = { id: 'finished-agent', taskId: 'finished-task', status: 'completed', metadata: {}, result: { success: true } };
  getAgentRecord.mockImplementationOnce(async id => {
    expect(id).toBe(agent.id);
    expect(currentGitMutationLifetime()).toBeUndefined();
    expect(caller.getStore()).toEqual({ operator: 'existing-caller' });
    return agent;
  });
  await caller.run({ operator: 'existing-caller' }, async () => {
    let afterExit, span;
    await withGitMutationLifetime(async () => {
      span = currentGitMutationLifetime();
      afterExit = AsyncResource.bind(() => resumeAgentCompletionRetirement(agent.id));
    });
    expect(span.closed).toBe(true);
    await afterExit();
    expect(span.closed).toBe(true);
  });
  expect(getAgentRecord).toHaveBeenCalledWith(agent.id);
});

it('reads the claim checkout inventory after owner release even when the spawn Git lifetime closed', async () => {
  const gitWork = await vi.importActual('../../lib/execGit.js');
  const caller = new AsyncLocalStorage();
  const branch = 'claim/issue-42';
  const state = { id: 'claim-owner', taskId: 'claim-task', status: 'completed', startedAt: CREATED_AT,
    result: { success: false, cleanupPending: true }, metadata: { isWorktree: false, workspacePath: '/repo',
      claimBranches: [branch], repoStateVerification: { status: 'pending' }, completionCleanup: { status: 'completed' } } };
  const currentTask = { id: state.taskId, taskType: 'user', status: 'in_progress', metadata: {
    app: 'demo-app', deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: state.id } };
  getAgentRecord.mockResolvedValue(state);
  getTaskById.mockResolvedValue(currentTask);
  listWorktrees.mockImplementationOnce(async () => {
    expect(caller.getStore()).toEqual({ operator: 'agent' });
    await gitWork.execGit(['--version'], tmpdir());
    return [];
  });
  readClaimOwnershipAgents.mockResolvedValue([{ id: 'other-owner', status: 'running',
    metadata: { sourceWorkspace: '/repo', claimBranches: [branch] } }]);
  await caller.run({ operator: 'agent' }, async () => {
    let completionCallback;
    await gitWork.withGitMutationLifetime(async () => { completionCallback = AsyncLocalStorage.snapshot(); });
    await completionCallback(async () => {
      const result = await resumeAgentCompletionRetirement(state.id);
      expect(result.branches).toMatchObject([{ branch, verified: false, skipReason: 'claim-owner-active' }]);
      await expect(gitWork.execGit(['--version'], tmpdir())).rejects.toMatchObject({ code: 'GIT_MUTATION_LIFETIME_CLOSED' });
    });
  });
  expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  expect(updateTask).not.toHaveBeenCalled();
});

describe('durable completion replay', () => {
  it('filters ineligible receipts before the replay bound and continues after a receipt write fails', async () => {
    const receipt = id => ({ id, status: 'completed', result: { success: false, executionSuccess: true,
      cleanupPending: true, deliveryRecoveryOwned: true,
      taskOutcome: { status: 'incomplete', recovery: { mode: 'cleanup' } } },
    metadata: { checkoutCapture: { status: 'captured' }, repoStateVerification: { status: 'completed' },
      cleanupOutcome: { status: 'verified', unresolved: 0, committedIntegrationVerified: true },
      completionCleanup: { version: 1, status: 'completed', stages: Object.fromEntries(
        ['sentinel', 'jira', 'notification', 'pipeline', 'creative', 'report', 'worktree'].map(key => [key, { status: 'done' }])) } } });
    const ineligible = Array.from({ length: 12 }, (_, index) => {
      const row = receipt(`ineligible-${index}`);
      if (index % 3 === 0) row.result.executionSuccess = false;
      if (index % 3 === 1) row.metadata.cleanupOutcome.unresolved = 1;
      if (index % 3 === 2) row.metadata.completionCleanup.stages.worktree.status = 'held';
      return row;
    });
    const settled = receipt('settled-run-projection');
    settled.result.deferredDeliveryOutcome = settled.result.taskOutcome;
    settled.result.taskOutcome = { status: 'completed' };
    settled.result.success = true;
    settled.result.cleanupPending = false;
    const tracking = await import('./agentRunTracking.js');
    const needsRun = vi.spyOn(tracking, 'agentRunDeliveryNeedsReconciliation')
      .mockImplementation(async agent => agent.id === settled.id);
    const alreadyRepaired = Array.from({ length: 12 }, (_, index) => ({ ...settled, id: `repaired-${index}` }));
    readBranchCompletionPolicies.mockResolvedValue([...ineligible, receipt('write-failed'), receipt('settle-next'), ...alreadyRepaired, settled]);
    recordRepoStateVerification.mockRejectedValueOnce(new Error('fixture receipt write failed'));
    expect(await resumeDeferredRepoStateVerifications(async () => null)).toMatchObject({ checked: 0 });
    // Old records settle without announcing it, so no drain is restarted at boot.
    const silent = { announceSettlement: false };
    expect(recordRepoStateVerification.mock.calls).toEqual([
      ['write-failed', { status: 'completed' }, silent], ['settle-next', { status: 'completed' }, silent],
      ['settled-run-projection', { status: 'completed' }, silent],
    ]);
    expect(needsRun).toHaveBeenCalledTimes(13);
    needsRun.mockRestore();
    expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('Deferred delivery settlement retained'));
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['absent', 'present', 'registered', 'ref-present', 'unreadable', 'human-hold'])('repairs only proven absent released-selection ledger rows after restart: %s', async scenario => {
    const branch = 'claim/issue-10';
    const path = '/repo/wt/released-selection';
    const state = { ...agentState({ isWorktree: false, sourceWorkspace: '/repo', claimBranches: ['claim/issue-11'],
      claimReleasedBranches: [branch], repoStateVerification: { status: 'completed' },
      completionCleanup: { status: 'completed', replayAttempts: 5 }, cleanupOutcomes: {
        released: { branch, status: 'verified', reason: 'released-selection-no-local-artifacts' },
        old: { branch, path, status: 'blocked', reason: scenario === 'human-hold' ? 'operator-hold' : 'absent-checkout-integration-unverified' },
      } }), id: 'agent-1', taskId: 'task-1', status: 'completed' };
    readBranchCompletionPolicies.mockResolvedValue([state]);
    if (scenario === 'present') readCheckoutPathPresence.mockResolvedValue(true);
    if (scenario === 'registered') listWorktrees.mockResolvedValue([{ path, branch: 'some-other-branch' }]);
    if (scenario === 'ref-present') readLocalBranchPresence.mockResolvedValue(true);
    if (scenario === 'unreadable') readCheckoutPathPresence.mockResolvedValue(null);
    expect(await resumeDeferredRepoStateVerifications(async () => null)).toMatchObject({ checked: 0 });
    if (scenario === 'absent') expect(recordCleanupOutcome).toHaveBeenCalledWith('agent-1', {
      branch, path, status: 'verified', reason: 'released-selection-no-local-artifacts',
    });
    else expect(recordCleanupOutcome).not.toHaveBeenCalled();
    expect(recordRepoStateVerification).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(replayAgentCompletionCleanup).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it('continues pending completion audits when an obsolete ledger write fails', async () => {
    const branch = 'claim/issue-10';
    const legacy = { ...agentState({ isWorktree: false, claimBranches: [], claimReleasedBranches: [branch],
      repoStateVerification: { status: 'completed' }, cleanupOutcomes: {
        released: { branch, status: 'verified', reason: 'released-selection-no-local-artifacts' },
        old: { branch, path: '/repo/wt/released', status: 'blocked', reason: 'absent-checkout-integration-unverified' },
      } }), id: 'agent-legacy', status: 'completed' };
    readBranchCompletionPolicies.mockResolvedValue([legacy, archived()]);
    recordCleanupOutcome.mockRejectedValueOnce(new Error('fixture ledger write failed'));
    getTaskById.mockResolvedValue(task());
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'MERGED', url: 'https://github.com/example/repo/pull/7' });
    expect(await resumeDeferredRepoStateVerifications(async () => null)).toMatchObject({ checked: 1 });
    expect(recordRepoStateVerification).toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'completed' }));
    expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('Released-selection ledger repair deferred'));
    expect(addTask).not.toHaveBeenCalled();
  });

  const archived = () => ({ ...agentState(), id: 'agent-1', taskId: 'task-1', status: 'completed', result: { success: true },
    metadata: { ...agentState().metadata, repoStateVerification: { status: 'pending' } } });

  function persistAudit(row) {
    getAgentRecord.mockImplementation(async () => structuredClone(row));
    readBranchCompletionPolicies.mockImplementation(async () => [structuredClone(row)]);
    recordCompletionCleanup.mockImplementation(async (_id, _start, patch) => {
      const prior = row.metadata.completionCleanup;
      row.metadata.completionCleanup = { ...prior, ...patch, stages: { ...prior?.stages, ...patch.stages } };
      return true;
    });
    recordRepoStateVerification.mockImplementation(async (_id, patch) => {
      row.metadata.repoStateVerification = { ...row.metadata.repoStateVerification, ...patch };
      return true;
    });
    recordCompletionAuditState.mockImplementation(async (expected, { cleanup, verification }) => {
      expect(expected.metadata).toEqual(row.metadata);
      if (cleanup) Object.assign(row.metadata.completionCleanup, cleanup);
      if (verification) Object.assign(row.metadata.repoStateVerification, verification);
      return true;
    });
  }

  it('settles a held worktree stage before replay can warn about the removed checkout', async () => {
    const row = archived();
    row.metadata.repoStateVerification.status = 'completed';
    row.metadata.completionCleanup = completedCleanup();
    row.metadata.completionCleanup.status = 'pending';
    row.metadata.completionCleanup.stages.worktree = { status: 'held' };
    persistAudit(row);
    getTaskById.mockResolvedValue(task());
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'MERGED', url: 'https://github.com/example/repo/pull/7' });
    replayAgentCompletionCleanup.mockImplementation(async ({ metadata }) => {
      if (metadata.completionCleanup.stages.worktree.status === 'held') {
        emitLog('warn', 'Could not confirm a pull request for the absent checkout');
        return;
      }
      await recordCompletionCleanup(row.id, row.startedAt, { status: 'completed' });
    });

    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
    expect(row.metadata.completionCleanup.status).toBe('completed');
    expect(row.metadata.completionCleanup.stages.worktree).toMatchObject({ status: 'done', verifiedBy: 'repository-state-verification' });
    expect(recordCleanupOutcome).toHaveBeenCalledWith(row.id, expect.objectContaining({ reason: 'already-absent-merged' }));
    expect(emitLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('Could not confirm a pull request'));
    expect(updateTask).not.toHaveBeenCalled();
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 0 });
  });

  it.each(['absent', 'unreadable-task', 'present-path', 'present-branch', 'registered'])('only abandons with a readable missing task and no local artifacts: %s', async mode => {
    const row = archived();
    row.result = { success: false };
    row.metadata.completionCleanup = { status: 'pending', replayAttempts: 115, unchangedDailyAttempts: 13,
      replayStartedAt: new Date(Date.now() - 21 * 86_400_000).toISOString() };
    row.metadata.repoStateVerification.reasons = ['task-unavailable'];
    persistAudit(row);
    getTaskById.mockResolvedValue(null);
    if (mode === 'unreadable-task') getTaskById.mockRejectedValue(new Error('task store unreadable'));
    if (mode === 'present-path') readCheckoutPathPresence.mockResolvedValue(true);
    if (mode === 'present-branch') localBranch(true);
    if (mode === 'registered') listWorktrees.mockResolvedValue([RELEASE]);
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
    const status = mode === 'absent' ? 'abandoned' : 'pending';
    expect(row.metadata.completionCleanup.status).toBe(status);
    expect(row.metadata.repoStateVerification.status).toBe(status);
    expect(row.metadata.repoStateVerification.reasons).toEqual([mode === 'absent' ? 'task-deleted' : 'task-unavailable']);
    expect(row.result).toEqual({ success: false });
    expect(replayAgentCompletionCleanup).not.toHaveBeenCalled();
    if (mode === 'absent') expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 0 });
    if (mode === 'unreadable-task') expect(readLocalBranchPresence).not.toHaveBeenCalled();
  });

  it.each(['checkout:retired', 'claim:ownership-changed'])('stops after 14 stable daily retries and reopens on %s', async event => {
    const row = archived();
    const capture = { version: 1, agentId: row.id, startedAt: row.startedAt, capturedAt: row.startedAt, ...RELEASE, repoPath: '/repo' };
    row.completedAt = row.startedAt;
    row.metadata.completedCheckouts = [capture];
    row.metadata.completionCleanup = { status: 'pending', replayAttempts: 340 };
    row.metadata.repoStateVerification.reasons = ['remote-branch-present'];
    persistAudit(row);
    getTaskById.mockResolvedValue(task());
    listRemoteHeads.mockResolvedValue(new Map([[BRANCH, HEAD]]));
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'MERGED', url: 'https://github.com/example/repo/pull/7' });

    for (let attempt = 1; attempt <= 14; attempt++) {
      row.metadata.completionCleanup.retryAt = CREATED_AT;
      expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
      expect(row.metadata.completionCleanup.unchangedDailyAttempts).toBe(attempt);
      expect(row.metadata.repoStateVerification.status).toBe(attempt === 14 ? 'unresolved' : 'pending');
    }
    expect(row.metadata.repoStateVerification.reasons).toEqual(['remote-branch-present']);
    expect(row.metadata.completionCleanup.status).toBe('unresolved');
    expect(emitLog.mock.calls.filter(([, message]) => message.startsWith('Completion audit unresolved'))).toHaveLength(1);
    row.metadata.completionCleanup.retryAt = CREATED_AT;
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 0 });
    expect(findPullRequestForBranch).toHaveBeenCalledTimes(14);

    listRemoteHeads.mockResolvedValue(new Map());
    row.metadata.cleanupOutcomes = { old: { reason: 'claim-owner-active', owners: ['picker'] } };
    const events = new EventEmitter();
    const unbind = bindCompletionRetirementEvents(events);
    try {
      await events.listeners(event)[0](event === 'checkout:retired'
        ? { appId: 'demo-app', path: WORKTREE, branch: BRANCH }
        : { agentId: 'picker', repository: '/repo' });
    } finally { unbind(); }
    expect(findPullRequestForBranch).toHaveBeenCalledTimes(15);
    expect(row.metadata.completionCleanup).toMatchObject({ status: 'pending', unchangedDailyAttempts: 0 });
    expect(row.metadata.repoStateVerification.status).toBe('completed');
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it('resets the daily counter when the hold reason changes', async () => {
    const row = archived();
    row.metadata.completionCleanup = { status: 'pending', replayAttempts: 115, unchangedDailyAttempts: 13,
      replayStartedAt: new Date(Date.now() - 21 * 86_400_000).toISOString() };
    row.metadata.repoStateVerification.reasons = ['remote-branch-present'];
    persistAudit(row);
    getTaskById.mockResolvedValue(task());
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
    expect(row.metadata.repoStateVerification).toMatchObject({ status: 'pending', reasons: ['absent-checkout-integration-unverified'] });
    expect(row.metadata.completionCleanup.unchangedDailyAttempts).toBe(0);
  });

  it('resumes a persisted pending audit after restart and settles clean completion', async () => {
    readBranchCompletionPolicies.mockResolvedValue([archived()]);
    getTaskById.mockResolvedValue(task());
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'MERGED', url: 'https://github.com/example/repo/pull/7' });
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
    expect(recordRepoStateVerification).toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'completed' }));
    expect(addTask).not.toHaveBeenCalled();
  });
  it('continues pending completion recovery', async () => {
    readBranchCompletionPolicies.mockResolvedValue([archived()]);
    getTaskById.mockResolvedValue(task());
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'MERGED', url: 'https://github.com/example/repo/pull/7' });
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
    expect(recordRepoStateVerification).toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'completed' }));
  });
  it('backs off repeated machine recovery across restarts without creating tasks', async () => {
    const prior = archived();
    prior.metadata.completionCleanup = { replayAttempts: 5, retryAt: new Date(Date.now() + 60_000).toISOString() };
    readBranchCompletionPolicies.mockResolvedValue([prior]);
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 0 });
    prior.metadata.completionCleanup.retryAt = new Date(Date.now() - 1).toISOString();
    getTaskById.mockResolvedValue(task());
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
    const { recordCompletionCleanup } = await import('../cos/cosAgentLifecycle.js');
    expect(recordCompletionCleanup).toHaveBeenCalledWith('agent-1', prior.startedAt, expect.objectContaining({ replayAttempts: 6, retryAt: expect.any(String) }));
    expect(addTask).not.toHaveBeenCalled();
  });

  it('rechecks an ownership hold once after restart even when its prior retry is backed off', async () => {
    const prior = archived();
    prior.metadata.repoStateVerification.reasons = ['claim-owner-ambiguous'];
    prior.metadata.completionCleanup = { status: 'completed', replayAttempts: 5, retryAt: new Date(Date.now() + 60_000).toISOString() };
    readBranchCompletionPolicies.mockResolvedValue([prior]);
    getTaskById.mockResolvedValue(task());
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 0 });
    expect(await resumeDeferredRepoStateVerifications(async () => null)).toMatchObject({ checked: 1, pendingAtStart: 1 });
    expect(recordCompletionCleanup).toHaveBeenCalledWith('agent-1', prior.startedAt, expect.objectContaining({ replayAttempts: 6 }));
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('keeps missing policy pending with an updated retry time rather than granting authority or starving other audits', async () => {
    localBranch(true);
    getTaskById.mockResolvedValue(null);
    readBranchCompletionPolicies.mockResolvedValue([archived()]);
    await sweepRepoStateVerifications();
    expect(recordRepoStateVerification).toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'pending', reasons: ['task-unavailable'], checkedAt: expect.any(String) }));
    expect(addTask).not.toHaveBeenCalled();
  });
  it('replays only unissued swarm-cleanup continuations after restart', async () => {
    const swarm = (id, continuationIssued) => ({ id, taskId: `task-${id}`, status: 'completed', result: { success: true },
      metadata: { swarmCleanupDelivery: { version: 1, continuationIssued } } });
    const rows = [swarm('swarm-due', false), swarm('swarm-issued', true)];
    readBranchCompletionPolicies.mockResolvedValue(rows);
    getAgentRecord.mockImplementation(async id => rows.find(row => row.id === id) || null);
    const contract = await import('../swarmCleanupDelivery.js');
    const matches = vi.spyOn(contract, 'cleanupRefillSourceMatches').mockReturnValue(true);
    const emitted = vi.spyOn(cosEvents, 'emit');
    try {
      expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 0 });
      expect(recordSwarmCleanupContinuationAttempt.mock.calls).toEqual([['swarm-due']]);
      expect(emitted).toHaveBeenCalledWith('swarm:cleanup-delivery-verified', { agentId: 'swarm-due' });
      expect(emitted).not.toHaveBeenCalledWith('swarm:cleanup-delivery-verified', { agentId: 'swarm-issued' });
    } finally { emitted.mockRestore(); matches.mockRestore(); }
  });

  it('acknowledges refill fences only for issued continuations whose admission settled', async () => {
    const issued = id => ({ id, status: 'completed', result: { success: true },
      metadata: { swarmCleanupDelivery: { version: 1, continuationIssued: true } } });
    readBranchCompletionPolicies.mockResolvedValue([issued('unmarked'), issued('preparing'), issued('admitted'), issued('unknown-handoff'),
      { id: 'not-issued', status: 'completed', result: { success: true }, metadata: {} }]);
    loadSchedule.mockResolvedValue({
      swarmCleanupRefillPending: { unmarked: { id: 'h1', sourceMarked: false }, preparing: { id: 'h2', sourceMarked: true },
        admitted: { id: 'h3', sourceMarked: true }, 'unknown-handoff': { id: 'h4', sourceMarked: true },
        'not-issued': { id: 'h5', sourceMarked: false } },
      onDemandHandoffs: { h2: { status: 'preparing' }, h3: { status: 'admitted' } },
    });
    await sweepRepoStateVerifications();
    expect(acknowledgeSwarmCleanupRefill.mock.calls).toEqual([['unmarked'], ['admitted']]);
  });

  it('bounds deferred delivery settlements to one recovery batch per sweep', async () => {
    const receipt = id => ({ id, status: 'completed', result: { success: false, executionSuccess: true,
      cleanupPending: true, deliveryRecoveryOwned: true,
      taskOutcome: { status: 'incomplete', recovery: { mode: 'cleanup' } } },
    metadata: { checkoutCapture: { status: 'captured' }, repoStateVerification: { status: 'completed' },
      cleanupOutcome: { status: 'verified', unresolved: 0, committedIntegrationVerified: true },
      completionCleanup: { version: 1, status: 'completed', stages: Object.fromEntries(
        ['sentinel', 'jira', 'notification', 'pipeline', 'creative', 'report', 'worktree'].map(key => [key, { status: 'done' }])) } } });
    readBranchCompletionPolicies.mockResolvedValue(Array.from({ length: 12 }, (_, index) => receipt(`receipt-${index}`)));
    await resumeDeferredRepoStateVerifications(async () => null);
    expect(recordRepoStateVerification).toHaveBeenCalledTimes(10);
  });

  it('runs the legacy-record repairs on the startup wake only, not on the periodic sweep', async () => {
    const legacy = { id: 'legacy-1', status: 'completed', result: { success: true }, metadata: {} };
    readBranchCompletionPolicies.mockResolvedValue([legacy]);
    const recovery = await import('../deliveryRecovery.js');
    const recover = vi.spyOn(recovery, 'recoverLegacyDeliveryBlocks').mockResolvedValue(undefined);
    try {
      await sweepRepoStateVerifications();
      expect(recover).not.toHaveBeenCalled();
      await resumeDeferredRepoStateVerifications(async () => null);
      expect(recover).toHaveBeenCalledTimes(1);
    } finally { recover.mockRestore(); }
  });

  it('skips a backed-off audit on recheck unless a claim owner holds it', async () => {
    const prior = archived();
    prior.metadata.repoStateVerification.reasons = ['task-unavailable'];
    prior.metadata.completionCleanup = { replayAttempts: 5, retryAt: new Date(Date.now() + 60_000).toISOString() };
    readBranchCompletionPolicies.mockResolvedValue([prior]);
    expect(await resumeDeferredRepoStateVerifications(async () => null)).toMatchObject({ checked: 0, pendingAtStart: 0 });
    expect(recordCompletionCleanup).not.toHaveBeenCalled();
  });

  it('records a physically verified retirement and does not count or replay the settled run', async () => {
    const fresh = archived();
    fresh.metadata.completionCleanup = { status: 'completed' };
    fresh.metadata.checkoutCapture = { status: 'retired' };
    fresh.metadata.repoStateVerification = { status: 'pending', physicalRetirementVerified: true };
    readBranchCompletionPolicies.mockResolvedValue([archived()]);
    getAgentRecord.mockResolvedValue(fresh);
    recordRepoStateVerification.mockImplementation(async (_id, verification) => {
      fresh.metadata.repoStateVerification = { ...verification, status: 'completed' };
      return true;
    });
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 0, pendingAtStart: 1 });
    expect(recordRepoStateVerification).toHaveBeenCalledWith('agent-1', { status: 'pending', physicalRetirementVerified: true });
    expect(recordCompletionCleanup).not.toHaveBeenCalled();
    expect(replayAgentCompletionCleanup).not.toHaveBeenCalled();
  });

  it.each([[undefined, 0, 60_000], [9, 0, 30 * 60_000], [60, 1, 60 * 60_000], [200, 6, 24 * 60 * 60_000]])('backs off replay attempt after %s prior attempts, %s days in, by %i ms', async (replayAttempts, daysIn, delay) => {
    const prior = archived();
    if (replayAttempts !== undefined) {
      prior.metadata.completionCleanup = { replayAttempts,
        replayStartedAt: new Date(Date.now() - daysIn * 86_400_000 - 1_000).toISOString() };
    }
    readBranchCompletionPolicies.mockResolvedValue([prior]);
    getTaskById.mockResolvedValue(task());
    await sweepRepoStateVerifications();
    const [, , attempt] = recordCompletionCleanup.mock.calls.find(([, , patch]) => patch.retryAt);
    const waited = Date.parse(attempt.retryAt) - Date.parse(attempt.lastAttemptAt);
    expect(waited).toBeGreaterThanOrEqual(delay);
    expect(waited).toBeLessThan(delay + 1_000);
  });

  it('replays completion cleanup before and after re-verifying a pending audit', async () => {
    const fresh = archived();
    readBranchCompletionPolicies.mockResolvedValue([archived()]);
    getAgentRecord.mockResolvedValue(fresh);
    getTaskById.mockResolvedValue(task());
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'MERGED', url: 'https://github.com/example/repo/pull/7' });
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
    expect(replayAgentCompletionCleanup).toHaveBeenCalledTimes(2);
    const verified = recordRepoStateVerification.mock.invocationCallOrder.at(-1);
    expect(replayAgentCompletionCleanup.mock.invocationCallOrder[0]).toBeLessThan(verified);
    expect(replayAgentCompletionCleanup.mock.invocationCallOrder[1]).toBeGreaterThan(verified);
  });

  it.each(['task', 'agent'])('replays an unparseable %s review target as a branch lookup hint', async source => {
    const target = 'incomplete review target';
    const fresh = archived();
    if (source === 'agent') fresh.metadata.reviewLoopMergeTarget = { url: target };
    const current = task({ openPR: false, ...(source === 'task' && { reviewLoopPRUrl: target }) });
    readBranchCompletionPolicies.mockResolvedValue([fresh]);
    getAgentRecord.mockResolvedValue(fresh);
    getTaskById.mockResolvedValue(current);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'MERGED', url: 'https://github.com/example/repo/pull/7' });

    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
    expect(findPullRequestForBranch).toHaveBeenCalledTimes(1);
    expect(getPullRequestState).not.toHaveBeenCalled();
  });

  // An unreadable task store is not proof the task is gone, so only a definite
  // absence may replay the released-completion retirement and keep its reason.
  it.each([['unreadable', 'task-unavailable'], ['absent', 'original-result-preserved']])('records why a taskless pending audit with a surviving branch stays pending: %s task', async (scenario, expected) => {
    localBranch(true);
    const prior = archived();
    prior.result = { ...prior.result, cleanupPending: true };
    prior.metadata.repoStateVerification = { status: 'completed' };
    prior.metadata.completionCleanup = { status: 'pending' };
    readBranchCompletionPolicies.mockResolvedValue([prior]);
    getAgentRecord.mockResolvedValue(prior);
    getTaskById.mockResolvedValue(null);
    // Only the sweep's own read fails; a later read must not rescue the audit.
    if (scenario === 'unreadable') getTaskById.mockRejectedValueOnce(new Error('fixture task store unreadable'));
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1 });
    const pending = recordRepoStateVerification.mock.calls.find(([id, verification]) => id === 'agent-1' && verification.status === 'pending');
    expect(pending?.[1].reasons).toEqual([expected]);
  });

  it('uses the exact successor result without creating an unrelated generic recovery task', async () => {
    localBranch(true);
    execGh.mockResolvedValue(openView({ number: 7, mergeable: 'CONFLICTING' }));
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'OPEN', url: 'https://github.com/example/repo/pull/7' });
    inspectOrQueueCompletedReview.mockResolvedValue({ disposition: 'join-existing', reason: 'review-successor-exists', taskId: 'existing' });
    expect(await run()).toMatchObject({ skipReason: 'review-successor-exists' });
    expect(addTask).not.toHaveBeenCalled();
  });
});


describe('completion after its originating task was removed', () => {
  const fixture = () => {
    const original = { ...task(), taskType: 'user', metadata: { ...task().metadata,
      claimedBy: 'dispatcher', claimedAt: CREATED_AT, lastSpawnedAt: CREATED_AT, totalSpawnCount: 1 } };
    const captured = { version: 1, agentId: 'agent-1', repoPath: '/repo', branch: BRANCH, path: WORKTREE,
      head: HEAD, startedAt: CREATED_AT, capturedAt: CREATED_AT };
    const state = { ...agentState({ instanceId: 'fixture-local', completedCheckouts: [captured],
      reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' },
      repoStateVerification: { status: 'pending' },
      completionTaskDispatch: { taskId: 'task-1', taskType: 'user', expected:
        ['claimedBy', 'claimedAt', 'lastSpawnedAt', 'totalSpawnCount'].map(key => [key, original.metadata[key]]) },
      completionCleanup: { version: 1, status: 'pending', replay: { version: 1, kind: 'replay', bytes: 123, sha256: 'a'.repeat(64) } }
    }), id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT,
      result: { success: false, executionSuccess: true, cleanupPending: true } };
    getTaskById.mockResolvedValue(null);
    getAgentRecord.mockResolvedValue(state);
    readCompletionData.mockResolvedValue({ task: original });
    localBranch(false);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/7',
      detail: { state: 'MERGED', number: 7 } });
    settleAbsentTaskCompletion.mockResolvedValue(true);
    return { state, original, captured };
  };

  it('verifies the exact retired run immediately without recreating the task or replaying external handoffs', async () => {
    const { state } = fixture();
    const result = await resumeAgentCompletionRetirement('agent-1');
    expect(result).toMatchObject({ verified: true });
    expect(settleAbsentTaskCompletion).toHaveBeenCalledWith('agent-1', state);
    expect(state.result).toEqual({ success: false, executionSuccess: true, cleanupPending: true });
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(replayAgentCompletionCleanup).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it.each(['verified', 'missing replay', 'surviving checkout'])('uses a successful run’s retained snapshot only for absent cleanup: %s', async mode => {
    const { state } = fixture();
    state.result = { success: true, executionSuccess: true };
    state.metadata.completionCleanup = { ...completedCleanup(), replay: state.metadata.completionCleanup.replay };
    if (mode === 'missing replay') readCompletionData.mockRejectedValue(new Error('completion-data-changed'));
    if (mode === 'surviving checkout') readCheckoutPathPresence.mockResolvedValue(true);
    const result = await resumeAgentCompletionRetirement('agent-1');
    expect(result.verified).toBe(mode === 'verified');
    if (mode === 'verified') expect(settleAbsentTaskCompletion).toHaveBeenCalledWith('agent-1', state);
    else expect(settleAbsentTaskCompletion).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it.each(['merged', 'open', 'missing', 'missing-unintegrated', 'unreadable', 'unreadable-integration'])('restores the exact removed task PR expectation without a saved URL: %s', async mode => {
    const { state, original } = fixture();
    delete state.metadata.reviewLoopMergeTarget;
    original.metadata.prCompletion = 'review-then-merge';
    findPullRequestForBranch.mockResolvedValue(mode === 'unreadable' ? { status: 'unavailable' }
      : mode.startsWith('missing') ? { status: 'none' }
        : { status: 'found', url: 'https://github.com/example/repo/pull/7', detail: mode === 'open' ? 'OPEN' : 'MERGED' });
    if (mode === 'unreadable-integration') readMergedPrDelivery.mockRejectedValue(new Error('forge unavailable'));
    // A no-change run never opens a PR; its captured head already in the
    // default branch is the delivery proof. Unique local commits are not.
    if (mode === 'missing-unintegrated') execGit.mockImplementation(async args => ({ exitCode: args[0] === 'merge-base' ? 1 : 0, stdout: '', stderr: '' }));
    const result = await resumeAgentCompletionRetirement('agent-1');
    expect(findPullRequestForBranch).toHaveBeenCalledWith(BRANCH, expect.objectContaining({ cwd: '/repo' }));
    const settles = mode === 'merged' || mode === 'missing';
    expect(result.verified).toBe(settles);
    if (settles) expect(settleAbsentTaskCompletion).toHaveBeenCalledWith('agent-1', state);
    else expect(settleAbsentTaskCompletion).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(replayAgentCompletionCleanup).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it.each(['verified', 'unreadable-task', 'ambiguous-replay'])('sweeps a removed originating task through the existing absence proof: %s', async mode => {
    const { state } = fixture();
    readBranchCompletionPolicies.mockResolvedValue([state]);
    if (mode === 'unreadable-task') getTaskById.mockRejectedValue(new Error('task read unavailable'));
    if (mode === 'ambiguous-replay') readCompletionData.mockRejectedValue(new Error('completion-data-changed'));
    await sweepRepoStateVerifications();
    if (mode === 'verified') {
      expect(settleAbsentTaskCompletion).toHaveBeenCalledWith('agent-1', state);
      expect(recordRepoStateVerification.mock.calls.some(([, value]) => value.reasons?.includes('task-unavailable'))).toBe(false);
    } else if (mode === 'unreadable-task') {
      expect(settleAbsentTaskCompletion).not.toHaveBeenCalled();
      expect(recordRepoStateVerification).toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'pending' }));
    } else {
      expect(settleAbsentTaskCompletion).not.toHaveBeenCalled();
      expect(recordCompletionAuditState).toHaveBeenCalledWith(state,
        expect.objectContaining({ verification: expect.objectContaining({ status: 'abandoned', reasons: ['task-deleted'] }) }));
    }
    expect(replayAgentCompletionCleanup).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it('keeps merged absent work pending when its completion settlement races', async () => {
    fixture();
    settleAbsentTaskCompletion.mockResolvedValue(false);
    expect(await resumeAgentCompletionRetirement('agent-1')).toMatchObject({ verified: false,
      skipReason: 'cleanup-receipt-settlement-unverified' });
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('does not settle ambiguous captures, invalid-length SHAs, or a corrupt immutable replay', async () => {
    for (const kind of ['capture', 'invalid-sha', 'replay']) {
      const { state, captured } = fixture();
      if (kind === 'capture') state.metadata.completedCheckouts.push({ ...captured, head: 'f'.repeat(40) });
      if (kind === 'invalid-sha') state.metadata.completedCheckouts = [{ ...captured, head: 'a'.repeat(48) }];
      if (kind === 'replay') readCompletionData.mockRejectedValue(new Error('completion-data-changed'));
      expect(await resumeAgentCompletionRetirement('agent-1')).toMatchObject({ verified: false,
        skipReason: 'task-deleted' });
    }
    expect(settleAbsentTaskCompletion).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('never removes a surviving checkout using a deleted task snapshot', async () => {
    fixture();
    readCheckoutPathPresence.mockResolvedValue(true);
    expect(await resumeAgentCompletionRetirement('agent-1')).toMatchObject({ verified: false });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(inspectOrQueueCompletedReview).not.toHaveBeenCalled();
    expect(settleAbsentTaskCompletion).not.toHaveBeenCalled();
  });
});

describe('canonical checkout path comparisons', () => {
  const ALT_WORKTREE = '/repo/data/cos/worktrees/../worktrees/agent-1/';
  const ALT_REPO = '/repo/.';

  it('probeWorktree matches prunable worktree registrations across normalized path spellings', async () => {
    readCheckoutPathPresence.mockResolvedValue(false);
    listWorktrees.mockResolvedValue([{ branch: `refs/heads/${BRANCH}`, path: ALT_WORKTREE, head: HEAD }]);
    const result = await run({ task: task({ prCompletion: 'leave-open' }) });
    expect(result.observed.worktreePresent).toBe(true);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('settleAbsentScope blocks retirement when listWorktrees holds a normalized path spelling', async () => {
    const pointer = { dev: '1', ino: '2', birthtimeNs: '3' };
    const handedOff = {
      id: 'handed-off',
      taskId: 'task-1',
      status: 'completed',
      startedAt: CREATED_AT,
      completedAt: '2026-01-01T00:02:00.000Z',
      result: manualCleanupResult(),
      metadata: {
        instanceId: 'fixture-local',
        isWorktree: true,
        sourceWorkspace: '/repo',
        workspacePath: WORKTREE,
        worktreeBranch: BRANCH,
        checkoutCapture: { status: 'captured' },
        repoStateVerification: { status: 'pending' },
        completionCleanup: { status: 'pending' },
        completedCheckouts: [{
          version: 1, agentId: 'handed-off', startedAt: CREATED_AT, capturedAt: '2026-01-01T00:01:00.000Z',
          repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD, incarnation: { pointer },
        }],
      },
    };
    getAgentRecord.mockResolvedValue(handedOff);
    readBranchCompletionPolicies.mockResolvedValue([handedOff]);
    getTaskById.mockResolvedValue({ ...task(), status: 'completed' });
    listWorktrees.mockResolvedValue([{ branch: 'refs/heads/other-branch', path: ALT_WORKTREE, head: HEAD }]);
    await sweepRepoStateVerifications();
    expect(recordAbsentCheckoutRetirement).not.toHaveBeenCalled();
  });

  it('resolveCheckoutHold matches completedCheckouts via normalized paths and avoids TypeError on null or missing paths', async () => {
    listWorktrees.mockResolvedValue([{ branch: `refs/heads/${BRANCH}`, path: ALT_WORKTREE, head: HEAD }]);
    readCompletedCheckoutIdentity.mockResolvedValue({ head: HEAD });
    const mismatched = agentState({
      completedCheckouts: [{ branch: BRANCH, path: `${WORKTREE}/`, head: '9'.repeat(40) }],
    });
    expect(await run({ agentState: mismatched })).toMatchObject({ verified: false, skipReason: 'checkout-changed' });

    listWorktrees.mockResolvedValue([{ path: '/repo', branch: 'main', head: HEAD }]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/11', detail: 'MERGED' });
    const pathless = agentState({
      isWorktree: false,
      worktreeBranch: null,
      workspacePath: null,
      claimPicksOwnBranch: true,
      claimBranches: ['claim/issue-11'],
      completedCheckouts: [{ branch: 'claim/issue-11', path: null, head: HEAD }],
    });
    const res = await run({ agentState: pathless });
    expect(res.branches).toEqual([expect.objectContaining({ branch: 'claim/issue-11', verified: true, skipReason: null })]);
  });

  it('checkout:retired wakes pending agents across normalized repoPath and worktree path spellings', async () => {
    const pointer = { dev: '1', ino: '2', birthtimeNs: '3' };
    const completed = {
      version: 1, agentId: 'agent-1', repoPath: ALT_REPO, branch: BRANCH, path: ALT_WORKTREE,
      head: '4'.repeat(40), startedAt: CREATED_AT, capturedAt: CREATED_AT, incarnation: { pointer },
    };
    const state = {
      ...agentState({
        instanceId: 'fixture-local',
        sourceWorkspace: ALT_REPO,
        workspacePath: ALT_WORKTREE,
        completedCheckouts: [completed],
        reviewLoopMergeTarget: { url: 'https://github.com/example/repo/pull/7' },
        repoStateVerification: { status: 'pending' },
        completionCleanup: { status: 'completed', version: 1 },
      }),
      id: 'agent-1',
      taskId: 'task-1',
      status: 'completed',
      completedAt: CREATED_AT,
      result: { success: true, executionSuccess: true },
    };
    getAppById.mockResolvedValue({ id: 'demo-app', name: 'Demo App', repoPath: '/repo' });
    getAgentRecord.mockResolvedValue(state);
    readBranchCompletionPolicies.mockResolvedValue([state]);
    execGh.mockResolvedValue(openView({ state: 'MERGED' }));
    const events = new EventEmitter();
    const unbind = bindCompletionRetirementEvents(events);
    try {
      await events.listeners('checkout:retired')[0]({
        appId: 'demo-app',
        path: WORKTREE,
        branch: BRANCH,
        head: HEAD,
        checkoutIdentity: retirementCheckoutIdentityFromPointer(pointer),
      });
    } finally { unbind(); }
    expect(recordRepoStateVerification).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({ status: 'completed' }));
  });
});
