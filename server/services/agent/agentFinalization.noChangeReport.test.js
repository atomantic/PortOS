/**
 * A reported no-action-needed is accepted when the run-window commit probe finding nothing is the only thing against it
 * (#21625), refused when the server holds evidence of a change, and never extends to a reported completion.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../lib/execGit.js', () => ({
  execGit: vi.fn(async () => ({ stdout: 'main\n', stderr: '', exitCode: 0 })),
}));

const execGhMock = vi.fn();
vi.mock('../github/github.js', () => ({
  findPullRequestForBranch: vi.fn(async () => ({ status: 'none', number: null, url: null })),
  execGh: (...args) => execGhMock(...args),
  ensureForgeReachable: vi.fn(async () => ({ ok: true, status: 'ok' })),
}));
vi.mock('../gitlab.js', () => ({ findMergeRequestForBranch: vi.fn() }));
const resolveForgeForRepoMock = vi.fn();
vi.mock('../forgeAuth.js', () => ({
  resolveForgeForRepo: (...args) => resolveForgeForRepoMock(...args),
  resolveForgeTokenEnv: vi.fn(async () => ({})), resolveForgeTokenState: vi.fn(async () => ({ overlay: {}, pinned: false })),
}));
vi.mock('../git/status.js', () => ({
  getDefaultBranch: vi.fn(async () => 'main'),
}));

const getOriginInfoMock = vi.fn();
vi.mock('../../lib/gitRemote.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getOriginInfo: (...args) => getOriginInfoMock(...args),
}));
vi.mock('../cos/cosEvents.js', () => ({ emitLog: vi.fn() }));

const completeAgentMock = vi.fn();
vi.mock('../cos/cosAgentLifecycle.js', () => ({
  getAgent: vi.fn(async () => null),
  getAgentRecord: vi.fn(async () => null),
  updateAgent: vi.fn(async () => null),
  completeAgent: (...args) => completeAgentMock(...args),
}));

const updateTaskMock = vi.fn(async () => ({}));
vi.mock('../cos/cosTaskStore.js', () => ({ updateTask: (...args) => updateTaskMock(...args) }));
vi.mock('../provider/providers.js', () => ({ getActiveProvider: vi.fn(async () => null) }));
vi.mock('../provider/providerStatus.js', () => ({
  markProviderUsageLimit: vi.fn(async () => null),
  markProviderUnavailable: vi.fn(async () => null),
}));

const resolveUndeliveredTaskUpdateMock = vi.fn(async (_task, outcome) => ({ status: 'pending', metadata: { taskOutcome: outcome } }));
const resolveFailedTaskUpdateMock = vi.fn(async (_task, analysis) => ({
  status: 'pending',
  metadata: { lastErrorCategory: analysis?.category || null },
}));
vi.mock('./agentErrorAnalysis.js', () => ({
  resolveFailedTaskUpdate: (...args) => resolveFailedTaskUpdateMock(...args),
  resolveUndeliveredTaskUpdate: (...args) => resolveUndeliveredTaskUpdateMock(...args),
  resolveTypeFailureSignal: vi.fn(() => ({ record: 'skip' })),
}));

// The empty branch: nothing was committed during the run.
vi.mock('../../lib/gitCommitProbe.js', () => ({ committedDuringRun: vi.fn(async () => false) }));
vi.mock('./agentRunTracking.js', () => ({ createAgentRun: vi.fn(), completeAgentRun: vi.fn(async () => null) }));
const claimVerifier = vi.hoisted(() => ({ verifyClaimDisposition: vi.fn() }));
vi.mock('../claimDisposition.js', () => claimVerifier);
const isClaimFlowDispatchMock = vi.fn(() => false);
vi.mock('../taskTypeHooks.js', () => ({
  isProgrammaticIoTaskType: vi.fn(() => false),
  resolveTaskHookType: vi.fn(task => task.metadata?.analysisType),
  declaresNoCommitCriterion: vi.fn(() => false),
  isClaimFlowDispatch: (...args) => isClaimFlowDispatchMock(...args),
  getTaskOutputHook: vi.fn(async () => null),
  getTaskOutputPayloadPredicate: vi.fn(async () => null),
}));
vi.mock('./agentCompletion.js', () => ({ processAgentCompletion: vi.fn(async () => null) }));
vi.mock('./agentRunEventLog.js', () => ({ appendRunEvent: vi.fn(async () => ({ appended: true })) }));
vi.mock('./agentSummaryExtraction.js', () => ({ extractFinalSummary: vi.fn(() => null) }));

const contributionDelivery = vi.hoisted(() => ({
  publishContribution: vi.fn(), settleAuditFindings: vi.fn(), settleClaim: vi.fn(async () => true),
}));
vi.mock('./upstreamContributionDelivery.js', () => ({ publishContribution: contributionDelivery.publishContribution }));
vi.mock('./agentUpstreamClaim.js', () => ({ settleAgentUpstreamClaim: contributionDelivery.settleClaim }));
vi.mock('../auditFindings.js', () => ({ settleAuditFindings: contributionDelivery.settleAuditFindings }));
vi.mock('../../lib/primaryCheckoutGuard.js', () => ({
  detectPrimaryCheckoutDrift: vi.fn(async () => ({ drifted: false })),
  capturePrimaryCheckoutState: vi.fn(async () => ({ branch: 'runtime', head: 'b'.repeat(40) })),
}));
vi.mock('../appQuality.js', () => ({ recordAuditQuality: vi.fn(async () => true) }));
import { getAgentRecord, updateAgent } from '../cos/cosAgentLifecycle.js';
import { finalizeAgent } from './agentFinalization.js';
import { committedDuringRun } from '../../lib/gitCommitProbe.js';
import { findPullRequestForBranch } from '../github/github.js';

const WORKSPACE = '/example/worktree';
const sentinel = (status) => JSON.stringify({ summary: 'Nothing to do.', taskOutcome: { status, reason: 'Already current.' } });
const analysisTask = { id: 'sys-example-1', taskType: 'internal', description: 'audit', metadata: { analysisType: 'code-quality' } };
const claimTask = { id: 'sys-claim-1', taskType: 'internal', description: 'claim', metadata: { analysisType: 'claim-issue' } };

const finalize = (overrides = {}) => finalizeAgent({
  agentId: 'agent-1', task: analysisTask, runId: null, providerId: 'claude-code', success: true, exitCode: 0,
  duration: 10_000, startedAt: Date.now() - 10_000, outputBuffer: 'done', finalSummary: sentinel('no-action-needed'),
  errorAnalysis: null, workspacePath: WORKSPACE, prExpected: false, ...overrides,
});
const completion = () => completeAgentMock.mock.calls[0][1];

beforeEach(() => {
  vi.clearAllMocks();
  committedDuringRun.mockResolvedValue(false);
  isClaimFlowDispatchMock.mockReturnValue(false);
  // No verified disposition: the claim flow declares no criterion and the exit code plus the report stand.
  claimVerifier.verifyClaimDisposition.mockResolvedValue(null);
});

describe('finalizeAgent — reported no-change result (#21625)', () => {
  it.each([
    ['an internal analysis task', analysisTask, () => {}],
    ['a claim-flow task', claimTask, () => isClaimFlowDispatchMock.mockReturnValue(true)],
  ])('accepts it from %s that committed nothing, with no failed validation recorded', async (_name, task, arrange) => {
    arrange();
    await finalize({ task });
    expect(completion()).toMatchObject({ success: true, taskOutcome: { status: 'no-action-needed' } });
    expect(completion().validationPassed).toBeNull();
    expect(resolveUndeliveredTaskUpdateMock).not.toHaveBeenCalled();
  });

  it('refuses it when the run opened a pull request', async () => {
    findPullRequestForBranch.mockResolvedValueOnce({ status: 'found', url: 'https://github.example.com/o/r/pull/1', detail: 'OPEN' });
    resolveForgeForRepoMock.mockResolvedValue({ cli: 'gh', host: 'github.example.com', env: {} });
    await finalize({ prExpected: true });
    expect(completion()).toMatchObject({ success: false, taskOutcome: { status: 'incomplete' } });
    expect(completion().validationPassed).toBe(false);
  });

  it('keeps a reported completion with no commit incomplete', async () => {
    await finalize({ finalSummary: sentinel('completed') });
    expect(completion()).toMatchObject({ success: false, validationPassed: false, taskOutcome: { status: 'incomplete' } });
  });

  it('keeps an unreported no-commit run failed on the probe', async () => {
    await finalize({ finalSummary: 'plain prose' });
    expect(completion().validationPassed).toBe(false);
  });

  it('treats a run-window commit as a verified pass', async () => {
    committedDuringRun.mockResolvedValue(true);
    await finalize();
    expect(completion()).toMatchObject({ success: true, validationPassed: true });
  });
});

describe('finalize upstream audit with no local changes', () => {
  const baseSha = 'a'.repeat(40);
  function upstreamAudit(issueOnlyAudit) {
    const contributionExecution = { issueOnlyAudit, assignedBranch: 'cos/audit', baseSha, sourceWorkspace: '/runtime' };
    getAgentRecord.mockResolvedValue({ metadata: { contributionExecution, model: 'actual-model', effort: 'high', primaryCheckoutBaseline: { branch: 'runtime', head: 'b'.repeat(40) } } });
    contributionDelivery.publishContribution.mockResolvedValue({ empty: true, branch: 'cos/audit' });
    contributionDelivery.settleAuditFindings.mockResolvedValue({ status: 'complete' });
    return { ...analysisTask, metadata: { ...analysisTask.metadata, contributionExecution, auditDispositionVersion: 1, fileIssues: issueOnlyAudit,
      noCodeOutput: issueOnlyAudit, prCompletion: 'leave-open', noChangeSuccess: !issueOnlyAudit } };
  }
  it.each([true, false])('requires verified no-change and complete finding receipts without a PR (fileIssues=%s)', async issueOnlyAudit => {
    const task = upstreamAudit(issueOnlyAudit);
    try {
      await finalize({ task, finalSummary: sentinel('no-action-needed') });
      expect(completion()).toMatchObject({ success: true, validationPassed: true, taskOutcome: { status: 'no-action-needed' } });
      expect(updateAgent).toHaveBeenCalledWith('agent-1', { metadata: { contributionUnchangedHead: baseSha } });
      expect(contributionDelivery.settleAuditFindings).toHaveBeenCalled();
      expect(contributionDelivery.publishContribution).toHaveBeenCalledWith(expect.objectContaining({ codingRun: { model: 'actual-model', effort: 'high' } }));
    } finally { getAgentRecord.mockResolvedValue(null); }
  });
  it('holds a deferred finding that has no verified upstream issue receipt, even after a clean checkout', async () => {
    const task = upstreamAudit(false);
    contributionDelivery.settleAuditFindings.mockResolvedValueOnce({ status: 'incomplete', reason: 'Issue could not be verified against upstream' });
    try {
      await finalize({ task, finalSummary: sentinel('no-action-needed') });
      expect(completion()).toMatchObject({ success: false, taskOutcome: { status: 'incomplete' } });
    } finally { getAgentRecord.mockResolvedValue(null); }
  });
});

describe('finalize upstream issue claim that stands down (#28601)', () => {
  const contributionExecution = { assignedBranch: 'cos/claim', baseSha: 'a'.repeat(40), sourceWorkspace: '/runtime' };
  const upstreamClaim = { ...claimTask, metadata: { ...claimTask.metadata, contributionExecution, claimServerCheckout: true, claimTarget: '7' } };
  const run = async finalSummary => {
    getAgentRecord.mockResolvedValue({ metadata: { contributionExecution, upstreamClaimReceipt: { issueNumber: 7 },
      primaryCheckoutBaseline: { branch: 'runtime', head: 'b'.repeat(40) } } });
    contributionDelivery.publishContribution.mockResolvedValue({ empty: true, branch: 'cos/claim' });
    try { await finalize({ task: upstreamClaim, finalSummary }); }
    finally { getAgentRecord.mockResolvedValue(null); }
  };

  it('completes a verified stand-down without a respawn and releases the claim comment', async () => {
    await run(sentinel('no-action-needed'));
    expect(completion()).toMatchObject({ success: true, taskOutcome: { status: 'no-action-needed' } });
    expect(updateTaskMock.mock.calls.map(([id, update]) => [id, update.status])).toEqual([[upstreamClaim.id, 'completed']]);
    expect(resolveFailedTaskUpdateMock).not.toHaveBeenCalled();
    expect(resolveUndeliveredTaskUpdateMock).not.toHaveBeenCalled();
    expect(contributionDelivery.settleClaim).toHaveBeenCalled();
  });

  it.each([
    ['a reported completion', sentinel('completed')],
    ['a stand-down with no evidence', JSON.stringify({ summary: 'x', taskOutcome: { status: 'no-action-needed', reason: ' ' } })],
    ['a malformed outcome envelope', '{"summary": "x", "taskOutcome": {'],
    ['no outcome at all', 'plain prose'],
  ])('still fails %s on an empty branch', async (_name, finalSummary) => {
    await run(finalSummary);
    expect(completion()).toMatchObject({ success: false });
  });
});
