import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  repository,
  persistPrWatcherState,
  mock,
  getUserTasks,
  getCosTasks,
  getTaskById,
  addTask,
  updateTask,
  reviveBlockedTask,
  blockedFailureAgeMs,
  isReapableBlockedFailure,
  isReapableInvestigation,
  sweepResolvedFailureTasks,
  reconcileLegacyForgeMaintenanceTasks,
  activeAgents,
  runnerAgents,
  seed,
  stored,
} from './cosTaskStore.testFixtures.js';
import { LEGACY_FORGE_MAINTENANCE_REASON } from '../../lib/forgeMaintenanceTasks.js';

// The spawn budget is one counter. It guards provider spend, so the store, not
// each caller's task snapshot, decides what a write may do to it.
describe('monotonic spawn counter', () => {
  const dispatch = (count, at) => ({ status: 'in_progress', metadata: { totalSpawnCount: count,
    claimedBy: 'instance-example', claimedAt: at, lastSpawnedAt: at } });

  it('keeps the stored count when a stale completion carries a lower one, and lowers it only on an explicit reset', async () => {
    const fresh = await addTask({ id: 'sys-counter', description: 'Counter fixture' }, 'internal');
    await updateTask(fresh.id, dispatch(1, '2026-01-01T00:00:00.000Z'), 'internal');
    await updateTask(fresh.id, { status: 'pending' }, 'internal');
    const second = await updateTask(fresh.id, dispatch(2, '2026-01-02T00:00:00.000Z'), 'internal');
    expect(second.metadata.totalSpawnCount).toBe(2);
    // The second run completes from the snapshot it was handed before its own
    // dispatch was persisted, replaying the first dispatch's count.
    const stale = await updateTask(fresh.id, { status: 'blocked', metadata: { ...fresh.metadata, totalSpawnCount: 1, failureCount: 3 } }, 'internal');
    expect(stale).toMatchObject({ status: 'blocked', metadata: { totalSpawnCount: 2, failureCount: 3 } });
    // Clearing, zeroing and garbage are refused the same way.
    for (const lower of [undefined, null, 0, '1', 'not-a-count', -1, 1.5]) {
      const kept = await updateTask(fresh.id, { metadata: { totalSpawnCount: lower } }, 'internal');
      expect(kept.metadata.totalSpawnCount).toBe(2);
    }
    expect((await stored('internal')).find(row => row.id === fresh.id).metadata.totalSpawnCount).toBe(2);
    const refunded = await updateTask(fresh.id, { metadata: { totalSpawnCount: 1 } }, 'internal', { spawnBudgetOperation: { kind: 'reset' } });
    expect(refunded.metadata.totalSpawnCount).toBe(1);
    const reset = await reviveBlockedTask(fresh.id, {}, 'internal');
    expect(reset.status).toBe('pending');
    expect(reset.metadata.totalSpawnCount).toBeUndefined();
    expect((await stored('internal')).find(row => row.id === fresh.id).metadata.totalSpawnCount).toBeUndefined();
  });

  it('raises the count across the number and text forms, and never rewrites an equal one', async () => {
    await seed('user', [{ id: 'task-legacy-count', status: 'pending', priority: 'MEDIUM', description: 'Legacy row', metadata: { totalSpawnCount: '2' } }]);
    // A row written before #16407 holds the count as text; an equal number is not an edit.
    expect((await updateTask('task-legacy-count', { metadata: { totalSpawnCount: 2 } }, 'user')).metadata.totalSpawnCount).toBe('2');
    expect((await updateTask('task-legacy-count', { metadata: { totalSpawnCount: 3 } }, 'user')).metadata.totalSpawnCount).toBe(3);
    expect((await updateTask('task-legacy-count', { metadata: { totalSpawnCount: '3' } }, 'user')).metadata.totalSpawnCount).toBe(3);
    expect((await updateTask('task-legacy-count', { metadata: { totalSpawnCount: '4' } }, 'user')).metadata.totalSpawnCount).toBe('4');
  });

  it('charges exactly one spawn when two dispatches race from the same task snapshot', async () => {
    await addTask({ id: 'sys-race', description: 'Race fixture' }, 'internal');
    await updateTask('sys-race', dispatch(1, '2026-01-01T00:00:00.000Z'), 'internal');
    const queued = await updateTask('sys-race', { status: 'pending' }, 'internal');
    const claim = at => updateTask(queued.id, { status: 'in_progress', metadata: { ...queued.metadata, ...dispatch(2, at).metadata } }, 'internal',
      { expectedStatus: 'pending', expectedTask: { metadata: queued.metadata } });
    const results = await Promise.all([claim('2026-01-02T00:00:00.000Z'), claim('2026-01-02T00:00:00.001Z')]);
    expect(results.filter(result => result.statusChanged)).toHaveLength(1);
    const winner = results.find(result => !result.statusChanged);
    expect(await getTaskById(queued.id)).toMatchObject({ status: 'in_progress',
      metadata: { totalSpawnCount: 2, lastSpawnedAt: winner.metadata.lastSpawnedAt } });
    // The loser's late write, built from the snapshot both racers read, refunds nothing.
    const late = await updateTask(queued.id, { status: 'pending', metadata: { ...queued.metadata } }, 'internal');
    expect(late.metadata.totalSpawnCount).toBe(2);
  });

  it('drops the retired proof metadata on the next write of a task and never stores a supplied one', async () => {
    const retired = { spawnBudgetProof: { version: 1, epoch: '11111111-1111-4111-8111-111111111111', baseline: 0, dispatch: null, history: [] },
      spawnBudgetReconciledHold: true };
    await seed('internal', [
      { id: 'sys-retired', status: 'pending', priority: 'MEDIUM', description: 'Stored before the proof was removed', metadata: { ...retired, totalSpawnCount: 1 } },
      { id: 'sys-untouched', status: 'pending', priority: 'MEDIUM', description: 'Not written yet', metadata: { ...retired } },
    ]);
    const saved = await updateTask('sys-retired', { priority: 'HIGH' }, 'internal');
    expect(saved.metadata).toEqual({ totalSpawnCount: 1, updatedAt: expect.any(String) });
    const supplied = await updateTask('sys-retired', { metadata: { ...retired } }, 'internal');
    expect(supplied.metadata).not.toHaveProperty('spawnBudgetProof');
    expect(supplied.metadata).not.toHaveProperty('spawnBudgetReconciledHold');
    const rows = await stored('internal');
    expect(rows.find(row => row.id === 'sys-retired').metadata).toEqual(supplied.metadata);
    // No migration: a row nothing has written keeps its inert keys.
    expect(rows.find(row => row.id === 'sys-untouched').metadata).toEqual(retired);
    const added = await addTask({ id: 'sys-intake', description: 'Intake fixture', status: 'pending', metadata: { ...retired, context: 'ctx' } }, 'internal', { raw: true });
    expect(added.metadata).toEqual({ context: 'ctx' });
  });

  // Finalization fences its task write with the receipt its dispatch bound. A run
  // that was replaced completes late against a task that is no longer its own.
  it('admits a run\'s completion write only while it is still the task\'s latest dispatch', async () => {
    const { completionDispatchFence } = await import('../agent/agentCompletionTaskHandoff.js');
    const fresh = await addTask({ id: 'sys-fence', description: 'Fence fixture' }, 'internal');
    const run = (id, saved, status) => (mock.state.agents[id] = { id, taskId: fresh.id, status, startedAt: `${id}-start`,
      metadata: { completionTaskDispatch: { taskId: fresh.id, taskType: 'internal',
        expected: ['claimedBy', 'claimedAt', 'lastSpawnedAt', 'totalSpawnCount'].map(key => [key, saved.metadata[key]]) } } });
    const first = run('agent-first', await updateTask(fresh.id, dispatch(1, '2026-01-01T00:00:00.000Z'), 'internal'), 'completed');
    await updateTask(fresh.id, { status: 'pending' }, 'internal');
    const second = run('agent-second', await updateTask(fresh.id, dispatch(2, '2026-01-02T00:00:00.000Z'), 'internal'), 'running');
    const complete = agent => updateTask(fresh.id, { status: 'completed', metadata: { totalSpawnCount: 1 } }, 'internal', completionDispatchFence(agent));

    expect(await complete(first)).toMatchObject({ statusChanged: true, task: { status: 'in_progress' } });
    // Not merely because the second run is live: the task carries its spawn stamp now.
    second.status = 'completed';
    expect(await complete(first)).toMatchObject({ statusChanged: true, task: { status: 'in_progress' } });
    // A third owner starting without a dispatch write yet still holds off the second run.
    runnerAgents.set('agent-third', { taskId: fresh.id });
    expect(await complete(second)).toMatchObject({ statusChanged: true });
    runnerAgents.clear();
    expect(await complete(second)).toMatchObject({ status: 'completed', metadata: { totalSpawnCount: 2 } });
    expect(await complete(second)).toMatchObject({ statusChanged: true, task: { status: 'completed' } });
    // A run with no receipt (an unpersisted scheduled job) is not fenced.
    expect(completionDispatchFence({ id: 'agent-jobless', metadata: {} })).toBeNull();
  });
});

it('resets a pending spawn budget only while the captured task and owner remain unchanged', async () => {
  await seed('user', [{ id: 'task-reset-proof', status: 'pending', priority: 'MEDIUM', description: 'Retained work', metadata: {
    totalSpawnCount: '2', failureCount: '3', lastSpawnedAt: '2026-01-01T00:00:00.000Z',
  } }]);
  const task = await getTaskById('task-reset-proof');
  const options = { expectedStatus: 'pending', expectedTask: { description: task.description, priority: task.priority, metadata: task.metadata },
    recoveryOwner: { id: 'explicit-spawn-budget-reset', startedAt: null, requireInactive: true },
    spawnBudgetOperation: { kind: 'reset', requireInactive: true } };
  mock.state.agents['agent-live'] = { id: 'agent-live', taskId: task.id, status: 'running' };
  expect(await updateTask(task.id, { metadata: { totalSpawnCount: undefined } }, 'user', options)).toMatchObject({ statusChanged: true });
  expect(await getTaskById(task.id)).toEqual(task);
  delete mock.state.agents['agent-live'];
  await updateTask(task.id, { metadata: { claimedBy: 'peer', leaseExpiresAt: '2999-01-01T00:00:00.000Z' } }, 'user');
  const leased = await getTaskById(task.id);
  expect(await updateTask(task.id, { metadata: { totalSpawnCount: undefined } }, 'user', {
    ...options, expectedTask: { description: leased.description, priority: leased.priority, metadata: leased.metadata },
  })).toMatchObject({ statusChanged: true });
  await updateTask(task.id, { metadata: { claimedBy: undefined, leaseExpiresAt: undefined } }, 'user');
  await updateTask(task.id, { description: 'Concurrent edit' }, 'user');
  expect(await updateTask(task.id, { metadata: { totalSpawnCount: undefined } }, 'user', options)).toMatchObject({ statusChanged: true });
  const current = await getTaskById(task.id);
  const saved = await updateTask(task.id, { metadata: { totalSpawnCount: undefined } }, 'user', {
    ...options, expectedTask: { description: current.description, priority: current.priority, metadata: current.metadata },
  });
  expect(saved.status).toBe('pending');
  expect(saved.metadata).toMatchObject({ failureCount: '3' });
  expect(saved.metadata.totalSpawnCount).toBeUndefined();
});

it('requeues an explicitly reset orphan with its retained checkout and failure count under the owner fence', async () => {
  await seed('user', [{ id: 'task-reset-orphan', status: 'in_progress', priority: 'MEDIUM', description: 'Interrupted work', metadata: {
    totalSpawnCount: '2', failureCount: '3', lastSpawnedAt: '2026-01-01T00:00:00.000Z',
  } }]);
  const task = await getTaskById('task-reset-orphan');
  mock.state.agents['agent-original'] = { id: 'agent-original', taskId: task.id, status: 'completed', startedAt: 'start', metadata: { isWorktree: true } };
  const options = { expectedStatus: 'in_progress', expectedTask: { description: task.description, priority: task.priority, metadata: task.metadata },
    recoveryOwner: { id: 'agent-original', startedAt: 'start', requireInactive: true, requireRegistered: true, expectedOwnerMetadata: { isWorktree: true } },
    spawnBudgetOperation: { kind: 'reset', requireInactive: true }, suppressDequeue: true };
  mock.state.agents['agent-other'] = { id: 'agent-other', taskId: task.id, status: 'running' };
  const patch = { status: 'pending', metadata: { totalSpawnCount: undefined, existingBranch: 'fix/example',
    resumeWorktreePath: '/fixture/worktree', resumedFromAgentId: 'agent-original' } };
  expect(await updateTask(task.id, patch, 'user', options)).toMatchObject({ statusChanged: true });
  delete mock.state.agents['agent-other'];
  mock.state.agents['agent-original'].metadata.isWorktree = false;
  expect(await updateTask(task.id, patch, 'user', options)).toMatchObject({ statusChanged: true });
  delete mock.state.agents['agent-original'];
  expect(await updateTask(task.id, patch, 'user', options)).toMatchObject({ statusChanged: true });
  mock.state.agents['agent-original'] = { id: 'agent-original', taskId: task.id, status: 'completed', startedAt: 'start', metadata: { isWorktree: true } };
  const saved = await updateTask(task.id, patch, 'user', options);
  expect(saved).toMatchObject({ status: 'pending', metadata: { failureCount: '3', existingBranch: 'fix/example',
    resumeWorktreePath: '/fixture/worktree', resumedFromAgentId: 'agent-original' } });
  expect(saved.metadata.totalSpawnCount).toBeUndefined();
  expect(mock.events.at(-1).payload.suppressDequeue).toBe(true);
});

it('preserves failure history when an explicitly reset blocked task is requeued', async () => {
  await seed('user', [{ id: 'task-reset-blocked', status: 'blocked', priority: 'MEDIUM', description: 'Blocked work', metadata: {
    totalSpawnCount: '2', failureCount: '3', lastErrorCategory: 'test-failure', lastFailureAt: '2026-01-01T00:00:00.000Z',
    blockedCategory: 'task-incomplete',
  } }]);
  const task = await getTaskById('task-reset-blocked');
  mock.state.agents['agent-original'] = { id: 'agent-original', taskId: task.id, status: 'completed', startedAt: 'start' };
  const saved = await updateTask(task.id, { status: 'pending', metadata: { totalSpawnCount: undefined, existingBranch: 'fix/example',
    resumedFromAgentId: 'agent-original' } }, 'user', {
    expectedStatus: 'blocked', expectedTask: { description: task.description, priority: task.priority, metadata: task.metadata },
    recoveryOwner: { id: 'agent-original', startedAt: 'start', requireInactive: true },
    spawnBudgetOperation: { kind: 'reset', requireInactive: true }, suppressDequeue: true, preserveRetryBudget: true,
  });
  expect(saved).toMatchObject({ status: 'pending', metadata: { failureCount: '3', lastErrorCategory: 'test-failure',
    lastFailureAt: '2026-01-01T00:00:00.000Z', existingBranch: 'fix/example', resumedFromAgentId: 'agent-original' } });
  expect(saved.metadata.totalSpawnCount).toBeUndefined();
});

describe('in-memory runner agents count as competing task owners', () => {
  afterEach(() => { activeAgents.clear(); runnerAgents.clear(); });

  it('refuses an inactive-required recovery while the owner itself still runs in memory', async () => {
    await seed('user', [{ id: 'task-inactive-mem', status: 'pending', priority: 'MEDIUM', description: 'Work', metadata: {} }]);
    const options = { recoveryOwner: { id: 'agent-owner', startedAt: null, requireInactive: true } };
    runnerAgents.set('agent-owner', { taskId: 'task-inactive-mem' });
    expect(await updateTask('task-inactive-mem', { description: 'Edit' }, 'user', options)).toMatchObject({ statusChanged: true });
    runnerAgents.clear();
    activeAgents.set('agent-owner', { task: { id: 'task-inactive-mem' } });
    expect(await updateTask('task-inactive-mem', { description: 'Edit' }, 'user', options)).toMatchObject({ statusChanged: true });
    activeAgents.clear();
    expect(await updateTask('task-inactive-mem', { description: 'Edit' }, 'user', options)).toMatchObject({ description: 'Edit' });
  });

  it('refuses a recovery-owner write while another in-memory runner holds the task', async () => {
    await seed('user', [{ id: 'task-competing-mem', status: 'pending', priority: 'MEDIUM', description: 'Work', metadata: {} }]);
    const options = { recoveryOwner: { id: 'agent-owner', startedAt: 'start' } };
    runnerAgents.set('agent-owner', { taskId: 'task-competing-mem' });
    runnerAgents.set('agent-other', { task: { id: 'task-competing-mem' } });
    expect(await updateTask('task-competing-mem', { description: 'Edit' }, 'user', options)).toMatchObject({ statusChanged: true });
    runnerAgents.delete('agent-other');
    expect(await updateTask('task-competing-mem', { description: 'Edit' }, 'user', options)).toMatchObject({ description: 'Edit' });
  });

});

it('wakes the exact local parent from a persisted completed-follow-up edit', async () => {
  const { cosEvents } = await import('./cosEvents.js');
  const { getAgentRecord } = await import('./cosAgentLifecycle.js');
  const identity = await import('../instanceIdentity.js');
  const instanceId = 'fixture-local';
  const localIdentity = vi.spyOn(identity, 'getInstanceId').mockResolvedValue(instanceId);
  const { bindCompletionRetirementEvents } = await import('../agent/agentRepoStateVerification.js');
  getAgentRecord.mockClear();
  getAgentRecord.mockResolvedValue({ id: 'original-agent', taskId: 'original-task', status: 'completed',
    metadata: { instanceId } });
  await seed('internal', [{ id: 'sys-delivery', description: 'Completed delivery', status: 'completed', priority: 'MEDIUM',
    metadata: { reviewLoopFollowUp: true, sourceAgentId: 'original-agent', sourceTaskId: 'original-task' } }]);
  const unbind = bindCompletionRetirementEvents(cosEvents);
  try {
    await updateTask('sys-delivery', { priority: 'MEDIUM' }, 'internal');
    // The listener binds the parent, then the real resume entry reads it again.
    // This completed no-cleanup record then safely stands down.
    await vi.waitFor(() => expect(getAgentRecord).toHaveBeenCalledTimes(2));
    expect(getAgentRecord.mock.calls).toEqual([['original-agent'], ['original-agent']]);
    expect((await getTaskById('sys-delivery')).status).toBe('completed');
  } finally { unbind(); localIdentity.mockRestore(); }
});

describe('forge maintenance queue recovery', () => {
  const queue = async (id, metadata, status = 'pending') => {
    await addTask({ id, description: `Maintenance ${id}`, priority: 'LOW', status: 'pending', metadata }, 'internal', { raw: true });
    if (status !== 'pending') await updateTask(id, { status }, 'internal');
  };
  const block = { blockedCategory: 'provider-config', blockedReason: LEGACY_FORGE_MAINTENANCE_REASON };

  it('recovers screened refusals and retires unscreened prompts without authorizing them', async () => {
    await queue('sys-screened', { analysisType: 'pr-watcher', forgeMaintenanceVersion: 1, ...block }, 'blocked');
    await queue('sys-old-pr', { analysisType: 'pr-watcher', app: 'example', ...block }, 'blocked');
    await queue('sys-old-issue', { analysisType: 'issue-reconcile' });
    const result = await reconcileLegacyForgeMaintenanceTasks({ instanceId: 'local' });
    expect(result).toEqual({ recovered: 1, retired: 2 });
    const tasks = (await getCosTasks()).tasks;
    expect(tasks.find(t => t.id === 'sys-screened')).toMatchObject({ status: 'pending', metadata: { forgeMaintenanceVersion: 1 } });
    expect(tasks.find(t => t.id === 'sys-screened').metadata.blockedReason).toBeUndefined();
    for (const id of ['sys-old-pr', 'sys-old-issue']) {
      expect(tasks.find(t => t.id === id)).toMatchObject({ status: 'completed', metadata: { resolution: 'superseded' } });
      expect(tasks.find(t => t.id === id).metadata.forgeMaintenanceVersion).toBeUndefined();
    }
    expect(persistPrWatcherState).toHaveBeenCalledWith('example', { activityByPr: {} });
    expect(await reconcileLegacyForgeMaintenanceTasks({ instanceId: 'local' })).toEqual({ recovered: 0, retired: 0 });
  });

  it('preserves active owners, user holds, other configuration failures, and future versions', async () => {
    mock.state.agents = { running: { taskId: 'sys-owned', status: 'running' } };
    await queue('sys-owned', { analysisType: 'pr-watcher' });
    await queue('sys-running', { analysisType: 'issue-reconcile' }, 'in_progress');
    await queue('sys-stopped', { analysisType: 'pr-watcher', blockedCategory: 'user-terminated' }, 'blocked');
    await queue('sys-config', { analysisType: 'pr-watcher', ...block, blockedReason: 'Provider unavailable' }, 'blocked');
    await queue('sys-future', { analysisType: 'pr-watcher', forgeMaintenanceVersion: 2 });
    await queue('sys-current', { analysisType: 'pr-watcher', forgeMaintenanceVersion: 1 });
    await queue('sys-peer', { analysisType: 'pr-watcher', targetInstanceId: 'peer' });
    const before = (await getCosTasks()).tasks;
    expect(await reconcileLegacyForgeMaintenanceTasks({ instanceId: 'local' })).toEqual({ recovered: 0, retired: 0 });
    expect((await getCosTasks()).tasks).toEqual(before);
  });
});

describe('cosTaskStore — stale failure-artifact reaper (#2619)', () => {
  const NOW = Date.parse('2026-06-25T12:00:00.000Z');
  const daysAgo = (n) => new Date(NOW - n * 24 * 60 * 60 * 1000).toISOString();

  describe('blockedFailureAgeMs / isReapableBlockedFailure (pure)', () => {
    const blocked = (category, blockedAt) => ({ status: 'blocked', metadata: { blockedCategory: category, blockedAt } });

    it('returns null for a non-blocked task', () => {
      expect(blockedFailureAgeMs({ status: 'pending', metadata: { blockedCategory: 'max-retries', blockedAt: daysAgo(30) } }, NOW)).toBeNull();
    });

    it('returns null when there is no blockedCategory', () => {
      expect(blockedFailureAgeMs({ status: 'blocked', metadata: { blockedAt: daysAgo(30) } }, NOW)).toBeNull();
    });

    it('leaves user-intent / open-decision categories alone', () => {
      // The workspace blocks are an open decision too: the task waits for the
      // user to fix the app's Repository Path, so auto-completing it at 14 days
      // would silently retire work nobody decided to drop.
      // `provider-config` is the same shape: an `api`-only provider can't run an
      // agent, and only the user can fix that — so a 14-day flip to `completed`
      // would report undropped work as done and federate that lie to every peer.
      for (const cat of ['user-terminated', 'agent-paused', 'challenge-escalation', 'app-unresolved', 'workspace-invalid', 'provider-config']) {
        expect(blockedFailureAgeMs(blocked(cat, daysAgo(30)), NOW)).toBeNull();
        expect(isReapableBlockedFailure(blocked(cat, daysAgo(30)), { now: NOW })).toBe(false);
      }
    });

    it('computes age from blockedAt and reaps only past the threshold', () => {
      expect(blockedFailureAgeMs(blocked('max-retries', daysAgo(20)), NOW)).toBe(20 * 24 * 60 * 60 * 1000);
      expect(isReapableBlockedFailure(blocked('max-retries', daysAgo(20)), { now: NOW })).toBe(true);
      expect(isReapableBlockedFailure(blocked('max-retries', daysAgo(10)), { now: NOW })).toBe(false);
    });

    it('falls back to lastFailureAt then updatedAt when blockedAt is absent', () => {
      expect(blockedFailureAgeMs({ status: 'blocked', metadata: { blockedCategory: 'max-spawns', lastFailureAt: daysAgo(20) } }, NOW)).toBe(20 * 24 * 60 * 60 * 1000);
      expect(blockedFailureAgeMs({ status: 'blocked', metadata: { blockedCategory: 'max-spawns', updatedAt: daysAgo(20) } }, NOW)).toBe(20 * 24 * 60 * 60 * 1000);
    });

    it('never reaps an undated block (cannot prove it is old)', () => {
      expect(blockedFailureAgeMs({ status: 'blocked', metadata: { blockedCategory: 'max-retries' } }, NOW)).toBeNull();
      expect(isReapableBlockedFailure({ status: 'blocked', metadata: { blockedCategory: 'max-retries', blockedAt: 'not-a-date' } }, { now: NOW })).toBe(false);
    });
  });

  describe('isReapableInvestigation (pure)', () => {
    const investigation = (overrides = {}) => ({
      status: 'pending',
      description: '[Auto] Investigate agent failure [fp]: boom',
      metadata: { isInvestigation: true, affectedTasks: ['task-a'] },
      ...overrides
    });

    it('reaps when every originating task is completed or gone', () => {
      const byId = new Map([['task-a', { id: 'task-a', status: 'completed' }]]);
      expect(isReapableInvestigation(investigation(), byId)).toBe(true);
      // absent origin (already reaped/deleted) also counts as resolved
      expect(isReapableInvestigation(investigation(), new Map())).toBe(true);
    });

    it('never reaps an in-progress investigation, even when its origins are all completed', () => {
      const byId = new Map([['task-a', { id: 'task-a', status: 'completed' }]]);
      expect(isReapableInvestigation(investigation({ status: 'in_progress' }), byId)).toBe(false);
    });

    it('does not reap while any originating task is still live', () => {
      const byId = new Map([['task-a', { id: 'task-a', status: 'blocked' }]]);
      expect(isReapableInvestigation(investigation(), byId)).toBe(false);
    });

    it('detects investigations by the legacy headline when the marker is absent', () => {
      const legacy = { status: 'pending', description: '[Auto] Investigate agent failure: legacy', metadata: { affectedTasks: ['task-a'] } };
      expect(isReapableInvestigation(legacy, new Map())).toBe(true);
    });

    it('leaves a non-investigation task and an already-completed investigation alone', () => {
      expect(isReapableInvestigation({ status: 'pending', description: 'ordinary', metadata: {} }, new Map())).toBe(false);
      expect(isReapableInvestigation(investigation({ status: 'completed' }), new Map())).toBe(false);
    });

    it('leaves a linkless investigation alone (cannot prove its cause is resolved)', () => {
      expect(isReapableInvestigation(investigation({ metadata: { isInvestigation: true } }), new Map())).toBe(false);
    });
  });

  describe('sweepResolvedFailureTasks (orchestration)', () => {
    it('flips a stale failure-blocked task to completed with an auto-expired marker, not deletion', async () => {
      await addTask({ description: 'failed thing', id: 'task-old', priority: 'HIGH' }, 'user', { now: NOW });
      await updateTask('task-old', { status: 'blocked', metadata: { blockedCategory: 'max-retries', blockedAt: daysAgo(20) } }, 'user', { now: NOW });
      mock.events = [];
      const res = await sweepResolvedFailureTasks({ now: NOW });
      expect(res).toMatchObject({ reaped: 1, staleBlocks: 1, investigations: 0 });
      const after = await getUserTasks();
      const task = after.tasks.find(t => t.id === 'task-old');
      expect(task).toBeTruthy(); // NOT deleted — federation-safe
      expect(task.status).toBe('completed');
      expect(task.metadata.resolution).toBe('auto-expired');
      expect(task.metadata.autoExpiredReason).toBe('stale-failure-block');
      // Leaving-blocked clears the failure metadata (existing updateTask behavior).
      expect(task.metadata.blockedCategory).toBeUndefined();
    });

    it('leaves a fresh failure block and a user-terminated block untouched', async () => {
      await addTask({ description: 'fresh', id: 'task-fresh', priority: 'LOW' }, 'user', { now: NOW });
      await updateTask('task-fresh', { status: 'blocked', metadata: { blockedCategory: 'max-retries', blockedAt: daysAgo(3) } }, 'user', { now: NOW });
      await addTask({ description: 'stopped', id: 'task-stop', priority: 'LOW' }, 'user', { now: NOW });
      await updateTask('task-stop', { status: 'blocked', metadata: { blockedCategory: 'user-terminated', blockedAt: daysAgo(60) } }, 'user', { now: NOW });
      const res = await sweepResolvedFailureTasks({ now: NOW });
      expect(res.reaped).toBe(0);
      const after = await getUserTasks();
      expect(after.tasks.find(t => t.id === 'task-fresh').status).toBe('blocked');
      expect(after.tasks.find(t => t.id === 'task-stop').status).toBe('blocked');
    });

    // A provider-config block never self-revives — it waits for the user to add a
    // CLI provider — so the reaper must leave it alone no matter how old it gets.
    // Flipping it to `completed` with `resolution: 'auto-expired'` would report
    // work nobody dropped as done, and federate that to every peer (#6193).
    it.each(['task-approval', 'task-recovery-exhausted'])('preserves the checkout and human decision for stale %s', async blockedCategory => {
      await addTask({ description: 'delivery decision', id: 'task-decision', priority: 'HIGH' }, 'user', { now: NOW });
      await updateTask('task-decision', { metadata: { existingBranch: 'fix/retained', resumedFromAgentId: 'agent-old', resumeWorktreePath: '/example/retained' } }, 'user', { now: NOW });
      await updateTask('task-decision', { status: 'blocked', metadata: { blockedCategory, blockedAt: daysAgo(90) } }, 'user', { now: NOW });
      expect((await sweepResolvedFailureTasks({ now: NOW })).reaped).toBe(0);
      const retained = await getTaskById('task-decision');
      expect(retained.status).toBe('blocked');
      expect(retained.metadata).toMatchObject({ existingBranch: 'fix/retained', resumedFromAgentId: 'agent-old', resumeWorktreePath: '/example/retained' });
    });

    it('never auto-expires a provider-config block, however stale', async () => {
      await addTask({ description: 'api-only provider pinned', id: 'task-pc-old', priority: 'HIGH' }, 'user', { now: NOW });
      await updateTask('task-pc-old', { status: 'blocked', metadata: { blockedCategory: 'provider-config', blockedAt: daysAgo(90) } }, 'user', { now: NOW });
      const res = await sweepResolvedFailureTasks({ now: NOW });
      expect(res.reaped).toBe(0);
      expect(res.staleBlocks).toBe(0);
      const task = (await getUserTasks()).tasks.find(t => t.id === 'task-pc-old');
      expect(task.status).toBe('blocked');
      expect(task.metadata.blockedCategory).toBe('provider-config');
      expect(task.metadata.resolution).toBeUndefined();
      expect(task.metadata.autoExpiredReason).toBeUndefined();
    });

    it('flips an investigation whose originating task has completed', async () => {
      await addTask({ description: 'origin work', id: 'task-origin', priority: 'HIGH' }, 'user', { now: NOW });
      await updateTask('task-origin', { status: 'completed' }, 'user', { now: NOW });
      await addTask({
        description: '[Auto] Investigate agent failure [fp]: boom',
        id: 'sys-inv',
        isInvestigation: true,
        affectedTasks: ['task-origin']
      }, 'internal', { now: NOW });
      const res = await sweepResolvedFailureTasks({ now: NOW });
      expect(res).toMatchObject({ reaped: 1, investigations: 1 });
      const after = await getCosTasks();
      const inv = after.tasks.find(t => t.id === 'sys-inv');
      expect(inv.status).toBe('completed');
      expect(inv.metadata.autoExpiredReason).toBe('investigation-resolved');
    });

    it('keeps an investigation whose originating task is still blocked', async () => {
      await addTask({ description: 'origin still broken', id: 'task-origin2', priority: 'HIGH' }, 'user', { now: NOW });
      await updateTask('task-origin2', { status: 'blocked', metadata: { blockedCategory: 'max-retries', blockedAt: daysAgo(1) } }, 'user', { now: NOW });
      await addTask({
        description: '[Auto] Investigate agent failure [fp]: boom',
        id: 'sys-inv2',
        isInvestigation: true,
        affectedTasks: ['task-origin2']
      }, 'internal', { now: NOW });
      const res = await sweepResolvedFailureTasks({ now: NOW });
      expect(res.reaped).toBe(0);
      const after = await getCosTasks();
      expect(after.tasks.find(t => t.id === 'sys-inv2').status).toBe('pending');
    });

    it('leaves an in-progress investigation running even after its origin completes', async () => {
      await addTask({ description: 'origin fixed by hand', id: 'task-origin3', priority: 'HIGH' }, 'user', { now: NOW });
      await addTask({
        description: '[Auto] Investigate agent failure [fp]: running',
        id: 'sys-running',
        isInvestigation: true,
        affectedTasks: ['task-origin3']
      }, 'internal', { now: NOW });
      await updateTask('sys-running', { status: 'in_progress' }, 'internal', { now: NOW });
      await updateTask('task-origin3', { status: 'completed' }, 'user', { now: NOW });
      const res = await sweepResolvedFailureTasks({ now: NOW });
      expect(res.reaped).toBe(0);
      const after = await getCosTasks();
      expect(after.tasks.find(t => t.id === 'sys-running').status).toBe('in_progress');
    });

    it('does not auto-expire a target that was revived before taking the sweep lock', async () => {
      await addTask({ description: 'stale one', id: 'task-race1', priority: 'HIGH' }, 'user', { now: NOW });
      await addTask({ description: 'stale two', id: 'task-race2', priority: 'HIGH' }, 'user', { now: NOW });
      for (const id of ['task-race1', 'task-race2']) {
        await updateTask(id, { status: 'blocked', metadata: { blockedCategory: 'max-retries', blockedAt: daysAgo(20) } }, 'user', { now: NOW });
      }
      // A resume queued ahead of the sweep commits after the candidate scan.
      mock.beforeLock = async () => {
        const tasks = await stored('user');
        await seed('user', tasks.map(task => (task.id === 'task-race2' ? { ...task, status: 'in_progress' } : task)));
      };
      const res = await sweepResolvedFailureTasks({ now: NOW });
      expect(res).toMatchObject({ reaped: 1, staleBlocks: 1 });
      const after = await getUserTasks();
      const statuses = after.tasks.filter(t => t.id.startsWith('task-race')).map(t => t.status).sort();
      expect(statuses).toEqual(['completed', 'in_progress']);
    });

    it('does not reap an investigation after its completed origin is resumed between flips', async () => {
      await addTask({ description: 'stale failure', id: 'task-race-origin-block', priority: 'HIGH' }, 'user', { now: NOW });
      await updateTask('task-race-origin-block', {
        status: 'blocked', metadata: { blockedCategory: 'max-retries', blockedAt: daysAgo(20) },
      }, 'user', { now: NOW });
      await addTask({ description: 'completed origin', id: 'task-race-origin', priority: 'HIGH' }, 'user', { now: NOW });
      await updateTask('task-race-origin', { status: 'completed' }, 'user', { now: NOW });
      await addTask({
        description: '[Auto] Investigate agent failure [race]: origin was completed',
        id: 'sys-race-origin-investigation',
        isInvestigation: true,
        affectedTasks: ['task-race-origin'],
      }, 'internal', { now: NOW });

      // Another process resumes the origin after the user batch commits.
      // The internal save must reject its stale origin queue version.
      mock.afterWrite = async (source) => {
        if (source !== 'user') return false;
        const tasks = await stored('user');
        await seed('user', tasks.map(task => (task.id === 'task-race-origin' ? { ...task, status: 'pending' } : task)));
        return true;
      };

      const result = await sweepResolvedFailureTasks({ now: NOW });
      expect(result).toMatchObject({ reaped: 1, staleBlocks: 1, investigations: 0 });
      expect((await getCosTasks()).tasks.find(task => task.id === 'sys-race-origin-investigation').status).toBe('pending');
    });

    it.each([
      ['blockedAt', new Date(NOW).toISOString()],
      ['blockedCategory', 'provider-config'],
    ])('preserves a new blocked episode when %s changes after the reaper snapshot', async (key, value) => {
      for (const id of ['task-episode1', 'task-episode2']) {
        await addTask({ description: `failure episode ${id}`, id, priority: 'HIGH' }, 'user', { now: NOW });
        await updateTask(id, {
          status: 'blocked', metadata: { blockedCategory: 'max-retries', blockedAt: daysAgo(20) },
        }, 'user', { now: NOW });
      }
      mock.beforeLock = async () => {
        // The fresh failure or user-decision hold keeps the same status.
        const tasks = await stored('user');
        await seed('user', tasks.map(task => (task.id === 'task-episode2'
          ? { ...task, metadata: { ...task.metadata, [key]: value } }
          : task)));
      };
      expect(await sweepResolvedFailureTasks({ now: NOW })).toMatchObject({ reaped: 1, staleBlocks: 1 });
      const tasks = (await getUserTasks()).tasks;
      const held = tasks.find(task => task.status === 'blocked');
      expect(held.metadata[key]).toBe(value);
      expect(held.metadata.resolution).toBeUndefined();
    });

    it('bounds the number of flips per sweep to the limit', async () => {
      for (let i = 0; i < 4; i++) {
        await addTask({ description: `old ${i}`, id: `task-b${i}`, priority: 'LOW' }, 'user', { now: NOW });
        await updateTask(`task-b${i}`, { status: 'blocked', metadata: { blockedCategory: 'max-retries', blockedAt: daysAgo(20) } }, 'user', { now: NOW });
      }
      const res = await sweepResolvedFailureTasks({ now: NOW, limit: 2 });
      expect(res.reaped).toBe(2);
      const after = await getUserTasks();
      expect(after.tasks.filter(t => t.status === 'completed')).toHaveLength(2);
      expect(after.tasks.filter(t => t.status === 'blocked')).toHaveLength(2);
    });

    it('scans an idle sweep without cloning or writing either queue', async () => {
      await seed('user', [{ description: 'plain pending', id: 'task-p', priority: 'LOW', status: 'pending', metadata: {} }]);
      const write = vi.mocked(repository.applyTaskListSave).mockClear();
      const clone = vi.spyOn(globalThis, 'structuredClone');
      try {
        expect(await sweepResolvedFailureTasks({ now: NOW })).toEqual({ reaped: 0, staleBlocks: 0, investigations: 0 });
        expect(clone).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
      } finally {
        clone.mockRestore();
      }
    });

    it('commits one write per queue for 50 targets and emits every completion', async () => {
      const failure = (id) => ({
        id, description: 'stale failure', status: 'blocked', priority: 'HIGH',
        metadata: { blockedCategory: 'max-retries', blockedAt: daysAgo(20) },
      });
      await seed('user', [
        ...Array.from({ length: 25 }, (_, i) => failure(`task-old-${i}`)),
        { id: 'task-origin', description: 'resolved origin', status: 'completed', priority: 'HIGH', metadata: {} },
      ]);
      await seed('internal', [
        ...Array.from({ length: 24 }, (_, i) => failure(`sys-old-${i}`)),
        { id: 'sys-inv', description: 'investigation', status: 'pending', priority: 'HIGH',
          metadata: { isInvestigation: true, affectedTasks: ['task-origin'] } },
      ]);
      const write = vi.mocked(repository.applyTaskListSave).mockClear();

      expect(await sweepResolvedFailureTasks({ now: NOW })).toEqual({ reaped: 50, staleBlocks: 49, investigations: 1 });
      expect(write.mock.calls.map(([source, plan]) => [source, plan.upserts.length])).toEqual([['user', 25], ['internal', 25]]);
      const changes = mock.events.filter(({ name }) => name === 'tasks:changed').map(({ payload }) => payload);
      expect(changes).toHaveLength(50);
      expect(new Set(changes.map(({ task }) => task.id)).size).toBe(50);
      expect(changes.every(({ task }) => task.status === 'completed')).toBe(true);
      expect(changes.find(({ task }) => task.id === 'sys-inv')).toMatchObject({ previousStatus: 'pending', type: 'internal' });
      expect((await stored('user')).every(task => task.status === 'completed')).toBe(true);
      expect((await stored('internal')).every(task => task.status === 'completed')).toBe(true);
    });
  });
});

describe('shared development work admission', () => {
  it('admits one new drain after exact delivery proof while retaining the original cleanup task', async () => {
    const { getAgentRecord } = await import('./cosAgentLifecycle.js');
    const identity = await import('../instanceIdentity.js');
    const local = vi.spyOn(identity, 'getInstanceId').mockResolvedValue('fixture-local');
    const start = '2026-01-01T00:00:00.000Z';
    const branches = ['claim/issue-1', 'claim/issue-2'];
    const heads = ['a'.repeat(40), 'b'.repeat(40)];
    const source = { id: 'sys-swarm-original', status: 'in_progress', priority: 'LOW', description: 'Claim next issue', metadata: {
      app: 'example', analysisType: 'claim-issue', perpetual: true, claimFlow: true, swarmCount: 6,
      claimedBy: 'fixture-local', claimedAt: start, lastSpawnedAt: start, totalSpawnCount: 1,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-original',
      taskOutcome: { status: 'incomplete', recovery: { mode: 'cleanup' } },
    } };
    const agent = { id: 'agent-original', taskId: source.id, status: 'completed', startedAt: start, completedAt: '2026-01-01T00:02:00.000Z',
      result: { executionSuccess: true, cleanupPending: true, deliveryRecoveryOwned: true,
        taskOutcome: { status: 'incomplete', recovery: { mode: 'cleanup' } } },
      metadata: { instanceId: 'fixture-local', taskApp: 'example', taskAnalysisType: 'claim-issue', configClaimFlow: true, workspacePath: '/repo', isWorktree: false,
        checkoutCapture: { status: 'captured' }, claimBranches: branches, claimReleasedBranches: [],
        completionTaskDispatch: { taskId: source.id, taskType: 'internal', expected: [
          ['claimedBy', 'fixture-local'], ['claimedAt', start], ['lastSpawnedAt', start], ['totalSpawnCount', 1],
        ] },
        completedCheckouts: branches.map((branch, index) => ({ version: 1, agentId: 'agent-original', startedAt: start,
          capturedAt: '2026-01-01T00:01:00.000Z', repoPath: '/repo', path: `/tree/${index}`, branch, head: heads[index] })),
        swarmCleanupDelivery: { version: 1, continuationIssued: true, branches: branches.map((branch, index) => ({ branch, head: heads[index], prUrl: `https://github.com/a/b/pull/${index + 1}` })) },
      } };
    await seed('internal', [source]);
    getAgentRecord.mockResolvedValue(agent);
    const next = id => ({ id, status: 'pending', priority: 'LOW', description: 'Claim next issue', metadata: {
      app: 'example', analysisType: 'claim-issue', perpetual: true, claimFlow: true,
    } });
    try {
      mock.state.agents.rival = { id: 'rival', taskId: source.id, status: 'running' };
      expect(await addTask(next('sys-swarm-raced'), 'internal', { raw: true }))
        .toMatchObject({ id: source.id, duplicate: true });
      delete mock.state.agents.rival;
      const first = await addTask(next('sys-swarm-next'), 'internal', { raw: true });
      expect(first).toMatchObject({ id: 'sys-swarm-next', status: 'pending' });
      expect(await addTask(next('sys-swarm-duplicate'), 'internal', { raw: true }))
        .toMatchObject({ id: 'sys-swarm-next', duplicate: true });
      expect((await getTaskById(source.id))).toMatchObject({ status: 'in_progress', metadata: { deliveryRecovery: 'cleanup' } });
      expect(agent.metadata.completedCheckouts).toHaveLength(2);
    } finally { local.mockRestore(); }
  });

  it('does not release the drain slot for an unverified cleanup claim', async () => {
    const source = { id: 'sys-swarm-held', status: 'in_progress', priority: 'LOW', description: 'Claim next issue', metadata: {
      app: 'example', analysisType: 'claim-issue', perpetual: true, claimFlow: true,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-held',
    } };
    await seed('internal', [source]);
    expect(await addTask({ id: 'swarm-next', status: 'pending', priority: 'LOW', description: source.description,
      metadata: { app: 'example', analysisType: 'claim-issue', perpetual: true, claimFlow: true } }, 'internal', { raw: true }))
      .toMatchObject({ id: source.id, duplicate: true });
  });
  it('matches a manual PR resolution and autonomous follow-up across task files and titles', async () => {
    const metadata = { app: 'example', reviewLoopPRUrl: 'https://github.com/acme/example/pull/42' };
    const manual = await addTask({ description: 'Manual resolve', metadata }, 'user');
    const scheduled = await addTask({ description: 'Scheduled follow-up', metadata }, 'internal');
    expect(scheduled).toMatchObject({ id: manual.id, duplicate: true });
    expect((await getCosTasks()).tasks).toHaveLength(0);
    await updateTask(manual.id, { status: 'completed' }, 'user');
    expect((await addTask({ description: 'New evidence', metadata }, 'internal')).duplicate).not.toBe(true);
  });
  it('persists a perpetual refill while targeted claims are running, without admitting a second drain', async () => {
    const targeted = await addTask({ description: 'Claim example issue', app: 'example', claimFlow: true, claimTarget: '42' }, 'user');
    await updateTask(targeted.id, { status: 'in_progress' }, 'user');
    const refill = await addTask({ description: 'Continue backlog', app: 'example', claimFlow: true }, 'internal');
    expect(refill.duplicate).not.toBe(true);
    expect((await getCosTasks()).tasks).toEqual(expect.arrayContaining([expect.objectContaining({ id: refill.id, status: 'pending' })]));
    expect(await addTask({ description: 'Another backlog continuation', app: 'example', claimFlow: true }, 'internal'))
      .toMatchObject({ id: refill.id, duplicate: true });
  });
  it('lets a manual pinned claim proceed alongside a running untargeted drain, but still blocks true duplicates', async () => {
    const claim = await addTask({ description: 'Claim next', app: 'example', claimFlow: true }, 'internal');
    // A manual claim of a specific issue is not a duplicate of the app's running
    // unpinned batch drain — the operator can hand-pick an issue while it runs.
    const targeted = await addTask({ description: 'Claim 42', app: 'example', claimFlow: true, claimTarget: '42' }, 'user');
    expect(targeted.duplicate).not.toBe(true);
    // But a second manual claim of the SAME issue is still a duplicate...
    expect(await addTask({ description: 'Claim 42 again', app: 'example', claimFlow: true, claimTarget: '42' }, 'user'))
      .toMatchObject({ id: targeted.id, duplicate: true });
    // ...and a second untargeted drain for the same app is still a duplicate too.
    expect(await addTask({ description: 'Claim next again', app: 'example', claimFlow: true }, 'internal'))
      .toMatchObject({ id: claim.id, duplicate: true });
    expect((await addTask({ description: 'Claim 42', app: 'different', claimFlow: true, claimTarget: '42' }, 'user')).duplicate).not.toBe(true);
  });
});
