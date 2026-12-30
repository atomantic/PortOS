import { describe, it, expect, vi } from 'vitest';

const loadState = vi.hoisted(() => vi.fn());
const hasActiveTaskOwner = vi.hoisted(() => vi.fn());

vi.mock('../cos/cosEvents.js', () => ({ cosEvents: { emit: vi.fn(), on: vi.fn() }, emitLog: vi.fn() }));
vi.mock('../cos/cosState.js', () => ({ loadState }));
vi.mock('./agentState.js', () => ({ hasActiveTaskOwner }));
vi.mock('../cos/cosTaskStore.js', () => ({ getTaskById: vi.fn(), updateTask: vi.fn() }));
vi.mock('./agentPromptBuilder.js', () => ({ getAppWorkspace: vi.fn() }));
vi.mock('../instanceIdentity.js', () => ({ ensureInstanceId: vi.fn() }));
vi.mock('../appActivity.js', () => ({ releaseAppReviewMarker: vi.fn() }));
const abandonStitchEvaluation = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../stitchBrowser/evaluationTask.js', () => ({ abandonStitchEvaluation }));
const removeWorktreeAtPath = vi.hoisted(() => vi.fn(async () => ({ removed: true })));
vi.mock('../worktreeManager.js', () => ({ removeWorktreeAtPath }));
const completeAgent = vi.hoisted(() => vi.fn());
const completeAgentRun = vi.hoisted(() => vi.fn());
vi.mock('../cos/cosAgentLifecycle.js', () => ({ completeAgent }));
vi.mock('./agentRunTracking.js', () => ({ completeAgentRun }));

import { prepareAgentSpawn, createAgentSpawnContext } from './agentSpawnPreparation.js';
import { currentGitMutationLifetime, withGitMutationLifetime } from '../../lib/gitMutationLifetime.js';
import { cosEvents, emitLog } from '../cos/cosEvents.js';
import { getTaskById, updateTask } from '../cos/cosTaskStore.js';
import { releaseAppReviewMarker } from '../appActivity.js';
import { ensureInstanceId } from '../instanceIdentity.js';
import { MAX_TOTAL_SPAWNS } from '../../lib/cos/cosTaskMetadata.js';

describe('prepareAgentSpawn — duplicate dispatch', () => {
  it('skips a task another run already owns and reports the skip on stdout, not stderr', async () => {
    loadState.mockResolvedValue({ agents: {} });
    hasActiveTaskOwner.mockReturnValue(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await prepareAgentSpawn({ id: 'task-1', taskType: 'user' })).toBeNull();

    expect(log).toHaveBeenCalledWith(expect.stringContaining('Task task-1 already has an active owner'));
    expect(warn).not.toHaveBeenCalled();
  });

  // The spawn budget is the count alone: a task below the cap dispatches with no
  // other evidence of its earlier runs.
  it.each([
    ['with prior spawns', { totalSpawnCount: String(MAX_TOTAL_SPAWNS - 1), lastSpawnedAt: '2026-01-01T00:00:00.000Z' }],
    ['that has never been dispatched', {}],
    ['that an older version queued as an early swarm refill', { app: 'app', analysisType: 'claim-issue', cleanupRefillSource: 'agent-source' }],
  ])('admits a pending task below the spawn cap %s', async (_label, metadata) => {
    const task = { id: 'task-below-cap', taskType: 'user', status: 'pending', metadata };
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local'); getTaskById.mockResolvedValue(task);
    updateTask.mockResolvedValue(task);
    const context = createAgentSpawnContext(task); context.cleanupOnError = vi.fn(async () => {});
    context.blockAndBail = vi.fn(async () => null);
    expect(await prepareAgentSpawn(task, context)).toBe(context);
    expect(context.claimAcquired).toBe(true);
    expect(context.instanceId).toBe('local');
    expect(context.cleanupOnError).not.toHaveBeenCalled();
    expect(context.blockAndBail).not.toHaveBeenCalled();
  });

  it('blocks a task at the spawn cap before claiming it', async () => {
    const task = { id: 'task-at-cap', taskType: 'user', status: 'pending', metadata: { totalSpawnCount: String(MAX_TOTAL_SPAWNS) } };
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local'); getTaskById.mockResolvedValue(task);
    updateTask.mockClear();
    const context = createAgentSpawnContext(task); context.cleanupOnError = vi.fn(async () => {});
    context.blockAndBail = vi.fn(async () => null);
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(context.blockAndBail).toHaveBeenCalledWith({
      reason: `Max total spawns exceeded (${MAX_TOTAL_SPAWNS}/${MAX_TOTAL_SPAWNS})`, category: 'max-spawns', emit: 'none' });
    expect(context.claimAcquired).toBe(false);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it.each(['first read failed', 'second read failed', 'changed metadata', 'stale request', 'claim CAS lost', 'claim write failed'])(
    'preserves the genuine first Stitch preparation when %s, allowing a delayed first dispatch', async failure => {
      const task = { id: 'sys-stitch-delayed', taskType: 'internal', status: 'pending',
        metadata: { app: 'app', analysisType: 'stitch-evaluation', stitchEvaluationId: 'one-use' } };
      loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
      ensureInstanceId.mockResolvedValue('local'); releaseAppReviewMarker.mockResolvedValue();
      abandonStitchEvaluation.mockClear();
      getTaskById.mockReset().mockResolvedValue(task); updateTask.mockReset().mockResolvedValue(task);
      if (failure === 'first read failed') getTaskById.mockRejectedValueOnce(new Error('read unavailable'));
      else if (failure === 'second read failed') getTaskById.mockResolvedValueOnce(task).mockRejectedValueOnce(new Error('read unavailable'));
      else if (failure === 'changed metadata') getTaskById.mockResolvedValueOnce(task).mockResolvedValueOnce({ ...task,
        metadata: { ...task.metadata, stitchEvaluationId: 'newer' } });
      else if (failure === 'stale request') getTaskById.mockResolvedValueOnce({ ...task,
        metadata: { ...task.metadata, stitchEvaluationId: 'newer' } });
      else if (failure === 'claim CAS lost') updateTask.mockResolvedValueOnce({ statusChanged: true });
      else updateTask.mockRejectedValueOnce(new Error('write unavailable'));
      expect(await prepareAgentSpawn(task)).toBeNull();
      expect(abandonStitchEvaluation).not.toHaveBeenCalled();

      // A normal later attempt obtains the same unconsumed preparation.
      getTaskById.mockReset().mockResolvedValue(task); updateTask.mockReset().mockResolvedValue(task);
      const next = await prepareAgentSpawn(task);
      expect(next?.claimAcquired).toBe(true);
      expect(next.task.metadata.stitchEvaluationId).toBe('one-use');
      expect(abandonStitchEvaluation).not.toHaveBeenCalled();
    },
  );

  it('can abandon a verified ephemeral job preparation without a stored task row', async () => {
    const task = { id: 'job-1-stamp', taskType: 'internal', status: 'pending',
      metadata: { app: 'app', analysisType: 'stitch-evaluation', stitchEvaluationId: 'ephemeral',
        autonomousJob: true, jobId: 'job-1' } };
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local'); getTaskById.mockReset().mockResolvedValue(null);
    updateTask.mockReset().mockResolvedValue({ error: 'Task not found' }); abandonStitchEvaluation.mockClear();
    releaseAppReviewMarker.mockResolvedValue();
    const context = await prepareAgentSpawn(task);
    expect(context?.claimAcquired).toBe(false);
    await context.blockAndBail({ reason: 'Expired input', category: 'stitch-evaluation-preparation-unavailable' });
    expect(abandonStitchEvaluation).toHaveBeenCalledExactlyOnceWith(task);
  });

  it('reports a claim write failure while leaving the task queued', async () => {
    const task = { id: 'sys-release', taskType: 'internal', status: 'pending', metadata: {} };
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local'); getTaskById.mockResolvedValue(task);
    
    updateTask.mockRejectedValueOnce(new Error('store unavailable')); emitLog.mockClear();
    const context = createAgentSpawnContext(task); context.cleanupOnError = vi.fn(async () => {});
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(emitLog).toHaveBeenCalledWith('warn', 'Holding task sys-release: claim write failed: store unavailable', { taskId: 'sys-release' });
    expect(context.cleanupOnError).toHaveBeenCalledWith('task or claim changed during dispatch');
    expect(context.claimAcquired).toBe(false);
  });

  it('reports a failed second task read before trying the claim', async () => {
    const task = { id: 'sys-release', taskType: 'internal', status: 'pending', metadata: {} };
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local'); getTaskById.mockResolvedValueOnce(task).mockRejectedValueOnce(new Error('read failed'));
    
    updateTask.mockClear(); emitLog.mockClear();
    const context = createAgentSpawnContext(task); context.cleanupOnError = vi.fn(async () => {});
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(emitLog).toHaveBeenCalledWith('warn', 'Holding task sys-release: task state could not be read', { taskId: 'sys-release' });
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('holds when the first task read fails', async () => {
    const task = { id: 'sys-release', taskType: 'internal', status: 'pending', metadata: {} };
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local'); getTaskById.mockRejectedValueOnce(new Error('read failed'));
    const context = createAgentSpawnContext(task); context.cleanupOnError = vi.fn(async () => {});
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(updateTask).not.toHaveBeenCalled();
    expect(context.cleanupOnError).toHaveBeenCalledWith('task state unavailable');
  });

  it.each([
    ['status', { status: 'in_progress', metadata: {} }],
    ['metadata', { status: 'pending', metadata: { changed: true } }],
  ])('holds when task %s changes between reads', async (_field, changed) => {
    const task = { id: 'sys-release', taskType: 'internal', status: 'pending', metadata: {} };
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local');
    getTaskById.mockReset().mockResolvedValueOnce(task).mockResolvedValueOnce({ ...task, ...changed });
    updateTask.mockClear();
    const context = createAgentSpawnContext(task); context.cleanupOnError = vi.fn(async () => {});
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(updateTask).not.toHaveBeenCalled();
    expect(context.cleanupOnError).toHaveBeenCalledWith('task changed after spawn budget verification');
  });

  it.each([
    ['an error result', { error: 'claim refused' }],
    ['a changed status result', { statusChanged: true }],
  ])('holds when the claim store returns %s', async (_label, result) => {
    const task = { id: 'sys-release', taskType: 'internal', status: 'pending', metadata: {} };
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local'); getTaskById.mockResolvedValue(task);
    updateTask.mockReset().mockResolvedValue(result);
    const context = createAgentSpawnContext(task); context.cleanupOnError = vi.fn(async () => {});
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(context.claimAcquired).toBe(false);
    expect(context.cleanupOnError).toHaveBeenCalledWith('task or claim changed during dispatch');
    expect(context.setupCatchArmed).toBe(false);
  });

  it('cleans up even when a claim write rejects without an Error', async () => {
    const task = { id: 'sys-release', taskType: 'internal', status: 'pending', metadata: {} };
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local'); getTaskById.mockResolvedValue(task);
    
    updateTask.mockRejectedValueOnce(null); emitLog.mockClear();
    const context = createAgentSpawnContext(task); context.cleanupOnError = vi.fn(async () => {});
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(emitLog).toHaveBeenCalledWith('warn', 'Holding task sys-release: claim write failed: null', { taskId: 'sys-release' });
    expect(context.cleanupOnError).toHaveBeenCalledWith('task or claim changed during dispatch');
  });
});

// Federation spawn guards. Each test drives the real guard (cosTaskClaim,
// taskRetryHold are unmocked) and asserts no claim write happens, so bypassing a
// guard turns the test red.
describe('prepareAgentSpawn — federation spawn guards', () => {
  const future = () => new Date(Date.now() + 60_000).toISOString();
  const setup = (task, reads) => {
    loadState.mockResolvedValue({ agents: {} }); hasActiveTaskOwner.mockReturnValue(false);
    ensureInstanceId.mockResolvedValue('local');
    getTaskById.mockReset();
    for (const r of reads) getTaskById.mockResolvedValueOnce(r);
    getTaskById.mockResolvedValue(reads[reads.length - 1]);
    updateTask.mockReset().mockResolvedValue({ metadata: {} });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const context = createAgentSpawnContext(task);
    context.cleanupOnError = vi.fn(async () => {});
    return context;
  };
  const base = { id: 'task-fed', taskType: 'user', status: 'pending' };

  it('skips a task pinned to another instance before any task read', async () => {
    const task = { ...base, metadata: { targetInstanceId: 'peer' } };
    const context = setup(task, [task]);
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(getTaskById).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('skips a task under another instance\'s live lease before any task read', async () => {
    const task = { ...base, metadata: { claimedBy: 'peer', leaseExpiresAt: future() } };
    const context = setup(task, [task]);
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(getTaskById).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  // The in-memory task is clean but the persisted record (both reads, so the
  // changed-task hold doesn't fire first) carries the competing state.
  it.each([
    ['pinned to another instance', { targetInstanceId: 'peer' }, 'assigned to another instance'],
    ['claimed by a peer during dispatch', { claimedBy: 'peer', leaseExpiresAt: future() }, 'claimed by another instance'],
    ['held for its retry pointer', { retryPendingCleanup: 'agent-old' }, 'retry held pending cleanup'],
  ])('yields without claiming when the fresh record is %s', async (_label, metadata, reason) => {
    const persisted = { ...base, metadata };
    const task = { ...base, metadata: {} };
    const context = setup(task, [persisted, persisted]);
    expect(await prepareAgentSpawn(task, context)).toBeNull();
    expect(context.cleanupOnError).toHaveBeenCalledWith(reason);
    expect(updateTask).not.toHaveBeenCalled();
    expect(context.claimAcquired).toBe(false);
  });

  it('claims with the fresh record as the expected state when no guard trips', async () => {
    const persisted = { ...base, metadata: { note: 'x' } };
    const task = { ...base, metadata: {} };
    const context = setup(task, [persisted, persisted]);
    expect(await prepareAgentSpawn(task, context)).toBe(context);
    expect(updateTask).toHaveBeenCalledWith('task-fed', { metadata: expect.objectContaining({ claimedBy: 'local' }) }, 'user',
      expect.objectContaining({ expectedStatus: 'pending', expectedTask: expect.objectContaining({ metadata: persisted.metadata }) }));
    expect(context.claimAcquired).toBe(true);
  });
});

describe('createAgentSpawnContext — cleanupOnError claim release', () => {
  it('releases the acquired claim via buildRelease and skips the write when none was acquired', async () => {
    releaseAppReviewMarker.mockResolvedValue();
    updateTask.mockReset().mockResolvedValue({});
    const context = createAgentSpawnContext({ id: 'task-rel', taskType: 'user', metadata: {} });
    await context.cleanupOnError('boom');
    expect(updateTask).not.toHaveBeenCalled();

    context.claimAcquired = true;
    await context.cleanupOnError('boom');
    expect(updateTask).toHaveBeenCalledWith('task-rel',
      { metadata: { claimedBy: undefined, claimedAt: undefined, leaseExpiresAt: undefined } }, 'user');
  });
});

describe('createAgentSpawnContext — failed bookkeeping writes', () => {
  it('logs a rejected block write and still cleans up and emits agent:error', async () => {
    updateTask.mockReset().mockRejectedValue(new Error('store down'));
    releaseAppReviewMarker.mockResolvedValue(); emitLog.mockClear(); cosEvents.emit.mockClear();
    const context = createAgentSpawnContext({ id: 'task-9', taskType: 'user', metadata: {} });
    Object.assign(context, { agentId: 'agent-9', claimAcquired: true });

    expect(await context.blockAndBail({ reason: 'no provider', category: 'config' })).toBeNull();

    expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('Failed to persist blocked state for task task-9: store down'), { taskId: 'task-9' });
    expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('Failed to release claim for task task-9: store down'), { taskId: 'task-9' });
    expect(cosEvents.emit).toHaveBeenCalledWith('agent:error', expect.objectContaining({ taskId: 'task-9' }));
  });

  it('retires stale Stitch input using the exact dispatch fence', async () => {
    updateTask.mockReset().mockResolvedValue({}); releaseAppReviewMarker.mockResolvedValue();
    abandonStitchEvaluation.mockClear();
    const metadata = { analysisType: 'stitch-evaluation', stitchEvaluationId: 'expired' };
    const context = createAgentSpawnContext({ id: 'sys-stitch', taskType: 'internal', status: 'pending', metadata });
    await context.blockAndBail({ reason: 'Expired input.', category: 'stitch-evaluation-preparation-unavailable',
      expectedDispatch: { status: 'pending', metadata } });
    expect(updateTask).toHaveBeenCalledWith('sys-stitch', expect.objectContaining({
      status: 'completed', metadata: expect.objectContaining({
        taskOutcome: expect.objectContaining({ status: 'incomplete', reason: expect.stringContaining('fresh app evaluation') }),
      }),
    }), 'internal', { expectedStatus: 'pending', expectedTask: { metadata } });
    expect(abandonStitchEvaluation).toHaveBeenCalledExactlyOnceWith(context.task);

    abandonStitchEvaluation.mockClear(); updateTask.mockResolvedValueOnce({ statusChanged: true });
    const newer = createAgentSpawnContext({ id: 'sys-stitch', taskType: 'internal', status: 'pending', metadata });
    await newer.blockAndBail({ reason: 'Expired input.', category: 'stitch-evaluation-preparation-unavailable',
      expectedDispatch: { status: 'pending', metadata } });
    expect(abandonStitchEvaluation).not.toHaveBeenCalled();
  });

  it('records why an unpersisted hold leaves the task pending (#16177)', async () => {
    updateTask.mockReset().mockResolvedValue({}); releaseAppReviewMarker.mockResolvedValue(); emitLog.mockClear();
    const context = createAgentSpawnContext({ id: 'task-10', taskType: 'internal', status: 'pending', metadata: {} });
    Object.assign(context, { agentId: 'agent-10' });

    expect(await context.blockAndBail({ reason: 'release-promotion-active: a pull request targeting the release branch is still open', persist: false })).toBeNull();

    expect(emitLog).toHaveBeenCalledWith('info',
      '⏸️ Task task-10 stays pending: release-promotion-active: a pull request targeting the release branch is still open', { taskId: 'task-10' });
    expect(updateTask).not.toHaveBeenCalled();
  });

  const registeredContext = () => {
    updateTask.mockReset().mockResolvedValue({}); releaseAppReviewMarker.mockReset().mockResolvedValue();
    completeAgent.mockReset().mockResolvedValue({}); completeAgentRun.mockReset().mockResolvedValue(); emitLog.mockClear();
    const context = createAgentSpawnContext({ id: 'task-11', taskType: 'user', metadata: {} });
    Object.assign(context, { agentId: 'agent-11', registeredRunId: 'run-11' });
    return context;
  };

  it('retires a registered run once, even when both closing writes fail (#25331)', async () => {
    const context = registeredContext();
    completeAgentRun.mockRejectedValue(new Error('run store down'));
    completeAgent.mockRejectedValue(new Error('agent store down'));

    await context.blockAndBail({ reason: 'bind refused', category: 'worktree-failed' });
    await context.blockAndBail({ reason: 'bind refused', category: 'worktree-failed' });

    expect(completeAgentRun).toHaveBeenCalledTimes(1);
    expect(completeAgent).toHaveBeenCalledTimes(1);
    expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('run store down'), expect.anything());
    expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('agent store down'), expect.anything());
  });

  it.each([
    ['rejects', () => updateTask.mockRejectedValueOnce(new Error('store down'))],
    ['rejects without a message', () => updateTask.mockRejectedValueOnce(new Error(''))],
    ['returns an error', () => updateTask.mockResolvedValueOnce({ error: 'store refused' })],
  ])('leaves a registered run for the orphan sweep when the blocked write %s (#25331)', async (_label, arrange) => {
    const context = registeredContext();
    arrange();
    await context.blockAndBail({ reason: 'bind refused', category: 'worktree-failed' });
    expect(completeAgentRun).not.toHaveBeenCalled();
    expect(completeAgent).not.toHaveBeenCalled();
  });

  it('leaves a registered run for the orphan sweep on an unpersisted hold (#25331)', async () => {
    const context = registeredContext();
    await context.blockAndBail({ reason: 'setup error', persist: false });
    expect(completeAgentRun).not.toHaveBeenCalled();
    expect(completeAgent).not.toHaveBeenCalled();
  });

  it('retires a registered run outside the spawn Git mutation lifetime while keeping cleanupOnError inside it', async () => {
    const context = registeredContext();
    const observed = {};
    completeAgentRun.mockImplementationOnce(async () => {
      observed.completeAgentRun = currentGitMutationLifetime();
    });
    completeAgent.mockImplementationOnce(async () => {
      observed.completeAgent = currentGitMutationLifetime();
    });
    context.cleanupOnError = vi.fn(async () => {
      observed.cleanupOnError = currentGitMutationLifetime();
    });

    let outerStore;
    await withGitMutationLifetime(async () => {
      outerStore = currentGitMutationLifetime();
      await context.blockAndBail({ reason: 'bind refused', category: 'worktree-failed' });
    });

    expect(completeAgentRun).toHaveBeenCalledTimes(1);
    expect(completeAgent).toHaveBeenCalledTimes(1);
    expect(context.cleanupOnError).toHaveBeenCalledTimes(1);
    expect(observed).toStrictEqual({
      completeAgentRun: undefined,
      completeAgent: undefined,
      cleanupOnError: outerStore,
    });
  });
});

describe('cleanupOnError — a server-provisioned claim checkout (#15517)', () => {
  it('removes the unused claim directory and its fresh branch by path, once', async () => {
    const context = createAgentSpawnContext({ id: 'task-claim', taskType: 'user', metadata: {} });
    context.agentId = 'agent-claim';
    context.spawnClaimCheckout = { repoPath: '/repos/example', worktreePath: '/worktrees/claim-example-issue-42', branchName: 'claim/issue-42', baseBranch: 'main' };
    await context.cleanupOnError('spawn failed');
    await context.cleanupOnError('spawn failed again');
    expect(removeWorktreeAtPath).toHaveBeenCalledTimes(1);
    expect(removeWorktreeAtPath).toHaveBeenCalledWith('/repos/example', '/worktrees/claim-example-issue-42',
      { branchName: 'claim/issue-42', deleteBranch: true, force: true });
  });

  it.each([
    ['leaves an earlier run\'s checkout in place', true, 0],
    ['removes only the checkout it added for an earlier run\'s branch', false, 1],
  ])('%s', async (_label, reused, removals) => {
    const context = createAgentSpawnContext({ id: 'task-claim', taskType: 'user', metadata: {} });
    context.spawnClaimCheckout = { repoPath: '/repos/example', worktreePath: '/worktrees/claim-example-issue-42', branchName: 'claim/issue-42', takeover: { from: 'claim/issue-42', reused } };
    await context.cleanupOnError('spawn failed');
    expect(removeWorktreeAtPath).toHaveBeenCalledTimes(removals);
    if (removals) expect(removeWorktreeAtPath.mock.lastCall[2]).toMatchObject({ deleteBranch: false });
  });
});
