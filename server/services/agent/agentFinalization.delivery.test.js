/**
 * Finalization delivery verdicts at the `finalizeAgent` boundary: private report
 * delivery, operator stand-downs, drift and PR precedence, and reported failures.
 * A successful run completes on forge and hook evidence alone, with no model
 * review of its diff (#25527).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { tmpdir } from 'node:os';

const claimVerifier = vi.hoisted(() => ({ verifyClaimDisposition: vi.fn() }));
vi.mock('../claimDisposition.js', () => claimVerifier);
// An install that had the removed goal-fidelity review switched on (#25527).
vi.mock('../settings.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({ codeReview: {
    reviewers: ['ollama'], ollamaModel: 'example-model',
    goalFidelity: { enabled: true, backend: 'ollama', model: 'example-model' },
  } })),
}));

import {
  completeAgent as completeAgentMock,
  completeAgentRun,
  declaresNoCommitCriterion,
  detectPrimaryCheckoutDrift,
  execGh,
  execGit,
  findPullRequestForBranch,
  getAgentRecord,
  getTaskOutputHook,
  isProgrammaticIoTaskType,
  resolveFailedTaskUpdate,
  resolveForgeForRepo,
  resolveTaskHookType,
  committedDuringRun,
  updateTask as updateTaskMock,
} from './agentFinalization.test.fixture.js';
import { PRIMARY_CHECKOUT_MUTATED_REASON } from '../../lib/primaryCheckoutGuard.js';
import { finalizeAgent } from './agentFinalization.js';

const finalize = (overrides = {}) => finalizeAgent({
  agentId: 'agent-1',
  task: { id: 'task-1', taskType: 'internal', description: 'Add a retry to the uploader', metadata: {} },
  runId: null,
  providerId: 'claude-code',
  success: true,
  exitCode: 0,
  duration: 1000,
  outputBuffer: 'done',
  errorAnalysis: null,
  workspacePath: '/example/worktree',
  prExpected: false,
  ...overrides,
});

const completion = () => completeAgentMock.mock.calls[0][1];

beforeEach(() => {
  vi.clearAllMocks();
  claimVerifier.verifyClaimDisposition.mockResolvedValue(null);
  execGit.mockResolvedValue({ stdout: 'claim/issue-42', exitCode: 0 });
  resolveForgeForRepo.mockResolvedValue({ cli: 'gh', env: { GH_TOKEN: 'synthetic-token' } });
  execGh.mockResolvedValue('{}');
  getTaskOutputHook.mockResolvedValue(null);
  isProgrammaticIoTaskType.mockReturnValue(false);
  declaresNoCommitCriterion.mockReturnValue(false);
  resolveTaskHookType.mockImplementation(task => task?.metadata?.analysisType || task?.metadata?.taskAnalysisType || task?.taskType || null);
  resolveFailedTaskUpdate.mockImplementation(async (_task, analysis) => ({
    status: 'pending',
    metadata: { lastErrorCategory: analysis?.category || null },
  }));
  committedDuringRun.mockResolvedValue(true);
  findPullRequestForBranch.mockResolvedValue({ status: 'found', number: 7, url: 'https://example.com/pr/7', body: 'Closes #42' });
  completeAgentMock.mockImplementation(() => undefined);
});

describe('finalizeAgent — no model review at completion (#25527)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('completes a successful run without a model call, so a slow local model cannot hold its slot', async () => {
    // A model request that never answers: finalization would hang on any call.
    const fetchMock = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetchMock);

    expect(await finalize()).toMatchObject({ success: true });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(execGit.mock.calls.filter(([args]) => args[0] === 'diff')).toEqual([]);
    expect(completion()).toMatchObject({ success: true });
    expect(completion()).not.toHaveProperty('goalFidelity');
    expect(updateTaskMock).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'internal');
  });
});

describe('finalizeAgent — private report delivery', () => {
  const finishPrivate = () => finalize({
    task: { id: 'private-task', taskType: 'internal', metadata: { analysisType: 'private-security-assessment' } },
    workspacePath: null,
    runId: 'private-run',
    outputBuffer: 'synthetic private evidence',
  });

  beforeEach(() => {
    resolveTaskHookType.mockReturnValue('private-security-assessment');
    isProgrammaticIoTaskType.mockReturnValue(true);
    resolveFailedTaskUpdate.mockResolvedValue({ status: 'blocked' });
  });

  it('records success only after the report hook accepts delivery', async () => {
    getTaskOutputHook.mockResolvedValue(async () => ({ accepted: true, reportId: 'report-example' }));
    expect(await finishPrivate()).toMatchObject({ success: true });
    expect(completion()).toMatchObject({ success: true, validationPassed: true });
    expect(updateTaskMock).toHaveBeenCalledWith('private-task', expect.objectContaining({ status: 'completed' }), 'internal');
    expect(completeAgentRun).toHaveBeenCalledWith('private-run', 'Private security assessment: see the local Review Hub report.', 0, 1000, null, null, expect.objectContaining({ executionSuccess: true }));
  });

  it.each([
    ['missing hook', null],
    ['missing acceptance', async () => ({})],
    ['invalid report', async () => ({ accepted: false, permanent: true, reason: 'private-security-report-missing-or-invalid' })],
    ['report storage failure', async () => { throw new Error('synthetic storage unavailable'); }],
  ])('blocks an exit-zero private run on %s and records the same failed run verdict', async (_label, hook) => {
    getTaskOutputHook.mockResolvedValue(hook);
    expect(await finishPrivate()).toMatchObject({ success: false });
    expect(completion()).toMatchObject({ success: false, validationPassed: false });
    expect(updateTaskMock).toHaveBeenCalledWith('private-task', expect.objectContaining({ status: 'blocked' }), 'internal');
    expect(completeAgentRun).toHaveBeenCalledWith('private-run', 'Private security assessment report was not verified; inspect the local assessment archive.', 0, 1000, expect.any(Object), false, expect.objectContaining({ executionSuccess: true }));
  });

  it('fails closed when report delivery outlives the completion timeout', async () => {
    vi.useFakeTimers();
    let settle;
    getTaskOutputHook.mockResolvedValue(() => new Promise(resolve => { settle = resolve; }));
    try {
      const finished = finishPrivate();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(await finished).toMatchObject({ success: false });
      expect(updateTaskMock).toHaveBeenCalledWith('private-task', expect.objectContaining({ status: 'blocked' }), 'internal');
      expect(completeAgentRun.mock.calls[0][5]).toBe(false);
      settle({ accepted: true, reportId: 'late-report' });
      await vi.advanceTimersByTimeAsync(0);
      expect(updateTaskMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('finalizeAgent — delivery verdict', () => {
  it('captures completion outside an expired spawn Git lifetime without reopening that lifetime', async () => {
    const git = await vi.importActual('../../lib/execGit.js');
    let completionCallback;
    await git.withGitMutationLifetime(async () => { completionCallback = AsyncLocalStorage.snapshot(); });
    let observed;
    completeAgentMock.mockImplementationOnce(async () => {
      observed = (await git.execGit(['--version'], tmpdir())).stdout;
      return null;
    });

    await completionCallback(async () => {
      await expect(git.execGit(['--version'], tmpdir())).rejects.toMatchObject({ code: 'GIT_MUTATION_LIFETIME_CLOSED' });
      await finalize();
      expect(observed).toMatch(/^git version /);
      expect(completion()).toMatchObject({ success: true });
      await expect(git.execGit(['--version'], tmpdir())).rejects.toMatchObject({ code: 'GIT_MUTATION_LIFETIME_CLOSED' });
    });
  });

  it('accepts a verified operator stand-down as no-action-needed', async () => {
    const task = { id: 'claim-example', taskType: 'user', metadata: { claimFlow: true, claimTarget: '42' } };
    claimVerifier.verifyClaimDisposition.mockResolvedValue({ status: 'verified', taskId: task.id,
      issues: [{ issue: 42, disposition: 'operator-blocked' }] });
    await finalize({ task, finalSummary: JSON.stringify({ summary: 'No further actionable work until recurrence.',
      taskOutcome: { status: 'blocked', reason: 'Operator parked the issue pending new evidence.' } }) });
    expect(completion()).toMatchObject({ success: true, validationPassed: true, taskOutcome: { status: 'no-action-needed' } });
    expect(resolveFailedTaskUpdate).not.toHaveBeenCalled();
    expect(updateTaskMock).toHaveBeenLastCalledWith(task.id, expect.objectContaining({ status: 'completed' }), task.taskType);
  });

  it('preserves a drift diagnosis over a missing PR', async () => {
    getAgentRecord.mockResolvedValue({ metadata: { primaryCheckoutBaseline: {} } });
    detectPrimaryCheckoutDrift.mockResolvedValueOnce({
      drifted: true, category: 'primary-checkout-mutated', message: 'Primary checkout changed',
    });
    findPullRequestForBranch.mockResolvedValueOnce({ status: 'none' });
    const finished = await finalize({ prExpected: true, runId: 'drift-and-pr' });
    expect(finished).toMatchObject({ success: false, cleanupEvidence: { ok: false } });
    expect(completion()).toMatchObject({
      error: 'Primary checkout changed', completionReason: PRIMARY_CHECKOUT_MUTATED_REASON,
    });
    expect(completeAgentRun.mock.calls[0][5]).toBe(false);
  });

  it('preserves a missing PR diagnosis', async () => {
    findPullRequestForBranch.mockResolvedValueOnce({ status: 'none' });
    await finalize({ prExpected: true });
    expect(completion()).toMatchObject({ success: false, completionReason: 'pr-missing' });
  });

  it.each([false, true])('keeps a reported failure authoritative in run history (terminated: %s)', async terminatedByUser => {
    const analysis = { category: 'unknown', message: 'Run did not complete' };
    const finished = await finalize({
      success: false, terminatedByUser, runId: 'failed-run', errorAnalysis: analysis,
      completionReason: terminatedByUser ? 'user-terminated' : 'failed',
    });
    expect(finished).toMatchObject({ success: false, cleanupEvidence: { ok: true } });
    expect(completeAgentRun).toHaveBeenCalledWith('failed-run', 'done', 0, 1000, analysis, false, expect.objectContaining({ executionSuccess: false }));
    expect(completion()).toMatchObject({
      success: false, completionReason: terminatedByUser ? 'user-terminated' : 'failed',
    });
    if (terminatedByUser) {
      expect(updateTaskMock).toHaveBeenCalledWith('task-1', expect.objectContaining({
        status: 'blocked', metadata: expect.objectContaining({ blockedCategory: 'user-terminated' }),
      }), 'internal');
    }
  });
});
