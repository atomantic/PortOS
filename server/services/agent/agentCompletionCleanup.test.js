/**
 * Tests for agentCompletionCleanup.handlePipelineProgression — the
 * pipeline-stage advancement extracted out of handleAgentCompletion.
 *
 * Pins the four branches: not-running (no-op), stage failure (mark failed),
 * last stage (mark completed), and advance (enqueue the next stage task).
 * These were previously exercised only indirectly via the agentLifecycle
 * completion path; the extraction gives them a direct home.
 */
// test-memo: git-fixture — git only ever runs in repositories this suite creates under the temp directory (docs/internal/TEST_MEMO.md#git-fixtures).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../cos/cos.js', () => ({}));
vi.mock('../cos/cosEvents.js', async original => ({ ...await original(), emitLog: vi.fn() }));
vi.mock('../cos/cosTaskStore.js', () => ({
  updateTask: vi.fn().mockResolvedValue({}),
  addTask: vi.fn().mockResolvedValue({}),
  reviveBlockedTask: vi.fn().mockResolvedValue({}),
}));
vi.mock('../cos/cosImprovementTasks.js', () => ({
  checkStagePrecondition: vi.fn().mockReturnValue({ passed: true }),
}));
vi.mock('../cos/cosAgentLifecycle.js', () => ({
  updateAgent: vi.fn(),
  getAgentRecord: (...args) => getAgent(...args),
  getAgent: vi.fn().mockResolvedValue(null),
}));
vi.mock('../jira.js', () => ({ getInstances: vi.fn(), addComment: vi.fn() }));
vi.mock('../git/status.js', () => ({ getRepoBranches: vi.fn() }));
vi.mock('../git/sync.js', () => ({ push: vi.fn(), checkout: vi.fn() }));
vi.mock('../git/prs.js', () => ({ generatePRDescription: vi.fn(), suggestPRTitle: vi.fn(), createPR: vi.fn() }));
vi.mock('../codeReview.js', () => ({ resolveReviewLoopOptions: vi.fn().mockResolvedValue({}) }));
vi.mock('./agentWorktreeCleanup.js', () => ({
  cleanupAgentWorktree: vi.fn().mockResolvedValue([]),
  spawnMergeRecoveryTask: vi.fn().mockResolvedValue({ id: 'recovery-1' }),
  releaseRetryHold: vi.fn().mockResolvedValue({}),
}));
vi.mock('../notifications.js', () => ({
  addNotification: vi.fn().mockResolvedValue({}),
  NOTIFICATION_TYPES: { PLAN_QUESTION: 'plan_question', AGENT_WARNING: 'agent_warning' },
  PRIORITY_LEVELS: { MEDIUM: 'medium', HIGH: 'high' },
}));
vi.mock('../creativeDirector/completionHook.js', () => ({ handleCreativeDirectorCompletion: vi.fn().mockResolvedValue({}) }));
vi.mock('../taskPromptService.js', () => ({ getStagePrompt: vi.fn().mockResolvedValue('do stage work in {appName}') }));

import { handlePipelineProgression, runAgentCompletionCleanup, runSpawnerCompletionCleanup, removeCompletionSentinel } from './agentCompletionCleanup.js';
import { updateTask, addTask, reviveBlockedTask } from '../cos/cosTaskStore.js';
import { getAgent } from '../cos/cosAgentLifecycle.js';
import { checkStagePrecondition } from '../cos/cosImprovementTasks.js';
import { emitLog } from '../cos/cosEvents.js';
import { cleanupAgentWorktree, releaseRetryHold, spawnMergeRecoveryTask } from './agentWorktreeCleanup.js';
import { resolveReviewLoopOptions } from '../codeReview.js';
import { promptOpensOwnPr } from '../promptSections/completion.js';
import { createPrReviewerDefaultStages } from '../taskScheduleRegistry.js';

import * as gitStatus from '../git/status.js';
import * as gitSync from '../git/sync.js';
import * as gitPrs from '../git/prs.js';
const git = { ...gitStatus, ...gitSync, ...gitPrs };
import * as jira from '../jira.js';
import { addNotification } from '../notifications.js';
import { updateAgent } from '../cos/cosAgentLifecycle.js';
import { handleCreativeDirectorCompletion } from '../creativeDirector/completionHook.js';

const runningPipeline = (overrides = {}) => ({
  id: 'p1',
  status: 'running',
  currentStage: 0,
  stages: [{ name: 'stage-0' }, { name: 'stage-1' }],
  stageResults: [],
  ...overrides,
});

beforeEach(() => { vi.clearAllMocks(); });

describe('handlePipelineProgression', () => {
  it('preserves a run-level draft restriction across a read-only stage and a later merge-configured stage', async () => {
    const task = { id: 'draft-pipeline', taskType: 'internal', metadata: {
      prCompletion: 'draft', openPR: true, useWorktree: true,
      pipeline: runningPipeline({
        taskDefaults: { prCompletion: 'draft', openPR: true, useWorktree: true },
        stages: [{ name: 'Audit' }, { name: 'Inspect', readOnly: true }, { name: 'Fix', prCompletion: 'merge-on-green' }],
      }),
    } };
    await handlePipelineProgression(task, 'audit-agent', true);
    const readOnlyStage = addTask.mock.calls.at(-1)[0];
    expect(readOnlyStage.metadata).toMatchObject({ prCompletion: 'draft', readOnly: true, openPR: false, useWorktree: false });
    await handlePipelineProgression(readOnlyStage, 'inspect-agent', true);
    expect(addTask.mock.calls.at(-1)[0].metadata).toMatchObject({ prCompletion: 'draft', readOnly: false, openPR: true, useWorktree: true });
  });

  it('still permits stage-specific delivery when the pipeline has no run-level draft restriction', async () => {
    const task = { id: 'ordinary-pipeline', taskType: 'internal', metadata: {
      prCompletion: 'draft',
      pipeline: runningPipeline({
        taskDefaults: { prCompletion: 'review-then-merge' },
        stages: [{ name: 'Draft stage', prCompletion: 'draft' }, { name: 'Land', prCompletion: 'merge-on-green' }],
      }),
    } };
    await handlePipelineProgression(task, 'draft-stage-agent', true);
    expect(addTask.mock.calls.at(-1)[0].metadata.prCompletion).toBe('merge-on-green');
  });

  it('is a no-op when the pipeline is not running', async () => {
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline({ status: 'completed' }) } };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('marks the pipeline failed on a failed stage and does not advance', async () => {
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline() } };
    await handlePipelineProgression(task, 'agent-1', false);
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(updateTask.mock.calls[0][1].metadata.pipeline.status).toBe('failed');
    expect(addTask).not.toHaveBeenCalled();
  });

  it('marks the pipeline completed after the last stage', async () => {
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline({ currentStage: 1 }) } };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(updateTask.mock.calls[0][1].metadata.pipeline.status).toBe('completed');
    expect(addTask).not.toHaveBeenCalled();
  });

  it('deletes precondition files after the last stage, but never outside the repository', async () => {
    const root = await mkdtemp(join(tmpdir(), 'completion-precondition-'));
    const repoPath = join(root, 'repo');
    await mkdir(repoPath);
    await writeFile(join(repoPath, 'REVIEW.md'), 'previous review');
    await writeFile(join(root, 'outside.txt'), 'keep');
    const stages = [
      { name: 'stage-0', precondition: { fileNotExists: 'REVIEW.md' } },
      { name: 'stage-1', precondition: { fileNotExists: '../outside.txt' } },
    ];
    const task = { id: 't', taskType: 'user', metadata: { repoPath, pipeline: runningPipeline({ currentStage: 1, stages }) } };

    await handlePipelineProgression(task, 'agent-1', true);

    await expect(readFile(join(repoPath, 'REVIEW.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(root, 'outside.txt'), 'utf8')).toBe('keep');
    await rm(root, { recursive: true, force: true });
  });

  it('enqueues the next stage task when advancing', async () => {
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline() } };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(addTask).toHaveBeenCalledTimes(1);
    const [nextTask, group] = addTask.mock.calls[0];
    expect(group).toBe('internal');
    expect(nextTask.metadata.pipeline.currentStage).toBe(1);
    expect(nextTask.metadata.pipeline.status).toBe('running');
    expect(nextTask.metadata.pipeline.previousStageAgentId).toBe('agent-1');
  });

  it('gives the next stage a fresh dispatch budget instead of the prior stage\'s accounting and lease', async () => {
    const task = { id: 't', taskType: 'internal', metadata: {
      app: 'app-1', totalSpawnCount: 1, lastSpawnedAt: '2026-01-01T00:00:00.000Z', lastAgentId: 'agent-1',
      claimedBy: 'instance-1', claimedAt: '2026-01-01T00:00:00.000Z', leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      failureCount: 0, orphanRetryCount: 0, pipeline: runningPipeline(),
    } };
    await handlePipelineProgression(task, 'agent-1', true);
    const { metadata } = addTask.mock.calls[0][0];
    for (const key of ['totalSpawnCount', 'lastSpawnedAt', 'lastAgentId', 'claimedBy', 'claimedAt', 'leaseExpiresAt', 'failureCount', 'orphanRetryCount']) {
      expect(metadata).not.toHaveProperty(key);
    }
    expect(metadata.app).toBe('app-1');
  });

  // Both are the pipeline working as designed, so they log at info: stderr is for faults.
  it('reports a failed stage precondition at info after marking the pipeline failed', async () => {
    checkStagePrecondition.mockReturnValueOnce({ passed: false, reason: 'REVIEW.md already exists' });
    const stages = [{ name: 'stage-0' }, { name: 'stage-1', precondition: { fileNotExists: 'REVIEW.md' } }];
    const task = { id: 't', taskType: 'user', metadata: { repoPath: '/example/repo', pipeline: runningPipeline({ stages }) } };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(updateTask.mock.calls[0][1].metadata.pipeline.status).toBe('failed');
    expect(addTask).not.toHaveBeenCalled();
    expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('precondition failed: REVIEW.md already exists'), expect.any(Object));
    expect(emitLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('precondition failed'), expect.anything());
  });

  it('reports a duplicate stage advance at info and does not enqueue it again', async () => {
    addTask.mockResolvedValueOnce({ id: 'queued-stage', duplicate: true, status: 'pending' });
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline() } };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(reviveBlockedTask).not.toHaveBeenCalled();
    expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('already queued as queued-stage (pending) — skipping duplicate advance'), expect.any(Object));
    expect(emitLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('skipping duplicate advance'), expect.anything());
  });

  it('propagates the next stage provider/model/effort pins into the enqueued task', async () => {
    const stages = [{ name: 'stage-0' }, { name: 'stage-1', providerId: 'codex', model: 'gpt-5', effort: 'xhigh' }];
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline({ stages }) } };
    await handlePipelineProgression(task, 'agent-1', true);
    const [nextTask] = addTask.mock.calls[0];
    expect(nextTask.metadata.provider).toBe('codex');
    expect(nextTask.metadata.providerId).toBe('codex');
    expect(nextTask.metadata.model).toBe('gpt-5');
    expect(nextTask.metadata.effort).toBe('xhigh');
  });

  it('does not carry the previous stage prompt into the next stage task', async () => {
    // addTask promotes a multi-line description to metadata.prompt only when
    // none is set, so an inherited prompt made stage 1+ run on stage 0's text.
    const task = { id: 't', taskType: 'user', metadata: { prompt: 'stage-0 instructions\nmore', context: 'note', pipeline: runningPipeline() } };
    await handlePipelineProgression(task, 'agent-1', true);
    const [nextTask] = addTask.mock.calls[0];
    expect(nextTask.metadata).not.toHaveProperty('prompt');
    expect(nextTask.metadata.context).toBe('note');
    expect(nextTask.description).toBe('do stage work in {appName}');
  });

  it('leaves effort unset when the next stage has no effort pin', async () => {
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline() } };
    await handlePipelineProgression(task, 'agent-1', true);
    const [nextTask] = addTask.mock.calls[0];
    expect(nextTask.metadata.effort).toBeUndefined();
  });

  it('inherits a task-level effort into a stage that has no effort pin of its own', async () => {
    // Effort is SET-only on hand-off: a task-level effort (from the interval
    // config) must reach stage 1+ via the metadata carry-forward, not be wiped.
    const task = { id: 't', taskType: 'user', metadata: { effort: 'high', pipeline: runningPipeline() } };
    await handlePipelineProgression(task, 'agent-1', true);
    const [nextTask] = addTask.mock.calls[0];
    expect(nextTask.metadata.effort).toBe('high');
  });

  it('revives a blocked duplicate stage task instead of silently dropping the advance (#2614)', async () => {
    // Stage prompts interpolate only app fields, so two runs of the same
    // pipeline collide on the dedup scan — which now also matches blocked
    // tasks. A stale blocked stage task from an earlier run must be revived
    // with the fresh pipeline state, not swallow the advance.
    addTask.mockResolvedValue({ id: 'sys-stale-stage', status: 'blocked', duplicate: true });
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline() } };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(reviveBlockedTask).toHaveBeenCalledTimes(1);
    const [taskId, updates, group] = reviveBlockedTask.mock.calls[0];
    expect(taskId).toBe('sys-stale-stage');
    expect(updates.metadata.pipeline.currentStage).toBe(1);
    expect(updates.metadata.pipeline.previousStageAgentId).toBe('agent-1');
    expect(group).toBe('internal');
  });

  it('skips the advance without reviving when the duplicate stage task is still active (#2614)', async () => {
    addTask.mockResolvedValue({ id: 'sys-live-stage', status: 'pending', duplicate: true });
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline() } };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(reviveBlockedTask).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });
});

// #3114 — `agentOwnsPR` decides whether PortOS skips its own push+PR because the
// agent was told to run `/do:pr` itself. It MUST derive from the same
// `canTypeSlashCommands` predicate the prompt's completion-mode gate used: when the
// two disagree, PortOS fires `gh pr create` on a branch that already has a PR
// ("a pull request already exists" preserves the worktree as a false-positive
// failure), or conversely never opens the PR the agent was told not to open.
// The execution profile selects the provider POSTURE and the stripped child
// environment. Inheriting the previous stage's value (or silently clearing it)
// would run a stage holding untrusted public content under the wrong contract.
describe('handlePipelineProgression — execution profile hand-off', () => {
  const publicReviewPipeline = (stages) => runningPipeline({ currentStage: 0, stages });

  it('sets the next stage\'s own profile rather than inheriting the previous one', async () => {
    const task = {
      id: 't',
      taskType: 'user',
      metadata: {
        executionProfile: 'public-review-gate',
        pipeline: publicReviewPipeline([
          { name: 'Eligibility Gate', executionProfile: 'public-review-gate' },
          { name: 'Code Review & Actions', executionProfile: 'public-review-actions' },
        ]),
      },
    };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(addTask.mock.calls[0][0].metadata.executionProfile).toBe('public-review-actions');
  });

  it('fails the pipeline closed rather than advancing a restricted run into an unprofiled stage', async () => {
    const task = {
      id: 't',
      taskType: 'user',
      metadata: {
        executionProfile: 'public-review-gate',
        pipeline: publicReviewPipeline([
          { name: 'Eligibility Gate', executionProfile: 'public-review-gate' },
          { name: 'Unprofiled' },
        ]),
      },
    };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(addTask).not.toHaveBeenCalled();
    expect(updateTask.mock.calls[0][1].metadata.pipeline.status).toBe('failed');
  });

  it('leaves an ordinary pipeline unprofiled', async () => {
    const task = { id: 't', taskType: 'user', metadata: { pipeline: runningPipeline() } };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(addTask.mock.calls[0][0].metadata.executionProfile).toBeNull();
  });

  // The gate is pinned to a tool-free local model; the sandboxed review stage
  // must not inherit it. An unpinned public-review stage resolves to the first
  // eligible provider for ITS posture, so the previous stage's pins are dropped.
  it('does not carry the previous stage\'s provider/model/effort into an unpinned public-review stage', async () => {
    const task = {
      id: 't',
      taskType: 'user',
      metadata: {
        executionProfile: 'public-review-gate',
        provider: 'claude-ollama',
        providerId: 'claude-ollama',
        model: 'gemma3:27b',
        effort: 'medium',
        pipeline: publicReviewPipeline([
          { name: 'Eligibility Gate', executionProfile: 'public-review-gate', providerId: 'claude-ollama', model: 'gemma3:27b', effort: 'medium' },
          { name: 'Code Review & Actions', executionProfile: 'public-review-actions' },
        ]),
      },
    };
    await handlePipelineProgression(task, 'agent-1', true);
    const next = addTask.mock.calls[0][0].metadata;
    expect(next.executionProfile).toBe('public-review-actions');
    expect(next).not.toHaveProperty('provider');
    expect(next).not.toHaveProperty('providerId');
    expect(next).not.toHaveProperty('model');
    expect(next).not.toHaveProperty('effort');
  });

  it.each([
    [{ provider: 'grok-cli', model: 'grok-4', effort: 'high' }, 'grok-4'],
    [{ provider: 'grok-cli' }, undefined],
  ])('uses the request pin on the public code-review stage (%j)', async (requestPin, expectedModel) => {
    const stages = createPrReviewerDefaultStages();
    Object.assign(stages[2], { providerId: 'claude-code', model: 'claude-model', effort: 'low', executionOptions: { serviceTier: 'fast' } });
    const task = {
      id: 't',
      metadata: {
        analysisType: 'pr-reviewer',
        executionProfile: stages[1].executionProfile,
        provider: requestPin.provider,
        providerId: requestPin.provider,
        model: requestPin.model,
        effort: requestPin.effort,
        pipeline: runningPipeline({ stages, currentStage: 1, requestPin }),
      },
    };

    await handlePipelineProgression(task, 'agent-1', true);

    const next = addTask.mock.calls[0][0].metadata;
    expect(next).toMatchObject({
      executionProfile: stages[2].executionProfile,
      provider: requestPin.provider,
      providerId: requestPin.provider,
      effort: requestPin.effort ?? stages[2].effort,
      pipeline: { currentStage: 2, requestPin },
    });
    expect(next.model).toBe(expectedModel);
    expect(next).not.toHaveProperty('executionOptions');
  });

  it('applies a public-review stage\'s own pins', async () => {
    const task = {
      id: 't',
      taskType: 'user',
      metadata: {
        executionProfile: 'public-review-gate',
        provider: 'claude-ollama',
        model: 'gemma3:27b',
        pipeline: publicReviewPipeline([
          { name: 'Eligibility Gate', executionProfile: 'public-review-gate' },
          { name: 'Code Review & Actions', executionProfile: 'public-review-actions', providerId: 'codex-tui', model: 'gpt-5.6', effort: 'high' },
        ]),
      },
    };
    await handlePipelineProgression(task, 'agent-1', true);
    expect(addTask.mock.calls[0][0].metadata).toMatchObject({ provider: 'codex-tui', providerId: 'codex-tui', model: 'gpt-5.6', effort: 'high' });
  });
});

describe('runAgentCompletionCleanup — agentOpensOwnPr mirrors the prompt gate', () => {
  const prTask = { id: 't', taskType: 'user', metadata: { openPR: true } };
  const worktreeInfo = { branchName: 'agent/t', worktreePath: '/tmp/wt', baseBranch: 'main' };

  // The stamp is DERIVED through the real predicate the spawn path writes with,
  // never hand-written: a literal here is how the suite came to pin
  // `ownsPrWorkflow: true` for a Claude host, a value the spawn path has never
  // produced for one (#6869). `providerType` mirrors the descriptor the
  // registration record carries.
  const stampFor = ({ providerType = 'tui', providerId, providerCommand, leanMode = false, task = prTask, worktree = worktreeInfo }) =>
    promptOpensOwnPr(task, {
      providerType, providerId, providerCommand, leanMode,
      worktreeInfo: worktree,
    });

  // `prClaimVerified` is the caller's answer to "did finalize's PR-claim check
  // actually produce a forge verdict for this run?" — threaded in, never
  // re-derived here (see the note at its use site).
  const cleanupCallFor = async (agent, { prClaimVerified = false, branchProvenEmpty = false, task = prTask } = {}) => {
    await runAgentCompletionCleanup({
      agentId: 'a1', task, agent, effectiveSuccess: true, outputBuffer: '', prClaimVerified, branchProvenEmpty,
    });
    // cleanupAgentWorktree(agentId, success, options) — options is the 3rd arg.
    return cleanupAgentWorktree.mock.calls.at(-1)[2];
  };

  // The #6869 regression: the old stamp answered "did the prompt render the
  // INLINE `git`/`gh` PR section", which is false for exactly the hosts that
  // run `/do:pr`. Cleanup then re-pushed the branch and called `git.createPR`
  // for a PR the agent had already opened and often already merged.
  it.each([
    ['tui', 'claude-code', 'claude'],
    ['cli', 'claude-code', 'claude'],
    // The case an id allowlist missed: a path-configured claude under a custom
    // id IS handed `/do:pr`, so PortOS must not open a second PR.
    ['cli', 'my-custom-agent', '/opt/homebrew/bin/claude'],
  ])('a managed Claude %s owns its inline PR — cleanup must not re-create it', async (providerType, providerId, providerCommand) => {
    const prOpenedBy = stampFor({ providerType, providerId, providerCommand });
    expect(prOpenedBy).toBe('agent-inline');

    // Finalize verified the claim: nothing left for cleanup to ask or create.
    expect(await cleanupCallFor(
      { providerId, providerCommand, leanMode: false, prOpenedBy }, { prClaimVerified: true },
    )).toMatchObject({ prCreation: 'never', skipMerge: true });

    // Finalize did NOT verify (its check threw, or the run was user-terminated):
    // cleanup asks the forge once and only creates on a definite "none".
    expect(await cleanupCallFor(
      { providerId, providerCommand, leanMode: false, prOpenedBy }, { prClaimVerified: false },
    )).toMatchObject({ prCreation: 'if-missing', skipMerge: true });
  });

  // #3733: a codex/grok/agy harness can't type `/do:pr` but is told to run
  // `gh pr create` itself, so it is backstopped rather than double-fired.
  it('a codex harness that owns its inline PR workflow is backstopped, not double-fired', async () => {
    const prOpenedBy = stampFor({ providerType: 'tui', providerId: 'codex', providerCommand: 'codex' });
    expect(prOpenedBy).toBe('agent-inline');
    // Finalize skipped `verifyPrClaim` for it (`prExpected` keys on the
    // slash-command predicate), so cleanup asks the forge once itself.
    const opts = await cleanupCallFor({ providerId: 'codex', providerCommand: 'codex', leanMode: false, prOpenedBy });
    expect(opts.prCreation).toBe('if-missing');
    expect(opts.skipMerge).toBe(true);
  });

  it('never auto-merges a review follow-up, even one that does not open its own PR', async () => {
    const task = { id: 't', taskType: 'user', metadata: { reviewLoopFollowUp: true, openPR: false } };
    expect(await cleanupCallFor({ providerId: 'codex', providerCommand: 'codex' }, { task }))
      .toMatchObject({ skipMerge: true });
  });

  it('a lean --bare claude session does NOT own its PR (it fumbles multi-step flows)', async () => {
    const prOpenedBy = stampFor({ providerType: 'tui', providerId: 'claude-ollama', providerCommand: 'claude', leanMode: true });
    expect(prOpenedBy).toBe('portos');
    const opts = await cleanupCallFor({
      providerId: 'claude-ollama', providerCommand: 'claude', leanMode: true, prOpenedBy,
    });
    expect(opts.prCreation).toBe('always');
    expect(opts.skipMerge).toBe(false);
  });

  // The task shapes whose prompt hands the PR back to PortOS keep today's
  // answer even on a slashdo-capable host — the stamp is task-shape-aware, not
  // provider-only (see agentRegistrationRecord.js).
  it.each([
    ['read-only', { openPR: true, readOnly: true }, worktreeInfo],
    ['discard-worktree', { openPR: true, discardWorktree: true }, worktreeInfo],
    ['no-code-output', { openPR: true, noCodeOutput: true }, worktreeInfo],
    ['JIRA hand-off (no worktree)', { openPR: true, jiraTicketId: 'ABC-1' }, null],
  ])('a %s claude run stays PortOS-owned', async (_label, metadata, worktree) => {
    const task = { id: 't', taskType: 'user', metadata };
    const prOpenedBy = stampFor({ providerId: 'claude-code', providerCommand: 'claude', task, worktree });
    expect(prOpenedBy).toBe('portos');
    const opts = await cleanupCallFor(
      { providerId: 'claude-code', providerCommand: 'claude', leanMode: false, prOpenedBy },
      { task },
    );
    expect(opts.prCreation).toBe('always');
    expect(opts.skipMerge).toBe(false);
  });

  it('does not create an empty PR after finalize proves a no-change audit', async () => {
    const prOpenedBy = stampFor({ providerId: 'claude-ollama', providerCommand: 'claude', leanMode: true });
    const opts = await cleanupCallFor(
      { providerId: 'claude-ollama', providerCommand: 'claude', leanMode: true, prOpenedBy },
      { branchProvenEmpty: true },
    );
    expect(opts.prCreation).toBe('never');
  });

  it('a task that asked for no PR never creates one', async () => {
    await runAgentCompletionCleanup({
      agentId: 'a1', task: { id: 't', taskType: 'user', metadata: {} },
      agent: { providerId: 'codex', providerCommand: 'codex', prOpenedBy: 'agent-inline' },
      effectiveSuccess: true, outputBuffer: '',
    });
    expect(cleanupAgentWorktree.mock.calls.at(-1)[2].prCreation).toBe('never');
  });

  it('does not publish a retained tracker-only checkout with legacy PR metadata', async () => {
    const task = { id: 'tracker-task', taskType: 'internal', metadata: {
      analysisType: 'reference-watch', workTracker: 'github', worktreeChangesExpected: 'false', openPR: 'true', useWorktree: 'true',
    } };
    expect(await cleanupCallFor({ providerId: 'codex-tui', prOpenedBy: 'portos' }, { task }))
      .toMatchObject({ prCreation: 'never', skipMerge: true });
    expect(resolveReviewLoopOptions).not.toHaveBeenCalled();

    const codingTask = { ...task, metadata: { ...task.metadata, analysisType: 'security', workTracker: undefined } };
    expect(await cleanupCallFor({ providerId: 'codex-tui', prOpenedBy: 'portos' }, { task: codingTask }))
      .toMatchObject({ prCreation: 'always', skipMerge: false });
  });
});

// Other installs upgrade on their own schedule, so records written before the
// `prOpenedBy` stamp keep arriving here forever. They carry either the #3733
// boolean `ownsPrWorkflow` (which answered "did the prompt render the INLINE PR
// section") or nothing at all (pre-#3733).
describe('runAgentCompletionCleanup — legacy records with no prOpenedBy stamp', () => {
  const prTask = { id: 't', taskType: 'user', metadata: { openPR: true } };
  const cleanupCallFor = async (agent, { prClaimVerified = false } = {}) => {
    await runAgentCompletionCleanup({
      agentId: 'a1', task: prTask, agent, effectiveSuccess: true, outputBuffer: '', prClaimVerified,
    });
    return cleanupAgentWorktree.mock.calls.at(-1)[2];
  };

  it('a slashdo-free harness stamped `ownsPrWorkflow: true` still owns its PR', async () => {
    const opts = await cleanupCallFor({ providerId: 'codex', providerCommand: 'codex', leanMode: false, ownsPrWorkflow: true });
    expect(opts.prCreation).toBe('if-missing');
    expect(opts.skipMerge).toBe(true);
  });

  it('a lean session stamped `ownsPrWorkflow: false` still hands the PR back', async () => {
    const opts = await cleanupCallFor({ providerId: 'claude-ollama', providerCommand: 'claude', leanMode: true, ownsPrWorkflow: false });
    expect(opts.prCreation).toBe('always');
    expect(opts.skipMerge).toBe(false);
  });

  // The shape #6869 is ABOUT, and the one legacy answer deliberately left
  // alone: `false` on a slashdo-capable host is ambiguous between the defect
  // and a correct task-shape exclusion (read-only, no-code-output, …), and
  // the record alone cannot tell them apart. New records carry `prOpenedBy`
  // and get the corrected answer; a legacy one keeps exactly today's.
  it('a slashdo-capable record stamped `ownsPrWorkflow: false` still hands the PR back', async () => {
    expect(await cleanupCallFor(
      { providerId: 'claude-code', providerCommand: 'claude', leanMode: false, ownsPrWorkflow: false },
      { prClaimVerified: true },
    )).toMatchObject({ prCreation: 'always', skipMerge: false });
  });

  it.each([
    ['claude-code', 'claude', true],
    ['claude-code-bedrock', 'claude', true],
    // The case an id allowlist missed: a path-configured claude under a custom id
    // IS told to run /do:pr, so PortOS must not open a second PR.
    ['my-custom-agent', '/opt/homebrew/bin/claude', true],
    // Prompted by the OLD builder, which told these to commit and stop.
    ['codex', 'codex', false],
    ['antigravity-cli', 'agy', false],
  ])('a pre-#3733 %s record falls back to the slash-command derivation it was prompted with', async (providerId, providerCommand, owns) => {
    // No ownership key at all: written before #3733, so the run really was
    // prompted by the old builder and the old gate is the correct answer.
    const opts = await cleanupCallFor({ providerId, providerCommand, leanMode: false }, { prClaimVerified: owns });
    expect(opts.prCreation).toBe(owns ? 'never' : 'always');
    expect(opts.skipMerge).toBe(owns);
  });

  it('a pre-upgrade agent record with only providerId still resolves', async () => {
    // Records written before providerCommand/leanMode were persisted: a blank
    // command reads as `claude`, which is what the old id allowlist effectively
    // assumed for the claude-code ids anyway.
    expect((await cleanupCallFor({ providerId: 'claude-code' }, { prClaimVerified: true })).prCreation).toBe('never');
    expect((await cleanupCallFor({ providerId: 'codex-tui' })).prCreation).toBe('always');
  });
});

// Runner mode shares the resume-pointer gate with the direct-CLI and TUI spawn
// paths (#3368) — it must call the helper, not keep its own inline copy.
describe('runAgentCompletionCleanup — resume pointer', () => {
  const task = { id: 't', taskType: 'user', metadata: {} };

  it('hands the verdict and the already-loaded agent metadata to the shared helper', async () => {
    getAgent.mockResolvedValue({ metadata: { isWorktree: true, sourceWorkspace: '/repo' } });

    await runAgentCompletionCleanup({
      agentId: 'a1', task, agent: { providerId: 'codex' }, effectiveSuccess: false, outputBuffer: '',
    });

    expect(releaseRetryHold).toHaveBeenCalledWith({
      agentId: 'a1', task, success: false,
      agentMetadata: { isWorktree: true, sourceWorkspace: '/repo' },
    });
    // After cleanup, so the pointer reflects what actually survived.
    expect(cleanupAgentWorktree.mock.invocationCallOrder[0])
      .toBeLessThan(releaseRetryHold.mock.invocationCallOrder[0]);
  });

  // A missing agent record must reach the helper as an explicit null, not
  // `undefined` — `undefined` is the helper's "go read it yourself" sentinel, and
  // re-reading here would re-split the whole output.txt transcript for nothing.
  it('passes null when the agent record could not be read', async () => {
    getAgent.mockResolvedValue(null);

    await runAgentCompletionCleanup({
      agentId: 'a1', task, agent: { providerId: 'codex' }, effectiveSuccess: false, outputBuffer: '',
    });

    expect(releaseRetryHold).toHaveBeenCalledWith(expect.objectContaining({ agentMetadata: null }));
  });

  // The release is what makes a held task spawnable again (#3373), so it cannot
  // hang off the worktree-cleanup branch: a JIRA-branch task skips that block
  // entirely, and previously skipped the pointer with it.
  it('still releases the hold for a JIRA-branch task, which skips worktree cleanup', async () => {
    getAgent.mockResolvedValue({ metadata: { isWorktree: true, sourceWorkspace: '/repo' } });
    const jiraTask = { id: 't', taskType: 'user', metadata: { jiraTicketId: 'ABC-1', jiraBranch: 'feature/ABC-1' } };

    await runAgentCompletionCleanup({
      agentId: 'a1', task: jiraTask, agent: { providerId: 'codex' }, effectiveSuccess: false, outputBuffer: '',
    });

    expect(cleanupAgentWorktree).not.toHaveBeenCalled();
    expect(releaseRetryHold).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'a1', success: false }));
  });

  // ...and a throw from any earlier cleanup step must not strand the task held.
  it('releases the hold even when a cleanup step throws', async () => {
    getAgent.mockResolvedValue({ metadata: { isWorktree: true } });
    cleanupAgentWorktree.mockRejectedValueOnce(new Error('git exploded'));

    await expect(runAgentCompletionCleanup({
      agentId: 'a1', task, agent: { providerId: 'codex' }, effectiveSuccess: false, outputBuffer: '',
    })).rejects.toThrow('git exploded');

    expect(releaseRetryHold).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'a1' }));
  });
});

describe.each(['runner', 'spawner'])('%s completion after the spawn operation', path => {
  it('releases the retry hold outside the closed Git lifetime while retaining caller context', async () => {
    const gitWork = await vi.importActual('../../lib/execGit.js');
    const caller = new AsyncLocalStorage();
    let completionCallback;
    let released = false;
    getAgent.mockResolvedValue(null);
    releaseRetryHold.mockImplementationOnce(async () => {
      expect(caller.getStore()).toEqual({ operator: 'agent' });
      expect((await gitWork.execGit(['--version'], tmpdir())).stdout).toMatch(/^git version /);
      released = true;
      return {};
    });
    await caller.run({ operator: 'agent' }, async () => {
      await gitWork.withGitMutationLifetime(async () => { completionCallback = AsyncLocalStorage.snapshot(); });
      await completionCallback(async () => {
        const task = { id: 't', metadata: {} };
        if (path === 'runner') await runAgentCompletionCleanup({ agentId: 'a1', task, agent: {}, effectiveSuccess: false });
        else await runSpawnerCompletionCleanup({ agentId: 'a1', task, success: false, prOwnership: {} });
        expect(released).toBe(true);
        await expect(gitWork.execGit(['--version'], tmpdir())).rejects.toMatchObject({ code: 'GIT_MUTATION_LIFETIME_CLOSED' });
      });
    });
  });
});

// The dispatch the TUI `finish()` and direct-CLI `close` handlers hand off to
// from their `finally`. It replaced two hand-mirrored inline copies that had
// drifted in both directions, so what these pin is the sequence itself, the PR
// disposition it derives from the spawner's ownership verdict, and the two
// behaviors each copy was missing. The spawner suites pin only the hand-off.
describe('runSpawnerCompletionCleanup — the in-process spawners\' dispatch', () => {
  // An unreadable record reaches the hold release as an explicit null — the same
  // shape the runner path passes — rather than the helper's re-read sentinel.
  beforeEach(() => { getAgent.mockResolvedValue(null); });

  const spawnerArgs = (overrides = {}) => ({
    agentId: 'a1',
    task: { id: 't', taskType: 'user', description: 'do it', metadata: { openPR: true } },
    success: true,
    // A task that asked for a PR from a run whose prompt hands it back to PortOS.
    prOwnership: { taskOpenPR: true, prOpenedBy: 'portos', agentOpensOwnPr: false, prClaimExpected: false },
    prClaimVerified: false,
    branchProvenEmpty: false,
    outputBuffer: 'out',
    ...overrides,
  });

  it('runs checkout cleanup outside the finished spawn Git lifetime while leaving its guard closed', async () => {
    const gitWork = await vi.importActual('../../lib/execGit.js');
    let completionCallback;
    await gitWork.withGitMutationLifetime(async () => { completionCallback = AsyncLocalStorage.snapshot(); });
    let observed;
    cleanupAgentWorktree.mockImplementationOnce(async () => {
      observed = (await gitWork.execGit(['--version'], tmpdir())).stdout;
      return [];
    });

    await completionCallback(async () => {
      await runSpawnerCompletionCleanup(spawnerArgs());
      expect(observed).toMatch(/^git version /);
      await expect(gitWork.execGit(['--version'], tmpdir())).rejects.toMatchObject({ code: 'GIT_MUTATION_LIFETIME_CLOSED' });
    });
  });

  it('leaves recovery-owned preservation and publication to the agent even with stale delivery flags', async () => {
    const task = { id: 't', taskType: 'user', description: 'recover checkout', metadata: {
      analysisType: 'app-checkout-recovery', openPR: true,
      jiraTicketId: 'EX-1', jiraBranch: 'preserved-work', jiraCreatePR: true,
    } };
    await runSpawnerCompletionCleanup(spawnerArgs({ task }));
    expect(cleanupAgentWorktree).not.toHaveBeenCalled();
    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
  });

  // Real Git preservation/checkout fixture; forge publication is a controlled
  // adapter so this regression never touches a live repo or external account.
  it('preserves an existing unique commit on a published PR branch and leaves the live checkout current', async () => {
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'portos-checkout-recovery-'));
    const remote = join(root, 'origin.git');
    const checkout = join(root, 'checkout');
    const writer = join(root, 'remote-writer');
    const runGit = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
    }).trim();
    try {
      runGit(root, 'init', '--bare', '--initial-branch=main', remote);
      runGit(root, 'clone', remote, checkout);
      writeFileSync(join(checkout, 'base.txt'), 'base');
      runGit(checkout, 'add', 'base.txt');
      runGit(checkout, 'commit', '-m', 'fixture base');
      runGit(checkout, 'push', 'origin', 'main');
      runGit(root, 'clone', remote, writer);
      writeFileSync(join(checkout, 'unique.txt'), 'unique pending work');
      runGit(checkout, 'add', 'unique.txt');
      runGit(checkout, 'commit', '-m', 'fixture unique work');
      const unique = runGit(checkout, 'rev-parse', 'HEAD');
      writeFileSync(join(writer, 'remote.txt'), 'remote advancement');
      runGit(writer, 'add', 'remote.txt');
      runGit(writer, 'commit', '-m', 'fixture remote advance');
      runGit(writer, 'push', 'origin', 'main');
      const latest = runGit(writer, 'rev-parse', 'HEAD');
      runGit(checkout, 'update-ref', 'refs/backup/recovery-original', unique);
      expect(runGit(checkout, 'rev-parse', 'refs/backup/recovery-original')).toBe(unique);
      runGit(checkout, 'switch', '-c', 'recovery/preserved-work');
      runGit(checkout, 'push', 'origin', 'recovery/preserved-work');
      const forge = { createPR: vi.fn(async head => {
        // The fake forge admits only a branch already present on origin.
        expect(runGit(remote, 'rev-parse', `refs/heads/${head}`)).toBe(unique);
        return { state: 'OPEN', head, url: 'https://example.invalid/pull/1' };
      }) };
      const pr = await forge.createPR('recovery/preserved-work');
      expect(pr.state).toBe('OPEN');
      runGit(checkout, 'fetch', 'origin', 'main');
      // Move only the accounted-for default branch; the original commit is
      // verified on both the backup ref and the published preservation ref.
      runGit(checkout, 'branch', '-f', 'main', 'origin/main');
      runGit(checkout, 'switch', 'main');
      const task = { id: 't', taskType: 'user', metadata: {
        analysisType: 'app-checkout-recovery', useWorktree: false, openPR: false,
      } };
      await runSpawnerCompletionCleanup(spawnerArgs({ task,
        prOwnership: { taskOpenPR: false, agentOpensOwnPr: false },
      }));
      expect(cleanupAgentWorktree).not.toHaveBeenCalled();
      expect(git.push).not.toHaveBeenCalled();
      expect(git.createPR).not.toHaveBeenCalled();
      expect(runGit(checkout, 'branch', '--show-current')).toBe('main');
      expect(runGit(checkout, 'status', '--porcelain')).toBe('');
      expect(runGit(checkout, 'stash', 'list')).toBe('');
      expect(runGit(checkout, 'rev-parse', 'HEAD')).toBe(latest);
      expect(runGit(remote, 'rev-parse', 'refs/heads/recovery/preserved-work')).toBe(unique);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('advances a running pipeline, cleans the worktree with the PR disposition, then releases the hold', async () => {
    const order = [];
    updateTask.mockImplementationOnce(async () => { order.push('pipeline'); });
    cleanupAgentWorktree.mockImplementationOnce(async () => { order.push('worktree'); });
    releaseRetryHold.mockImplementationOnce(async () => { order.push('hold'); });
    const task = { id: 't', taskType: 'user', description: 'stage', metadata: { openPR: true, pipeline: runningPipeline({ currentStage: 1 }) } };

    await runSpawnerCompletionCleanup(spawnerArgs({ task }));

    expect(order).toEqual(['pipeline', 'worktree', 'hold']);
    expect(updateTask.mock.calls[0][1].metadata.pipeline.status).toBe('completed');
    // PortOS opens the PR itself (`always`) and may auto-merge the branch.
    expect(cleanupAgentWorktree).toHaveBeenCalledWith('a1', true, expect.objectContaining({
      prCreation: 'always', skipMerge: false, agentOutput: 'out', originalTask: task,
    }));
    expect(releaseRetryHold).toHaveBeenCalledWith({ agentId: 'a1', task, success: true, agentMetadata: null });
  });

  it('threads the resolved reviewer options and the task\'s PR completion through to the worktree cleanup', async () => {
    resolveReviewLoopOptions.mockResolvedValueOnce({ reviewers: ['codex', 'antigravity'], reviewStopMode: 'on-clean', reviewerApplies: false });
    const task = { id: 't', taskType: 'user', description: 'do it', metadata: { openPR: true, prCompletion: 'review-then-merge' } };

    await runSpawnerCompletionCleanup(spawnerArgs({ task }));

    expect(cleanupAgentWorktree).toHaveBeenCalledWith('a1', true, expect.objectContaining({
      prCreation: 'always',
      prCompletion: 'review-then-merge',
      reviewers: ['codex', 'antigravity'],
      reviewStopMode: 'on-clean',
      reviewerApplies: false,
    }));
    // No pipeline on this task: progression is a no-op, not a stray task write.
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  // A non-owning run whose no-change audit finalize verified: there is nothing
  // to ship, so no PR is opened for an empty branch and no reviewer defaults
  // are read for a follow-up that will never spawn.
  it('never opens a PR when finalize proved there was nothing to ship', async () => {
    await runSpawnerCompletionCleanup(spawnerArgs({ branchProvenEmpty: true }));

    expect(cleanupAgentWorktree).toHaveBeenCalledWith('a1', true, expect.objectContaining({ prCreation: 'never' }));
    expect(resolveReviewLoopOptions).not.toHaveBeenCalled();
  });

  // The hardening the TUI copy had and the CLI copy lacked: a reviewer-defaults
  // read that throws must not skip the worktree cleanup and hold release behind
  // it — that strands the worktree and leaves the task held until the orphan
  // sweep notices.
  it('still cleans the worktree and releases the hold when the reviewer resolve throws', async () => {
    resolveReviewLoopOptions.mockRejectedValueOnce(new Error('settings unreadable'));
    const args = spawnerArgs({ success: false });

    await runSpawnerCompletionCleanup(args);

    expect(cleanupAgentWorktree).toHaveBeenCalledWith('a1', false, expect.objectContaining({ prCreation: 'always' }));
    expect(cleanupAgentWorktree.mock.calls[0][2]).not.toHaveProperty('reviewers');
    expect(releaseRetryHold).toHaveBeenCalledWith({ agentId: 'a1', task: args.task, success: false, agentMetadata: null });
  });

  // ...and a worktree cleanup that rejects must not either (#3373): the hold is
  // released in a `finally`, not by the previous step's success.
  it('releases the hold even when the worktree cleanup rejects', async () => {
    cleanupAgentWorktree.mockRejectedValueOnce(new Error('git exploded'));
    const args = spawnerArgs({ success: false });

    await expect(runSpawnerCompletionCleanup(args)).resolves.toBeUndefined();

    expect(releaseRetryHold).toHaveBeenCalledWith({ agentId: 'a1', task: args.task, success: false, agentMetadata: null });
  });

  it('continues cleanup and releases the hold when pipeline persistence fails', async () => {
    updateTask.mockRejectedValueOnce(new Error('pipeline unavailable'));
    const task = { id: 't', metadata: { pipeline: runningPipeline({ currentStage: 1 }) } };
    await runSpawnerCompletionCleanup(spawnerArgs({ task }));
    expect(cleanupAgentWorktree).toHaveBeenCalledWith('a1', true, expect.any(Object));
    expect(releaseRetryHold).toHaveBeenCalledWith({ agentId: 'a1', task, success: true, agentMetadata: null });
  });

  // The dominant path: a harness that opened and landed its own PR. Cleanup can
  // spawn no follow-up, so the reviewer defaults are never even read.
  it('skips the reviewer resolve for a run whose own PR claim finalize verified', async () => {
    await runSpawnerCompletionCleanup(spawnerArgs({
      prOwnership: { taskOpenPR: true, prOpenedBy: 'agent-slashdo', agentOpensOwnPr: true, prClaimExpected: true },
      prClaimVerified: true,
    }));

    expect(resolveReviewLoopOptions).not.toHaveBeenCalled();
    expect(cleanupAgentWorktree).toHaveBeenCalledWith('a1', true, expect.objectContaining({ prCreation: 'never', skipMerge: true }));
  });
});

// These public workflows must deliver the same domain hand-offs regardless of
// whether the server owns the child process or receives a runner event.
describe.each(['runner', 'spawner'])('%s completion side effects', (path) => {
  let workspace;
  const complete = (metadata, success = true) => {
    const args = {
      agentId: 'a1', task: { id: 't', description: 'Fix example', metadata },
      outputBuffer: 'Implemented the example',
    };
    return path === 'runner'
      ? runAgentCompletionCleanup({ ...args, agent: { providerId: 'codex' }, effectiveSuccess: success })
      : runSpawnerCompletionCleanup({ ...args, success, prOwnership: { taskOpenPR: true, agentOpensOwnPr: false } });
  };

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'completion-test-'));
    getAgent.mockResolvedValue({ status: 'completed', metadata: { workspacePath: workspace, sourceWorkspace: '/example/repo' }, result: { success: true } });
    git.push.mockResolvedValue({});
    git.getRepoBranches.mockResolvedValue({ baseBranch: 'main', devBranch: 'develop' });
    git.generatePRDescription.mockResolvedValue('Example changes');
    git.suggestPRTitle.mockResolvedValue('Fix example');
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/example/app/pull/1' });
    git.checkout.mockResolvedValue({});
    jira.getInstances.mockResolvedValue({ instances: { example: { baseUrl: 'https://jira.example.com' } } });
    jira.addComment.mockResolvedValue({});
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
    getAgent.mockResolvedValue(null);
  });

  it('hands a successful JIRA branch to its PR and ticket, skips generic cleanup, and releases the hold', async () => {
    const securityScan = { source: 'runner', sequence: 4, status: 'failed', exitCode: 2 };
    const securityScanControl = { status: 'interrupted', cleanup: 'unconfirmed' };
    getAgent.mockResolvedValue({ status: 'completed', metadata: { workspacePath: workspace, securityScan, securityScanControl }, result: { success: true } });
    await complete({ jiraTicketId: 'EXAMPLE-1', jiraBranch: 'feature/EXAMPLE-1', jiraInstanceId: 'example' });
    expect(git.generatePRDescription).toHaveBeenCalledWith(workspace, 'develop', 'feature/EXAMPLE-1', 'Implemented the example', securityScan, securityScanControl);
    expect(git.push).toHaveBeenCalledWith(workspace, 'feature/EXAMPLE-1');
    expect(git.createPR).toHaveBeenCalledWith(workspace, {
      title: 'EXAMPLE-1: Fix example',
      body: 'Resolves [EXAMPLE-1](https://jira.example.com/browse/EXAMPLE-1)\n\nExample changes',
      base: 'develop', head: 'feature/EXAMPLE-1',
    });
    expect(jira.addComment).toHaveBeenCalledWith('example', 'EXAMPLE-1',
      'Agent completed task successfully.\n\n*Pull Request:* https://github.com/example/app/pull/1');
    expect(git.checkout).toHaveBeenCalledWith(workspace, 'develop');
    expect(cleanupAgentWorktree).not.toHaveBeenCalled();
    expect(releaseRetryHold).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'a1', success: true }));
  });

  it('dispatches Creative Director completion with the finalized verdict before worktree cleanup', async () => {
    const metadata = { creativeDirector: { projectId: 'example-project', stage: 'treatment' } };
    await complete(metadata);
    expect(handleCreativeDirectorCompletion).toHaveBeenCalledWith(expect.objectContaining({ metadata }), 'a1', true);
    expect(handleCreativeDirectorCompletion.mock.invocationCallOrder[0]).toBeLessThan(cleanupAgentWorktree.mock.invocationCallOrder[0]);
  });

  it('retains cleanup warnings without spawning a second recovery when the original task owns recovery', async () => {
    const warnings = ['Worktree preserved pending its original recovery owner'];
    getAgent.mockResolvedValue({ id: 'a1', status: 'completed', result: { success: false, deliveryRecoveryOwned: true }, metadata: {} });
    cleanupAgentWorktree.mockResolvedValueOnce(warnings);
    await complete({}, false);
    expect(spawnMergeRecoveryTask).not.toHaveBeenCalled();
    expect(updateAgent).toHaveBeenCalledWith('a1', { result: { success: false, deliveryRecoveryOwned: true, warnings } });
  });

  it('preserves the result and publishes cleanup warnings with a recovery task', async () => {
    const warnings = ['Merge failed: resolve example conflict'];
    cleanupAgentWorktree.mockResolvedValueOnce(warnings);
    await complete({ appName: 'Example App' });
    expect(updateAgent).toHaveBeenCalledWith('a1', { result: { success: true, warnings } });
    expect(addNotification).not.toHaveBeenCalled();
    expect(spawnMergeRecoveryTask).toHaveBeenCalledWith(warnings, 'a1', expect.objectContaining({ id: 't' }), 'Example App', '/example/repo');
  });

  // Only the TUI spawner used to delete it, so every direct-CLI and
  // runner-owned run left one untracked file behind — in a REAL checkout, for a
  // worktree-less run (issue-filing, reasoning, read-only audits).
  it("removes this run's completion sentinel and leaves a concurrent sibling's alone", async () => {
    await writeFile(join(workspace, '.agent-done-a1'), '## Summary\nDid the example work');
    await writeFile(join(workspace, '.agent-done-a2'), '## Summary\nStill working');
    await complete({});

    await expect(readFile(join(workspace, '.agent-done-a1'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(workspace, '.agent-done-a2'), 'utf8')).toContain('Still working');
  });

  // The one difference between the two entry points. A failing step BEFORE the
  // worktree cleanup (pipeline persistence here — a JIRA-branch task skips the
  // cleanup by design, so it cannot show the contrast) either aborts the
  // sequence (runner, handled by its completion handler) or is logged while the
  // remaining steps still run (spawners, which call this from a `finally`).
  // Both still release the retry hold.
  it('runs independent worktree cleanup despite pipeline failure, then propagates only for the runner', async () => {
    updateTask.mockRejectedValueOnce(new Error('pipeline unavailable'));
    const pipelineMeta = { pipeline: runningPipeline({ currentStage: 1 }) };

    if (path === 'runner') {
      await expect(complete(pipelineMeta)).rejects.toThrow('pipeline unavailable');
      expect(cleanupAgentWorktree).toHaveBeenCalledWith('a1', true, expect.any(Object));
    } else {
      await complete(pipelineMeta);
      expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('Pipeline progression failed for a1: pipeline unavailable'), expect.any(Object));
      expect(cleanupAgentWorktree).toHaveBeenCalledWith('a1', true, expect.any(Object));
    }
    expect(releaseRetryHold).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'a1' }));
  });

  it('retains a question when its notification fails and still runs independent checkout cleanup', async () => {
    const marker = '# Plan Question: Preserve this unanswered question';
    await writeFile(join(workspace, '.plan-questions.md'), marker);
    addNotification.mockRejectedValueOnce(new Error('notification write unavailable'));
    const completion = complete({ analysisType: 'plan-task', app: 'example-app' });
    if (path === 'runner') await expect(completion).rejects.toThrow('notification write unavailable');
    else await completion;
    expect(await readFile(join(workspace, '.plan-questions.md'), 'utf8')).toBe(marker);
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(1);
  });

  it('turns the plan-question marker into a notification and consumes it before cleanup', async () => {
    const marker = '# Plan Question: Choose the example scope\nPlease clarify the example.';
    await writeFile(join(workspace, '.plan-questions.md'), marker);
    await complete({ analysisType: 'plan-task', app: 'example-app' });
    expect(addNotification).toHaveBeenCalledWith({
      type: 'plan_question', title: 'Choose the example scope', message: marker,
      priority: 'medium', link: '/apps/example-app/documents',
      metadata: { appId: 'example-app', agentId: 'a1', taskType: 'plan-task', category: 'plan-question' },
    });
    await expect(readFile(join(workspace, '.plan-questions.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(addNotification.mock.invocationCallOrder[0]).toBeLessThan(cleanupAgentWorktree.mock.invocationCallOrder[0]);
  });
});

// `finalizeAgent` runs persistCompletionSummary and resolveFailedTaskUpdate
// BEFORE it dispatches the output hook and calls completeAgent, and both
// spawners run cleanup from a `finally` — so a throw in either lands here with
// the record still `running`. The orphan sweep's recovery hook is what salvages
// that run, and for a programmatic-I/O type the sentinel IS the deliverable it
// reads, so retiring it here would destroy an LI proposal or filing payload.
describe('completion sentinel survives a finalize that recorded no outcome', () => {
  let workspace;
  beforeEach(async () => { workspace = await mkdtemp(join(tmpdir(), 'completion-unfinalized-')); });
  afterEach(async () => { await rm(workspace, { recursive: true, force: true }); });

  const cleanupWithStatus = async (status) => {
    getAgent.mockResolvedValue({ status, metadata: { workspacePath: workspace } });
    return runSpawnerCompletionCleanup({
      agentId: 'a1', task: { id: 't', metadata: {} }, success: false, outputBuffer: '',
      prOwnership: { taskOpenPR: false, agentOpensOwnPr: false },
    });
  };

  it('keeps the sentinel while the record is still running', async () => {
    await writeFile(join(workspace, '.agent-done-a1'), '{"summary":"x","payload":{"title":"proposal"}}');
    await cleanupWithStatus('running');
    expect(await readFile(join(workspace, '.agent-done-a1'), 'utf8')).toContain('proposal');
  });

  it.each(['completed', 'failed'])('removes it once the record reached a %s outcome', async (status) => {
    await writeFile(join(workspace, '.agent-done-a1'), '{"summary":"x","payload":{"title":"proposal"}}');
    await cleanupWithStatus(status);
    await expect(readFile(join(workspace, '.agent-done-a1'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

// `doneSentinelName` falls back to the bare, unscoped `.agent-done` whenever the
// SANITIZED slug is empty — not only for a blank id. That file belongs to no run
// and the stale sweep protects it with an age floor for exactly that reason.
describe('completion sentinel removal never targets the unscoped sentinel', () => {
  it.each([['  '], ['/'], ['...']])('does nothing for an id with no usable slug (%j)', async (agentId) => {
    const workspace = await mkdtemp(join(tmpdir(), 'completion-unscoped-'));
    await writeFile(join(workspace, '.agent-done'), '## Summary\nA legacy run still going');

    await removeCompletionSentinel({ agentId, agentState: { metadata: { workspacePath: workspace } } });

    expect(await readFile(join(workspace, '.agent-done'), 'utf8')).toContain('still going');
    await rm(workspace, { recursive: true, force: true });
  });
});

describe('audit findings checkpoint cleanup', () => {
  it('deletes both .agent-done-<id> and .agent-audit-findings-<id>.json when audit is complete', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'completion-audit-done-'));
    await writeFile(join(workspace, '.agent-done-agent-audit-1'), '{"summary":"done"}');
    await writeFile(join(workspace, '.agent-audit-findings-agent-audit-1.json'), '{"version":1,"findings":[]}');

    await removeCompletionSentinel({
      agentId: 'agent-audit-1',
      task: { metadata: { auditDispositionVersion: '1' } },
      agentState: { metadata: { workspacePath: workspace, auditFindings: { status: 'complete' } } },
    });

    await expect(readFile(join(workspace, '.agent-done-agent-audit-1'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(workspace, '.agent-audit-findings-agent-audit-1.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await rm(workspace, { recursive: true, force: true });
  });

  it('retains both .agent-done-<id> and .agent-audit-findings-<id>.json while audit evidence is pending', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'completion-audit-pending-'));
    await writeFile(join(workspace, '.agent-done-agent-audit-2'), '{"summary":"incomplete"}');
    await writeFile(join(workspace, '.agent-audit-findings-agent-audit-2.json'), '{"version":1,"findings":[]}');

    await removeCompletionSentinel({
      agentId: 'agent-audit-2',
      task: { metadata: { auditDispositionVersion: '1' } },
      agentState: { metadata: { workspacePath: workspace, auditFindings: { status: 'incomplete' } } },
    });

    expect(await readFile(join(workspace, '.agent-done-agent-audit-2'), 'utf8')).toContain('incomplete');
    expect(await readFile(join(workspace, '.agent-audit-findings-agent-audit-2.json'), 'utf8')).toContain('"findings":[]');
    await rm(workspace, { recursive: true, force: true });
  });
});
