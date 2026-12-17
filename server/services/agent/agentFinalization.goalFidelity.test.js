/**
 * Tests for the goal-fidelity completion gate (#5994).
 *
 * Every other check on the finalize path proves the run PRODUCED something —
 * commits exist, a change request was opened, the diff is decent code. None of
 * them can prove it is the change that was ASKED for, because no reviewer ever
 * sees the request. This gate re-reads the accumulated run-window diff against
 * the task's own objective and records the verdict as a note on the run; a verdict never
 * changes the run's outcome (#21612).
 *
 * The failure mode being pinned: a clean, reviewed, green run that quietly
 * shipped something else — and, on the other side, a review so eager it fails a
 * run because a local model was down.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const claimVerifier = vi.hoisted(() => ({ verifyClaimDisposition: vi.fn() }));
vi.mock('../claimDisposition.js', () => claimVerifier);

vi.mock('../../lib/workTracker.js', async (importOriginal) => ({
  ...(await importOriginal()), resolveRepoForgeTarget: vi.fn(async () => null),
}));
const getAgentsByDateMock = vi.fn(async () => []);
vi.mock('../cos/cosAgentIndex.js', async () => {
  const { projectArchivedAgent } = await import('../../lib/cos/cosAgentCompletionOrder.js');
  const archived = async () => await getAgentsByDateMock() || [];
  return {
    getAgentsByDate: (...args) => getAgentsByDateMock(...args),
    selectArchivedCompletions: async ({ taskIds }) => (await archived())
      .map(a => ({ id: a.id, day: '2026-01-01', projection: projectArchivedAgent(a) }))
      .filter(row => !taskIds || taskIds.includes(row.projection.taskId)),
    readArchivedAgentMetadata: async (_day, id) => (await archived()).find(a => a.id === id) || null,
  };
});

const priorTaskDeliveryMock = vi.fn(async () => null);
vi.mock('../goalFidelityPriorDelivery.js', () => ({
  priorTaskDelivery: (...args) => priorTaskDeliveryMock(...args),
}));


import {
  committedDuringRun,
  completeAgent as completeAgentMock,
  completeAgentRun,
  declaresNoCommitCriterion,
  detectPrimaryCheckoutDrift,
  emitLog,
  execGh,
  execGit,
  execGlab,
  findPullRequestForBranch,
  getAgentRecord,
  getAgents,
  getGoalFidelityConfig as getGoalFidelityConfigMock,
  getPullRequestState,
  getTaskOutputHook,
  isProgrammaticIoTaskType,
  reportReviewerFailure,
  reportReviewerSuccess,
  resolveFailedTaskUpdate,
  resolveForgeForRepo,
  resolveTaskHookType,
  runLocalGoalFidelityReview as runLocalGoalFidelityReviewMock,
  runWindowDiff as runWindowDiffMock,
  updateTask as updateTaskMock,
} from './agentFinalization.test.fixture.js';
import { PRIMARY_CHECKOUT_MUTATED_REASON } from '../../lib/primaryCheckoutGuard.js';
import { finalizeAgent } from './agentFinalization.js';
import { resolveRepoForgeTarget } from '../../lib/workTracker.js';

const verdict = (overrides = {}) => ({
  ok: true,
  backend: 'ollama',
  model: 'example-model',
  effort: null,
  verdict: 'ship',
  missing: [],
  unrequested: [],
  evidence: 'the suite was run',
  ...overrides,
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
    expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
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
  getAgentsByDateMock.mockReset().mockResolvedValue([]);
  claimVerifier.verifyClaimDisposition.mockResolvedValue(null);
  execGit.mockResolvedValue({ stdout: 'claim/issue-42', exitCode: 0 });
  resolveForgeForRepo.mockResolvedValue({ cli: 'gh', env: { GH_TOKEN: 'synthetic-token' } });
  resolveRepoForgeTarget.mockResolvedValue(null);
  execGh.mockResolvedValue(JSON.stringify({ number: 42, title: 'Retry the opening line', body: 'Retry transient synthesis failures and clear the pending opening after success.' }));
  getTaskOutputHook.mockResolvedValue(null);
  isProgrammaticIoTaskType.mockReturnValue(false);
  declaresNoCommitCriterion.mockReturnValue(false);
  resolveTaskHookType.mockImplementation(task => task?.metadata?.analysisType || task?.metadata?.taskAnalysisType || task?.taskType || null);
  resolveFailedTaskUpdate.mockImplementation(async (_task, analysis) => ({
    status: 'pending',
    metadata: { lastErrorCategory: analysis?.category || null },
  }));
  getGoalFidelityConfigMock.mockResolvedValue({ enabled: true, backend: 'ollama', model: 'example-model', effort: null });
  runWindowDiffMock.mockResolvedValue({ diff: 'diff --git a/a.js b/a.js', base: 'abc', truncated: false, reason: null });
  runLocalGoalFidelityReviewMock.mockResolvedValue(verdict());
  committedDuringRun.mockResolvedValue(true);
  findPullRequestForBranch.mockResolvedValue({ status: 'found', number: 7, url: 'https://example.com/pr/7', body: 'Closes #42' });
  completeAgentMock.mockImplementation(() => undefined);
  reportReviewerFailure.mockResolvedValue(true);
  reportReviewerSuccess.mockResolvedValue(true);
});

describe('finalizeAgent — goal-fidelity gate', () => {
  it('passes the first attempt’s completion report and late conditional requirements to the reviewer', async () => {
    const prompt = [
      'Inventory dependency alerts and resolve bot pull requests.',
      'For each environment, record scanner coverage and tool failures.\n'.repeat(155),
      'After the inventory, update bot-uncovered patch and minor versions.',
    ].join('\n');
    const summary = 'Paginated the alert inventory. No bot PRs were open. Containment returned exit 2; host validation ran.';
    const workspacePath = await mkdtemp(join(tmpdir(), 'fidelity-completion-'));
    try {
      await writeFile(join(workspacePath, '.agent-done-agent-1'), JSON.stringify({
        summary, taskOutcome: { status: 'completed', reason: 'Audit finished.' },
      }));
      await finalize({
        task: { id: 'maintenance-task', description: 'Audit dependencies', taskType: 'internal',
          metadata: { prompt, analysisType: 'dependency-updates', totalSpawnCount: 1 } },
        workspacePath,
        outputBuffer: 'Raw transcript must stay out of the review.',
      });
    } finally {
      await rm(workspacePath, { recursive: true, force: true });
    }

    const [input] = runLocalGoalFidelityReviewMock.mock.lastCall;
    expect(input.objective).toBe(`Audit dependencies\n\n${prompt}`);
    expect(input.executionReport).toBe(summary);
    expect(JSON.stringify(input)).not.toContain('Raw transcript');
    expect(input.priorDeliveryDiff).toBeUndefined();
    expect(runWindowDiffMock.mock.lastCall[2].maxChars + input.objective.length).toBe(68_000);
    expect(completion().goalFidelity.verdict).toBe('ship');
  });

  describe('a retry whose earlier attempt already merged', () => {
    const retryTask = { id: 'task-retry', description: 'Investigate the provider timeout and fix its cause', taskType: 'internal', metadata: { totalSpawnCount: '2' } };
    const earlier = { diff: '# fix: bound the prompt\ndiff --git a/fix.js b/fix.js', heads: ['a'.repeat(40)] };

    it('reviews the earlier delivery alongside the retry\'s own diff and records it', async () => {
      execGit.mockResolvedValueOnce({ stdout: `${'b'.repeat(40)}\n`, stderr: '', exitCode: 0 });
      priorTaskDeliveryMock.mockResolvedValueOnce(earlier);
      await finalize({ task: retryTask });
      const [args] = runLocalGoalFidelityReviewMock.mock.calls.at(-1);
      expect(args.priorDeliveryDiff).toBe(earlier.diff);
      expect(args.diff).toBe('diff --git a/a.js b/a.js');
      expect(priorTaskDeliveryMock.mock.calls.at(-1)[0]).toMatchObject({
        taskId: retryTask.id, head: 'b'.repeat(40), maxChars: 60_000 - args.diff.length,
      });
      expect(completion().goalFidelity.priorDeliveryHeads).toEqual(earlier.heads);
    });

    it('requests earlier execution reports only for dependency-audit retries', async () => {
      await finalize({ task: { ...retryTask, metadata: { ...retryTask.metadata, analysisType: 'dependency-updates' } } });
      expect(priorTaskDeliveryMock.mock.calls.at(-1)[0]).toMatchObject({ includeExecutionReport: true });
      await finalize({ task: retryTask });
      expect(priorTaskDeliveryMock.mock.calls.at(-1)[0]).toMatchObject({ includeExecutionReport: false });
    });

    // The detector stays armed: an earlier merge is evidence, never a pass.
    it('still records the rethink verdict when the reviewer answers it with that evidence', async () => {
      priorTaskDeliveryMock.mockResolvedValueOnce(earlier);
      runLocalGoalFidelityReviewMock.mockResolvedValueOnce(verdict({ verdict: 'rethink', missing: ['the requested fix'] }));
      await finalize({ task: retryTask });
      expect(completion()).toMatchObject({ success: true, goalFidelity: { verdict: 'rethink' } });
    });

    it('does not look on a first attempt', async () => {
      await finalize({ task: { ...retryTask, metadata: { totalSpawnCount: '1' } } });
      expect(priorTaskDeliveryMock).not.toHaveBeenCalled();
      expect(runLocalGoalFidelityReviewMock.mock.calls.at(-1)[0]).not.toHaveProperty('priorDeliveryDiff');
    });

    it('falls back to the ordinary review when the lookup fails', async () => {
      priorTaskDeliveryMock.mockRejectedValueOnce(new Error('unreadable archive'));
      await finalize({ task: retryTask });
      expect(runLocalGoalFidelityReviewMock.mock.calls.at(-1)[0]).not.toHaveProperty('priorDeliveryDiff');
    });
  });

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

  it('accepts a verified operator stand-down without judging a partial landed diff against the still-open issue', async () => {
    const task = { id: 'claim-example', taskType: 'user', metadata: { claimFlow: true, claimTarget: '42' } };
    claimVerifier.verifyClaimDisposition.mockResolvedValue({ status: 'verified', taskId: task.id,
      issues: [{ issue: 42, disposition: 'operator-blocked' }] });
    runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: 'rethink', missing: ['Unreproduced root cause'] }));
    await finalize({ task, finalSummary: JSON.stringify({ summary: 'No further actionable work until recurrence.',
      taskOutcome: { status: 'blocked', reason: 'Operator parked the issue pending new evidence.' } }) });
    expect(completion()).toMatchObject({ success: true, validationPassed: true, taskOutcome: { status: 'no-action-needed' } });
    expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
    expect(resolveFailedTaskUpdate).not.toHaveBeenCalled();
    expect(updateTaskMock).toHaveBeenLastCalledWith(task.id, expect.objectContaining({ status: 'completed' }), task.taskType);
  });

  it('judges the run-window diff against the TASK objective, not the agent transcript', async () => {
    await finalize();
    const [args] = runLocalGoalFidelityReviewMock.mock.calls[0];
    expect(args.objective).toContain('Add a retry to the uploader');
    expect(args.objective).not.toContain('done');
    expect(args.diff).toBe('diff --git a/a.js b/a.js');
    expect(args.backend).toBe('ollama');
  });

  it('resolves a Resume agent-... task objective from the prior agent record', async () => {
    getAgentRecord.mockImplementation(async (id) => (id === 'agent-cd760882' ? {
      id: 'agent-cd760882',
      metadata: { taskDescription: 'Refresh the bundled local-LLM suggested-models catalog' },
    } : null));
    await finalize({
      task: {
        id: 'task-resume',
        description: 'Resume agent-cd760882',
        taskType: 'internal',
        metadata: { resumedFromAgentId: 'agent-cd760882' },
      },
    });
    const [args] = runLocalGoalFidelityReviewMock.mock.calls.at(-1);
    expect(args.objective).toBe('Refresh the bundled local-LLM suggested-models catalog');
  });

  it('passes task screenshots into the objective when a terse request depends on the pictured runtime error', async () => {
    const screenshots = ['/api/screenshots/superclass-error.png'];
    const task = {
      id: 'screenshot-context-task',
      taskType: 'internal',
      description: 'Another instance with the latest code is seeing this',
      metadata: { screenshots },
    };
    const diff = [
      'diff --git a/client/vite.config.js b/client/vite.config.js',
      '+// Keep generated chunks in strict execution order.',
      'diff --git a/client/src/lib/staleChunkReload.js b/client/src/lib/staleChunkReload.js',
      '+// Recover recognized superclass module-evaluation failures after lazy imports.',
      '+if (error.message.includes("The superclass is not a constructor")) reloadStaleChunk();',
      'diff --git a/client/src/lib/staleChunkReload.test.js b/client/src/lib/staleChunkReload.test.js',
      '+it("recovers from the superclass module-evaluation error", ...)',
    ].join('\n');
    runWindowDiffMock.mockResolvedValue({ diff, base: 'abc', truncated: false, reason: null });

    await finalize({ task });

    const [review] = runLocalGoalFidelityReviewMock.mock.calls[0];
    expect(review.objective).toContain('Another instance with the latest code is seeing this');
    expect(review.objective).toContain('Task-provided screenshots are part of this objective');
    expect(review.objectiveScreenshots).toEqual(screenshots);
    expect(review.diff).toBe(diff);
    expect(completion()).toMatchObject({ success: true });
  });

  describe('investigation of a goal-fidelity finding', () => {
    // No overturn lookup remains: an investigation's diff is judged like any other run.
    it('judges an investigation task like any other run, even when its source run carries an overturn stamp', async () => {
      getAgents.mockResolvedValue([{ id: 'agent-original', taskId: 'original-example',
        result: { goalFidelity: { verdict: 'fix-first', checkedAt: '2026-01-01T00:00:00Z', overturned: { gap: 'other', at: '2026-01-01T00:05:00Z' } } } }]);
      runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: 'rethink', missing: ['catalog refresh'] }));
      await finalize({ task: {
        id: 'investigate-example', taskType: 'internal',
        description: 'Investigate goal-fidelity findings for agent-original: Refresh the example catalog',
        metadata: { isInvestigation: 'true', affectedTasks: ['original-example'] },
      } });
      expect(runLocalGoalFidelityReviewMock).toHaveBeenCalledTimes(1);
      expect(completion()).toMatchObject({ success: true, goalFidelity: { verdict: 'rethink' } });
    });
  });

  describe('forge-side PR remediation whose only diff is a test CI repair', () => {
    const task = {
      id: 'pr-watcher-remediation', taskType: 'internal',
      description: 'Wait for CI and merge the listed trusted pull requests: #10727, #10725, #10722.',
      metadata: { analysisType: 'pr-watcher' },
    };
    const diffOf = file => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-budget(1000)\n+budget(5000)\n`;
    beforeEach(() => {
      runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({
        verdict: 'rethink', missing: ['Evidence the PRs were remediated'], unrequested: [], evidence: 'Only a timing budget changed.',
      }));
    });

    it('declines a diff-only judgement when the run window holds only a test-file CI repair', async () => {
      runWindowDiffMock.mockResolvedValue({ diff: diffOf('server/lib/toon.test.js'), base: 'abc', truncated: false, reason: null });
      await finalize({ task, outputBuffer: 'Merged 10 PRs.' });
      expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
      expect(completion()).toMatchObject({ success: true });
      expect(completion().goalFidelity).toBeUndefined();
    });

    it('still judges a pr-watcher run that changed production code', async () => {
      runWindowDiffMock.mockResolvedValue({ diff: diffOf('server/lib/toon.js'), base: 'abc', truncated: false, reason: null });
      await finalize({ task, outputBuffer: 'Merged 10 PRs.' });
      expect(runLocalGoalFidelityReviewMock).toHaveBeenCalled();
      expect(completion()).toMatchObject({ success: true });
    });

    it('still judges a test-only diff from a non-pr-watcher task', async () => {
      runWindowDiffMock.mockResolvedValue({ diff: diffOf('server/lib/toon.test.js'), base: 'abc', truncated: false, reason: null });
      await finalize({ task: { ...task, metadata: {} }, outputBuffer: 'done' });
      expect(runLocalGoalFidelityReviewMock).toHaveBeenCalled();
    });
  });

  it.each([
    { swarmCount: 3, analysisType: 'claim-issue' },
    { swarmCount: '3', analysisType: 'claim-issue-gitlab' },
    { analysisType: 'branch-reconcile' },
  ])('skips coordinator review before reading a diff or calling a model: %j', async metadata => {
    runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: 'rethink' }));
    await finalize({ task: { id: 'task-1', taskType: 'internal', description: 'Complete the batch', metadata } });
    expect(completion()).toMatchObject({ success: true });
    expect(completion().goalFidelity).toBeUndefined();
    expect(runWindowDiffMock).not.toHaveBeenCalled();
    expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
    expect(updateTaskMock).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'internal');
  });

  it.each([
    { analysisType: 'do-release' },
    { prRemediationFollowUp: true },
    { noCodeOutput: true },
    { creativeDirector: { projectId: 'example-project' } },
    { analysisType: 'reference-watch', worktreeChangesExpected: false },
    { discardWorktree: true },
  ])('leaves a declared no-commit task unjudged without reading the checkout diff: %j', async metadata => {
    declaresNoCommitCriterion.mockReturnValue(true);
    runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: 'rethink' }));

    await finalize({ task: { id: 'task-1', taskType: 'internal', description: 'Complete the external action', metadata } });

    expect(declaresNoCommitCriterion).toHaveBeenCalledWith(expect.objectContaining({ metadata }));
    expect(runWindowDiffMock).not.toHaveBeenCalled();
    expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
    expect(completion()).toMatchObject({ success: true });
    expect(completion().goalFidelity).toBeUndefined();
  });

  it.each([0, 1, undefined])('still judges single-issue claims with swarmCount %s', async swarmCount => {
    await finalize({ task: { id: 'task-1', description: 'Fix the uploader', metadata: { analysisType: 'claim-issue', swarmCount } } });
    expect(runLocalGoalFidelityReviewMock).toHaveBeenCalledOnce();
    expect(runLocalGoalFidelityReviewMock.mock.calls[0][0].objective).toContain('Retry transient synthesis failures');
    expect(runLocalGoalFidelityReviewMock.mock.calls[0][0].objective).not.toContain('Fix the uploader');
    expect(execGh).toHaveBeenCalledWith(['issue', 'view', '42', '--json', 'number,title,body'], 30000, { cwd: '/example/worktree', env: { GH_TOKEN: 'synthetic-token' } });
    expect(completion().goalFidelity).toMatchObject({ verdict: 'ship' });
  });

  it('resolves GitLab requirements for a manually marked claim and records the verdict for unrelated work', async () => {
    resolveForgeForRepo.mockResolvedValue({ cli: 'glab' });
    execGlab.mockResolvedValue(JSON.stringify({ iid: 42, title: 'Retry opening', description: 'Retry synthesis failures.' }));
    runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: 'rethink', missing: ['Retry synthesis failures'] }));
    await finalize({ task: { id: 'task-1', description: 'Claim and ship', metadata: { claimFlow: true } } });
    expect(runLocalGoalFidelityReviewMock.mock.calls[0][0].objective).toContain('Retry synthesis failures.');
    expect(completion().success).toBe(true);
  });

  it.each(['no branch', 'missing body', 'wrong issue', 'oversized body', 'forge unavailable', 'credentials unavailable'])(
    'leaves a claim unjudged when requirements are unavailable: %s', async reason => {
      if (reason === 'no branch') execGit.mockResolvedValue({ stdout: 'main', exitCode: 0 });
      if (reason === 'missing body') execGh.mockResolvedValue('{}');
      if (reason === 'wrong issue') execGh.mockResolvedValue(JSON.stringify({ number: 43, title: 'Other', body: 'Other requirements' }));
      if (reason === 'oversized body') execGh.mockResolvedValue(JSON.stringify({ number: 42, title: 'Large', body: 'x'.repeat(8000) }));
      if (reason === 'forge unavailable') execGh.mockRejectedValue(new Error('Unavailable'));
      if (reason === 'credentials unavailable') resolveForgeForRepo.mockRejectedValue(new Error('Unavailable'));
      await finalize({ task: { id: 'task-1', description: 'Claim an issue and ship a PR', metadata: { analysisType: 'claim-issue' } } });
      expect(completion()).toMatchObject({ success: true });
      expect(completion().goalFidelity).toBeUndefined();
      expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
      expect(runWindowDiffMock).not.toHaveBeenCalled();
      expect(reportReviewerFailure).not.toHaveBeenCalled();
      expect(reportReviewerSuccess).not.toHaveBeenCalled();
      if (reason === 'credentials unavailable') expect(execGh).not.toHaveBeenCalled();
      // A claim flow is not a code objective: the designed skip belongs on stdout, not stderr.
      expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('Goal-fidelity review skipped'), expect.any(Object));
      expect(emitLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('returned no verdict'), expect.anything());
    }
  );

  it('records a passing verdict without disturbing the run', async () => {
    await finalize();
    const result = completion();
    expect(result.success).toBe(true);
    expect(result.goalFidelity).toMatchObject({ verdict: 'ship', model: 'example-model' });
    expect(updateTaskMock).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'internal');
  });

  it('records fix-first as advisory: named gaps, but the run still ships', async () => {
    runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: 'fix-first', missing: ['the retry backoff'] }));
    await finalize();
    const result = completion();
    expect(result.success).toBe(true);
    expect(result.goalFidelity.missing).toEqual(['the retry backoff']);
  });

  it('records a rethink verdict as a note and leaves the run a success (#21612)', async () => {
    runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({
      verdict: 'rethink',
      missing: ['the retry'],
      unrequested: ['an unrelated logging refactor'],
    }));
    const finalized = await finalize({ runId: 'fidelity-note-run', prExpected: true });
    expect(finalized).toMatchObject({ success: true, cleanupEvidence: { ok: true } });

    const result = completion();
    expect(result.success).toBe(true);
    expect(result.completionReason).not.toBe('goal-fidelity-rethink');
    expect(result.errorAnalysis).toBeFalsy();
    expect(result.goalFidelity).toMatchObject({ verdict: 'rethink', missing: ['the retry'] });
    expect(updateTaskMock).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'completed' }), 'internal');
    expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('rethink'), expect.any(Object));
  });

  it('preserves a drift diagnosis over a missing PR and skips fidelity', async () => {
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
    expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
    expect(completeAgentRun.mock.calls[0][5]).toBe(false);
  });

  it('preserves a missing PR diagnosis without running fidelity', async () => {
    findPullRequestForBranch.mockResolvedValueOnce({ status: 'none' });
    await finalize({ prExpected: true });
    expect(completion()).toMatchObject({ success: false, completionReason: 'pr-missing' });
    expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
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
    expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled gate', () => getGoalFidelityConfigMock.mockResolvedValue(null), undefined],
    ['unreadable diff', () => runWindowDiffMock.mockResolvedValue({ diff: null, reason: 'could not read the run window diff' }), undefined],
    ['empty diff', () => runWindowDiffMock.mockResolvedValue({ diff: '', reason: null }), undefined],
    ['reviewer failure', () => runLocalGoalFidelityReviewMock.mockResolvedValue({ ok: false, error: 'ollama is not reachable' }), 'reviewer-error'],
    ['reviewer rejection', () => runLocalGoalFidelityReviewMock.mockRejectedValue(new Error('socket hang up')), 'reviewer-error'],
    ['oversized input', () => runLocalGoalFidelityReviewMock.mockResolvedValue({
      ok: false, reason: 'input-too-large', inputChars: 68_001, error: 'input exceeds capacity',
    }), 'input-too-large'],
  ])('fails open for a %s', async (_label, arrange, reason) => {
    arrange();
    await finalize();
    const result = completion();
    expect(result.success).toBe(true);
    expect(result.goalFidelity).toEqual(reason
      ? { notJudged: true, reason, checkedAt: expect.any(String) }
      : undefined);
    expect(reportReviewerFailure).toHaveBeenCalledTimes(reason === 'reviewer-error' ? 1 : 0);
  });

  it('treats a reply cut at the output cap as handled: no warning, no reviewer-health failure', async () => {
    runLocalGoalFidelityReviewMock.mockResolvedValue({
      ok: false, reason: 'reviewer-output-limit', inputChars: 10_000, error: 'ollama review reached its output token limit.',
    });
    await finalize();
    expect(completion().goalFidelity).toEqual({ notJudged: true, reason: 'reviewer-output-limit', checkedAt: expect.any(String) });
    expect(emitLog).not.toHaveBeenCalledWith('warn', expect.anything(), expect.anything());
    expect(reportReviewerFailure).not.toHaveBeenCalled();
  });

  it('queues overlapping reviews for one backend and records a timeout before the next verdict', async () => {
    const firstStarted = Promise.withResolvers();
    const firstResponse = Promise.withResolvers();
    runLocalGoalFidelityReviewMock.mockImplementationOnce(() => {
      firstStarted.resolve();
      return firstResponse.promise;
    }).mockResolvedValueOnce(verdict({ inputChars: 500, outputTokens: 112, diffTruncated: true }));

    const first = finalize();
    await firstStarted.promise;
    const second = finalize({ agentId: 'agent-second' });
    try {
      await vi.waitFor(() => expect(runWindowDiffMock).toHaveBeenCalledTimes(2));
      expect(runLocalGoalFidelityReviewMock).toHaveBeenCalledTimes(1);
    } finally {
      firstResponse.resolve({ ok: false, reason: 'reviewer-timeout', inputChars: 60_000, error: 'operation was aborted' });
      await Promise.all([first, second]);
    }

    expect(runLocalGoalFidelityReviewMock).toHaveBeenCalledTimes(2);
    expect(reportReviewerFailure).toHaveBeenCalledWith('ollama', {
      reason: 'provider_error', error: 'Goal-fidelity reviewer timed out',
    });
    expect(reportReviewerSuccess).toHaveBeenCalledWith('ollama');
    expect(reportReviewerFailure.mock.invocationCallOrder[0]).toBeLessThan(reportReviewerSuccess.mock.invocationCallOrder[0]);
    expect(completeAgentMock.mock.calls.map(([, result]) => result.goalFidelity)).toEqual(expect.arrayContaining([
      { notJudged: true, reason: 'reviewer-timeout', checkedAt: expect.any(String) },
      expect.objectContaining({ verdict: 'ship', diffTruncated: true }),
    ]));
    expect(emitLog).toHaveBeenCalledWith('warn',
      expect.stringMatching(/returned no verdict .*\(\d+ms, 60000 input chars\): operation was aborted/), expect.any(Object));
    expect(emitLog).toHaveBeenCalledWith('info',
      expect.stringMatching(/\(\d+ms, 500 input chars, 112 output tokens\)$/), expect.objectContaining({ verdict: 'ship' }));
  });

  it('warns when the reviewer itself fails to answer, unlike a deliberate decline', async () => {
    runLocalGoalFidelityReviewMock.mockResolvedValue({ ok: false, error: 'ollama is not reachable' });

    await finalize();

    expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('returned no verdict'), expect.any(Object));
    expect(emitLog).not.toHaveBeenCalledWith('info', expect.stringContaining('Goal-fidelity review skipped'), expect.anything());
  });

  // A verdict is advisory: it never files an issue or queues a task. The agent card's
  // "Investigate findings" button is the only way to act on one.
  describe('findings never trigger automatic follow-up', () => {
    beforeEach(() => {
      runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: 'rethink', missing: ['the retry'] }));
    });

    it.each(['rethink', 'fix-first'])('records a %s verdict on the run and files nothing, even with the removed settings stored', async v => {
      runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: v, missing: ['the retry'] }));
      getGoalFidelityConfigMock.mockResolvedValue({ backend: 'ollama', model: 'm', effort: null,
        fileIssue: true, queueTask: true, followUpOn: 'any-finding' });
      await finalize();
      expect(completion()).toMatchObject({ success: true, goalFidelity: { verdict: v } });
      expect(completion().goalFidelity).not.toHaveProperty('followUp');
      expect(execGh).not.toHaveBeenCalledWith(expect.arrayContaining(['issue', 'create']), expect.anything(), expect.anything());
    });

    it('records the commits actually reviewed for the claimed issue objective', async () => {
      const head = 'a'.repeat(40);
      const base = 'b'.repeat(40);
      execGit.mockImplementation(async args => ({ stdout: args[0] === 'rev-parse' && args[1] === 'HEAD' ? head : 'claim/issue-42', exitCode: 0 }));
      runWindowDiffMock.mockResolvedValue({ diff: 'diff --git a/a.js b/a.js', base, truncated: false, reason: null });
      resolveRepoForgeTarget.mockResolvedValue({ forge: 'github', webHost: 'github.com', fullName: 'example/project' });
      await finalize({ task: { id: 'task-1', description: 'PRIVATE LOCAL OUTER TASK', metadata: { claimFlow: true } } });
      expect(runWindowDiffMock).toHaveBeenCalledWith('/example/worktree', expect.any(Number), { maxChars: 60_000, head });
      expect(execGh).toHaveBeenCalledWith(['issue', 'view', '42', '--json', 'number,title,body', '--repo', 'github.com/example/project'],
        30000, { cwd: '/example/worktree', env: { GH_TOKEN: 'synthetic-token' } });
      const { objective } = runLocalGoalFidelityReviewMock.mock.calls[0][0];
      expect(objective).toContain('Retry transient synthesis failures');
      expect(objective).not.toContain('PRIVATE LOCAL OUTER TASK');
      expect(completion().goalFidelity).not.toHaveProperty('context');
    });
  });

  // #7653 — see `mergeOutcomeObjective` (lib/goalFidelity.js) for the run this
  // gate wrongly held.
  describe('a merge-shaped objective is settled by the forge, not by a diff', () => {
    const mergeFollowUp = (metadata = {}) => ({
      id: 'task-1',
      taskType: 'internal',
      description: '[Review Loop] Resolve and merge PR #7653 for PortOS',
      metadata: {
        reviewLoopFollowUp: true,
        reviewLoopPRNumber: 7653,
        reviewLoopPRBranch: 'claim/issue-7625',
        ...metadata,
      },
    });

    it('records a forge-established ship without reading a diff or calling a model', async () => {
      declaresNoCommitCriterion.mockReturnValue(true);
      runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: 'rethink', unrequested: ['Resolve and merge PR #7653'] }));
      await finalize({ task: mergeFollowUp() });

      expect(getPullRequestState).toHaveBeenCalledWith('7653', { cwd: '/example/worktree', env: { GH_TOKEN: 'synthetic-token' } });
      expect(runWindowDiffMock).not.toHaveBeenCalled();
      expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
      expect(completion()).toMatchObject({ success: true });
      expect(completion().goalFidelity).toMatchObject({ verdict: 'ship', source: 'forge-outcome' });
      expect(completion().goalFidelity.model).toBeUndefined();
    });

    it.each([
      ['an unmerged PR', { status: 'known', state: 'OPEN', detail: null }],
      ['an unreadable forge', { status: 'unavailable', state: null, detail: 'gh failed' }],
    ])('leaves the run untouched and the model uncalled for %s', async (_label, view) => {
      getPullRequestState.mockResolvedValue(view);
      runLocalGoalFidelityReviewMock.mockResolvedValue(verdict({ verdict: 'rethink' }));
      await finalize({ task: mergeFollowUp() });

      expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
      expect(completion()).toMatchObject({ success: true });
      expect(completion().goalFidelity).toBeUndefined();
    });

    // A leave-open follow-up's objective is the review fixes, which ARE ordinary
    // diff — it must keep the model review a merge objective skips.
    it('does not divert a leave-open follow-up, whose deliverable is a diff', async () => {
      declaresNoCommitCriterion.mockReturnValue(true);
      await finalize({ task: mergeFollowUp({ reviewLoopLeaveOpen: 'true' }) });

      expect(getPullRequestState).not.toHaveBeenCalled();
      expect(runLocalGoalFidelityReviewMock).toHaveBeenCalledOnce();
      expect(completion().goalFidelity).toMatchObject({ verdict: 'ship', model: 'example-model' });
    });
  });

  it('never re-judges a run that already failed — the original diagnosis is the better one', async () => {
    await finalize({ success: false, errorAnalysis: { category: 'timeout', message: 'agent timed out' } });
    expect(runLocalGoalFidelityReviewMock).not.toHaveBeenCalled();
    expect(completion().errorAnalysis.category).toBe('timeout');
  });
});
