import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  removeByMetadata,
  mock,
  getUserTasks,
  getCosTasks,
  getTaskById,
  addTask,
  updateTask,
  reviveBlockedTask,
  deleteTask,
  reorderTasks,
  approveTask,
  mergePeerTasks,
  isReapableBlockedFailure,
  __resetTaskCache,
  AGENT_PAUSED_CATEGORY,
  PAUSE_METADATA_KEYS,
  registerPauseReleaseAdapter,
  __resetPauseReleaseAdapter,
  seed,
  stored,
} from './cosTaskStore.testFixtures.js';
import { PRIORITY_VALUES } from '../../lib/taskParser.js';

describe('cosTaskStore.updateTask expectedStatus', () => {
  it('keeps extended Deep retry cleanup owned and preserves its retained branch', async () => {
    await addTask({ id: 'sys-deep-cleanup', description: 'Deep audit' }, 'internal');
    await updateTask('sys-deep-cleanup', { status: 'in_progress', metadata: {
      auditDepth: 'deep', auditWorkflow: 'extended-v1', retryPendingCleanup: 'agent-current',
      existingBranch: 'cos/retained', resumedFromAgentId: 'agent-current', resumeWorktreePath: '/fixture/retained',
    } }, 'internal');
    expect(isReapableBlockedFailure(await getTaskById('sys-deep-cleanup'))).toBe(false);
    expect(await reviveBlockedTask('sys-deep-cleanup', {}, 'internal')).toMatchObject({ error: expect.stringContaining('cleanup') });
    const patch = { status: 'blocked', metadata: { retryPendingCleanup: undefined, blockedCategory: 'deep-audit-partial', existingBranch: 'cos/retained' } };
    expect(await updateTask('sys-deep-cleanup', patch, 'internal', {
      expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-old' },
    })).toMatchObject({ statusChanged: true });
    expect((await getTaskById('sys-deep-cleanup')).metadata.retryPendingCleanup).toBe('agent-current');
    await updateTask('sys-deep-cleanup', patch, 'internal', {
      expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-current' },
    });
    const resumed = await reviveBlockedTask('sys-deep-cleanup', {}, 'internal');
    expect(resumed).toMatchObject({ status: 'pending', metadata: {
      existingBranch: 'cos/retained', resumedFromAgentId: 'agent-current', resumeWorktreePath: '/fixture/retained',
    } });
  });

  it('releases an extended Deep retry through the real persisted adapter, preserving the branch', async () => {
    const { releaseRetryHold } = await import('../agent/agentWorktreeCleanup.js');
    await addTask({ id: 'sys-extended-retry', description: 'Example audit' }, 'internal');
    const task = await updateTask('sys-extended-retry', { status: 'in_progress', metadata: {
      auditDepth: 'deep', auditWorkflow: 'extended-v1', retryPendingCleanup: 'agent-owner',
      retryPendingSince: '2026-01-01T00:00:00.000Z', existingBranch: 'cos/retained',
    } }, 'internal');
    expect(await updateTask(task.id, { status: 'pending', metadata: { retryPendingCleanup: undefined } }, 'internal'))
      .toMatchObject({ error: expect.stringContaining('cleanup') });
    const patch = { status: 'pending', metadata: { retryPendingCleanup: undefined } };
    expect(await updateTask(task.id, patch, 'internal', {
      expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-stale' },
    })).toMatchObject({ statusChanged: true });
    await releaseRetryHold({ agentId: 'agent-owner', task: { ...task, taskType: 'internal' }, success: false, agentMetadata: {} });
    const persisted = await getTaskById(task.id);
    expect(persisted).toMatchObject({ status: 'pending', metadata: { existingBranch: 'cos/retained', auditWorkflow: 'extended-v1' } });
    expect(persisted.metadata).not.toHaveProperty('retryPendingCleanup');
    expect(persisted.metadata).not.toHaveProperty('retryPendingSince');
    expect(mock.events).toContainEqual(expect.objectContaining({ name: 'tasks:changed', payload: expect.objectContaining({ action: 'requeued' }) }));
  });

  it('does not apply a stale terminal update after a task has been claimed', async () => {
    const task = await addTask({ id: 'sys-rl-cas', description: 'Resolve a PR' }, 'internal');
    await updateTask(task.id, { status: 'in_progress' }, 'internal');
    mock.events = [];

    const result = await updateTask(task.id, {
      status: 'completed', metadata: { reviewLoopRetiredReason: 'pull-request-merged-before-follow-up' },
    }, 'internal', { expectedStatus: 'pending' });

    expect(result).toMatchObject({ statusChanged: true, task: { status: 'in_progress' } });
    expect((await getTaskById(task.id)).status).toBe('in_progress');
    expect(mock.events).toEqual([]);
  });
});

describe('cosTaskStore.updateTask', () => {
  it('updates status + priority and emits tasks:changed updated', async () => {
    const created = await addTask({ description: 'upd', id: 'task-upd' }, 'user');
    const updated = await updateTask(created.id, { status: 'in_progress', priority: 'critical' }, 'user');
    expect(updated.status).toBe('in_progress');
    expect(updated.priority).toBe('CRITICAL');
    expect(updated.priorityValue).toBe(PRIORITY_VALUES.CRITICAL);
    expect(mock.events.some(e => e.name === 'tasks:changed' && e.payload.action === 'updated')).toBe(true);
  });

  it('clears blocked metadata when transitioning out of blocked', async () => {
    await addTask({ description: 'blk', id: 'task-blk' }, 'user');
    await updateTask('task-blk', { status: 'blocked', metadata: { blockedReason: 'x', blockedCategory: 'y' } }, 'user');
    const reopened = await updateTask('task-blk', { status: 'pending' }, 'user');
    expect(reopened.metadata.blockedReason).toBeUndefined();
    expect(reopened.metadata.blockedCategory).toBeUndefined();
  });

  // The pause hold goes with it, whatever un-blocked the task. `resumeAgent` is only
  // ONE of the paths back to pending — a dedupe revive, an autopilot re-dispatch, a
  // cooldown expiry and a human unblocking it all land here — and every one of them
  // used to leave a running task advertising a live pause, which made the paused
  // agent's own resume read as spent and queue a duplicate.
  it.each(['pending', 'in_progress'])('clears the pause hold when an unrelated path flips it to %s', async (status) => {
    await addTask({ description: 'paused', id: 'task-pz' }, 'user');
    await updateTask('task-pz', {
      status: 'blocked',
      metadata: {
        blockedCategory: AGENT_PAUSED_CATEGORY,
        pausedAt: '2026-08-10T00:00:00.000Z',
        pausedAgentId: 'agent-1',
        resumeWorkspacePath: '/w/agent-1',
        resumeRunId: 'run-1',
      },
    }, 'user');
    const revived = await updateTask('task-pz', { status }, 'user');
    for (const key of PAUSE_METADATA_KEYS) {
      expect(revived.metadata[key]).toBeUndefined();
    }
  });

  // ─── Resuming in place, from ANY door (#3730) ──────────────────────────────
  //
  // Clearing the hold above stops a revived task from advertising a pause it no
  // longer has, but a pause is not only bookkeeping: the run that paused left a
  // branch (usually a whole worktree) behind, and the resumed run has to be POINTED
  // at it or it starts clean and redoes the work. That resolve lived in
  // `resumeAgent`, so the Resume dialog resumed properly while the Tasks-tab status
  // toggle and `reviveBlockedTask` — the shared address for on-demand Run, pipeline
  // advance, Creative Director, manual job trigger and voice dispatch — still spawned
  // a second agent on a clean workspace. These drive each entry point.
  describe('releasing a user pause resumes in place', () => {
    let calls;
    const POINTER = { existingBranch: 'cos/task-p/agent-paused-1', resumeWorktreePath: '/tmp/wt', resumedFromAgentId: 'agent-paused-1' };

    const plantPausedTask = async (id) => {
      await addTask({ description: `paused ${id}`, id }, 'user');
      await updateTask(id, {
        status: 'blocked',
        metadata: {
          blockedCategory: AGENT_PAUSED_CATEGORY,
          blockedReason: 'Paused by user',
          pausedAt: '2026-08-10T00:00:00.000Z',
          pausedAgentId: 'agent-paused-1',
          resumeWorkspacePath: '/tmp/wt',
          resumeRunId: 'run-1',
        },
      }, 'user');
      return id;
    };

    const expectResumedInPlace = (task) => {
      expect(task.status).toBe('pending');
      expect(task.metadata).toMatchObject(POINTER);
      for (const key of [...PAUSE_METADATA_KEYS, 'blockedCategory']) {
        expect(task.metadata[key]).toBeUndefined();
      }
      expect(calls.retired).toEqual([['agent-paused-1', task.id, POINTER.existingBranch]]);
    };

    beforeEach(() => {
      calls = { resolved: [], retired: [], statusAtRetire: [] };
      registerPauseReleaseAdapter({
        resolvePausedTaskResume: async (task) => { calls.resolved.push(task.id); return POINTER; },
        retirePausedAgent: async (agentId, taskId, branchName) => {
          calls.retired.push([agentId, taskId, branchName]);
          calls.statusAtRetire.push((await getTaskById(taskId))?.status);
        },
      });
    });
    afterEach(() => __resetPauseReleaseAdapter());

    it('resumes on the preserved worktree from a bare status flip (the Tasks-tab toggle)', async () => {
      const id = await plantPausedTask('task-pause-toggle');
      expectResumedInPlace(await updateTask(id, { status: 'pending' }, 'user'));
    });

    it('resumes on the preserved worktree from reviveBlockedTask (the five dispatch paths)', async () => {
      const id = await plantPausedTask('task-pause-revive');
      expectResumedInPlace(await reviveBlockedTask(id, { metadata: { context: 'from the dispatcher' } }, 'user'));
    });

    it("keeps the caller's own metadata alongside the pointer", async () => {
      const id = await plantPausedTask('task-pause-overrides');
      const revived = await reviveBlockedTask(id, { metadata: { provider: 'claude', context: 'extra' } }, 'user');
      expect(revived.metadata).toMatchObject({ provider: 'claude', context: 'extra', existingBranch: POINTER.existingBranch });
    });

    // The task must never be `pending` (spawnable) without its pointer, and the
    // retirement — whose `agent:completed` triggers a dequeue — must not run until
    // the pointed task is on disk.
    it('resolves the pointer BEFORE the write and retires the record AFTER it', async () => {
      const id = await plantPausedTask('task-pause-order');
      await updateTask(id, { status: 'pending' }, 'user');
      expect(calls.resolved).toEqual([id]);
      expect(calls.statusAtRetire).toEqual(['pending']);
    });

    it('still un-blocks (clean) when the pointer cannot be resolved', async () => {
      registerPauseReleaseAdapter({
        resolvePausedTaskResume: async () => { throw new Error('git exploded'); },
        retirePausedAgent: async (agentId, taskId, branchName) => calls.retired.push([agentId, taskId, branchName]),
      });
      const id = await plantPausedTask('task-pause-boom');
      const revived = await updateTask(id, { status: 'pending' }, 'user');
      expect(revived.status).toBe('pending');
      expect(revived.metadata.existingBranch).toBeUndefined();
      expect(revived.metadata.pausedAgentId).toBeUndefined();
      expect(calls.retired).toEqual([['agent-paused-1', id, null]]);
    });

    it('leaves a differently-blocked task alone', async () => {
      await addTask({ description: 'not paused', id: 'task-not-paused' }, 'user');
      await updateTask('task-not-paused', { status: 'blocked', metadata: { blockedCategory: 'max-spawns' } }, 'user');
      await reviveBlockedTask('task-not-paused', {}, 'user');
      expect(calls.resolved).toEqual([]);
      expect(calls.retired).toEqual([]);
    });

    // Terminating a paused task is not a resume — nothing to point at, nothing to
    // continue, and the record's retirement belongs to whatever terminated it.
    it('leaves a paused task moving to a terminal status alone', async () => {
      const id = await plantPausedTask('task-pause-terminal');
      await updateTask(id, { status: 'completed' }, 'user');
      expect(calls.resolved).toEqual([]);
      expect(calls.retired).toEqual([]);
    });

    // The bookkeeping names the agent to resolve against and retire. Without it the
    // flip is an ordinary unblock, not a resume.
    it('treats a paused task with no pausedAgentId as an ordinary unblock', async () => {
      await addTask({ description: 'orphan pause', id: 'task-pause-noagent' }, 'user');
      await updateTask('task-pause-noagent', { status: 'blocked', metadata: { blockedCategory: AGENT_PAUSED_CATEGORY } }, 'user');
      const revived = await updateTask('task-pause-noagent', { status: 'pending' }, 'user');
      expect(revived.status).toBe('pending');
      expect(calls.resolved).toEqual([]);
      expect(calls.retired).toEqual([]);
    });
  });

  // The pointer is spent once a task is done or parked for a human: a PERPETUAL
  // task id gets re-queued for unrelated work later, and a stale existingBranch
  // would attach that fresh run to a long-merged branch.
  it('invalidates a completed run cleanup handoff before an explicit retry starts', async () => {
    await addTask({ description: 'cleanup handoff', id: 'task-cleanup-retry' }, 'user');
    await updateTask('task-cleanup-retry', { status: 'in_progress', metadata: {
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-old',
    } }, 'user');
    const retried = await updateTask('task-cleanup-retry', { status: 'pending' }, 'user');
    expect(retried.metadata.deliveryRecovery).toBeUndefined();
    expect(retried.metadata.deliveryRecoveryAgentId).toBeUndefined();
  });

  it('drops the resume pointer on a terminal status', async () => {
    await addTask({ description: 'res', id: 'task-res' }, 'user');
    await updateTask('task-res', {
      metadata: { existingBranch: 'cos/b', resumedFromAgentId: 'agent-x', resumeWorktreePath: '/w/agent-x' }
    }, 'user');
    const done = await updateTask('task-res', { status: 'completed' }, 'user');
    expect(done.metadata.existingBranch).toBeUndefined();
    expect(done.metadata.resumedFromAgentId).toBeUndefined();
    expect(done.metadata.resumeWorktreePath).toBeUndefined();
  });

  // ...but an orphan-cooldown block is a TIMED PAUSE that unblockExpiredOrphanCooldowns
  // flips back to pending on its own. Stripping the pointer there means the revived
  // task starts clean and abandons the worktree its dead agent left behind.
  it('keeps the resume pointer through an orphan-cooldown block', async () => {
    await addTask({ description: 'cool', id: 'task-cool' }, 'user');
    await updateTask('task-cool', {
      metadata: { existingBranch: 'cos/b', resumedFromAgentId: 'agent-x', resumeWorktreePath: '/w/agent-x' }
    }, 'user');
    const cooled = await updateTask('task-cool', {
      status: 'blocked',
      metadata: { blockedCategory: 'orphan-cooldown', cooldownUntil: '2026-01-01T00:30:00.000Z' }
    }, 'user');
    expect(cooled.metadata.existingBranch).toBe('cos/b');
    expect(cooled.metadata.resumedFromAgentId).toBe('agent-x');
    expect(cooled.metadata.resumeWorktreePath).toBe('/w/agent-x');
  });

  it('retains the pointer and charged failure on reviving an agent-reported wait', async () => {
    const pointer = { existingBranch: 'cos/b', resumedFromAgentId: 'agent-x', resumeWorktreePath: '/w/agent-x' };
    await addTask({ description: 'Waiting for an outside change', id: 'task-wait' }, 'user');
    await updateTask('task-wait', { status: 'blocked', metadata: {
      ...pointer, blockedCategory: 'task-blocked-wait', blockedReason: 'Waiting on upstream',
      cooldownUntil: '2026-12-01T00:15:00.000Z', failureCount: 1,
    } }, 'user');

    const revived = await updateTask('task-wait', { status: 'pending' }, 'user');

    expect(revived).toMatchObject({ status: 'pending', metadata: { ...pointer, failureCount: 1 } });
    expect(revived.metadata.cooldownUntil).toBeUndefined();
    expect(revived.metadata.blockedReason).toBeUndefined();
  });

  // A workspace block is a CONFIG pause on the same footing: the app's Repository
  // Path is missing/unreachable, the user fixes it and revives the task. Dropping
  // the pointer there abandons the uncommitted work in the leftover worktree for a
  // problem that had nothing to do with the task.
  it('keeps the resume pointer through an app-unresolved block', async () => {
    await addTask({ description: 'unrouted', id: 'task-unrouted' }, 'user');
    await updateTask('task-unrouted', {
      metadata: { existingBranch: 'cos/b', resumedFromAgentId: 'agent-x', resumeWorktreePath: '/w/agent-x' }
    }, 'user');
    const blocked = await updateTask('task-unrouted', {
      status: 'blocked',
      metadata: { blockedCategory: 'app-unresolved' }
    }, 'user');
    expect(blocked.metadata.existingBranch).toBe('cos/b');
    expect(blocked.metadata.resumeWorktreePath).toBe('/w/agent-x');
  });

  // Same for a permanent provider-config block (#6193): the resolved provider is
  // `api`-type and has no file-writing harness, so the task waits for the user to
  // add a CLI provider. Dropping the pointer means the revived task starts on a
  // fresh branch and orphans the worktree its dead agent left behind.
  it('keeps the resume pointer through a provider-config block', async () => {
    await addTask({ description: 'unrunnable provider', id: 'task-provider-config' }, 'user');
    await updateTask('task-provider-config', {
      metadata: { existingBranch: 'cos/b', resumedFromAgentId: 'agent-x', resumeWorktreePath: '/w/agent-x' }
    }, 'user');
    const blocked = await updateTask('task-provider-config', {
      status: 'blocked',
      metadata: { blockedCategory: 'provider-config' }
    }, 'user');
    expect(blocked.metadata.existingBranch).toBe('cos/b');
    expect(blocked.metadata.resumedFromAgentId).toBe('agent-x');
    expect(blocked.metadata.resumeWorktreePath).toBe('/w/agent-x');
  });

  // An `existingBranch` with no `resumedFromAgentId` beside it was never written
  // by the resume mechanism — it is the task's OWN configuration. A merge
  // follow-up is the producer: it exists to land the PR on that branch. Stripping
  // that copy meant re-running a blocked follow-up cut a worktree fresh off the
  // default branch, so any fix-and-push landed on a branch the PR never heard of.
  it('keeps a self-configured branch pointer through a terminal block', async () => {
    await addTask({ description: 'merge PR 1', id: 'sys-rl-keep' }, 'internal');
    await updateTask('sys-rl-keep', {
      metadata: { existingBranch: 'cos/task-1/agent-1', reviewLoopFollowUp: true, reviewLoopPRUrl: 'https://github.com/o/r/pull/1' }
    }, 'internal');
    const blocked = await updateTask('sys-rl-keep', {
      status: 'blocked',
      metadata: { blockedCategory: 'worktree-failed' }
    }, 'internal');
    expect(blocked.metadata.existingBranch).toBe('cos/task-1/agent-1');
  });

  // ...but once the resume mechanism has stamped its marker, the whole pointer is
  // the resume's and goes with it — the tree the dead run left behind is gone by
  // the time anyone re-runs the task.
  it('drops the branch pointer once resumedFromAgentId marks it as the resume’s', async () => {
    await addTask({ description: 'merge PR 2', id: 'sys-rl-halfkeep' }, 'internal');
    await updateTask('sys-rl-halfkeep', {
      metadata: {
        existingBranch: 'cos/task-2/agent-2', reviewLoopFollowUp: true,
        resumedFromAgentId: 'agent-2', resumeWorktreePath: '/w/agent-2'
      }
    }, 'internal');
    const done = await updateTask('sys-rl-halfkeep', { status: 'completed' }, 'internal');
    expect(done.metadata.existingBranch).toBeUndefined();
    expect(done.metadata.resumedFromAgentId).toBeUndefined();
    expect(done.metadata.resumeWorktreePath).toBeUndefined();
  });

  it('keeps a review-loop target after clearing its legacy retry duplicate', async () => {
    await addTask({ description: 'merge PR canonical', id: 'sys-rl-canonical' }, 'internal');
    await updateTask('sys-rl-canonical', {
      metadata: {
        existingBranch: 'cos/task-4/agent-old',
        resumedFromAgentId: 'agent-old',
        resumeWorktreePath: '/w/agent-old',
        reviewLoopFollowUp: true,
        reviewLoopPRBranch: 'cos/task-4/agent-pr',
      }
    }, 'internal');
    const done = await updateTask('sys-rl-canonical', { status: 'completed' }, 'internal');
    expect(done.metadata.existingBranch).toBeUndefined();
    expect(done.metadata.reviewLoopPRBranch).toBe('cos/task-4/agent-pr');
  });

  // `worktree-busy` joins the pause categories: the cooldown sweeper revives it,
  // and the revived attempt must still attach to the PR branch.
  it('keeps the pointer through a worktree-busy cooldown block', async () => {
    await addTask({ description: 'merge PR 3', id: 'sys-rl-busy' }, 'internal');
    await updateTask('sys-rl-busy', {
      metadata: { existingBranch: 'cos/task-3/agent-3', resumedFromAgentId: 'agent-3', reviewLoopFollowUp: true }
    }, 'internal');
    const cooled = await updateTask('sys-rl-busy', {
      status: 'blocked',
      metadata: { blockedCategory: 'worktree-busy', cooldownUntil: '2026-01-01T00:02:00.000Z' }
    }, 'internal');
    expect(cooled.metadata.existingBranch).toBe('cos/task-3/agent-3');
  });

  // ─── Transition edges the extraction must preserve (#6620) ────────────────
  //
  // `writeTaskUpdate` reads ONE status-transition descriptor and every lifecycle
  // rule below keys off a field of it. These pin the edges at the `updateTask`
  // boundary so the descriptor cannot silently answer a question differently
  // from the hand-written predicate it replaced.

  // The blocked clear is not just the reason text: the FAILURE COUNTERS go with
  // it. A revived task that kept `failureCount` at the budget it blocked with
  // re-blocks on its first attempt, which is precisely the retry this revive is.
  it('clears the failure counters along with the blocked reason on a revive (#6620)', async () => {
    await addTask({ description: 'counters', id: 'task-counters' }, 'user');
    await updateTask('task-counters', {
      status: 'blocked',
      metadata: {
        blocker: 'agent-9', blockedReason: 'kept failing', blockedCategory: 'max-retries',
        blockedAt: '2026-01-01T00:00:00.000Z', failureCount: 3,
        lastErrorCategory: 'timeout', lastFailureAt: '2026-01-01T00:00:00.000Z'
      }
    }, 'user');
    const revived = await updateTask('task-counters', { status: 'pending' }, 'user');
    for (const key of ['blocker', 'blockedReason', 'blockedCategory', 'blockedAt', 'failureCount', 'lastErrorCategory', 'lastFailureAt']) {
      expect(revived.metadata[key]).toBeUndefined();
    }
  });

  it('keeps the charged recovery budget durable if completion stops immediately after the recovery write', async () => {
    const { recoverLegacyDeliveryBlocks } = await import('../deliveryRecovery.js');
    const outcome = { status: 'incomplete', reason: 'Remaining delivery validation.' };
    await addTask({ description: 'recover charged delivery', id: 'task-delivery-budget' }, 'user');
    const dispatch = (count, at, agentId) => {
      mock.state.agents[agentId] = { id: agentId, taskId: 'task-delivery-budget', status: 'running', startedAt: at };
      return updateTask('task-delivery-budget', { status: 'in_progress', metadata: {
        totalSpawnCount: count, claimedBy: 'fixture-instance', claimedAt: at, lastSpawnedAt: at,
      } }, 'user');
    };
    await dispatch(1, '2026-10-22T00:00:00.000Z', 'agent-first');
    mock.state.agents['agent-first'].status = 'completed';
    await updateTask('task-delivery-budget', { status: 'pending' }, 'user');
    const latest = await dispatch(2, '2026-10-23T00:00:00.000Z', 'agent-delivery-budget');
    await updateTask('task-delivery-budget', { status: 'blocked', metadata: {
      blockedCategory: 'task-incomplete', blockedAt: '2026-10-23T00:00:00.000Z', failureCount: 1, taskOutcome: outcome,
    } }, 'user');
    const task = await getTaskById('task-delivery-budget');
    const owner = { id: 'agent-delivery-budget', taskId: task.id, status: 'completed', startedAt: '2026-10-23T00:00:00.000Z',
      result: { taskOutcome: outcome }, metadata: { completionTaskDispatch: { taskId: task.id, taskType: 'user',
        expected: ['claimedBy', 'claimedAt', 'lastSpawnedAt', 'totalSpawnCount'].map(key => [key, latest.metadata[key]]) } } };
    mock.state.agents[owner.id] = owner;
    mock.afterWrite = () => { throw new Error('interrupted after committed recovery transition'); };
    const release = vi.fn();
    await expect(recoverLegacyDeliveryBlocks([owner], { readTasks: async () => [task], update: updateTask, release })).rejects.toThrow('interrupted after committed recovery transition');
    const saved = (await stored('user')).find(row => row.id === task.id);
    expect(saved.status).toBe('in_progress');
    expect(Number(saved.metadata.failureCount)).toBe(2);
    expect(Number(saved.metadata.totalSpawnCount)).toBe(2);
    expect(saved.metadata.retryPendingCleanup).toBe(owner.id);
    expect(saved.metadata.legacyDeliveryRecovery).toBe(owner.id);
    expect(release).not.toHaveBeenCalled();
  });

  it.each(['manual-blocker', 'new-owner'])('preserves a %s arriving after delivery recovery reads its task', async race => {
    const { recoverLegacyDeliveryBlocks } = await import('../deliveryRecovery.js');
    const outcome = { status: 'incomplete', reason: 'Remaining delivery validation.' };
    await addTask({ description: 'recover ownership', id: 'task-delivery-owner' }, 'user');
    mock.state.agents['agent-delivery-owner'] = { id: 'agent-delivery-owner', taskId: 'task-delivery-owner', status: 'running',
      startedAt: '2026-10-23T00:00:00.000Z' };
    const latest = await updateTask('task-delivery-owner', { status: 'in_progress', metadata: {
      totalSpawnCount: 1, claimedBy: 'fixture-instance', claimedAt: '2026-10-23T00:00:00.000Z',
      lastSpawnedAt: '2026-10-23T00:00:00.000Z',
    } }, 'user');
    await updateTask('task-delivery-owner', { status: 'blocked', metadata: {
      blockedCategory: 'task-incomplete', blockedAt: '2026-10-23T00:00:00.000Z', failureCount: 1, taskOutcome: outcome,
    } }, 'user');
    const task = await getTaskById('task-delivery-owner');
    const owner = { id: 'agent-delivery-owner', taskId: task.id, status: 'completed', startedAt: '2026-10-23T00:00:00.000Z',
      result: { taskOutcome: outcome }, metadata: { completionTaskDispatch: { taskId: task.id, taskType: 'user',
        expected: ['claimedBy', 'claimedAt', 'lastSpawnedAt', 'totalSpawnCount'].map(key => [key, latest.metadata[key]]) } } };
    mock.state.agents[owner.id] = owner;
    if (race === 'manual-blocker') await updateTask(task.id, { metadata: { blocker: 'Operator hold' } }, 'user');
    else mock.state.agents.newOwner = { id: 'newOwner', taskId: task.id, status: 'running' };
    const release = vi.fn();
    const fencedUpdate = vi.fn(updateTask);
    expect(await recoverLegacyDeliveryBlocks([owner], { readTasks: async () => [task], update: fencedUpdate, release })).toEqual({ recovered: 0 });
    expect(fencedUpdate).toHaveBeenCalledOnce();
    expect(fencedUpdate.mock.calls[0][3]).toMatchObject({ expectedStatus: 'blocked', expectedTask: { metadata: task.metadata },
      recoveryOwner: { id: owner.id, startedAt: owner.startedAt } });
    const saved = await getTaskById(task.id);
    expect(saved.status).toBe('blocked');
    if (race === 'manual-blocker') expect(saved.metadata.blocker).toBe('Operator hold');
    expect(saved.metadata.legacyDeliveryRecovery).toBeUndefined();
    expect(release).not.toHaveBeenCalled();
  });

  // A requeue releases the in-flight-only markers in the SAME write that makes
  // the task spawnable again: a retained lease blocks this instance's own retry
  // (and its peer's) for a full lease window, and a retained hold makes the
  // spawn guard decline the very retry the requeue exists to start.
  it('releases both the retry hold and the claim on an in_progress → pending requeue (#6620)', async () => {
    await addTask({ description: 'requeue release', id: 'task-requeue-rel' }, 'user');
    await updateTask('task-requeue-rel', {
      status: 'in_progress',
      metadata: {
        retryPendingCleanup: 'agent-r', retryPendingSince: '2026-01-01T00:00:00.000Z',
        claimedBy: 'instance-a', claimedAt: '2026-01-01T00:00:00.000Z', leaseExpiresAt: '2026-01-01T00:30:00.000Z'
      }
    }, 'user');
    const requeued = await updateTask('task-requeue-rel', { status: 'pending' }, 'user');
    expect(requeued.status).toBe('pending');
    for (const key of ['retryPendingCleanup', 'retryPendingSince', 'claimedBy', 'claimedAt', 'leaseExpiresAt']) {
      expect(requeued.metadata[key]).toBeUndefined();
    }
  });

  // The lease-renewal heartbeat carries NO status, and "no status" is not a
  // transition: it must release neither marker. An absent status collapsing into
  // "not in_progress" would make every ~15min heartbeat retire the running
  // task's own hold and lease.
  it('keeps both the retry hold and the claim on a no-status heartbeat (#6620)', async () => {
    await addTask({ description: 'heartbeat holds', id: 'task-beat-holds' }, 'user');
    await updateTask('task-beat-holds', {
      status: 'in_progress',
      metadata: {
        retryPendingCleanup: 'agent-h', retryPendingSince: '2026-01-01T00:00:00.000Z',
        claimedBy: 'instance-a', claimedAt: '2026-01-01T00:00:00.000Z', leaseExpiresAt: '2026-01-01T00:30:00.000Z'
      }
    }, 'user');
    const renewed = await updateTask('task-beat-holds', {
      metadata: { leaseExpiresAt: '2026-01-01T01:00:00.000Z' }
    }, 'user');
    expect(renewed.metadata.retryPendingCleanup).toBe('agent-h');
    expect(renewed.metadata.retryPendingSince).toBe('2026-01-01T00:00:00.000Z');
    expect(renewed.metadata.claimedBy).toBe('instance-a');
    expect(renewed.metadata.leaseExpiresAt).toBe('2026-01-01T01:00:00.000Z');
  });

  // ORDER between two of the rules, not just each rule. Leaving `blocked` clears
  // `blockedCategory` BEFORE the terminal check reads it, so a paused task that
  // goes straight to `completed` is no longer pause-categorized by the time the
  // resume pointer is evaluated and the pointer drops. Reordering the two would
  // silently strand a spent branch pointer on a completed task.
  it('drops the resume pointer on paused → completed, because the revive clear runs first (#6620)', async () => {
    await addTask({ description: 'paused then done', id: 'task-paused-done' }, 'user');
    await updateTask('task-paused-done', {
      status: 'blocked',
      metadata: {
        blockedCategory: 'orphan-cooldown',
        existingBranch: 'cos/b', resumedFromAgentId: 'agent-x', resumeWorktreePath: '/w/agent-x'
      }
    }, 'user');
    // Still blocked-and-paused: the pointer survives.
    const parked = await getTaskById('task-paused-done');
    expect(parked.metadata.existingBranch).toBe('cos/b');
    const done = await updateTask('task-paused-done', { status: 'completed' }, 'user');
    expect(done.metadata.blockedCategory).toBeUndefined();
    expect(done.metadata.existingBranch).toBeUndefined();
    expect(done.metadata.resumedFromAgentId).toBeUndefined();
    expect(done.metadata.resumeWorktreePath).toBeUndefined();
  });

  it('releases the federation claim/lease when a task leaves in_progress (#1563)', async () => {
    await addTask({ description: 'claimed', id: 'task-claimed' }, 'user');
    // Spawn-time claim: status in_progress carries the claim metadata.
    const claimed = await updateTask('task-claimed', {
      status: 'in_progress',
      metadata: { claimedBy: 'instance-a', claimedAt: '2026-01-01T00:00:00.000Z', leaseExpiresAt: '2026-01-01T00:30:00.000Z' }
    }, 'user');
    expect(claimed.metadata.claimedBy).toBe('instance-a');
    // Completing the task strips the claim so it is freely re-claimable.
    const done = await updateTask('task-claimed', { status: 'completed' }, 'user');
    expect(done.metadata.claimedBy).toBeUndefined();
    expect(done.metadata.claimedAt).toBeUndefined();
    expect(done.metadata.leaseExpiresAt).toBeUndefined();
  });

  it('stamps lastRequeuedAt only on in_progress → pending, and clears it on the next spawn (#3376)', async () => {
    await addTask({ description: 'requeue', id: 'task-requeue' }, 'user');
    // A plain content edit on a pending task is not a requeue.
    const edited = await updateTask('task-requeue', { description: 'requeue edited' }, 'user');
    expect(edited.metadata.lastRequeuedAt).toBeUndefined();

    await updateTask('task-requeue', { status: 'in_progress' }, 'user');
    // The orphan sweep / retry-hold release transition — this one IS a requeue.
    const requeued = await updateTask('task-requeue', { status: 'pending' }, 'user');
    expect(typeof requeued.metadata.lastRequeuedAt).toBe('string');

    // An edit while pending carries the stamp forward untouched…
    const stamp = requeued.metadata.lastRequeuedAt;
    const edit = await updateTask('task-requeue', { description: 'requeue again' }, 'user');
    expect(edit.metadata.lastRequeuedAt).toBe(stamp);
    // …and the next spawn retires it, so a peer's pre-spawn copy can't win on it.
    const respawned = await updateTask('task-requeue', { status: 'in_progress' }, 'user');
    expect(respawned.metadata.lastRequeuedAt).toBeUndefined();
  });

  it('keeps the claim while the task stays in_progress (lease renewal, no status change) (#1563)', async () => {
    await addTask({ description: 'renew', id: 'task-renew' }, 'user');
    await updateTask('task-renew', {
      status: 'in_progress',
      metadata: { claimedBy: 'instance-a', claimedAt: '2026-01-01T00:00:00.000Z', leaseExpiresAt: '2026-01-01T00:30:00.000Z' }
    }, 'user');
    // A heartbeat renewal passes no status — the claim must survive and update.
    const renewed = await updateTask('task-renew', {
      metadata: { claimedBy: 'instance-a', claimedAt: '2026-01-01T00:00:00.000Z', leaseExpiresAt: '2026-01-01T01:00:00.000Z' }
    }, 'user');
    expect(renewed.metadata.claimedBy).toBe('instance-a');
    expect(renewed.metadata.leaseExpiresAt).toBe('2026-01-01T01:00:00.000Z');
  });

  it('bumps updatedAt on a content edit from the injectable clock (#1714)', async () => {
    const T0 = Date.parse('2026-06-25T00:00:00.000Z');
    const T1 = Date.parse('2026-06-25T06:00:00.000Z');
    await addTask({ description: 'edit me', id: 'task-edit' }, 'user', { now: T0 });
    const updated = await updateTask('task-edit', { priority: 'HIGH' }, 'user', { now: T1 });
    expect(updated.metadata.updatedAt).toBe(new Date(T1).toISOString());
  });

  it('does NOT bump updatedAt on a lease-renewal heartbeat that re-includes existing metadata (#1714)', async () => {
    const T0 = Date.parse('2026-06-25T00:00:00.000Z');
    const T1 = Date.parse('2026-06-25T06:00:00.000Z');
    const T2 = Date.parse('2026-06-25T12:00:00.000Z');
    // Task carries real non-claim content (context) so the heartbeat spread below
    // actually re-includes a content key — the shape that broke the naive detector.
    await addTask({ description: 'beat', id: 'task-beat', context: 'working on it' }, 'user', { now: T0 });
    // Claiming the task is a content edit (status change) → stamp advances to T1.
    await updateTask('task-beat', {
      status: 'in_progress',
      metadata: { claimedBy: 'a', claimedAt: '2026-01-01T00:00:00.000Z', leaseExpiresAt: '2026-01-01T00:30:00.000Z' }
    }, 'user', { now: T1 });
    // Real heartbeat shape (cos.js processOrphanedTasks once spread the whole
    // metadata): { ...existing, ...freshLease }. The re-included unchanged keys
    // (context, updatedAt) must NOT count as an edit — else every ~15min heartbeat
    // bumps the stamp and a lease-renewing peer spuriously wins content ties.
    const current = await getTaskById('task-beat');
    const renewed = await updateTask('task-beat', {
      metadata: { ...current.metadata, claimedBy: 'a', claimedAt: '2026-01-01T00:00:00.000Z', leaseExpiresAt: '2026-01-01T01:00:00.000Z' }
    }, 'user', { now: T2 });
    expect(renewed.metadata.leaseExpiresAt).toBe('2026-01-01T01:00:00.000Z');
    expect(renewed.metadata.updatedAt).toBe(new Date(T1).toISOString()); // NOT bumped to T2
  });

  it('DOES bump updatedAt when a spread metadata patch actually changes a non-claim value (#1714)', async () => {
    const T0 = Date.parse('2026-06-25T00:00:00.000Z');
    const T1 = Date.parse('2026-06-25T06:00:00.000Z');
    await addTask({ description: 'meta edit', id: 'task-meta', context: 'old' }, 'user', { now: T0 });
    const current = await getTaskById('task-meta');
    // Same spread shape as the heartbeat, but context genuinely changes → real edit.
    const updated = await updateTask('task-meta', {
      metadata: { ...current.metadata, context: 'new' }
    }, 'user', { now: T1 });
    expect(updated.metadata.context).toBe('new');
    expect(updated.metadata.updatedAt).toBe(new Date(T1).toISOString());
  });

  it('preserves a legacy direct field cleared to empty string (absent-vs-cleared, #1826)', async () => {
    // `context` is a LEGACY_DIRECT_FIELD. Clearing it to "" is an intentional edit
    // and must persist as "" — the `|| undefined` form mapped "" to undefined and
    // the cleanup pass then deleted the key, conflating "cleared" with "absent".
    await addTask({ description: 'ctx', id: 'task-ctx', context: 'original context' }, 'user');
    const updated = await updateTask('task-ctx', { context: '' }, 'user');
    expect(updated.metadata.context).toBe('');
    // And it survives a round-trip through markdown serialization.
    const reloaded = await getTaskById('task-ctx');
    expect(reloaded.metadata.context).toBe('');
  });

  it('still drops a legacy direct field set to null', async () => {
    await addTask({ description: 'ctx2', id: 'task-ctx2', context: 'original' }, 'user');
    const updated = await updateTask('task-ctx2', { context: null }, 'user');
    expect(updated.metadata.context).toBeUndefined();
  });

  it('returns an error object when the task id is absent', async () => {
    await addTask({ description: 'present' }, 'user');
    const result = await updateTask('task-missing', { status: 'completed' }, 'user');
    expect(result.error).toBe('Task not found');
  });
});

describe('cosTaskStore collection selection', () => {
  it.each([
    ['add', () => addTask({ description: 'Unexpected task' }, 'cos')],
    ['update', () => updateTask('sys-example', { description: 'Unexpected edit' }, 'cos')],
    ['delete', () => deleteTask('sys-example', ['user', 'internal'])],
    ['merge', () => mergePeerTasks('cos', [{ id: 'sys-example', description: 'Unexpected peer edit' }])],
  ])('rejects an invalid %s selector without changing either task queue', async (_name, mutate) => {
    await addTask({ description: 'User task', id: 'task-example' });
    await addTask({ description: 'Internal task', id: 'sys-example', approvalRequired: true }, 'internal');
    const before = [await stored('user'), await stored('internal')];
    mock.events = [];

    await expect(mutate()).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

    expect([await stored('user'), await stored('internal')]).toEqual(before);
    expect(mock.events).toEqual([]);
  });
});

describe('cosTaskStore.deleteTask', () => {
  it('removes the task and emits tasks:changed deleted', async () => {
    const created = await addTask({ description: 'del', id: 'task-del' }, 'user');
    const result = await deleteTask(created.id, 'user');
    expect(result.success).toBe(true);
    const { tasks } = await getUserTasks();
    expect(tasks).toHaveLength(0);
    expect(mock.events.some(e => e.name === 'tasks:changed' && e.payload.action === 'deleted')).toBe(true);
  });

  it('returns an error when the task is absent', async () => {
    await addTask({ description: 'keep' }, 'user');
    expect((await deleteTask('nope', 'user')).error).toBe('Task not found');
  });
});

describe('cosTaskStore.reorderTasks', () => {
  it('reorders by id and appends any not listed', async () => {
    await addTask({ description: 'one', id: 'task-1' }, 'user');
    await addTask({ description: 'two', id: 'task-2' }, 'user');
    await addTask({ description: 'three', id: 'task-3' }, 'user');
    const result = await reorderTasks(['task-3', 'task-1']);
    expect(result.success).toBe(true);
    expect(result.order).toEqual(['task-3', 'task-1', 'task-2']);
    expect(mock.events.some(e => e.name === 'tasks:changed' && e.payload.action === 'reordered')).toBe(true);
  });
});

describe('cosTaskStore.approveTask', () => {
  it('flips approvalRequired→false / autoApproved→true and emits approved', async () => {
    await addTask({ description: 'need approve', id: 'sys-ap', approvalRequired: true }, 'internal');
    const approved = await approveTask('sys-ap');
    expect(approved.approvalRequired).toBe(false);
    expect(approved.autoApproved).toBe(true);
    expect(mock.events.some(e => e.name === 'tasks:changed' && e.payload.action === 'approved')).toBe(true);
  });

  it('bumps the updatedAt LWW stamp on approval (approval is content) (#1714)', async () => {
    const T0 = Date.parse('2026-06-25T00:00:00.000Z');
    const T1 = Date.parse('2026-06-25T06:00:00.000Z');
    await addTask({ description: 'need approve', id: 'sys-ap2', approvalRequired: true }, 'internal', { now: T0 });
    const approved = await approveTask('sys-ap2', { now: T1 });
    expect(approved.metadata.updatedAt).toBe(new Date(T1).toISOString());
    expect(removeByMetadata).toHaveBeenCalledWith('taskId', 'sys-ap2');
  });

  it('rejects a task that does not require approval', async () => {
    await addTask({ description: 'auto', id: 'sys-auto', approvalRequired: false }, 'internal');
    expect(await approveTask('sys-auto')).toEqual({ error: 'Task does not require approval', code: 'APPROVAL_NOT_REQUIRED' });
  });

  it('returns an error when the task is in neither queue', async () => {
    expect(await approveTask('sys-x')).toEqual({ error: 'Task not found', code: 'NOT_FOUND' });
  });

  it('releases a USER row that holds for approval, so the hold is not a zombie', async () => {
    // A user row the importer had to RECOVER is withheld from the unattended spawn
    // and keeps that hold (#7300, #7367). Nothing else in the product can clear it:
    // `updateTask` carries the flags through untouched, so without this the row
    // stays pending forever.
    await seed('user', [{ id: 'task-held', description: 'legacy user row', status: 'pending', priority: 'URGENT', approvalRequired: true, autoApproved: false, metadata: { prompt: 'payload' } }]);

    const held = (await getUserTasks()).tasks[0];
    expect(held.approvalRequired).toBe(true);

    const approved = await approveTask('task-held');

    expect(approved.approvalRequired).toBe(false);
    expect(approved.autoApproved).toBe(true);
    expect(approved.metadata.prompt).toBe('payload');
    expect(mock.events.some(e => e.name === 'tasks:changed' && e.payload.action === 'approved' && e.payload.type === 'user')).toBe(true);
    // And the release is persisted: the stored row carries no hold.
    __resetTaskCache();
    expect((await getUserTasks()).tasks[0].approvalRequired).toBe(false);
  });
});

describe('cosTaskStore — a repaired task is returned exactly as it is persisted (#7239)', () => {
  // The markdown store can only represent five statuses and four priorities, and
  // every write rewrites the whole file. Repairing only inside
  // storedForm would write one thing and hand back another, so every
  // consumer of the return value / `tasks:changed` would read the pre-repair
  // status until something re-read the file.
  it('updateTask returns the parked status, not the unrepresentable one it was given', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const created = await addTask({ description: 'work worth keeping' }, 'user');
    const updated = await updateTask(created.id, { status: 'archived' }, 'user');
    warn.mockRestore();

    expect(updated.status).toBe('blocked');
    expect(updated.metadata.unrepresentableStatus).toBe('archived');
    // And a fresh read of the file agrees with what the call returned.
    expect(await getTaskById(created.id)).toMatchObject({
      status: updated.status,
      metadata: expect.objectContaining({ unrepresentableStatus: 'archived' }),
    });
  });

  it('addTask returns the coerced priority for a producer that bypasses the route schema', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const created = await addTask({ description: 'urgent-ish', priority: 'URGENT' }, 'user');
    warn.mockRestore();

    expect(created.priority).toBe('MEDIUM');
    expect((await getTaskById(created.id)).priority).toBe('MEDIUM');
  });
});

it('creates a fresh extended task rather than reviving a parked historical checkpoint', async () => {
  const legacy = await addTask({ id: 'sys-legacy-audit', description: 'Audit example', status: 'blocked', metadata: { app: 'example', auditDepth: 'deep', deepAuditId: 'historic', blockedCategory: 'deep-audit-partial', existingBranch: 'cos/preserved' } }, 'internal', { raw: true });
  const fresh = await addTask({ id: 'sys-extended-audit', description: 'Audit example', metadata: { app: 'example', auditDepth: 'deep', auditWorkflow: 'extended-v1' } }, 'internal', { raw: true });
  expect(fresh.duplicate).not.toBe(true);
  expect(fresh.id).not.toBe(legacy.id);
  expect((await getTaskById(legacy.id)).metadata).toMatchObject({ deepAuditId: 'historic', existingBranch: 'cos/preserved' });
  expect(await reviveBlockedTask(legacy.id, {}, 'internal')).toMatchObject({ error: expect.stringContaining('read-only') });
  expect((await getTaskById(legacy.id)).status).toBe('blocked');
});


it('preserves custom Deep workflow through projection and non-raw persistence', async () => {
  const { generatedJobTaskFields } = await import('../../lib/autonomousJobTask.js');
  const legacy = await addTask({ id: 'sys-old-custom', description: 'Custom deep audit', status: 'blocked', metadata: { app: 'example', auditDepth: 'deep', deepAuditId: 'historic', existingBranch: 'cos/preserved' } }, 'internal', { raw: true });
  const fields = generatedJobTaskFields({ description: 'Custom deep audit', metadata: { app: 'example', auditDepth: 'deep', auditWorkflow: 'extended-v1', provider: 'codex', model: 'gpt-6-astra', effort: 'medium', openPR: true, useWorktree: true } });
  const fresh = await addTask(fields, 'internal');
  expect(fresh.duplicate).not.toBe(true);
  expect((await getTaskById(fresh.id)).metadata).toMatchObject({ auditDepth: 'deep', auditWorkflow: 'extended-v1', provider: 'codex', model: 'gpt-6-astra', effort: 'medium', openPR: true, useWorktree: true });
  expect((await getTaskById(legacy.id)).metadata).toMatchObject({ deepAuditId: 'historic', existingBranch: 'cos/preserved' });
  await expect(addTask(generatedJobTaskFields({ metadata: { auditDepth: 'deep', deepAuditId: 'historic' } }), 'internal')).rejects.toThrow('read-only');
});

it('round-trips the server-owned audit disposition contract through persisted task metadata', async () => {
  const created = await addTask({ id: 'sys-audit-disposition-example', description: 'Audit example boundaries',
    metadata: { app: 'example', analysisType: 'security', fileIssues: false, auditDispositionVersion: 1 } }, 'internal', { raw: true });
  const reloaded = await getTaskById(created.id);
  expect(reloaded.metadata).toMatchObject({ analysisType: 'security', auditDispositionVersion: 1, fileIssues: false });
});

// Completed history older than the working set. The queues are rows in one table:
// open tasks and recent/newest completed ones are the working set every poller
// reads; the rest stays reachable by id and by paged history, and must keep working
// for edit, reopen, delete and peer merge without being pulled back wholesale.
describe('server-owned checkout repair completion contract', () => {
  it('binds the persisted task id, survives round trips, and refuses caller-created or edited proof', async () => {
    const baseline = { version: 1, taskId: 'pending', instanceId: 'example-instance', repoPath: '/example/repo',
      origin: 'https://github.com/example/PortOS.git', head: 'a'.repeat(40), files: [] };
    const task = await addTask({ description: 'Repair checkout', app: 'portos-default', useWorktree: false }, 'internal', { repoRepairContract: baseline });
    const contract = { ...baseline, taskId: task.id };
    expect((await getCosTasks()).tasks.find(row => row.id === task.id).metadata.repoRepairContract).toEqual(contract);
    expect(await updateTask(task.id, { metadata: { repoRepairContract: { ...contract, head: 'b'.repeat(40) } } }, 'internal'))
      .toMatchObject({ error: expect.stringContaining('server-owned') });
    const spoof = await addTask({ id: 'sys-spoof', status: 'pending', description: 'Spoofed repair', metadata: { repoRepairContract: contract } }, 'internal', { raw: true });
    expect(spoof.metadata).not.toHaveProperty('repoRepairContract');
    expect(await updateTask(spoof.id, { metadata: { repoRepairContract: contract } }, 'internal'))
      .toMatchObject({ error: expect.stringContaining('server-owned') });
    expect(await updateTask(task.id, { status: 'in_progress', metadata: { repoRepairContract: contract, totalSpawnCount: 1 } }, 'internal'))
      .toMatchObject({ metadata: { repoRepairContract: contract } });
  });

  it('only accepts the shared conflict target from the server and binds it to the new task', async () => {
    const target = { version: 1, instanceId: 'example-instance', repoPath: '/example/repo',
      gitDir: '/example/repo/.git', originFingerprint: 'a'.repeat(64), branch: 'main' };
    const task = await addTask({ description: 'Resolve shared checkout', targetInstanceId: target.instanceId,
      metadata: { gitConflictResolution: true } }, 'internal', { gitConflictTarget: target });
    const binding = { ...target, taskId: task.id };
    expect((await getTaskById(task.id)).metadata).toMatchObject({
      gitConflictTarget: binding, targetInstanceId: target.instanceId, gitConflictResolution: true,
    });
    const spoof = await addTask({ description: 'Spoof shared checkout target', metadata: { gitConflictTarget: binding } }, 'internal');
    expect(spoof.metadata).not.toHaveProperty('gitConflictTarget');
    expect(await updateTask(spoof.id, { metadata: { gitConflictTarget: binding } }, 'internal'))
      .toMatchObject({ error: expect.stringContaining('server-owned') });
    expect(await updateTask(task.id, { metadata: { gitConflictTarget: { ...binding, branch: 'other' } } }, 'internal'))
      .toMatchObject({ error: expect.stringContaining('immutable') });
  });
});
