/**
 * Direct unit tests for the decomposed finalization stages in
 * `agentFinalization.js` (#17013):
 *   - `createCompletionContext`
 *   - `resolveForgeOutcome`
 *   - `applyDeliverySettlement`
 *   - `recordCompletionArtifacts`
 *
 * Each stage is exercised independently with its typed context/stage outputs
 * so stage-boundary regressions (dropped fields, wrong stage handoff, broken
 * cleanup/privacy ordering) fail right at the offending stage.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  appendRunEvent as appendRunEventMock,
  committedDuringRun as committedDuringRunMock,
  completeAgent as completeAgentMock,
  completeAgentRun as completeAgentRunMock,
  detectPrimaryCheckoutDrift as detectPrimaryCheckoutDriftMock,
  getAgentRecord as getAgentRecordMock,
  processAgentCompletion as processAgentCompletionMock,
  resolveFailedTaskDecision as resolveFailedTaskDecisionMock,
  resolveFailedTaskUpdate as resolveFailedTaskUpdateMock,
  resolveTaskHookType as resolveTaskHookTypeMock,
  resolveTypeFailureSignal as resolveTypeFailureSignalMock,
  resolveUndeliveredTaskUpdate as resolveUndeliveredTaskUpdateMock,
  updateAgent as updateAgentMock,
  updateTask as updateTaskMock,
} from './agentFinalization.test.fixture.js';

vi.mock('../cos/cosAgentHistory.js', () => ({ getAgentsWithArchive: vi.fn(async () => []) }));

const settleAgentSecurityScanMock = vi.fn();
vi.mock('./agentSecurityScan.js', () => ({ settleAgentSecurityScan: (...args) => settleAgentSecurityScanMock(...args) }));

const getAppDataForTaskMock = vi.fn(async () => null);
vi.mock('./agentAppWorkspace.js', () => ({ getAppDataForTask: (...args) => getAppDataForTaskMock(...args) }));

const resolveInboxEnv = vi.hoisted(() => vi.fn());
vi.mock('../github/githubNotificationAgentAuth.js', () => ({ resolveNotificationAgentEnv: (...args) => resolveInboxEnv(...args) }));

const releaseAppIssueClaimMock = vi.fn(async () => ({ released: true }));
vi.mock('../appIssues.js', () => ({ releaseAppIssueClaim: (...args) => releaseAppIssueClaimMock(...args) }));

const recordTaskTypeFailureMock = vi.fn(async () => {});
const recordTaskTypeSuccessMock = vi.fn(async () => {});
vi.mock('../taskSchedule.js', () => ({
  recordTaskTypeFailure: (...args) => recordTaskTypeFailureMock(...args),
  recordTaskTypeSuccess: (...args) => recordTaskTypeSuccessMock(...args),
}));

const observePrClaimMock = vi.fn();
vi.mock('./agentPrVerification.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    observePrClaim: (...args) => observePrClaimMock(...args),
  };
});

const reviewGoalFidelityMock = vi.fn(async () => ({ fidelity: { review: null } }));
vi.mock('./agentGoalFidelity.js', () => ({
  reviewGoalFidelity: (...args) => reviewGoalFidelityMock(...args),
}));

const dispatchTaskOutputHookOnceMock = vi.fn(async () => ({ ran: false }));
vi.mock('./agentOutputHookDispatch.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    dispatchTaskOutputHookOnce: (...args) => dispatchTaskOutputHookOnceMock(...args),
  };
});

const prepareCompletionTaskHandoffMock = vi.fn(async () => null);
const recoverCompletionTaskHandoffMock = vi.fn(async () => ({ ok: true }));
vi.mock('./agentCompletionTaskHandoff.js', () => ({
  completionDispatchFence: vi.fn(() => null),
  prepareCompletionTaskHandoff: (...args) => prepareCompletionTaskHandoffMock(...args),
  recoverCompletionTaskHandoff: (...args) => recoverCompletionTaskHandoffMock(...args),
}));

const storeCompletionDataMock = vi.fn(async () => 'replay-ref');
vi.mock('./agentCompletionData.js', () => ({
  storeCompletionData: (...args) => storeCompletionDataMock(...args),
  completionReplayInput: vi.fn((x) => x),
}));

const removeCreativeDirectorScratchCwdMock = vi.fn(async () => null);
vi.mock('../../lib/spawnCwd.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    removeCreativeDirectorScratchCwd: (...args) => removeCreativeDirectorScratchCwdMock(...args),
  };
});

import {
  createCompletionContext,
  resolveForgeOutcome,
  applyDeliverySettlement,
  recordCompletionArtifacts,
} from './agentFinalization.js';
import { PR_OBSERVATION, prObservation } from './agentPrVerification.js';
import * as workTracker from '../../lib/workTracker.js';

function baseInput(overrides = {}) {
  return {
    agentId: 'agent-stage-1',
    task: { id: 'task-1', taskType: 'internal', metadata: {} },
    runId: 'run-1',
    providerId: 'claude-code',
    success: true,
    exitCode: 0,
    duration: 5000,
    outputBuffer: 'finished cleanly',
    finalSummary: null,
    errorAnalysis: null,
    executionInterruption: null,
    terminatedByUser: false,
    error: undefined,
    completionReason: undefined,
    workspacePath: '/tmp/example-worktree',
    recovery: false,
    prExpected: false,
    startedAt: 1_700_000_000_000,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  committedDuringRunMock.mockResolvedValue(true);
  resolveTaskHookTypeMock.mockReturnValue(null);
  resolveFailedTaskDecisionMock.mockReturnValue({ status: 'pending' });
  resolveFailedTaskUpdateMock.mockResolvedValue({ status: 'pending', metadata: {} });
  resolveUndeliveredTaskUpdateMock.mockImplementation(async (_task, outcome) => ({ status: 'pending', metadata: { taskOutcome: outcome } }));
  getAgentRecordMock.mockResolvedValue(null);
  completeAgentMock.mockResolvedValue({ completedAt: '2026-11-20T00:00:00.000Z', result: {} });
  updateTaskMock.mockResolvedValue({});
  observePrClaimMock.mockResolvedValue(prObservation(PR_OBSERVATION.SKIPPED));
  reviewGoalFidelityMock.mockResolvedValue({ fidelity: { review: null } });
  dispatchTaskOutputHookOnceMock.mockResolvedValue({ ran: false });
  committedDuringRunMock.mockResolvedValue(true);
  detectPrimaryCheckoutDriftMock.mockResolvedValue({ drifted: false });
});

describe('createCompletionContext', () => {
  it('normalizes defaults, derives executionSuccess from exitCode, and uses explicit startedAt', () => {
    const ctx = createCompletionContext(baseInput({ exitCode: 0, startedAt: 12345 }));
    expect(ctx.taskType).toBe('internal');
    expect(ctx.executionSuccess).toBe(true);
    expect(ctx.runStartedAt).toBe(12345);
  });

  it('derives runStartedAt from positive duration when startedAt is absent and keeps null for zero-duration runs', () => {
    const before = Date.now();
    const withDuration = createCompletionContext(baseInput({ startedAt: null, duration: 4000 }));
    expect(withDuration.runStartedAt).toBeGreaterThanOrEqual(before - 4050);
    expect(withDuration.runStartedAt).toBeLessThanOrEqual(Date.now());

    const zeroDuration = createCompletionContext(baseInput({ startedAt: null, duration: 0, success: true, exitCode: 1 }));
    expect(zeroDuration.runStartedAt).toBeNull();
    expect(zeroDuration.executionSuccess).toBe(false);
  });
});

describe('resolveForgeOutcome', () => {
  it('skips PR observation when terminated by user and produces a clean forge outcome', async () => {
    const ctx = createCompletionContext(baseInput({ terminatedByUser: true, success: false }));
    const outcome = await resolveForgeOutcome(ctx);

    expect(observePrClaimMock).not.toHaveBeenCalled();
    expect(outcome.forgeVerifiable).toBe(false);
    expect(outcome.prEvidence.completionOk).toBe(true);
    expect(outcome.judgedVerdict.success).toBe(false);
  });

  it('records a run.pr-verified ledger event and downgrades judgedVerdict when PR claim is missing', async () => {
    observePrClaimMock.mockResolvedValue(prObservation(PR_OBSERVATION.MISSING_PR, { branch: 'cos/task-1' }));
    const ctx = createCompletionContext(baseInput({ prExpected: true }));
    const outcome = await resolveForgeOutcome(ctx);

    expect(appendRunEventMock).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'run.pr-verified',
      agentId: 'agent-stage-1',
      runId: 'run-1',
      data: expect.objectContaining({ verified: false, branch: 'cos/task-1' }),
    }));
    expect(outcome.prEvidence.completionOk).toBe(false);
    expect(outcome.judgedVerdict.success).toBe(false);
  });

  it('falls back to no-drift when primary checkout drift check throws', async () => {
    getAgentRecordMock.mockResolvedValue({ id: 'agent-stage-1', metadata: { primaryCheckoutBaseline: { head: 'abc' } } });
    detectPrimaryCheckoutDriftMock.mockRejectedValue(new Error('git failed'));

    const ctx = createCompletionContext(baseInput());
    const outcome = await resolveForgeOutcome(ctx);

    expect(outcome.verdictEvidence.drift).toEqual({ drifted: false });
    expect(outcome.judgedVerdict.success).toBe(true);
  });

  it('turns a refused security scan into a content refusal even when the run claimed success', async () => {
    resolveTaskHookTypeMock.mockReturnValue('security');
    settleAgentSecurityScanMock.mockResolvedValue({ status: 'refused' });

    const outcome = await resolveForgeOutcome(createCompletionContext(baseInput()));

    expect(settleAgentSecurityScanMock).toHaveBeenCalledWith('agent-stage-1');
    expect(outcome.executionInterruption).toEqual({ category: 'content-refusal', source: 'security-scanner' });
    expect(outcome.judgedVerdict.success).toBe(false);
  });

  it.each([
    ['never saves a private security assessment summary', { analysisType: 'private-security-assessment' }, false],
    ['saves an ordinary task summary (control)', {}, true],
  ])('%s on the agent record', async (_case, metadata, saved) => {
    const finalSummary = 'SYNTHETIC-FINDING-SUMMARY';
    const task = { id: 'task-1', taskType: 'internal', metadata };

    await resolveForgeOutcome(createCompletionContext(baseInput({ task, finalSummary })));

    expect(JSON.stringify(updateAgentMock.mock.calls).includes(finalSummary)).toBe(saved);
  });
});

describe('applyDeliverySettlement', () => {
  function sampleForgeOutcome(overrides = {}) {
    const prEvidence = {
      completionOk: true,
      completionVerdict: { ok: true },
      branchProvenEmpty: false,
      emptyBranchInconclusiveEvidence: null,
      evidenceBranch: null,
      ledgerEntry: null,
      cleanupEvidence: { ok: true },
    };
    return {
      reportedTaskOutcome: null,
      forgeVerifiable: true,
      mergedReviewFollowUp: null,
      claimDisposition: null,
      deliveryHeld: false,
      executionInterruption: null,
      prEvidence,
      verdictEvidence: {
        reportedSuccess: true,
        errorAnalysis: null,
        error: undefined,
        completionReason: undefined,
        terminatedByUser: false,
        drift: { drifted: false },
        prEvidence,
      },
      retirementCompletion: null,
      fidelity: { review: null },
      judgedVerdict: { success: true, source: 'reported', errorAnalysis: null },
      ...overrides,
    };
  }

  it('applies output-hook metadata patch, evaluates success criteria, and resolves a completed taskUpdate', async () => {
    dispatchTaskOutputHookOnceMock.mockResolvedValue({
      ran: true,
      outcome: { accepted: true, taskMetadata: { stageAdvanced: true } },
    });
    const ctx = createCompletionContext(baseInput());
    const settlement = await applyDeliverySettlement(ctx, sampleForgeOutcome());

    expect(ctx.task.metadata.stageAdvanced).toBe(true);
    expect(settlement.preHookTask.metadata.stageAdvanced).toBeUndefined();
    expect(settlement.validationPassed).toBe(true);
    expect(settlement.deliverySuccess).toBe(true);
    expect(settlement.taskUpdate.status).toBe('completed');
    expect(settlement.taskUpdate.metadata.stageAdvanced).toBe(true);
  });

  it('normalizes a cleanup-only recovery outcome on a clean validated run into completed', async () => {
    const ctx = createCompletionContext(baseInput());
    const settlement = await applyDeliverySettlement(ctx, sampleForgeOutcome({
      reportedTaskOutcome: { status: 'incomplete', reason: 'cleanup remains', recovery: { mode: 'cleanup' } },
      deliveryHeld: true,
    }));

    expect(settlement.taskOutcome).toEqual({ status: 'completed', reason: 'cleanup remains' });
    expect(settlement.deliverySuccess).toBe(true);
    expect(settlement.taskUpdate.status).toBe('completed');
  });

  it('turns an unrecovered incomplete outcome into deliverySuccess=false and routes to delivery recovery', async () => {
    const ctx = createCompletionContext(baseInput());
    const settlement = await applyDeliverySettlement(ctx, sampleForgeOutcome({
      reportedTaskOutcome: { status: 'incomplete', reason: 'work remaining' },
      deliveryHeld: true,
    }));

    expect(settlement.deliverySuccess).toBe(false);
    expect(settlement.deliveryVerdict.success).toBe(false);
    expect(settlement.deliveryVerdict.error).toBe('work remaining');
    expect(resolveUndeliveredTaskUpdateMock).toHaveBeenCalledOnce();
    expect(settlement.taskUpdate.status).toBe('pending');
  });

  it.each([
    { branches: [], numbers: [123] },
    { branches: ['next/issue-456', 'claim/issue-123'], numbers: [123, 456] },
  ])('records the owned issues $numbers when delivery recovery blocks a claim', async ({ branches, numbers }) => {
    const app = { repoPath: '/example/repo', workTracker: 'github' };
    getAppDataForTaskMock.mockResolvedValueOnce(app);
    getAgentRecordMock.mockResolvedValue({ metadata: {
      claimBranch: 'claim/issue-123', claimBranches: branches, sourceWorkspace: app.repoPath,
    } });
    resolveUndeliveredTaskUpdateMock.mockResolvedValueOnce({
      status: 'blocked', metadata: { blockedCategory: 'task-recovery-exhausted' },
    });
    const resolveTarget = vi.spyOn(workTracker, 'resolveAppForgeTarget').mockResolvedValue({
      tracker: 'github', target: { forge: 'github', webHost: 'github.com', fullName: 'example/repo' },
    });
    try {
      const ctx = createCompletionContext(baseInput({ task: { id: 'task-1', taskType: 'internal',
        metadata: { app: 'example-app', analysisType: 'claim-issue' },
      } }));
      const settlement = await applyDeliverySettlement(ctx, sampleForgeOutcome({
        reportedTaskOutcome: { status: 'incomplete', reason: 'Recovery could not verify delivery.' },
        deliveryHeld: true,
      }));
      expect(settlement.taskUpdate).toMatchObject({ status: 'blocked', metadata: {
        blockedIssues: numbers.map(number => ({ number, repo: 'github.com/example/repo' })),
      } });
      expect(resolveTarget).toHaveBeenCalledExactlyOnceWith(app, { repoPath: app.repoPath });
    } finally {
      resolveTarget.mockRestore();
    }
  });

});

describe('recordCompletionArtifacts', () => {
  function sampleStageInputs(ctxOverrides = {}, settlementOverrides = {}) {
    const ctx = createCompletionContext(baseInput(ctxOverrides));
    const prEvidence = {
      completionOk: true,
      completionVerdict: { ok: true },
      branchProvenEmpty: false,
      emptyBranchInconclusiveEvidence: null,
      evidenceBranch: null,
      ledgerEntry: null,
      cleanupEvidence: { ok: true, prClaimVerified: false },
    };
    const forgeOutcome = {
      executionInterruption: null,
      prEvidence,
      claimDisposition: null,
      retirementCompletion: null,
      fidelity: { review: null },
    };
    const verdict = { success: true, source: 'reported', errorAnalysis: null };
    const settlement = {
      hookResult: { ran: false },
      preHookTask: { ...ctx.task, metadata: { ...ctx.task.metadata } },
      verdict,
      validationPassed: true,
      taskOutcome: { status: 'completed' },
      deliverySuccess: true,
      deliveryVerdict: verdict,
      cleanupOwner: null,
      cleanupEligible: false,
      taskUpdate: { status: 'completed', metadata: { taskOutcome: { status: 'completed' } } },
      ...settlementOverrides,
    };
    return { ctx, forgeOutcome, settlement };
  }

  it('persists agent completion, run record, task update, and returns the completion summary', async () => {
    const { ctx, forgeOutcome, settlement } = sampleStageInputs();
    const result = await recordCompletionArtifacts(ctx, forgeOutcome, settlement);

    expect(completeAgentMock).toHaveBeenCalledWith('agent-stage-1', expect.objectContaining({
      success: true,
      executionSuccess: true,
      validationPassed: true,
    }));
    expect(completeAgentRunMock).toHaveBeenCalledWith(
      'run-1', 'finished cleanly', 0, 5000, null, null,
      { executionSuccess: true, taskOutcome: { status: 'completed' } },
    );
    expect(updateTaskMock).toHaveBeenCalledWith('task-1', settlement.taskUpdate, 'internal');
    expect(processAgentCompletionMock).toHaveBeenCalledWith('agent-stage-1', ctx.task, true, 'finished cleanly');
    expect(result).toEqual({
      success: true,
      taskOutcome: { status: 'completed' },
      prClaimVerified: false,
      branchProvenEmpty: false,
      cleanupEvidence: forgeOutcome.prEvidence.cleanupEvidence,
    });
  });

  it('routes through cleanup handoff recovery and returns success=false when completeAgent marks cleanupPending', async () => {
    completeAgentMock.mockResolvedValue({
      completedAt: '2026-11-20T00:00:00.000Z',
      result: { cleanupPending: true, taskOutcome: { status: 'incomplete', reason: 'pending cleanup' } },
    });
    const { ctx, forgeOutcome, settlement } = sampleStageInputs({}, { cleanupEligible: true });
    const result = await recordCompletionArtifacts(ctx, forgeOutcome, settlement);

    expect(prepareCompletionTaskHandoffMock).toHaveBeenCalledOnce();
    expect(recoverCompletionTaskHandoffMock).toHaveBeenCalledOnce();
    expect(updateTaskMock).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
  });

  it('strips privateSecurityScope from task and taskUpdate before writing and redacts run output', async () => {
    const { ctx, forgeOutcome, settlement } = sampleStageInputs({
      task: {
        id: 'sec-1',
        taskType: 'internal',
        privateSecurityScope: { files: ['secret.txt'] },
        metadata: { analysisType: 'private-security-assessment', privateSecurityScope: { files: ['secret.txt'] } },
      },
      outputBuffer: 'sensitive security findings',
    }, {
      taskUpdate: {
        status: 'completed',
        metadata: { privateSecurityScope: { files: ['secret.txt'] }, taskOutcome: { status: 'completed' } },
      },
    });

    await recordCompletionArtifacts(ctx, forgeOutcome, settlement);

    expect(ctx.task.privateSecurityScope).toBeUndefined();
    expect(settlement.taskUpdate.metadata.privateSecurityScope).toBeUndefined();
    expect(completeAgentRunMock).toHaveBeenCalledWith(
      'run-1',
      'Private security assessment: see the local Review Hub report.',
      0, 5000, null, null,
      expect.any(Object),
    );
  });

  it('releases unused server-provisioned claim markers on a clean no-action-needed exit with no PR', async () => {
    const resolvedApp = { id: 'app-1', name: 'Widget', repoPath: '/repo' };
    getAppDataForTaskMock.mockResolvedValueOnce(resolvedApp);
    const { ctx, forgeOutcome, settlement } = sampleStageInputs({
      task: {
        id: 'claim-1',
        taskType: 'user',
        metadata: { app: 'app-1', claimFlow: true, claimTarget: '42', claimServerCheckout: true },
      },
    }, {
      taskOutcome: { status: 'no-action-needed', reason: 'already fixed' },
      taskUpdate: { status: 'completed', metadata: { taskOutcome: { status: 'no-action-needed' } } },
    });

    await recordCompletionArtifacts(ctx, forgeOutcome, settlement);
    expect(releaseAppIssueClaimMock).toHaveBeenCalledWith(resolvedApp, '42');
  });

  it.each([false, true])('binds unused inbox claim cleanup to the selected login (credential available: %j)', async available => {
    const app = { id: 'app-1', name: 'Widget', repoPath: '/repo' };
    const issue = { host: 'github.com', repo: 'example/app', number: 42, author: 'operator' };
    const env = { GH_TOKEN: 'bound-test-token' };
    getAppDataForTaskMock.mockResolvedValueOnce(app);
    if (available) resolveInboxEnv.mockResolvedValueOnce(env);
    else resolveInboxEnv.mockRejectedValueOnce(new Error('Inbox account changed'));
    const { ctx, forgeOutcome, settlement } = sampleStageInputs({
      task: {
        id: 'claim-1', taskType: 'user',
        metadata: {
          app: 'app-1', claimFlow: true, claimTarget: '42', claimServerCheckout: true,
          githubIssueClaim: issue, githubAccount: { id: 'account-1', host: 'github.com', login: 'operator' },
        },
      },
    }, {
      taskOutcome: { status: 'no-action-needed', reason: 'already fixed' },
      taskUpdate: { status: 'completed', metadata: { taskOutcome: { status: 'no-action-needed' } } },
    });
    await recordCompletionArtifacts(ctx, forgeOutcome, settlement);
    if (available) expect(releaseAppIssueClaimMock).toHaveBeenCalledExactlyOnceWith(app, '42', {
      inboxIssue: issue, inboxLogin: 'operator', inboxEnv: env,
    });
    else expect(releaseAppIssueClaimMock).not.toHaveBeenCalled();
  });

  it('does not release server-provisioned claim markers when the run delivered a PR or is retrying', async () => {
    const resolvedApp = { id: 'app-1', name: 'Widget', repoPath: '/repo' };
    getAppDataForTaskMock.mockResolvedValue(resolvedApp);
    const { ctx, forgeOutcome, settlement } = sampleStageInputs({
      task: {
        id: 'claim-2',
        taskType: 'user',
        metadata: { app: 'app-1', claimFlow: true, claimTarget: '42', claimServerCheckout: true },
      },
    }, {
      taskOutcome: { status: 'completed' },
      taskUpdate: { status: 'completed', metadata: { taskOutcome: { status: 'completed' } } },
    });
    forgeOutcome.prEvidence.cleanupEvidence = { ok: true, prs: [{ number: 100 }] };

    await recordCompletionArtifacts(ctx, forgeOutcome, settlement);
    expect(releaseAppIssueClaimMock).not.toHaveBeenCalled();
  });

  describe('while waiting for GitHub checks', () => {
    async function recordCiWait() {
      const app = { id: 'app-1', name: 'Widget', repoPath: '/repo' };
      getAppDataForTaskMock.mockResolvedValue(app);
      // The default `skip` signal records nothing, which would hide a missing guard.
      resolveTypeFailureSignalMock.mockReturnValueOnce({ record: 'failure' });
      const verdict = { success: false, source: 'reported', errorAnalysis: null };
      const { ctx, forgeOutcome, settlement } = sampleStageInputs({
        task: {
          id: 'claim-ci', taskType: 'user',
          metadata: { app: 'app-1', analysisType: 'claim-issue', claimFlow: true, claimTarget: '42', claimServerCheckout: true },
        },
      }, {
        verdict,
        deliveryVerdict: verdict,
        deliverySuccess: false,
        taskOutcome: { status: 'no-action-needed' },
        taskUpdate: { status: 'blocked', metadata: {
          githubCiWait: { sourceAgentId: 'agent-stage-1' },
          taskOutcome: { status: 'blocked', recovery: { mode: 'github-ci' } },
        } },
      });
      await recordCompletionArtifacts(ctx, forgeOutcome, settlement);
    }

    it('records neither a scheduled-task success nor a failure', async () => {
      await recordCiWait();
      expect(recordTaskTypeFailureMock).not.toHaveBeenCalled();
      expect(recordTaskTypeSuccessMock).not.toHaveBeenCalled();
    });

    it('keeps the issue claim', async () => {
      await recordCiWait();
      expect(releaseAppIssueClaimMock).not.toHaveBeenCalled();
    });
  });

  // Each case would qualify for release but for the one condition it names.
  it.each([
    ['the run has a PR', { status: 'no-action-needed' }, 'completed', { cleanupEvidence: { ok: true, prs: [{ number: 100 }] } }],
    ['the task is retrying', { status: 'no-action-needed' }, 'pending', {}],
    ['the blocked branch is not proven empty', { status: 'blocked' }, 'blocked', { branchProvenEmpty: false }],
  ])('keeps the issue claim when %s', async (_label, taskOutcome, status, evidence) => {
    getAppDataForTaskMock.mockResolvedValue({ id: 'app-1', name: 'Widget', repoPath: '/repo' });
    const { ctx, forgeOutcome, settlement } = sampleStageInputs({
      task: { id: 'claim-3', taskType: 'user', metadata: { app: 'app-1', claimFlow: true, claimTarget: '42', claimServerCheckout: true } },
    }, { taskOutcome, taskUpdate: { status, metadata: { taskOutcome } } });
    Object.assign(forgeOutcome.prEvidence, evidence);

    await recordCompletionArtifacts(ctx, forgeOutcome, settlement);
    expect(releaseAppIssueClaimMock).not.toHaveBeenCalled();
  });
});
