import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeAgents,
  addTask,
  bindDispatchFixture,
  cleanupOrphanedAgents,
  clearHostShutdownMarker,
  committedDuringRun,
  forceSpawnTask,
  getAgents,
  getAllTasks,
  getTaskById,
  handleOrphanedTask,
  handleProvenOrphan,
  pausedAgents,
  prepareProvenSweep,
  readHostShutdownMarker,
  resolveTaskResumePatch,
  retireDeadAgent,
  runnerAgents,
  stampLiExecutionVerdict,
  updateAgent,
  updateTask,
} from './agentManagement.testFixtures.js';

describe('handleOrphanedTask — duplicate-investigation guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    pausedAgents.clear();
  });

  it.each(['content-refusal', 'content-filtered'])('keeps persisted %s terminal after a restart', category => {
    const task = { id: 'task-refused', taskType: 'internal', status: 'in_progress', metadata: {} };
    const executionInterruption = { category, source: 'provider', at: '2026-01-01T00:00:00Z' };
    return handleOrphanedTask(task.id, 'agent-refused', vi.fn().mockResolvedValue(task), {
      interrupted: true, agentMetadata: { executionInterruption },
    }).then(() => {
      expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'blocked',
        metadata: expect.objectContaining({ blockedCategory: category, executionInterruption }),
      }), 'internal');
      expect(addTask).not.toHaveBeenCalled();
      expect(resolveTaskResumePatch).not.toHaveBeenCalled();
      expect(committedDuringRun).not.toHaveBeenCalled();
      expect(forceSpawnTask).not.toHaveBeenCalled();
    });
  });

  it('does not revive a refused task when a later sweep lacks the agent record', async () => {
    const task = { id: 'task-refused', status: 'blocked', metadata: { blockedCategory: 'content-refusal' } };
    await handleOrphanedTask(task.id, 'agent-refused', vi.fn().mockResolvedValue(task), { interrupted: true });
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  it('blocks an interrupted private assessment without retrying or investigating its transcript', async () => {
    const task = { id: 'task-private', taskType: 'internal', status: 'in_progress',
      metadata: { analysisType: 'private-security-assessment', orphanRetryCount: 4 } };
    await handleOrphanedTask(task.id, 'agent-private', vi.fn().mockResolvedValue(task), { interrupted: true });
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'blocked',
      metadata: expect.objectContaining({ blockedCategory: 'private-security-assessment-failed' }),
    }), 'internal');
    expect(addTask).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  it('skips tasks already blocked with blockedCategory=max-retries (no new investigation task)', async () => {
    const blockedTask = {
      id: 'task-foo',
      status: 'blocked',
      taskType: 'user',
      description: 'Original work',
      metadata: {
        blockedCategory: 'max-retries',
        blockedReason: 'orphan retries exceeded (3/3)',
        orphanRetryCount: 3,
        totalSpawnCount: 3
      }
    };
    const getTaskById = vi.fn().mockResolvedValue(blockedTask);

    await handleOrphanedTask('task-foo', 'agent-second', getTaskById);

    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('skips tasks already blocked with blockedCategory=orphan-cooldown', async () => {
    const cooldownTask = {
      id: 'task-foo',
      status: 'blocked',
      taskType: 'user',
      description: 'Original work',
      metadata: {
        blockedCategory: 'orphan-cooldown',
        cooldownUntil: new Date(Date.now() + 60000).toISOString(),
        orphanRetryCount: 1
      }
    };
    const getTaskById = vi.fn().mockResolvedValue(cooldownTask);

    await handleOrphanedTask('task-foo', 'agent-second', getTaskById);

    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('still skips user-terminated tasks (preserves prior behavior)', async () => {
    const terminatedTask = {
      id: 'task-foo',
      status: 'blocked',
      taskType: 'user',
      description: 'Original work',
      metadata: { blockedCategory: 'user-terminated' }
    };
    const getTaskById = vi.fn().mockResolvedValue(terminatedTask);

    await handleOrphanedTask('task-foo', 'agent-x', getTaskById);

    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('still processes a fresh in_progress task (resets to pending for retry)', async () => {
    const inProgressTask = {
      id: 'task-foo',
      status: 'in_progress',
      taskType: 'user',
      description: 'Original work',
      metadata: { orphanRetryCount: 0, totalSpawnCount: 1 }
    };
    const getTaskById = vi.fn().mockResolvedValue(inProgressTask);

    await handleProvenOrphan('task-foo', 'agent-orphaned', getTaskById);

    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(updateTask).toHaveBeenCalledWith(
      'task-foo',
      expect.objectContaining({
        status: 'pending',
        metadata: expect.objectContaining({
          orphanRetryCount: 1,
          lastOrphanedAgentId: 'agent-orphaned'
        })
      }),
      'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) })
    );
    expect(addTask).not.toHaveBeenCalled();
  });

  it('files the investigation unattended and links it back to the orphaned task for auto-retry', async () => {
    // orphanRetryCount: 2 -> retryCount 3 hits MAX_ORPHAN_RETRIES, tripping the
    // "else" branch that blocks the task and spawns an investigation task.
    const exhaustedTask = {
      id: 'task-foo',
      status: 'in_progress',
      taskType: 'user',
      description: 'Original work',
      metadata: { orphanRetryCount: 2, totalSpawnCount: 2 }
    };
    const getTaskById = vi.fn().mockResolvedValue(exhaustedTask);
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });

    await handleProvenOrphan('task-foo', 'agent-orphaned', getTaskById);

    expect(addTask).toHaveBeenCalledTimes(1);
    expect(addTask.mock.calls[0][0]).toMatchObject({
      description: expect.stringContaining('[Auto-Fix] Investigate repeated agent orphaning'),
      approvalRequired: false,
      // The link the auto-retry reads: completing this investigation revives
      // `task-foo` instead of leaving it blocked for a human.
      isInvestigation: true,
      affectedTasks: ['task-foo'],
      // And the key the loop policy reads — without it stamped here, a repeat of
      // this same cause could never be recognized as a loop.
      investigationFingerprint: 'max-retries:user:none',
    });
  });

  it('holds the orphan investigation for a human when the same cause was already investigated today', async () => {
    const exhaustedTask = {
      id: 'task-foo',
      status: 'in_progress',
      taskType: 'user',
      description: 'Original work',
      metadata: { orphanRetryCount: 2, totalSpawnCount: 2 }
    };
    getAllTasks.mockResolvedValue({
      user: { tasks: [] },
      cos: {
        tasks: [{
          id: 'sys-prior',
          status: 'completed',
          metadata: {
            isInvestigation: true,
            investigationFingerprint: 'max-retries:user:none',
            updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          }
        }]
      }
    });

    await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(exhaustedTask));

    expect(addTask.mock.calls[0][0]).toMatchObject({
      approvalRequired: true,
      approvalReason: 'investigation-loop:repeat-fingerprint',
    });
    expect(addTask.mock.calls[0][0].description).toContain('Why this is held for you');
  });

  // #8440: before this fix, only the post-restart recovery path
  // (`completeUntrackedAgentFromCosState`) stamped the LI hand-off verdict — a
  // task orphaned by the boot/health-check sweep (this function) reached a
  // terminal state with NO verdict, so the originating peer never learned
  // whether its proposal worked. These three pin every terminal settlement
  // `handleOrphanedTask` itself makes. `stampLiExecutionVerdict` is mocked to an
  // identity passthrough in this file (see the `./agentFinalization.js` mock
  // above) — its own no-op/build behavior is covered for real in
  // `agentFinalization.stampLiExecutionVerdict.test.js` — so these assert on the
  // WIRING: is it called, with the task and the right success flag, before the
  // task is persisted terminal.
  describe('stamps the LI execution verdict on every terminal settlement (#8440)', () => {
    const liTask = (overrides) => ({
      id: 'task-foo',
      status: 'in_progress',
      taskType: 'user',
      description: 'Original work',
      metadata: { liProposal: { appId: 'app-example', slug: 'example-slug' }, ...overrides },
    });

    it('stamps success:false when the retry budget is exhausted (blocked, max-retries)', async () => {
      const exhaustedTask = liTask({ orphanRetryCount: 2, totalSpawnCount: 2 });
      getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });

      await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(exhaustedTask));

      expect(stampLiExecutionVerdict).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'blocked' }),
        exhaustedTask,
        { success: false }
      );
      expect(updateTask).toHaveBeenCalledWith('task-foo', expect.objectContaining({ status: 'blocked' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    });

    it('stamps success:false when the orphan retry is in cooldown (blocked, orphan-cooldown)', async () => {
      const cooldownTask = liTask({ orphanRetryCount: 1, lastOrphanedAt: new Date().toISOString() });

      await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(cooldownTask));

      expect(stampLiExecutionVerdict).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'blocked' }),
        cooldownTask,
        { success: false }
      );
    });

    it('stamps success:true when the commit probe finds the dead run actually finished (completed)', async () => {
      const task = liTask({});
      committedDuringRun.mockResolvedValueOnce(true);

      await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(task), {
        agentStartedAt: new Date().toISOString(),
      });

      expect(stampLiExecutionVerdict).toHaveBeenCalledWith(
        { status: 'completed' },
        task,
        { success: true }
      );
      expect(updateTask).toHaveBeenCalledWith('task-foo', expect.objectContaining({ status: 'completed' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    });

    it('still calls the stamp (a no-op for it) for a task with no liProposal', async () => {
      const task = { id: 'task-foo', status: 'in_progress', taskType: 'user',
        description: 'Original work', metadata: { orphanRetryCount: 2, totalSpawnCount: 2 } };
      getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });

      await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(task));

      expect(stampLiExecutionVerdict).toHaveBeenCalledWith(expect.anything(), task, { success: false });
    });
  });
});

// Pins the exact metadata handleOrphanedTask persists for each recovery outcome and
// the precedence between its guards (#12945). The retry budget is a documented
// contract (#3202 refund rules): a drift here retries a task forever or blocks it early.
describe('handleOrphanedTask — persisted outcome shapes and guard precedence (#12945)', () => {
  const NOW = Date.parse('2026-06-01T12:00:00.000Z');
  const iso = (ms) => new Date(ms).toISOString();
  const MIN = 60 * 1000;
  const taskWith = (metadata, status = 'in_progress') =>
    ({ id: 'task-foo', status, taskType: 'user', description: 'Original work', metadata });
  const run = (task, options) => handleProvenOrphan('task-foo', 'agent-dead', vi.fn().mockResolvedValue(task), options);
  const persisted = () => {
    const call = updateTask.mock.calls[0];
    expect(call[3]).toMatchObject({ expectedStatus: 'in_progress', expectedTask: { metadata: expect.any(Object) },
      recoveryOwner: { id: 'agent-dead', startedAt: '2026-01-01T00:00:01.000Z' } });
    const { lastSpawnedAt, ...outcome } = call[1].metadata;
    expect(lastSpawnedAt).toBe('2026-01-01T00:00:00.000Z');
    return [call[0], { ...call[1], metadata: outcome }, call[2]];
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not rescue commits or requeue a task owned by repository cleanup after restart', async () => {
    await run(taskWith({ deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-dead' }));
    expect(updateTask).not.toHaveBeenCalled();
    expect(committedDuringRun).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  // Only the run that is still the task's latest dispatch may grant its retry.
  // Every other orphan keeps its breadcrumb and checkout for an explicit decision.
  it.each([
    ['whose receipt charged more spawns than the task retained', (task, agentMetadata) => {
      agentMetadata.completionTaskDispatch.expected = agentMetadata.completionTaskDispatch.expected
        .map(([key, value]) => [key, key === 'totalSpawnCount' ? 2 : value]);
    }],
    ['superseded by a later dispatch', task => { task.metadata.lastSpawnedAt = 'later-spawn'; task.metadata.totalSpawnCount = 2; }],
    ['dispatched before a budget reset', task => { delete task.metadata.totalSpawnCount; }],
    ['whose receipt names another task', (task, agentMetadata) => { agentMetadata.completionTaskDispatch.taskId = 'task-other'; }],
  ])('holds an orphan %s, retaining the restart breadcrumb and checkout', async (_label, drift) => {
    const task = taskWith({ claimedBy: 'fixture', claimedAt: 'claim', lastSpawnedAt: 'spawn', totalSpawnCount: '1' });
    const agentMetadata = bindDispatchFixture(task, { interruptedBy: 'host-shutdown' });
    drift(task, agentMetadata);
    await handleOrphanedTask(task.id, 'agent-dead', vi.fn().mockResolvedValue(task),
      { agentMetadata, agentStartedAt: iso(NOW - MIN), interrupted: true });
    expect(updateTask).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
    expect(committedDuringRun).not.toHaveBeenCalled();
  });

  it('holds an orphan with a missing dispatch receipt', async () => {
    const task = taskWith({ totalSpawnCount: 1 });
    const agentMetadata = bindDispatchFixture(task);
    delete agentMetadata.completionTaskDispatch;
    await handleOrphanedTask(task.id, 'agent-dead', vi.fn().mockResolvedValue(task),
      { agentMetadata, agentStartedAt: iso(NOW - MIN) });
    expect(updateTask).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  it('does not file an investigation when the fenced orphan update loses a race', async () => {
    updateTask.mockResolvedValueOnce({ statusChanged: true });
    await run(taskWith({ orphanRetryCount: 2, totalSpawnCount: 3 }));
    expect(updateTask).toHaveBeenCalledOnce();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('requeues a genuine orphan: charges a retry, stamps the orphan breadcrumb, clears interruptedByRestart', async () => {
    resolveTaskResumePatch.mockResolvedValueOnce({ resumeBranch: 'branch-a' });
    await run(taskWith({ keep: 'x', orphanRetryCount: 1, totalSpawnCount: 2, interruptedByRestart: true }));

    expect(persisted()).toEqual(['task-foo', {
      status: 'pending',
      metadata: {
        keep: 'x', orphanRetryCount: 2, totalSpawnCount: 2, interruptedByRestart: false,
        lastOrphanedAt: iso(NOW), lastOrphanedAgentId: 'agent-dead',
        resumeBranch: 'branch-a',
      },
    }, 'user']);
  });

  it('requeues a restart-interrupted run without charging a retry, refunding the spawn and leaving lastOrphanedAt alone', async () => {
    await run(taskWith({ orphanRetryCount: 2, totalSpawnCount: 3, lastOrphanedAt: iso(NOW - MIN) }), { interrupted: true });

    expect(persisted()).toEqual(['task-foo', {
      status: 'pending',
      metadata: {
        orphanRetryCount: 2, totalSpawnCount: 2, lastOrphanedAt: iso(NOW - MIN),
        lastInterruptedAt: iso(NOW), lastInterruptedAgentId: 'agent-dead', interruptedByRestart: true,
      },
    }, 'user']);
  });

  it('blocks a second genuine orphan inside the cooldown, with the remaining time and a cleared interruptedByRestart', async () => {
    await run(taskWith({ orphanRetryCount: 1, totalSpawnCount: 2, lastOrphanedAt: iso(NOW - 10 * MIN), interruptedByRestart: true }));

    expect(persisted()).toEqual(['task-foo', {
      status: 'blocked',
      metadata: {
        orphanRetryCount: 2, totalSpawnCount: 2, lastOrphanedAt: iso(NOW), interruptedByRestart: false,
        lastOrphanedAgentId: 'agent-dead',
        blockedReason: 'Orphan retry cooldown (20m remaining)', blockedCategory: 'orphan-cooldown',
        blockedAt: iso(NOW), cooldownUntil: iso(NOW + 20 * MIN),
      },
    }, 'user']);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('blocks as max-retries and files an investigation once the orphan retries are spent', async () => {
    await run(taskWith({ orphanRetryCount: 2, totalSpawnCount: 3, interruptedByRestart: true }));

    expect(persisted()).toEqual(['task-foo', {
      status: 'blocked',
      metadata: {
        orphanRetryCount: 3, totalSpawnCount: 3, interruptedByRestart: false,
        blockedReason: 'orphan retries exceeded (3/3)', blockedCategory: 'max-retries', blockedAt: iso(NOW),
      },
    }, 'user']);
    expect(addTask).toHaveBeenCalledTimes(1);
    expect(addTask.mock.calls[0][0].description).toContain('**Orphan Retries**: 3\n**Total Spawns**: 3');
  });

  it('blocks as max-retries on the spawn ceiling even for a restart-interrupted run, without charging a retry', async () => {
    // 6 spawns minus the refunded one is still at the MAX_TOTAL_SPAWNS ceiling of 5.
    await run(taskWith({ orphanRetryCount: 0, totalSpawnCount: 6 }), { interrupted: true });

    expect(persisted()).toEqual(['task-foo', {
      status: 'blocked',
      metadata: {
        orphanRetryCount: 0, totalSpawnCount: 6, interruptedByRestart: false,
        blockedReason: 'total spawns exceeded (5/5)', blockedCategory: 'max-retries', blockedAt: iso(NOW),
      },
    }, 'user']);
    expect(addTask).toHaveBeenCalledTimes(1);
  });

  describe('guard precedence', () => {
    const refusal = { executionInterruption: { category: 'content-refusal' } };

    it('terminal user-terminated outranks the private-security failure write', async () => {
      await run(taskWith({ analysisType: 'private-security-assessment', blockedCategory: 'user-terminated' }, 'blocked'));
      expect(updateTask).not.toHaveBeenCalled();
    });

    it('the private-security failure write outranks the already-handled skip', async () => {
      await run(taskWith({ analysisType: 'private-security-assessment', blockedCategory: 'max-retries' }, 'blocked'));
      expect(updateTask).toHaveBeenCalledTimes(1);
      expect(updateTask.mock.calls[0][1].metadata.blockedCategory).toBe('private-security-assessment-failed');
    });

    it('a completed private-security task is left alone', async () => {
      await run(taskWith({ analysisType: 'private-security-assessment' }, 'completed'));
      expect(updateTask).not.toHaveBeenCalled();
    });

    it('the already-handled skip outranks the content-refusal write', async () => {
      await run(taskWith({ blockedCategory: 'orphan-cooldown' }, 'blocked'), { agentMetadata: refusal });
      expect(updateTask).not.toHaveBeenCalled();
    });

    it('the completed skip outranks the content-refusal write', async () => {
      await run(taskWith({}, 'completed'), { agentMetadata: refusal });
      expect(updateTask).not.toHaveBeenCalled();
    });

    it('the content-refusal write outranks the retry-hold transition', async () => {
      await run(taskWith({ retryPendingCleanup: 'agent-dead' }), { agentMetadata: refusal });
      expect(updateTask).toHaveBeenCalledTimes(1);
      expect(updateTask.mock.calls[0][1].metadata.blockedCategory).toBe('content-refusal');
    });

    it('a retry-held task finishes its transition instead of being completed by a commit found in the run window', async () => {
      committedDuringRun.mockResolvedValueOnce(true);
      await run(taskWith({ retryPendingCleanup: 'agent-dead' }), { agentStartedAt: iso(NOW - MIN) });
      expect(committedDuringRun).not.toHaveBeenCalled();
      expect(updateTask.mock.calls[0][1].status).toBe('pending');
    });
  });
});

// The crash-recovery half of the retry hold (#3373). finalizeAgent left the task
// `in_progress` + held so nothing could dequeue its retry before the resume pointer
// landed; if the process dies before `releaseRetryHold` runs, the marker on disk is
// what stops the task being stranded non-spawnable forever.
describe('the orphan sweep finishes an interrupted retry transition (#3373)', () => {
  const heldTask = () => ({
    id: 'task-1',
    taskType: 'user',
    status: 'in_progress',
    metadata: { retryPendingCleanup: 'agent-dead', retryPendingSince: new Date().toISOString(), failureCount: 1 },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getAgents.mockResolvedValue([]);
    resolveTaskResumePatch.mockResolvedValue({});
    committedDuringRun.mockResolvedValue(false);
    activeAgents.clear();
    runnerAgents.clear();
  });

  // `clearAllMocks` keeps implementations, so hand the commit check back in the
  // state the suites after this one expect (no queued verdict).
  afterEach(() => {
    committedDuringRun.mockReset();
  });

  it('recovers interrupted Deep cleanup as an explicit checkpoint, preserving the branch and refusing a stale owner', async () => {
    const selected = heldTask(); selected.metadata.auditDepth = 'deep';
    getTaskById.mockResolvedValue(selected);
    resolveTaskResumePatch.mockResolvedValue({ existingBranch: 'cos/deep', resumedFromAgentId: 'agent-dead' });
    await handleOrphanedTask(selected.id, 'agent-dead', getTaskById);
    expect(updateTask).toHaveBeenCalledWith(selected.id, expect.objectContaining({ status: 'blocked', metadata: expect.objectContaining({
      existingBranch: 'cos/deep', blockedCategory: 'deep-audit-partial', retryPendingCleanup: undefined,
    }) }), 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-dead' } });
    expect(committedDuringRun).not.toHaveBeenCalled();
    updateTask.mockClear();
    await handleOrphanedTask(selected.id, 'agent-old', getTaskById);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('binds no-hold Deep orphan recovery to its spawn stamp and refuses an older attempt', async () => {
    const selected = { id: 'task-1', taskType: 'user', status: 'in_progress', metadata: { auditDepth: 'deep', lastSpawnedAt: '2026-01-02T00:00:00.000Z' } };
    getTaskById.mockResolvedValue(selected);
    await handleOrphanedTask(selected.id, 'agent-old', getTaskById, { agentStartedAt: '2026-01-01T00:00:00.000Z' });
    expect(updateTask).not.toHaveBeenCalled();
    await handleOrphanedTask(selected.id, 'agent-current', getTaskById, { agentStartedAt: '2026-01-02T00:00:01.000Z' });
    expect(updateTask).toHaveBeenCalledWith(selected.id, expect.objectContaining({ status: 'blocked' }), 'user', {
      expectedStatus: 'in_progress', expectedMetadata: { lastSpawnedAt: selected.metadata.lastSpawnedAt },
    });
  });

  it('flips the held task to pending with the resume pointer and drops the marker', async () => {
    getTaskById.mockResolvedValue(heldTask());
    resolveTaskResumePatch.mockResolvedValue({ existingBranch: 'cos/task-1/agent-dead', resumedFromAgentId: 'agent-dead', resumeWorktreePath: null });

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, {
      agentMetadata: { isWorktree: true, sourceWorkspace: '/repo', worktreeBranch: 'cos/task-1/agent-dead' },
    });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      status: 'pending',
      metadata: {
        existingBranch: 'cos/task-1/agent-dead',
        resumedFromAgentId: 'agent-dead',
        resumeWorktreePath: null,
        retryPendingCleanup: undefined,
        retryPendingSince: undefined,
      },
    }, 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-dead' }, expectedTask: expect.any(Object) }));
  });

  it('recovers extended Deep with an owned hold release and reports rejected writes', async () => {
    const task = heldTask();
    task.metadata = { ...task.metadata, auditDepth: 'deep', auditWorkflow: 'extended-v1' };
    getTaskById.mockResolvedValue(task);
    updateTask.mockResolvedValueOnce({ error: 'Write rejected' });
    const { emitLog } = await import('../cos/cosEvents.js');
    await handleProvenOrphan(task.id, 'agent-dead', getTaskById);
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({
      expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-dead' }, expectedTask: expect.any(Object),
    }));
    expect(emitLog).toHaveBeenCalledWith('error', expect.stringContaining('Write rejected'), expect.anything());
    expect(emitLog).not.toHaveBeenCalledWith('info', expect.stringContaining('Completed interrupted retry'), expect.anything());
  });

  // The verdict was already reached and already budgeted a retry — this is not a
  // fresh orphan, so it costs no orphan-retry budget and arms no cooldown.
  it('charges no orphan-retry budget for finishing the transition', async () => {
    getTaskById.mockResolvedValue(heldTask());

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, { agentMetadata: null });

    const [, update] = updateTask.mock.calls[0];
    expect(update.metadata.orphanRetryCount).toBeUndefined();
    expect(update.metadata.lastOrphanedAt).toBeUndefined();
  });

  // A failed run that committed is exactly what the resume pointer is FOR —
  // completing the task on that evidence would discard the granted retry.
  it('does not let the commit check complete a held task', async () => {
    getTaskById.mockResolvedValue(heldTask());
    committedDuringRun.mockResolvedValue(true);

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, { agentMetadata: null });

    expect(committedDuringRun).not.toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-dead' }, expectedTask: expect.any(Object) }));
  });

  // A retry hold alone cannot identify the dispatch owner after a restart.
  it('holds a transition when its agent receipt is missing', async () => {
    getTaskById.mockResolvedValue({ ...heldTask(), metadata: { retryPendingCleanup: 'agent-someone-else' } });

    await handleOrphanedTask('task-1', 'unknown-reset', getTaskById, { agentMetadata: null });

    expect(updateTask).not.toHaveBeenCalled();
  });

  // A user-terminated (or budget-exhausted) task is blocked and never held, so the
  // pre-existing guards still win over the hold branch.
  it('still skips a user-terminated task', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'blocked', metadata: { blockedCategory: 'user-terminated', retryPendingCleanup: 'agent-dead' } });

    await handleOrphanedTask('task-1', 'agent-dead', getTaskById, { agentMetadata: null });

    expect(updateTask).not.toHaveBeenCalled();
  });
});

// A PortOS restart kills every server-owned agent. Charging those runs the same
// retry budget as a self-inflicted crash meant three routine restarts blocked the
// task outright — and the second restart in the reported reproduction landed it in
// the 30-minute orphan cooldown instead of resuming it (#3202).
describe('host-restart interruptions are not charged orphan-retry budget (#3202)', () => {
  const deadMetadata = { isWorktree: true, sourceWorkspace: '/repo', worktreeBranch: 'cos/task-1/agent-dead' };
  const deadAgent = { id: 'agent-dead', status: 'running', pid: null, taskId: 'task-1', metadata: deadMetadata };

  beforeEach(() => {
    vi.clearAllMocks();
    getAgents.mockResolvedValue([deadAgent]);
    resolveTaskResumePatch.mockResolvedValue({ existingBranch: 'cos/task-1/agent-dead', resumedFromAgentId: 'agent-dead' });
    readHostShutdownMarker.mockResolvedValue(null);
    activeAgents.clear();
    runnerAgents.clear();
  });

  const requeuedMetadata = () => updateTask.mock.calls.at(-1)[1].metadata;

  it('recovers a shutdown-marked dispatch during startup grace without charging either retry budget', async () => {
    getAgents.mockResolvedValue([{
      ...deadAgent,
      startedAt: new Date().toISOString(),
      metadata: { ...deadMetadata, phase: 'initializing', useRunner: true },
    }]);
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1, totalSpawnCount: 2 },
    });
    readHostShutdownMarker.mockResolvedValue({ at: new Date().toISOString(), signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    expect(requeuedMetadata()).toMatchObject({ orphanRetryCount: 1, totalSpawnCount: 1, interruptedByRestart: true });
    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({ category: 'interrupted', exitCode: 143 }));
    expect(clearHostShutdownMarker).toHaveBeenCalled();
  });

  it('requeues an interrupted run without incrementing orphanRetryCount or stamping lastOrphanedAt', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1, lastOrphanedAt: '2020-01-01T00:00:00.000Z' },
    });
    readHostShutdownMarker.mockResolvedValue({ at: '2026-07-29T00:00:00.000Z', signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    const metadata = requeuedMetadata();
    // Budget untouched: same count, and the cooldown clock is NOT re-armed —
    // a later genuine orphan still measures its cooldown from the last genuine one.
    expect(metadata.orphanRetryCount).toBe(1);
    expect(metadata.lastOrphanedAt).toBe('2020-01-01T00:00:00.000Z');
    // ...but the interruption IS recorded, and the run stays resumable.
    expect(metadata.interruptedByRestart).toBe(true);
    expect(metadata.lastInterruptedAgentId).toBe('agent-dead');
    expect(metadata.existingBranch).toBe('cos/task-1/agent-dead');
  });

  it('resumes an interrupted run even at the orphan-retry ceiling', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 3, totalSpawnCount: 3 },
    });
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGINT', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    expect(addTask).not.toHaveBeenCalled();
  });

  it('bypasses the orphan cooldown for an interrupted run', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      // Orphaned a minute ago — an ordinary orphan would be blocked on cooldown.
      metadata: { orphanRetryCount: 1, lastOrphanedAt: new Date(Date.now() - 60_000).toISOString() },
    });
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    expect(requeuedMetadata().blockedCategory).toBeUndefined();
  });

  it('still charges an agent NOT named in the marker (a genuine orphan alongside an interrupted one)', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1 },
    });
    // Marker names a DIFFERENT agent — this one really did die on its own.
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGTERM', agentIds: ['agent-other'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    const metadata = requeuedMetadata();
    expect(metadata.orphanRetryCount).toBe(2);
    expect(metadata.lastOrphanedAt).toEqual(expect.any(String));
    expect(metadata.interruptedByRestart).toBe(false);
  });

  // The metadata spread carries every prior key forward, so a task interrupted
  // once would otherwise read as restart-interrupted forever.
  it('clears a stale interruptedByRestart flag when the next orphan is genuine', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { interruptedByRestart: true, lastInterruptedAt: '2026-07-29T00:00:00.000Z' },
    });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(requeuedMetadata().interruptedByRestart).toBe(false);
  });

  // Callers that didn't watch the agent die (resetOrphanedTasks, post-restart
  // completion recovery) pass no verdict — the breadcrumb the abandon path
  // stamped on the agent supplies it, so correctness no longer rests on
  // cleanupOrphanedAgents happening to run first in cos.js's boot sequence.
  it('derives the interruption from the agent breadcrumb when the caller passes no verdict', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1 },
    });

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, {
      agentMetadata: { ...deadMetadata, interruptedBy: 'host-shutdown' },
    });

    const metadata = requeuedMetadata();
    expect(metadata.orphanRetryCount).toBe(1);
    expect(metadata.interruptedByRestart).toBe(true);
  });

  // The marker is best-effort — a stalled disk can blow the 1.5s shutdown grace.
  // The sweep must therefore pass a null verdict (not a bare `false`, which would
  // hard-override the `??` fallback) so the breadcrumb can still be honored. This
  // is the SWEEP path, not a direct handleOrphanedTask call: without it the
  // fallback is dead exactly where nearly all boot recovery happens.
  it('falls back to the breadcrumb through the sweep when the marker did not survive', async () => {
    getAgents.mockResolvedValue([
      { ...deadAgent, metadata: { ...deadMetadata, interruptedBy: 'host-shutdown' } },
    ]);
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1, totalSpawnCount: 2 },
    });
    readHostShutdownMarker.mockResolvedValue(null); // marker lost

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    const metadata = requeuedMetadata();
    expect(metadata.orphanRetryCount).toBe(1);
    expect(metadata.interruptedByRestart).toBe(true);
  });

  // The breadcrumb is consumed on use, like the marker. Left in place, a respawn
  // that dies before creating its own agent record would keep re-deriving
  // "interrupted" from it — and, because an interrupted run bypasses the
  // cooldown, respawn on every 15-minute sweep instead of once per 30 minutes.
  it('clears the breadcrumb once it has been honored', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, {
      agentMetadata: { ...deadMetadata, interruptedBy: 'host-shutdown' },
    });

    expect(updateAgent).toHaveBeenCalledWith('agent-dead', { metadata: { interruptedBy: null } });
  });

  // totalSpawnCount is charged when the task goes in_progress, so the destroyed
  // run already consumed a spawn. Without the refund the fix only moves the
  // ceiling: the task still ends up blocked `max-retries` with a bogus
  // "investigate repeated agent orphaning" task filed against a healthy agent.
  it('refunds the spawn a restart destroyed so MAX_TOTAL_SPAWNS is not charged', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { totalSpawnCount: 3 },
    });
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(requeuedMetadata().totalSpawnCount).toBe(2);
  });

  it('does not refund a spawn for a genuine orphan', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { totalSpawnCount: 3 },
    });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    // Carried through the metadata spread unchanged — a genuine failure keeps
    // costing a spawn; only a restart is refunded.
    expect(requeuedMetadata().totalSpawnCount).toBe(3);
  });

  // A truncated/malformed marker parses to zero ids. Gating the clear on the id
  // count would leave that file on disk to be re-read on every boot and every
  // 15-minute sweep, forever.
  it('clears a marker that parsed to no agents at all', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: null, agentIds: [] });

    await cleanupOrphanedAgents();

    expect(clearHostShutdownMarker).toHaveBeenCalled();
  });

  it('flags the interruption on the agent record and consumes the marker', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });
    getAgents.mockResolvedValue([{
      ...deadAgent,
      metadata: { ...deadMetadata, runId: 'run-interrupted' },
    }]);
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await cleanupOrphanedAgents();

    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
      agent: expect.objectContaining({ id: 'agent-dead' }),
      success: false,
      exitCode: 143,
      duration: 0,
      errorMessage: expect.stringContaining('restart'),
      category: 'interrupted',
      agentResultExtra: { interruptedByRestart: true },
    }));
    expect(clearHostShutdownMarker).toHaveBeenCalled();
  });

  it('leaves the marker alone when it names nobody (nothing to reclassify)', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await cleanupOrphanedAgents();

    expect(clearHostShutdownMarker).not.toHaveBeenCalled();
    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentResultExtra: { interruptedByRestart: false },
    }));
  });
});
