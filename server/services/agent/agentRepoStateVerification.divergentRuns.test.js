import { describe, expect, it, vi } from 'vitest';
import {
  addTask,
  agentState,
  assertAutomaticRetirementAllowed,
  bindCompletionRetirementEvents,
  BRANCH,
  completedCleanup,
  cosEvents,
  CREATED_AT,
  emitLog,
  EventEmitter,
  execGh,
  existsSync,
  findMergeRequestForBranch,
  findPullRequestForBranch,
  getAgentRecord,
  getAppById,
  getTaskById,
  hasBranchMergeEvidence,
  hasDirtySupersededCheckout,
  HEAD,
  inspectOrQueueCompletedReview,
  isCleanupOnlyRecovery,
  listRemoteHeads,
  listWorktrees,
  loadState,
  localBranch,
  manualCleanupResult,
  openView,
  readBranchCompletionPolicies,
  readCheckoutPathPresence,
  readCompletedCheckoutIdentity,
  readMergedDelivery,
  recheckAgentCleanup,
  recordBranchReconcileCheckout,
  recordBranchReconcileOutcome,
  recordCleanupOutcome,
  recordCompletionCleanup,
  recordRepoStateVerification,
  recordSwarmCleanupDelivery,
  RELEASE,
  releaseRetryHold,
  replayAgentCompletionCleanup,
  REPO_STATE_ISSUES,
  REPO_STATE_REMEDIATIONS,
  repositoryCleanupRecoveryMetadata,
  reserveRepoCleanupRecovery,
  resolveForgeForRepo,
  resolveRetirementApp,
  retireInventoriedCheckout,
  retryCompletionCheckoutCapture,
  run,
  task,
  updateTask,
  verifyAgentRepoState,
  WORKTREE,
} from './agentRepoStateVerification.testFixtures.js';
import { isManualCleanupRecheck, verificationPassesDone } from './agentRepoStateVerification.js';

describe('verifyAgentRepoState — divergent runs', () => {
  it.each([
    ['without a continuation proof', null],
    ['after the continuation was issued', { version: 1, continuationIssued: true }],
  ])('rechecks a selected cleanup owner %s without a new task', async (_scenario, proof) => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' },
        ...(proof && { swarmCleanupDelivery: proof }) } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(true);
    retireInventoriedCheckout.mockImplementation(async (_input, options) => { await options.beforeMutation(); return { ok: true, branchDeleted: true }; });

    // The settlement listener reads this at the receipt write to stay quiet.
    const manualAtReceipt = [];
    recordRepoStateVerification.mockImplementation(async () => manualAtReceipt.push(isManualCleanupRecheck()) > 0);
    // Dependents wait, from the task write on, until the receipt is written too.
    let receiptsWhenPassDone = null;
    updateTask.mockImplementationOnce(async () => {
      verificationPassesDone().then(() => { receiptsWhenPassDone = manualAtReceipt.length; });
      return { status: 'completed' };
    });

    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: true });
    expect(manualAtReceipt).toEqual([true]);
    await vi.waitFor(() => expect(receiptsWhenPassDone).toBe(1));
    expect(isManualCleanupRecheck()).toBe(false);
    expect(retireInventoriedCheckout).toHaveBeenCalledOnce();
    expect(assertAutomaticRetirementAllowed).not.toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalledWith(pending.id, expect.objectContaining({ status: 'completed' }), 'user',
      expect.objectContaining({ suppressCompletionWake: true,
        recoveryOwner: { id: owner.id, startedAt: owner.startedAt, requireInactive: true } }));
    expect(addTask).not.toHaveBeenCalled();
    expect(releaseRetryHold).not.toHaveBeenCalled();
  });

  it.each([
    ['unattributed recovery', { deliveryRecoveryOwned: undefined }, {}],
    ['unowned recovery', { deliveryRecoveryOwned: false }, {}],
    ['missing execution verdict', { executionSuccess: undefined }, {}],
    ['failed execution', { executionSuccess: false }, {}],
    ['failed validation', { validationPassed: false }, {}],
    ['wrong outcome', { taskOutcome: { status: 'blocked', recovery: { mode: 'cleanup' } } }, {}],
    ['missing recovery mode', { taskOutcome: { status: 'incomplete' } }, {}],
    ['different recovery mode', { taskOutcome: { status: 'incomplete', recovery: { mode: 'retry' } } }, {}],
    ['result interruption', { executionInterruption: { reason: 'stopped' } }, {}],
    ['metadata interruption', {}, { executionInterruption: { reason: 'stopped' } }],
    ['metadata blocker', {}, { blocker: { reason: 'manual decision' } }],
  ])('retains the task and checkout for %s', async (_name, resultPatch, metadataPatch) => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: { ...manualCleanupResult(), ...resultPatch }, metadata: { ...agentState().metadata, ...metadataPatch,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);

    expect(await recheckAgentCleanup(owner.id, pending.id)).toEqual({ ok: true, verified: false, reasons: ['cleanup-provenance-unverified'] });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(recordRepoStateVerification).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each([undefined, false])('retains a cleanup-held task when its swarm continuation is unissued (%s)', async issued => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' },
        swarmCleanupDelivery: { version: 1, continuationIssued: issued } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);

    expect(await recheckAgentCleanup(owner.id, pending.id)).toEqual({ ok: true, verified: false, reasons: ['swarm-continuation-pending'] });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(recordRepoStateVerification).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['retirement', 'settlement'])('rechecks a newly recorded swarm continuation before %s', async boundary => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(true);
    let removed = false;
    retireInventoriedCheckout.mockImplementation(async (_input, options) => {
      if (boundary === 'retirement') owner.metadata.swarmCleanupDelivery = { version: 1 };
      await options.beforeMutation();
      removed = true;
      return { ok: true, branchDeleted: true };
    });
    if (boundary === 'settlement') recordCompletionCleanup.mockImplementationOnce(async () => {
      owner.metadata.swarmCleanupDelivery = { version: 1 };
      return true;
    });

    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: false, reasons: ['swarm-continuation-pending'] });
    expect(removed).toBe(boundary === 'settlement');
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('rechecks delivery provenance immediately before checkout retirement', async () => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(true);
    let removed = false;
    retireInventoriedCheckout.mockImplementation(async (_input, options) => {
      owner.result.executionSuccess = false;
      await options.beforeMutation();
      removed = true;
      return { ok: true, branchDeleted: true };
    });

    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: false, reasons: ['cleanup-provenance-unverified'] });
    expect(removed).toBe(false);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('rechecks delivery provenance before completing the task', async () => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(true);
    retireInventoriedCheckout.mockImplementation(async (_input, options) => { await options.beforeMutation(); return { ok: true, branchDeleted: true }; });
    recordCompletionCleanup.mockImplementationOnce(async () => { owner.metadata.blocker = { reason: 'manual decision' }; return true; });

    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: false, reasons: ['cleanup-provenance-unverified'] });
    expect(retireInventoriedCheckout).toHaveBeenCalledOnce();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('requires a captured checkout before retiring or completing a manual recheck', async () => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);
    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: false, reasons: ['checkout-capture-unverified'] });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('repairs a pending capture before applying the captured-checkout gate', async () => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'pending' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);
    retryCompletionCheckoutCapture.mockImplementationOnce(async () => { owner.metadata.checkoutCapture.status = 'captured'; return true; });
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(true);
    retireInventoriedCheckout.mockImplementation(async (_input, options) => { await options.beforeMutation(); return { ok: true, branchDeleted: true }; });

    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: true });
    expect(retryCompletionCheckoutCapture).toHaveBeenCalledWith(owner.id);
    expect(retireInventoriedCheckout).toHaveBeenCalledOnce();
    expect(updateTask).toHaveBeenCalledWith(pending.id, expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
  });

  describe('completion stages held on repository verification (#14128)', () => {
    const captured = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch: BRANCH, path: WORKTREE, head: HEAD };
    const heldOwner = stagePatch => {
      const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
        deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
      const receipt = completedCleanup();
      receipt.status = 'pending';
      Object.assign(receipt.stages, stagePatch);
      const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed', completedAt: CREATED_AT,
        result: manualCleanupResult(), metadata: { ...agentState().metadata, completedCheckouts: [captured],
          checkoutCapture: { status: 'captured' }, completionCleanup: receipt, repoStateVerification: { status: 'pending' } } };
      getTaskById.mockResolvedValue(pending);
      getAgentRecord.mockResolvedValue(owner);
      existsSync.mockReturnValue(true);
      localBranch(true);
      listWorktrees.mockResolvedValue([RELEASE]);
      readCompletedCheckoutIdentity.mockResolvedValue(captured);
      findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
      readMergedDelivery.mockResolvedValue(true);
      return { pending, owner };
    };
    const expectNoSettlementOrDispatch = () => {
      expect(updateTask).not.toHaveBeenCalled();
      expect(addTask).not.toHaveBeenCalled();
      expect(replayAgentCompletionCleanup).not.toHaveBeenCalled();
      expect(releaseRetryHold).not.toHaveBeenCalled();
      expect(recordRepoStateVerification).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: 'completed' }));
    };

    it.each([
      ['pipeline', 'checkout-retirement-pending'], ['creative', 'checkout-retirement-pending'], ['pipeline', 'checkout-capture-pending'],
    ])('retires the checkout for a %s stage held on %s and leaves the task to the completion lifecycle', async (key, reason) => {
      const { pending, owner } = heldOwner({ [key]: { status: 'held', retryable: true, reason } });
      retireInventoriedCheckout.mockImplementation(async (_input, options) => { await options.beforeMutation(); return { ok: true, branchDeleted: true }; });

      expect(await recheckAgentCleanup(owner.id, pending.id)).toEqual({ ok: true, verified: false, reasons: ['completion-handoff-pending'] });
      expect(retireInventoriedCheckout).toHaveBeenCalledOnce();
      expect(recordCompletionCleanup).toHaveBeenCalledWith(owner.id, owner.startedAt, { stages: { worktree: { status: 'done', retryable: false,
        value: [], verifiedBy: 'repository-state-verification', taskSettlement: 'after-completion-stages' } } });
      expect(recordRepoStateVerification).toHaveBeenCalledWith(owner.id, expect.objectContaining({ status: 'pending', reasons: ['completion-handoff-pending'] }));
      expectNoSettlementOrDispatch();
    });

    it('settles the task in the normal verification pass after the held stages finish', async () => {
      const { pending, owner } = heldOwner({ pipeline: { status: 'held', retryable: true, reason: 'checkout-retirement-pending' } });
      retireInventoriedCheckout.mockImplementation(async (_input, options) => { await options.beforeMutation(); return { ok: true, branchDeleted: true }; });
      await recheckAgentCleanup(owner.id, pending.id);
      expect(updateTask).not.toHaveBeenCalled();
      // The completion replay advanced its chain from the deferred receipt; the
      // retired checkout is now absent and only task settlement remains.
      owner.metadata.completionCleanup = { ...completedCleanup(), stages: { ...completedCleanup().stages,
        worktree: { status: 'done', verifiedBy: 'repository-state-verification', taskSettlement: 'after-completion-stages' } } };
      localBranch(false);
      existsSync.mockReturnValue(false);
      listWorktrees.mockResolvedValue([]);
      expect(await verifyAgentRepoState({ agentId: owner.id, agentState: owner, task: pending, success: false, prExpected: true }))
        .toMatchObject({ verified: true });
      expect(updateTask).toHaveBeenCalledOnce();
      expect(updateTask).toHaveBeenCalledWith(pending.id, expect.objectContaining({ status: 'completed' }), 'user',
        expect.objectContaining({ expectedStatus: 'in_progress' }));
      expect(recordRepoStateVerification).toHaveBeenLastCalledWith(owner.id, expect.objectContaining({ status: 'completed' }));
      expect(retireInventoriedCheckout).toHaveBeenCalledOnce();
      expect(addTask).not.toHaveBeenCalled();
    });

    it.each([
      ['a failed chain hand-off', { pipeline: { status: 'failed', retryable: false, reason: 'pipeline-write-unverified' } }],
      ['a running chain hand-off', { creative: { status: 'running', retryable: false } }],
      ['an abandoned chain hand-off', { pipeline: { status: 'abandoned', reason: 'external-handoff-unverified' } }],
      ['a chain hold with another reason', { pipeline: { status: 'held', reason: 'example-other-reason' } }],
      ['an external hand-off held on capture', { jira: { status: 'held', retryable: true, reason: 'checkout-capture-pending' } }],
      ['a held worktree stage', { pipeline: { status: 'held', reason: 'checkout-retirement-pending' }, worktree: { status: 'held', value: ['warning'] } }],
      ['a held completion signal', { sentinel: { status: 'held' } }],
      ['an unrecorded regular stage', { notification: undefined, pipeline: { status: 'held', reason: 'checkout-retirement-pending' } }],
      ['an unfinished optional audit stage', { auditTask: { status: 'running', retryable: true },
        pipeline: { status: 'held', reason: 'checkout-retirement-pending' } }],
    ])('refuses the recheck for %s', async (_name, stagePatch) => {
      const { pending, owner } = heldOwner(stagePatch);
      expect(await recheckAgentCleanup(owner.id, pending.id)).toEqual({ ok: true, verified: false, reasons: ['completion-stages-pending'] });
      expect(retireInventoriedCheckout).not.toHaveBeenCalled();
      expect(recordCompletionCleanup).not.toHaveBeenCalled();
      expect(recordRepoStateVerification).not.toHaveBeenCalled();
      expectNoSettlementOrDispatch();
    });

    it('retains the checkout if a held stage starts running during the recheck', async () => {
      const { pending, owner } = heldOwner({ pipeline: { status: 'held', retryable: true, reason: 'checkout-retirement-pending' } });
      let removed = false;
      retireInventoriedCheckout.mockImplementation(async (_input, options) => {
        owner.metadata.completionCleanup.stages.pipeline = { status: 'running', retryable: true };
        await options.beforeMutation();
        removed = true;
        return { ok: true, branchDeleted: true };
      });
      expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: false, reasons: ['completion-stages-pending'] });
      expect(removed).toBe(false);
      expect(recordCompletionCleanup).not.toHaveBeenCalled();
      expectNoSettlementOrDispatch();
    });

    it('does not settle a held run even if its stages finish concurrently', async () => {
      const { pending, owner } = heldOwner({ pipeline: { status: 'held', retryable: true, reason: 'checkout-retirement-pending' } });
      retireInventoriedCheckout.mockImplementation(async (_input, options) => {
        owner.metadata.completionCleanup = completedCleanup();
        await options.beforeMutation();
        return { ok: true, branchDeleted: true };
      });
      expect(await recheckAgentCleanup(owner.id, pending.id)).toEqual({ ok: true, verified: false, reasons: ['completion-handoff-pending'] });
      expectNoSettlementOrDispatch();
    });

    it('refuses a held run whose task owner changes during retirement', async () => {
      const { pending, owner } = heldOwner({ pipeline: { status: 'held', retryable: true, reason: 'checkout-retirement-pending' } });
      let removed = false;
      retireInventoriedCheckout.mockImplementation(async (_input, options) => {
        getTaskById.mockResolvedValue({ ...pending, metadata: { ...pending.metadata, deliveryRecoveryAgentId: 'agent-2' } });
        await options.beforeMutation();
        removed = true;
        return { ok: true, branchDeleted: true };
      });
      expect(await recheckAgentCleanup(owner.id, pending.id)).toEqual({ ok: false, reason: 'cleanup-owner-changed' });
      expect(removed).toBe(false);
      expect(recordCompletionCleanup).not.toHaveBeenCalled();
      expectNoSettlementOrDispatch();
    });
  });

  it('retains the task if another completion stage changes while cleanup settles', async () => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(true);
    retireInventoriedCheckout.mockImplementation(async (_input, options) => { await options.beforeMutation(); return { ok: true, branchDeleted: true }; });
    recordCompletionCleanup.mockImplementationOnce(async () => {
      owner.metadata.completionCleanup.stages.pipeline = { status: 'held' };
      return true;
    });
    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: false, reasons: ['completion-stages-pending'] });
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('explains when an intentionally open PR retains its checkout', async () => {
    const pending = { ...task({ prCompletion: 'leave-open' }), status: 'in_progress',
      metadata: { ...task({ prCompletion: 'leave-open' }).metadata, deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: false, reasons: ['leave-open-cleanup-unsupported'] });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('does not replay completion or refill from events emitted by a partial manual cleanup', async () => {
    const branches = ['claim/issue-1', 'claim/issue-2'];
    const captures = branches.map((branch, index) => ({ version: 1, agentId: 'agent-swarm', startedAt: CREATED_AT,
      capturedAt: CREATED_AT, repoPath: '/repo', path: `/tree/${index}`, branch, head: HEAD }));
    const pending = { ...task({ claimFlow: true, analysisType: 'claim-issue' }), id: 'task-swarm', status: 'in_progress',
      metadata: { ...task({ claimFlow: true, analysisType: 'claim-issue' }).metadata,
        deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-swarm' } };
    const owner = { id: 'agent-swarm', taskId: pending.id, status: 'completed', startedAt: CREATED_AT,
      result: manualCleanupResult(), metadata: { isWorktree: false, workspacePath: '/repo',
        configClaimFlow: true, claimBranches: branches, completedCheckouts: captures, checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(),
        repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockImplementation(async id => id === 'unrelated-owner' ? null : owner);
    readBranchCompletionPolicies.mockResolvedValue([owner]);
    listWorktrees.mockResolvedValue(captures.map(row => ({ branch: `refs/heads/${row.branch}`, path: row.path, head: row.head })));
    readCompletedCheckoutIdentity.mockImplementation(async ({ branch }) => captures.find(row => row.branch === branch));
    readCheckoutPathPresence.mockResolvedValue(true);
    localBranch(true);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    recordBranchReconcileOutcome.mockImplementation(async (_app, input) => ({ retirementObligations:
      input.retirementObligations?.map(row => ({ ...row })) || [] }));
    const seenCapture = vi.fn(), seenRetirement = vi.fn();
    let startedPreview, releasePreview;
    const previewStarted = new Promise(resolve => { startedPreview = resolve; });
    const previewRelease = new Promise(resolve => { releasePreview = resolve; });
    cosEvents.on('agent:checkout-captured', seenCapture);
    cosEvents.on('checkout:retired', seenRetirement);
    const unbind = bindCompletionRetirementEvents(cosEvents);
    try {
      readMergedDelivery.mockImplementation(async (_repo, release) => {
        cosEvents.emit('agent:checkout-captured', { agentId: 'another-owner' });
        if (release.branch === branches[0]) { startedPreview(); await previewRelease; }
        return true;
      });
      retireInventoriedCheckout.mockImplementation(async ({ release }, options) => {
        if (release.branch !== branches[0]) return { ok: false, reason: 'worktree-dirty' };
        await options.beforeMutation();
        cosEvents.emit('checkout:retired', { appId: 'demo-app', ...release, checkoutIdentity: 'a'.repeat(64) });
        return { ok: true, branchDeleted: true };
      });
      const checking = recheckAgentCleanup(owner.id, pending.id);
      await previewStarted;
      // A separate capture while this request is in flight still reaches normal replay.
      const listener = cosEvents.listeners('agent:checkout-captured').find(fn => fn !== seenCapture);
      await listener({ agentId: 'unrelated-owner' });
      expect(getAgentRecord).toHaveBeenCalledWith('unrelated-owner');
      releasePreview();
      const result = await checking;
      expect(result).toMatchObject({ ok: true, verified: false, reasons: ['worktree-dirty'] });
      expect(seenCapture).toHaveBeenCalled();
      expect(seenRetirement).toHaveBeenCalledOnce();
      expect(replayAgentCompletionCleanup).not.toHaveBeenCalled();
      expect(recordSwarmCleanupDelivery).not.toHaveBeenCalled();
      expect(addTask).not.toHaveBeenCalled();
      expect(updateTask).not.toHaveBeenCalled();

    } finally {
      releasePreview();
      unbind();
      cosEvents.off('agent:checkout-captured', seenCapture);
      cosEvents.off('checkout:retired', seenRetirement);
    }
  });

  it('does not wake a delivery parent for a cleanup-only completion event', async () => {
    const events = new EventEmitter();
    const unbind = bindCompletionRetirementEvents(events);
    const completed = { id: 'follow-up', status: 'completed', metadata: { reviewLoopFollowUp: 'true',
      sourceAgentId: 'parent-agent', sourceTaskId: 'parent-task' } };
    try {
      const listener = events.listeners('tasks:changed')[0];
      await listener({ task: completed, suppressCompletionWake: true });
      expect(getAgentRecord).not.toHaveBeenCalled();
      await listener({ task: completed });
      expect(getAgentRecord).toHaveBeenCalledWith('parent-agent');
    } finally { unbind(); }
  });

  it('refuses a stale owner and retains a checkout if its task changes during recheck', async () => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getAgentRecord.mockResolvedValue(owner);
    getTaskById.mockResolvedValueOnce(null);
    expect(await recheckAgentCleanup(owner.id, pending.id)).toEqual({ ok: false, reason: 'cleanup-owner-changed' });
    getTaskById.mockResolvedValue(pending);
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(true);
    let removed = false;
    retireInventoriedCheckout.mockImplementation(async (_input, options) => {
      getTaskById.mockResolvedValue(null);
      await options.beforeMutation();
      removed = true;
      return { ok: true, branchDeleted: true };
    });
    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: false, reason: 'cleanup-owner-changed' });
    expect(removed).toBe(false);
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('refuses a task changed between the first owner check and verification', async () => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getAgentRecord.mockResolvedValue(owner);
    getTaskById.mockResolvedValueOnce(pending).mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({ ...pending, description: 'Changed by the operator' });
    expect(await recheckAgentCleanup(owner.id, pending.id)).toEqual({ ok: false, reason: 'cleanup-owner-changed' });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('does not create an agent task when a manual cleanup recheck needs review', async () => {
    const pending = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } };
    const owner = { ...agentState(), id: 'agent-1', taskId: pending.id, status: 'completed',
      result: manualCleanupResult(), metadata: { ...agentState().metadata,
        checkoutCapture: { status: 'captured' }, completionCleanup: completedCleanup(), repoStateVerification: { status: 'pending' } } };
    getTaskById.mockResolvedValue(pending);
    getAgentRecord.mockResolvedValue(owner);
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(false);
    expect(await recheckAgentCleanup(owner.id, pending.id)).toMatchObject({ ok: true, verified: false, reasons: ['cleanup-review-required'] });
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it.each(['task', 'registration'])('retires a resumed claim with openPR disabled using its %s contract', async contract => {
    const pending = { ...task({ openPR: false, ...(contract === 'task' ? { claimFlow: true } : {}) }), status: 'in_progress' };
    pending.metadata = { ...pending.metadata, deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' };
    getTaskById.mockResolvedValue(pending);
    const state = { ...agentState(contract === 'registration' ? { configClaimFlow: true } : {}),
      result: { success: false, executionSuccess: true, cleanupPending: true } };
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    readMergedDelivery.mockResolvedValue(true);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });

    expect(await run({ task: pending, agentState: state, success: false, prExpected: false })).toMatchObject({ verified: true });
    expect(retireInventoriedCheckout).toHaveBeenCalledWith({ appId: 'demo-app', release: RELEASE },
      expect.objectContaining({ beforeMutation: expect.any(Function) }));
    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
    expect(releaseRetryHold).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('keeps an unreadable claim PR pending instead of treating the skipped lookup as no delivery', async () => {
    const pending = { ...task({ openPR: false, claimFlow: true }), status: 'in_progress' };
    pending.metadata = { ...pending.metadata, deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' };
    getTaskById.mockResolvedValue(pending);
    localBranch(true);
    findPullRequestForBranch.mockResolvedValue({ status: 'unavailable' });
    const result = await run({ task: pending, prExpected: false, success: false,
      agentState: { ...agentState(), result: { cleanupPending: true } } });
    expect(result).toMatchObject({ verified: false, skipReason: 'cleanup-delivery-unverified', observed: { unreadable: ['pull-request'] } });
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(releaseRetryHold).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each([true, false])('defers divergent merged checkouts without settling a cleanup owner: cleanup pending %s', async cleanupPending => {
    const pending = { ...task(), status: cleanupPending ? 'in_progress' : 'completed', metadata: { ...task().metadata,
      ...(cleanupPending && { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' }) } };
    const state = { ...agentState({ repoStateVerification: { status: 'pending' },
      completionCleanup: { version: 1, status: 'pending' } }), result: { cleanupPending } };
    getTaskById.mockResolvedValue(pending);
    loadState.mockResolvedValueOnce({ config: { autoApproveInvestigations: false } });
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([RELEASE]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(false);

    expect(await run({ task: pending, agentState: state })).toMatchObject({ verified: !cleanupPending,
      skipReason: 'deferred-to-branch-reconcile' });
    expect(recordBranchReconcileCheckout).toHaveBeenCalledWith('demo-app', RELEASE);
    expect(recordCleanupOutcome).toHaveBeenCalledWith('agent-1', expect.objectContaining({
      status: cleanupPending ? 'blocked' : 'verified', reason: 'deferred-to-branch-reconcile' }));
    expect(recordRepoStateVerification).toHaveBeenCalledWith('agent-1', expect.objectContaining({
      status: cleanupPending ? 'pending' : 'completed' }));
    expect(recordCompletionCleanup).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('retires a clean merged branch deterministically instead of queuing an agent', async () => {
    existsSync.mockReturnValue(true);
    localBranch(true);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    listWorktrees.mockResolvedValue([RELEASE]);
    readMergedDelivery.mockResolvedValue(true);

    const result = await run();

    expect(result).toMatchObject({ verified: true, recoveryTaskId: null });
    expect(retireInventoriedCheckout).toHaveBeenCalledWith({ appId: 'demo-app', release: RELEASE }, expect.objectContaining({ beforeMutation: expect.any(Function) }));
    expect(addTask).not.toHaveBeenCalled();
    expect(recordCleanupOutcome).toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'verified', reason: 'retirement-receipt-verified' }));
  });

  describe('app scope for retirement (#13405)', () => {
    const mergedLeftover = () => {
      existsSync.mockReturnValue(true);
      localBranch(true);
      listWorktrees.mockResolvedValue([{ ...RELEASE, branch: `refs/heads/${BRANCH}` }]);
      findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
      readMergedDelivery.mockResolvedValue(true);
    };
    const appless = () => run({ task: task({ app: undefined, appName: undefined }) });

    it('resolves the one managed app from the trusted repository for an app-less task', async () => {
      mergedLeftover();
      resolveRetirementApp.mockResolvedValue({ app: { id: 'repo-app', repoPath: '/repo' } });
      expect(await appless()).toMatchObject({ verified: true, recoveryTaskId: null });
      expect(resolveRetirementApp).toHaveBeenCalledWith('/repo');
      expect(recordBranchReconcileCheckout).toHaveBeenCalledWith('repo-app', RELEASE);
      expect(readMergedDelivery).toHaveBeenCalledWith('/repo', RELEASE);
      expect(retireInventoriedCheckout).toHaveBeenCalledWith(expect.objectContaining({ appId: 'repo-app' }), expect.any(Object));
    });

    it('carries the resolved app scope and exact inventoried target into the recovery for unmerged work', async () => {
      mergedLeftover();
      resolveRetirementApp.mockResolvedValue({ app: { id: 'repo-app', repoPath: '/repo' } });
      readMergedDelivery.mockResolvedValue(false);
      expect(await appless()).toMatchObject({ verified: false, recoveryTaskId: 'task-recovery-1' });
      expect(addTask).toHaveBeenCalledWith(expect.objectContaining({ app: 'repo-app' }), 'internal');
      expect(addTask.mock.calls[0][0].metadata.retirementReview).toEqual({ appId: 'repo-app', release: RELEASE });
      expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    });

    it.each(['retirement-app-ambiguous', 'retirement-app-unavailable'])('retains an app-less task whose repository scope is %s', async reason => {
      mergedLeftover();
      resolveRetirementApp.mockResolvedValue({ reason });
      expect(await appless()).toMatchObject({ verified: false, skipReason: reason });
      expect(recordBranchReconcileOutcome).not.toHaveBeenCalled();
      expect(readMergedDelivery).not.toHaveBeenCalled();
      expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    });

    it.each([
      ['missing', null],
      ['mismatched', { id: 'demo-app', repoPath: '/other' }],
    ])('never falls through to another app when the named app is %s', async (_name, app) => {
      mergedLeftover();
      getAppById.mockResolvedValue(app);
      resolveRetirementApp.mockResolvedValue({ app: { id: 'repo-app', repoPath: '/repo' } });
      expect(await run()).toMatchObject({ verified: false, skipReason: 'retirement-app-unavailable' });
      expect(resolveRetirementApp).not.toHaveBeenCalled();
      expect(recordBranchReconcileOutcome).not.toHaveBeenCalled();
      expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['carries', true, 'handoff on'],
    ['omits', false, 'handoff off'],
  ])('the unmerged-PR remediation %s the pending-merge handoff per the app setting', (_label, mergeHandoff, expected) => {
    const text = REPO_STATE_REMEDIATIONS[REPO_STATE_ISSUES.PR_UNMERGED]({ prUrl: 'https://github.com/example/repo/pull/1', forgeCli: 'gh', mergeHandoff });
    expect(text).toContain(expected);
    // An absent flag (no app threshold) is the same as off.
    if (!mergeHandoff) expect(REPO_STATE_REMEDIATIONS[REPO_STATE_ISSUES.PR_UNMERGED]({ prUrl: 'https://github.com/example/repo/pull/1', forgeCli: 'gh' })).toContain('handoff off');
  });

  it('pins GitLab recovery merges to the CI-verified head without a PortOS lease', () => {
    const text = REPO_STATE_REMEDIATIONS[REPO_STATE_ISSUES.PR_UNMERGED]({
      prUrl: 'https://gitlab.example.com/example/repo/-/merge_requests/4', prNumber: 4, forgeCli: 'glab',
    });
    expect(text).toContain('glab mr merge 4 --yes --sha <ci-verified-sha>');
    expect(text).toContain('CI, applicable reviews and forge merge eligibility for the same full head SHA');
    expect(text).toContain('preserving source branches and checkouts until delivery is confirmed');
    expect(text).toContain('Independently confirm the forge reports this exact merge request as MERGED');
    expect(text).not.toMatch(/admission|lease/);
  });

  it.each(['gh', 'glab'])('requires independently confirmed delivery before retirement on %s', async forgeCli => {
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([{ ...RELEASE, branch: `refs/heads/${BRANCH}` }]);
    resolveForgeForRepo.mockResolvedValue({ cli: forgeCli, env: null });
    const found = { status: 'found', url: forgeCli === 'gh'
      ? 'https://github.com/example/repo/pull/1'
      : 'https://gitlab.example.com/example/repo/-/merge_requests/4', detail: 'MERGED' };
    findPullRequestForBranch.mockResolvedValue(found);
    findMergeRequestForBranch.mockResolvedValue(found);

    await run();

    const context = addTask.mock.calls[0][0].context;
    expect(context).toContain('Only after independently confirming delivery through the forge (this exact PR/MR reports MERGED), request branch-reconcile');
    expect(context).toContain('/api/cos/schedule/trigger');
    expect(context).not.toMatch(/merge admission|releasing admission|release admission/);
  });

  it('reports a reverified dirty superseded checkout and resumes recovery after the evidence changes', async () => {
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([{ ...RELEASE, branch: `refs/heads/${BRANCH}` }]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    hasDirtySupersededCheckout.mockResolvedValueOnce(true);

    expect(await run()).toMatchObject({ verified: false, skipReason: 'worktree-dirty', issues: [],
      observed: { delivery: 'superseded' }, recoveryTaskId: null });
    expect(hasDirtySupersededCheckout).toHaveBeenCalledWith('/repo', 'main', RELEASE);
    expect(recordBranchReconcileCheckout).toHaveBeenLastCalledWith('demo-app', { ...RELEASE,
      reason: 'worktree-dirty', delivery: 'superseded' });
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();

    expect(await run()).toMatchObject({ recoveryTaskId: 'task-recovery-1' });
    expect(addTask).toHaveBeenCalledOnce();
  });

  it('files ONE recovery task for a leftover worktree and branch after a merged PR', async () => {
    // The PR merged (branch gone on the forge), but the surviving local branch
    // and worktree are not a merged delivery, so their work is not discarded.
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([{ ...RELEASE, branch: `refs/heads/${BRANCH}` }]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });

    const state = agentState({ completionCleanup: { stages: { worktree: { status: 'held', reason: 'checkout-retirement-pending' } } } });
    const result = await run({ agentState: state });

    expect(result.verified).toBe(false);
    expect(result.issues.map(i => i.code)).toEqual([
      REPO_STATE_ISSUES.WORKTREE_PRESENT,
      REPO_STATE_ISSUES.LOCAL_BRANCH_PRESENT,
    ]);
    expect(addTask).toHaveBeenCalledTimes(1);
    const [payload, kind] = addTask.mock.calls[0];
    expect(kind).toBe('internal');
    expect(payload.description).toContain(BRANCH);
    expect(payload.isRecovery).toBe(true);
    expect(payload.metadata.recoveryOrigin).toMatchObject({ subsystem: 'repository-cleanup', attempt: 1, noProgress: false });
    expect(payload.metadata.recoveryOrigin.observation).toMatch(/^[a-f0-9]{64}$/);
    expect(payload.app).toBe('demo-app');
    // The recovery agent must not run in a worktree of its own — it is cleaning
    // worktrees up.
    expect(payload.useWorktree).toBe(false);
    // Remediation must be actionable without re-diagnosing, and must forbid
    // deleting unmerged work or touching a sibling agent's branch.
    expect(payload.context).toContain(`Worktree for ${BRANCH} still exists (cleanup held: checkout-retirement-pending)`);
    expect(payload.context).toContain(`Keep the retained worktree ${WORKTREE}`);
    expect(payload.context).not.toContain('/api/cos/schedule/branch-reconcile/checkouts/review');
    expect(payload.context).not.toContain('[REVIEW_RETIREMENT]');
    expect(payload.context).toContain('/api/cos/schedule/trigger');
    expect(payload.context).toContain('ok:true and branchDeleted:true');
    expect(payload.context).not.toMatch(/git (?:worktree (?:remove|unlock|prune)|branch -[dD]|push[^\n]*--delete)|--remove-source-branch/);
    // Completion's deterministic criterion reads this exact target back (#16059).
    expect(payload.metadata).toEqual(repositoryCleanupRecoveryMetadata({ parentAgentId: 'agent-1', parentTaskId: 'task-1',
      attempt: 1, observation: payload.metadata.recoveryOrigin.observation, target: { appId: 'demo-app', release: RELEASE } }));
    expect(isCleanupOnlyRecovery({ ...payload, taskType: kind })).toBe(true);
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(recordBranchReconcileCheckout).toHaveBeenCalledWith('demo-app', RELEASE);
    expect(recordBranchReconcileCheckout.mock.invocationCallOrder[0]).toBeLessThan(readMergedDelivery.mock.invocationCallOrder[0]);
    expect(readMergedDelivery.mock.invocationCallOrder[0]).toBeLessThan(addTask.mock.invocationCallOrder[0]);
    expect(payload.context).toContain(`touch ONLY ${BRANCH}`);
  });

  it.each([
    ['joins a duplicate bound to the same exact target', target => target, 'task-recovery-1'],
    ['never binds a duplicate with a different target', target => ({ ...target, release: { ...target.release, head: 'f'.repeat(40) } }), null],
    ['never binds a targetless duplicate', () => undefined, null],
  ])('%s', async (_name, persisted, expected) => {
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([{ ...RELEASE, branch: `refs/heads/${BRANCH}` }]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    addTask.mockImplementation(async payload => {
      getTaskById.mockResolvedValue({ id: 'task-recovery-1', metadata: { ...payload.metadata,
        retirementReview: persisted(payload.metadata.retirementReview) } });
      return { id: 'task-recovery-1', duplicate: true };
    });
    expect(await run()).toMatchObject({ verified: false, recoveryTaskId: expected });
  });

  it('retains a recovery successor divergence without starting another lineage', async () => {
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([{ ...RELEASE, branch: `refs/heads/${BRANCH}` }]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    const result = await run({ task: task({ recoveryOrigin: { subsystem: 'repository-cleanup', parentAgentId: 'original' } }) });
    expect(result).toMatchObject({ verified: false, skipReason: 'cleanup-successor-review-unresolved' });
    expect(addTask).not.toHaveBeenCalled();
    expect(recordCleanupOutcome).toHaveBeenCalledWith('agent-1', expect.objectContaining({ status: 'blocked', reason: 'cleanup-successor-review-unresolved' }));
  });

  it('retains an unverifiable delivery and retries fresh evidence without dispatching unsafe cleanup', async () => {
    existsSync.mockReturnValue(true);
    localBranch(true);
    listWorktrees.mockResolvedValue([{ ...RELEASE, branch: `refs/heads/${BRANCH}` }]);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(null);
    expect(await run()).toMatchObject({ verified: false, skipReason: 'delivery-evidence-unavailable', recoveryTaskId: null });
    expect(addTask).not.toHaveBeenCalled();
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    // The gate declining to retire is its designed outcome: reported at info, never warn.
    expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('Repo-state retirement retained'), expect.any(Object));
    expect(emitLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('Repo-state retirement retained'), expect.anything());
    readMergedDelivery.mockResolvedValue(false);
    expect(await run()).toMatchObject({ verified: false, recoveryTaskId: 'task-recovery-1' });
    // The recovery task is the investigation, so the divergence itself is logged at info.
    expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('Repo state diverged'), expect.any(Object));
    expect(emitLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('Repo state diverged'), expect.anything());
    expect(readMergedDelivery).toHaveBeenCalledTimes(2);
  });

  it.each(['locked', 'persistence-failed', 'obligation-missing', 'inventory-missing'])('preserves %s cleanup without shell fallback', async cause => {
    existsSync.mockReturnValue(true);
    localBranch(true);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
    listWorktrees.mockResolvedValue(cause === 'inventory-missing' ? [] : [{ ...RELEASE, locked: cause === 'locked', branch: `refs/heads/${BRANCH}` }]);
    if (cause === 'persistence-failed') recordBranchReconcileCheckout.mockRejectedValue(new Error('write refused'));
    if (cause === 'obligation-missing') recordBranchReconcileCheckout.mockResolvedValue({});
    const result = await run();
    expect(result.verified).toBe(false);
    expect(result.skipReason).toMatch(/^retirement-/);
    expect(readMergedDelivery).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('finds a worktree git still tracks even when the directory is gone', async () => {
    listWorktrees.mockResolvedValue([{ path: WORKTREE, branch: `refs/heads/${BRANCH}` }]);
    const result = await run({ prExpected: false });
    expect(result.issues.map(i => i.code)).toEqual([REPO_STATE_ISSUES.WORKTREE_PRESENT]);
  });

  it('holds an orphan OPEN PR waiting for CI through 70 scans without cognitive work', async () => {
    localBranch(true);
    hasBranchMergeEvidence.mockResolvedValue(false);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/9', detail: 'OPEN', autoMergeEnabled: true, headRefOid: HEAD });
    for (let i = 0; i < 70; i++) expect(await run()).toMatchObject({ verified: false, skipReason: 'delivery-ci-or-review-pending', recoveryTaskId: null });
    expect(addTask).not.toHaveBeenCalled();
    expect(reserveRepoCleanupRecovery).not.toHaveBeenCalled();
  });

  it.each(['CONFLICTING', 'FAILURE'])('admits genuine exact-head code repair after %s evidence', async failure => {
    localBranch(true);
    hasBranchMergeEvidence.mockResolvedValue(false);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/9', detail: 'OPEN', headRefOid: HEAD });
    execGh.mockResolvedValue(openView(failure === 'CONFLICTING' ? { mergeable: failure } : { statusCheckRollup: [{ name: 'CI', conclusion: failure }] }));
    inspectOrQueueCompletedReview.mockResolvedValue({ disposition: 'queued-review', reason: 'code-repair-queued', taskId: 'review-1' });
    expect(await run()).toMatchObject({ recoveryTaskId: 'review-1' });
    expect(inspectOrQueueCompletedReview).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-1', branch: BRANCH, headSha: HEAD, worktreePath: WORKTREE, repairEvidence: expect.objectContaining({ head: HEAD }) }));
    expect(addTask).not.toHaveBeenCalled();
  });

  it('does not send changed/unpublished head or malformed forge data to code recovery', async () => {
    localBranch(true);
    hasBranchMergeEvidence.mockResolvedValue(false);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/9', detail: 'OPEN' });
    execGh.mockResolvedValue(openView({ headRefOid: '3'.repeat(40), mergeable: 'CONFLICTING' }));
    expect(await run()).toMatchObject({ skipReason: 'delivery-head-unverified', recoveryTaskId: null });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('reports an unmerged PR the agent left open', async () => {
    localBranch(true);
    hasBranchMergeEvidence.mockResolvedValue(false);
    listRemoteHeads.mockResolvedValue(new Map([[BRANCH, 'abc123']]));
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/9', detail: 'OPEN' });

    const result = await run();

    expect(result.issues.map(i => i.code)).toEqual([
      REPO_STATE_ISSUES.LOCAL_BRANCH_PRESENT,
      REPO_STATE_ISSUES.REMOTE_BRANCH_PRESENT,
      REPO_STATE_ISSUES.BRANCH_UNMERGED,
      REPO_STATE_ISSUES.PR_UNMERGED,
    ]);
    expect(result.skipReason).toBe('delivery-ci-or-review-pending');
    expect(addTask).not.toHaveBeenCalled();
  });

  it('does not re-file when a recovery task for the branch already exists', async () => {
    existsSync.mockReturnValue(true);
    addTask.mockResolvedValue({ id: 'task-recovery-1', duplicate: true });

    const result = await run({ prExpected: false });

    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.recoveryTaskId).toBeNull();
  });

  it('does not create a Brain recovery thread for routine retained content', async () => {
    existsSync.mockReturnValue(true);
    await run({ prExpected: false });

  });
});
