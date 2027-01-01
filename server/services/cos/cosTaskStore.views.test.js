import { describe, it, expect, vi } from 'vitest';
import {
  repository,
  actualRepository,
  resolveReviewerConfig,
  buildReviewerEffortNote,
  mock,
  getUserTasks,
  getCosTasks,
  getAllTasks,
  getTaskView,
  getPendingTaskIds,
  getCosApprovalView,
  getRecentInternalTaskSummaries,
  getQuickSummaryTaskCounts,
  getActionableInsightTasks,
  getTaskDiagnostics,
  getTaskById,
  addTask,
  updateTask,
  deleteTask,
  mergePeerTasks,
  findTaskWithSource,
  __resetTaskCache,
  aggregateAutoFixDiagnostics,
  getAutoFixMetrics,
  seed,
  stored,
} from './cosTaskStore.testFixtures.js';

import { readFileSync as realReadFileSync } from 'node:fs';
import { join } from 'node:path';

describe('cosTaskStore.getUserTasks / getCosTasks', () => {
  it('returns an empty result for an empty queue', async () => {
    const result = await getUserTasks();
    expect(result.tasks).toEqual([]);
    expect(result.type).toBe('user');
  });

  it('preserves a legacy Hydrogen xhigh pin across task writes and dispatch resolution', async () => {
    const metadata = { reviewers: ['antigravity'], reviewerModels: { antigravity: 'gemini-4-hydrogen' }, reviewerEfforts: { antigravity: 'xhigh' } };
    const task = await addTask({ description: 'Hydrogen reviewer persistence regression', metadata }, 'user');
    __resetTaskCache();
    const persisted = await getTaskById(task.id);
    expect(persisted.metadata).toMatchObject(metadata);
    await updateTask(task.id, { metadata: { retryCount: 1 } }, 'user');
    __resetTaskCache();
    const retried = await getTaskById(task.id);
    const config = resolveReviewerConfig(retried.metadata, { reviewerCatalogs: { antigravity: ['gemini-4-hydrogen-xhigh'] } });
    expect(config.reviewerEfforts).toEqual({ antigravity: 'xhigh' });
    expect(buildReviewerEffortNote(config.reviewers, config.reviewerEfforts, config)).toContain('agy --effort xhigh');
  });

  it('returns an added user task in stored form', async () => {
    await addTask({ description: 'do a thing', priority: 'HIGH' }, 'user');
    const result = await getUserTasks();
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0].description).toBe('do a thing');
    expect(result.tasks[0].priority).toBe('HIGH');
  });

  it('round-trips explicit Standard across task persistence and retry without adding a default tier', async () => {
    const created = await addTask({ description: 'Explicit execution request', provider: 'codex', executionOptions: { serviceTier: 'standard' } }, 'user');
    __resetTaskCache();
    expect((await getTaskById(created.id)).metadata.executionOptions).toEqual({ serviceTier: 'standard' });
    await updateTask(created.id, { status: 'pending', metadata: { retryCount: 1 } }, 'user');
    __resetTaskCache();
    expect((await getTaskById(created.id)).metadata.executionOptions).toEqual({ serviceTier: 'standard' });
    const ordinary = await addTask({ description: 'Existing default behavior' }, 'user');
    expect(ordinary.metadata).not.toHaveProperty('executionOptions');
  });

  it('retains an inbox account binding through normal task intake and a fresh persisted read', async () => {
    const binding = { accountId: 'inbox-b', host: 'github.com', login: 'inbox-user', origin: 'user' };
    const created = await addTask({ description: 'Resolve an example inbox thread', metadata: {
      githubNotificationAccount: binding,
      githubNotificationResolve: { accountId: binding.accountId, host: binding.host, threadId: '123' },
    } }, 'user');
    expect((await stored('user')).find(task => task.id === created.id).metadata.githubNotificationAccount).toEqual(binding);
    __resetTaskCache();
    expect((await getTaskById(created.id)).metadata.githubNotificationAccount).toEqual(binding);
  });

  it('surfaces autoApproved + awaitingApproval buckets for internal tasks', async () => {
    await addTask({ description: 'auto sys', approvalRequired: false }, 'internal');
    await addTask({ description: 'needs approval', approvalRequired: true }, 'internal');
    const result = await getCosTasks();
    expect(result.type).toBe('internal');
    expect(result.autoApproved.some(t => t.description === 'auto sys')).toBe(true);
    expect(result.awaitingApproval.some(t => t.description === 'needs approval')).toBe(true);
  });
});

// Working-set cache (#3497). The daemon's evaluation tick re-reads both queues
// many times a minute; these pin that an unchanged queue is loaded once, that
// every invalidation signal fires, and that a cached read can never leak a
// caller's in-place mutations into the next reader.
describe('cosTaskStore working-set cache (#3497)', () => {
  const gate = () => Promise.withResolvers();
  const task = (n, extra = {}) => ({ id: `task-example-${String(n).padStart(4, '0')}`, description: `Example task ${n}`, status: 'pending', priority: 'MEDIUM', priorityValue: 2, approvalRequired: false, autoApproved: true, metadata: {}, ...extra });

  it('reads telemetry without cloning prompts and keeps metrics fresh after task writes and out-of-band changes', async () => {
    const now = Date.parse('2026-07-09T12:00:00Z');
    expect(await getTaskDiagnostics()).toEqual([]);
    const tasks = Array.from({ length: 300 }, (_, index) => task(index, {
      metadata: {
        prompt: 'Example prompt. '.repeat(512),
        updatedAt: '2026-07-09T11:00:00Z',
        ...(index % 30 === 0 ? { diagnostics: { tier: 1, category: 'config', observedAt: '2026-07-09T10:00:00Z' } } : {})
      }
    }));
    await seed('user', tasks.slice(0, 150));
    await seed('internal', tasks.slice(150));
    const { user, cos } = await getAllTasks();
    const expected = aggregateAutoFixDiagnostics([...user.tasks, ...cos.tasks], { now });
    const clone = vi.spyOn(globalThis, 'structuredClone');
    expect(await getAutoFixMetrics({ now })).toEqual(expected);
    const projectedBytes = JSON.stringify(clone.mock.calls[0][0]).length;
    expect(projectedBytes).toBeLessThan(JSON.stringify([...user.tasks, ...cos.tasks]).length / 100);
    expect(clone.mock.calls[0][0]).toHaveLength(10);
    const loads = mock.loads;
    const projection = await getTaskDiagnostics();
    projection[0].metadata.diagnostics.tier = 99;
    expect(await getAutoFixMetrics({ now })).toEqual(expected);
    expect(mock.loads).toBe(loads);
    clone.mockRestore();

    await updateTask('task-example-0000', { status: 'completed' }, 'user');
    expect((await getAutoFixMetrics({ now })).overall.resolved).toBe(1);
    await seed('internal', (await stored('internal')).map((t, i) => (i === 0 ? { ...t, status: 'completed' } : t)));
    expect((await getAutoFixMetrics({ now })).overall.resolved).toBe(2);
    await seed('user', []);
    expect((await getAutoFixMetrics({ now })).total).toBe(5);
    await seed('internal', []);
    expect((await getAutoFixMetrics({ now })).total).toBe(0);
  });

  it('projects pending IDs without cloning task payloads and refreshes after writes and out-of-band changes', async () => {
    expect(await getPendingTaskIds()).toEqual([]);
    const user = await addTask({ description: 'Example user task' }, 'user');
    const internal = await addTask({ description: 'Example internal task' }, 'internal');
    const clone = vi.spyOn(globalThis, 'structuredClone');
    const ids = await getPendingTaskIds();
    expect(ids).toEqual([user.id, internal.id]);
    ids.push('caller-only');
    const loads = mock.loads;
    expect(await getPendingTaskIds()).toEqual([user.id, internal.id]);
    expect(mock.loads).toBe(loads);
    expect(clone).not.toHaveBeenCalled();
    clone.mockRestore();

    await updateTask(user.id, { status: 'completed' }, 'user');
    await addTask({ description: 'Example task the user has not approved', approvalRequired: true }, 'internal');
    expect(await getPendingTaskIds()).toEqual([internal.id]);
    await seed('internal', (await stored('internal')).map((t) => ({ ...t, status: 'completed' })));
    expect(await getPendingTaskIds()).toEqual([]);
    await seed('user', []);
    expect(await getPendingTaskIds()).toEqual([]);
  });

  it('counts blocked work in both queues and refreshes after state changes', async () => {
    const { countBlockedTasks } = await import('./cosTaskViews.js');
    expect(await countBlockedTasks()).toBe(0);
    const user = await addTask({ description: 'Example blocked user task' }, 'user');
    const internal = await addTask({ description: 'Example blocked CoS task' }, 'internal');
    await updateTask(user.id, { status: 'blocked' }, 'user');
    await updateTask(internal.id, { status: 'blocked' }, 'internal');
    expect(await countBlockedTasks()).toBe(2);
    await updateTask(user.id, { status: 'completed' }, 'user');
    expect(await countBlockedTasks()).toBe(1);
  });

  it('projects approval state without cloning the queue and refreshes after writes', async () => {
    expect(await getCosApprovalView()).toEqual({ awaitingApproval: [], autoApprovedCount: 0 });
    await addTask({ description: 'auto sys', approvalRequired: false }, 'internal');
    await addTask({ description: 'needs approval', approvalRequired: true }, 'internal');
    await addTask({ description: 'also needs approval', approvalRequired: true }, 'internal');

    const expectedFirst = (await getCosTasks()).awaitingApproval[0].id;
    const clone = vi.spyOn(globalThis, 'structuredClone');
    let view;
    let clonedPayload;
    try { view = await getCosApprovalView({ limit: 1 }); clonedPayload = clone.mock.calls[0]?.[0]; } finally { clone.mockRestore(); }
    expect(view.autoApprovedCount).toBe(1);
    expect(view.awaitingApproval.map(t => t.id)).toEqual([expectedFirst]);
    // Only the returned page is cloned, never the whole queue.
    expect(clonedPayload).toHaveLength(1);

    view.awaitingApproval[0].description = 'caller edit';
    expect((await getCosApprovalView()).awaitingApproval[0].description).toBe('needs approval');

    await addTask({ description: 'third approval', approvalRequired: true }, 'internal');
    expect((await getCosApprovalView({ limit: 10 })).awaitingApproval).toHaveLength(3);
  });

  it('projects recent internal task summaries by updatedAt without structuredClone and refreshes after writes', async () => {
    expect(await getRecentInternalTaskSummaries(25)).toEqual([]);

    await seed('internal', [
      {
        id: 'sys-unstamped',
        status: 'completed',
        priority: 'MEDIUM',
        description: 'Legacy unstamped task',
        metadata: { app: 'portos', prompt: 'x'.repeat(10_000) },
      },
      {
        id: 'sys-older',
        status: 'completed',
        priority: 'MEDIUM',
        description: 'Older task headline\nsecond line ignored',
        metadata: { app: 'portos', updatedAt: '2026-09-01T00:00:00.000Z', prompt: 'y'.repeat(10_000) },
      },
      {
        id: 'sys-newest',
        status: 'in_progress',
        priority: 'MEDIUM',
        description: 'Newest task headline',
        metadata: { app: 'other-app', updatedAt: '2026-09-03T00:00:00.000Z', prompt: 'z'.repeat(10_000) },
      },
    ]);

    const clone = vi.spyOn(globalThis, 'structuredClone');
    let summaries;
    try {
      summaries = await getRecentInternalTaskSummaries(2);
      expect(clone).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
    }

    expect(summaries).toEqual([
      {
        id: 'sys-newest',
        status: 'in_progress',
        description: 'Newest task headline',
        appId: 'other-app',
        updatedAt: '2026-09-03T00:00:00.000Z',
      },
      {
        id: 'sys-older',
        status: 'completed',
        description: 'Older task headline',
        appId: 'portos',
        updatedAt: '2026-09-01T00:00:00.000Z',
      },
    ]);

    // Caller mutation must not alias the cached snapshot projection.
    summaries[0].description = 'caller mutation';
    expect((await getRecentInternalTaskSummaries(1))[0].description).toBe('Newest task headline');

    // Unstamped legacy tasks sort oldest rather than dropping out.
    expect((await getRecentInternalTaskSummaries(10)).map((t) => t.id)).toEqual([
      'sys-newest',
      'sys-older',
      'sys-unstamped',
    ]);

    // Writes invalidate the snapshot cache.
    const added = await addTask({ description: 'Fresh task', app: 'portos', approvalRequired: false }, 'internal');
    expect((await getRecentInternalTaskSummaries(1))[0].id).toBe(added.id);
  });

  it('projects quick-summary task counts without structuredClone, preserves approvalRequired pending user tasks, isolates cache, and refreshes after writes', async () => {
    expect(await getQuickSummaryTaskCounts()).toEqual({ awaitingApprovalCount: 0, pendingUserTaskIds: [] });

    await seed('user', [
      task(1, { id: 'task-u-pending', status: 'pending', metadata: { prompt: 'u'.repeat(10_000) } }),
      task(2, { id: 'task-u-pending-approval', status: 'pending', approvalRequired: true, metadata: { prompt: 'a'.repeat(10_000) } }),
      task(3, { id: 'task-u-blocked', status: 'blocked', metadata: { blocker: 'Blocked reason' } }),
      task(4, { id: 'task-u-done', status: 'completed', metadata: { prompt: 'c'.repeat(10_000) } }),
    ]);
    await seed('internal', [
      task(5, { id: 'sys-awaiting-1', status: 'pending', approvalRequired: true, autoApproved: false, metadata: { prompt: 'p'.repeat(10_000) } }),
      task(6, { id: 'sys-awaiting-2', status: 'pending', approvalRequired: true, autoApproved: false }),
      task(7, { id: 'sys-auto', status: 'pending', approvalRequired: false, autoApproved: true }),
      task(8, { id: 'sys-done', status: 'completed', approvalRequired: true, metadata: { prompt: 'd'.repeat(10_000) } }),
    ]);

    const clone = vi.spyOn(globalThis, 'structuredClone');
    let first;
    let second;
    let loadsAfterFirst;
    try {
      first = await getQuickSummaryTaskCounts();
      loadsAfterFirst = mock.loads;
      // Mutate caller result to verify cache isolation.
      first.pendingUserTaskIds.push('caller-only');
      second = await getQuickSummaryTaskCounts();
      expect(clone).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
    }

    expect(mock.loads).toBe(loadsAfterFirst);
    expect(second).toEqual({
      awaitingApprovalCount: 2,
      pendingUserTaskIds: ['task-u-pending', 'task-u-pending-approval'],
    });

    // Store writes invalidate cached snapshot projections.
    await updateTask('task-u-pending', { status: 'completed' }, 'user');
    await addTask({ description: 'Another awaiting task', approvalRequired: true }, 'internal');
    expect(await getQuickSummaryTaskCounts()).toEqual({
      awaitingApprovalCount: 3,
      pendingUserTaskIds: ['task-u-pending-approval'],
    });

    // Out-of-band queue updates invalidate cached snapshot projections.
    await seed('user', []);
    await seed('internal', []);
    expect(await getQuickSummaryTaskCounts()).toEqual({ awaitingApprovalCount: 0, pendingUserTaskIds: [] });
  });

  it('projects actionable insight tasks without structuredClone, isolates cache against mutation, and refreshes after writes and out-of-band updates', async () => {
    expect(await getActionableInsightTasks()).toEqual({
      awaitingApproval: [],
      blockedUser: [],
      blockedCos: [],
      pendingUser: [],
    });

    await seed('user', [
      task(1, { id: 'task-u-pending', description: 'User pending', status: 'pending', metadata: { prompt: 'x'.repeat(10_000) } }),
      task(2, { id: 'task-u-blocked', description: 'User blocked', status: 'blocked', metadata: { blocker: 'Missing token', prompt: 'y'.repeat(10_000) } }),
      task(3, { id: 'task-u-progress', description: 'User running', status: 'in_progress' }),
      task(4, { id: 'task-u-done', description: 'User done', status: 'completed', metadata: { prompt: 'z'.repeat(10_000) } }),
    ]);
    await seed('internal', [
      task(5, { id: 'sys-approval', description: 'Needs approval', status: 'pending', approvalRequired: true, autoApproved: false, metadata: { prompt: 'p'.repeat(10_000) } }),
      task(6, { id: 'sys-blocked-reason', description: 'CoS blocked with reason', status: 'blocked', metadata: { blocker: 'CI red' } }),
      task(7, { id: 'sys-blocked-plain', description: 'CoS blocked plain', status: 'blocked', metadata: {} }),
      task(8, { id: 'sys-done', description: 'CoS done', status: 'completed', approvalRequired: true, metadata: { prompt: 'q'.repeat(10_000) } }),
    ]);

    const clone = vi.spyOn(globalThis, 'structuredClone');
    let first;
    let second;
    let loadsAfterFirst;
    try {
      first = await getActionableInsightTasks();
      loadsAfterFirst = mock.loads;
      // Mutate both arrays and returned items to verify cache isolation.
      first.awaitingApproval[0].description = 'mutated approval';
      first.awaitingApproval.push({ id: 'ghost', description: 'ghost' });
      first.blockedUser[0].blocker = 'mutated blocker';
      first.blockedCos[0].description = 'mutated cos';
      first.pendingUser[0].status = 'completed';
      second = await getActionableInsightTasks();
      expect(clone).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
    }

    expect(mock.loads).toBe(loadsAfterFirst);
    expect(second).toEqual({
      awaitingApproval: [{ id: 'sys-approval', description: 'Needs approval' }],
      blockedUser: [{ id: 'task-u-blocked', description: 'User blocked', blocker: 'Missing token' }],
      blockedCos: [
        { id: 'sys-blocked-reason', description: 'CoS blocked with reason', blocker: 'CI red' },
        { id: 'sys-blocked-plain', description: 'CoS blocked plain', blocker: null },
      ],
      pendingUser: [{ id: 'task-u-pending', status: 'pending', description: 'User pending' }],
    });

    // Store writes invalidate cached snapshot projections.
    await updateTask('task-u-blocked', { status: 'pending' }, 'user');
    const afterWrite = await getActionableInsightTasks();
    expect(afterWrite.blockedUser).toEqual([]);
    expect(afterWrite.pendingUser.map((t) => t.id)).toEqual(['task-u-pending', 'task-u-blocked']);

    // Out-of-band updates invalidate cached snapshot projections.
    await seed('internal', (await stored('internal')).map((t) => ({ ...t, status: 'completed' })));
    const afterExternal = await getActionableInsightTasks();
    expect(afterExternal.awaitingApproval).toEqual([]);
    expect(afterExternal.blockedCos).toEqual([]);
  });

  it('serves a cached working set while the queue version is unchanged', async () => {
    await addTask({ description: 'cached thing' }, 'user');
    __resetTaskCache();
    mock.loads = 0;

    const first = await getUserTasks();
    expect(mock.loads).toBe(1);

    const second = await getUserTasks();
    expect(mock.loads).toBe(1); // no reload — the queue did not change
    expect(second.tasks).toEqual(first.tasks);
  });

  it('keeps its cache current across the store\'s own writes without reloading', async () => {
    await addTask({ description: 'original' }, 'user');
    const created = (await getUserTasks()).tasks[0];
    mock.loads = 0;

    await updateTask(created.id, { description: 'rewritten' }, 'user');
    await addTask({ description: 'second' }, 'user');
    expect((await getUserTasks()).tasks.map((t) => t.description).sort()).toEqual(['rewritten', 'second']);
    expect(mock.loads).toBe(0);
  });

  it('coalesces concurrent task views after cold and out-of-band changed queues', async () => {
    await addTask({ description: 'user task' }, 'user');
    await addTask({ description: 'internal task' }, 'internal');
    __resetTaskCache();
    mock.loads = 0;

    const views = await Promise.all(Array.from({ length: 24 }, () => getTaskView({ kind: 'bare' })));
    expect(mock.loads).toBe(2);
    views[0].user.tasks[0].description = 'caller mutation';
    expect(views[1].user.tasks[0].description).toBe('user task');

    await seed('user', (await stored('user')).map((t) => ({ ...t, description: 'edited task' })));
    mock.loads = 0;
    const changed = await Promise.all(Array.from({ length: 24 }, () => getTaskView({ kind: 'bare' })));
    expect(mock.loads).toBe(2);
    expect(changed.every(view => view.user.tasks[0].description === 'edited task')).toBe(true);
  });

  it('retries shared load failures on the next task view request', async () => {
    await addTask({ description: 'readable again' }, 'user');
    __resetTaskCache();
    vi.mocked(repository.loadTaskWorkingSet).mockClear().mockRejectedValueOnce(new Error('temporary read failure'));
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => getUserTasks()));
    expect(attempts.every(result => result.status === 'rejected' && result.reason.message === 'temporary read failure')).toBe(true);
    expect(repository.loadTaskWorkingSet).toHaveBeenCalledTimes(1);
    expect((await getUserTasks()).tasks[0].description).toBe('readable again');
    expect(repository.loadTaskWorkingSet).toHaveBeenCalledTimes(2);
  });

  it('preserves an out-of-band change when an update starts after an older read captured the queue', async () => {
    const created = await addTask({ description: 'original', metadata: { context: 'before edit' } }, 'user');
    __resetTaskCache();
    const older = await actualRepository.loadTaskWorkingSet('user');
    const reading = gate();
    const finishRead = gate();
    vi.mocked(repository.loadTaskWorkingSet).mockImplementationOnce(async () => {
      reading.resolve();
      await finishRead.promise;
      return older;
    });
    const olderRead = getUserTasks();
    await reading.promise;
    await seed('user', older.rows.map((row) => ({ ...row.task, metadata: { ...row.task.metadata, context: 'external edit' } })));

    const update = updateTask(created.id, { description: 'API edit' }, 'user');
    // Releasing the old read must not make a newer update overwrite the other writer.
    finishRead.resolve();
    expect((await olderRead).tasks[0].metadata.context).toBe('before edit');
    expect((await update).metadata.context).toBe('external edit');
    expect((await getUserTasks()).tasks[0]).toMatchObject({
      description: 'API edit', metadata: { context: 'external edit' }
    });
  });

  it('keeps a read overlapping a write from capturing or poisoning post-write readers', async () => {
    const created = await addTask({ description: 'original' }, 'user');
    await getUserTasks();
    const before = await actualRepository.loadTaskWorkingSet('user');
    const writing = gate();
    const finishWrite = gate();
    vi.mocked(repository.applyTaskListSave).mockImplementationOnce(async (source, plan) => {
      writing.resolve();
      await finishWrite.promise;
      return actualRepository.applyTaskListSave(source, plan);
    });
    const write = updateTask(created.id, { description: 'REWRITTN' }, 'user');
    await writing.promise;

    // A reader that misses the cache while the write is still uncommitted loads the old rows.
    __resetTaskCache();
    const reading = gate();
    const finishRead = gate();
    vi.mocked(repository.loadTaskWorkingSet).mockImplementationOnce(async () => {
      reading.resolve();
      await finishRead.promise;
      return before;
    });
    const overlappingRead = getUserTasks();
    await reading.promise;
    finishWrite.resolve();
    await write;
    // Post-write readers must neither join the old load nor consume its eventual snapshot.
    expect((await getUserTasks()).tasks[0].description).toBe('REWRITTN');
    finishRead.resolve();
    expect((await overlappingRead).tasks[0].description).toBe('original');
    expect((await getUserTasks()).tasks[0].description).toBe('REWRITTN');
  });

  it('reloads after an out-of-band write bumps the queue version', async () => {
    await addTask({ description: 'first' }, 'user');
    await getUserTasks();
    mock.loads = 0;

    await seed('user', (await stored('user')).map((t) => ({ ...t, description: 'edited outside the store' })));
    mock.loads = 0;

    const after = await getUserTasks();
    expect(mock.loads).toBe(1);
    expect(after.tasks[0].description).toBe('edited outside the store');
  });

  it('invalidates on deleteTask so the removed task never comes back cached', async () => {
    const created = await addTask({ description: 'doomed' }, 'user');
    expect((await getUserTasks()).tasks).toHaveLength(1);

    await deleteTask(created.id, 'user');
    expect((await getUserTasks()).tasks).toHaveLength(0);
  });

  it('invalidates on mergePeerTasks so a merged peer task is visible immediately', async () => {
    await addTask({ description: 'local one', id: 'task-local' }, 'user');
    await getUserTasks();

    await mergePeerTasks('user', [{
      id: 'task-remote',
      description: 'remote one',
      status: 'pending',
      priority: 'MEDIUM',
      metadata: { updatedAt: new Date(Date.now()).toISOString() }
    }]);

    const after = await getUserTasks();
    expect(after.tasks.some(t => t.id === 'task-remote')).toBe(true);
  });

  it('hands every reader its own copy, so mutating one result cannot poison the cache', async () => {
    await addTask({ description: 'pristine' }, 'user');

    const first = await getUserTasks();
    first.tasks[0].description = 'mutated in place';
    first.tasks[0].metadata.injected = 'nope';
    first.tasks.push({ id: 'task-ghost' });

    const second = await getUserTasks();
    expect(second.tasks).toHaveLength(1);
    expect(second.tasks[0].description).toBe('pristine');
    expect(second.tasks[0].metadata.injected).toBeUndefined();
  });
});

// Bounded task views (#9677). The HTTP queue/bare/completed/window reads select
// from the parsed snapshot BEFORE cloning, so archived prompt bodies are never
// copied for a response that does not carry them. Each view is checked against a
// projection of the raw getAllTasks() truth (the contract the route used to build
// itself) plus the instrumented size of what was actually cloned.
describe('cosTaskStore.getTaskView (#9677)', () => {
  const PROMPT = Array(400).fill('Archived prompt body.').join(' ');
  const row = (type, n, status, extra = {}) => ({
    id: `task-${type}-${String(n).padStart(4, '0')}`, description: `Example ${type} task ${n}`, status, priority: 'MEDIUM',
    metadata: { prompt: status === 'completed' ? PROMPT : 'Open prompt.' }, ...extra
  });
  const seedViews = async (completedPerSource = 60) => {
    const completed = (type) => Array.from({ length: completedPerSource }, (_, n) => row(type, n, 'completed'));
    await seed('user', [
      row('user', 1000, 'pending'), ...completed('user'), row('user', 1001, 'in_progress'), row('user', 1002, 'blocked'),
    ]);
    await seed('internal', [
      row('cos', 1000, 'pending', { approvalRequired: false, autoApproved: true }), ...completed('cos'),
      row('cos', 1001, 'pending', { approvalRequired: true, autoApproved: false }),
    ]);
  };
  const desc = (a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  const withSpy = async (fn) => {
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      const result = await fn();
      const cloned = clone.mock.calls.reduce((sum, [value]) => sum + JSON.stringify(value).length, 0);
      return { result, cloned };
    } finally { clone.mockRestore(); }
  };

  it('bare view equals the raw store minus completed rows beyond the first page, and clones only the open queue', async () => {
    await seedViews();
    const raw = await getAllTasks();
    const { result, cloned } = await withSpy(() => getTaskView({ kind: 'bare' }));
    for (const key of ['user', 'cos']) {
      const all = raw[key];
      const open = all.tasks.filter(t => t.status !== 'completed');
      const page = all.tasks.filter(t => t.status === 'completed').sort(desc).slice(0, 25);
      expect(result[key]).toEqual({
        ...all, tasks: [...open, ...page], completedCount: 60, completedNextCursor: page[24].id,
        grouped: { ...all.grouped, completed: [] },
        ...(key === 'cos' ? { autoApproved: all.autoApproved, awaitingApproval: all.awaitingApproval } : {}),
      });
    }
    // The completed page is read straight from the table; only the few open rows are cloned.
    expect(cloned).toBeLessThan(JSON.stringify(raw).length * 0.05);
  });

  it('queue view clones no completed prompt unless one is selected, then exactly that row', async () => {
    await seedViews();
    const raw = await getAllTasks();
    const queue = await withSpy(() => getTaskView({ kind: 'queue' }));
    expect(queue.result.user.tasks.map(t => t.id)).toEqual(['task-user-1000', 'task-user-1001', 'task-user-1002']);
    expect(queue.result.user.completedCount).toBe(60);
    expect(queue.result.user.grouped.completed).toEqual([]);
    expect(queue.result.cos.awaitingApproval.map(t => t.id)).toEqual(['task-cos-1001']);
    expect(queue.cloned).toBeLessThan(JSON.stringify(raw.user.tasks.slice(0, 4)).length * 4);
    expect(JSON.stringify(queue.result)).not.toContain('Archived prompt body');

    const picked = await getTaskView({ kind: 'queue', selected: 'task-user-0007' });
    // Queue order is kept: the selected completed row stays where the queue puts it.
    expect(picked.user.tasks.map(t => t.id)).toEqual(raw.user.tasks.filter(t => t.status !== 'completed' || t.id === 'task-user-0007').map(t => t.id));
    expect(picked.user.grouped.completed.map(t => t.id)).toEqual(['task-user-0007']);
    expect(picked.user.tasks.find(t => t.id === 'task-user-0007')).toEqual(raw.user.tasks.find(t => t.id === 'task-user-0007'));
    expect(picked.cos.tasks.every(t => t.status !== 'completed')).toBe(true);
  });

  it('completed view reads one source, pages by cursor, and clones nothing from the cache', async () => {
    await seedViews();
    const raw = await getAllTasks();
    const expectedIds = raw.cos.tasks.filter(t => t.status === 'completed').sort(desc).map(t => t.id);
    const first = await withSpy(() => getTaskView({ kind: 'completed', source: 'internal', limit: 10 }));
    expect(first.result.items.map(t => t.id)).toEqual(expectedIds.slice(0, 10));
    expect(first.result).toMatchObject({ total: 60, nextCursor: expectedIds[9] });
    expect(first.cloned).toBe(0);
    const next = await getTaskView({ kind: 'completed', source: 'internal', limit: 10, cursor: first.result.nextCursor });
    expect(next.items.map(t => t.id)).toEqual(expectedIds.slice(10, 20));
    const tail = await getTaskView({ kind: 'completed', source: 'user', limit: 100, cursor: 'task-user-0003' });
    expect(tail).toMatchObject({ total: 60, nextCursor: null });
    expect(tail.items.map(t => t.id)).toEqual(['task-user-0002', 'task-user-0001', 'task-user-0000']);
  });

  it('serves completed history older than the working set by page, count and selection', async () => {
    await seedViews(130);
    // Undated completed tasks count as oldest: the working set keeps the newest 100 by id.
    const { user } = await getAllTasks();
    expect(user.tasks.filter(t => t.status === 'completed')).toHaveLength(100);
    expect(user.tasks.some(t => t.id === 'task-user-0000')).toBe(false);

    const oldest = await getTaskView({ kind: 'completed', source: 'user', limit: 100, cursor: 'task-user-0030' });
    expect(oldest.items.map(t => t.id)).toEqual(Array.from({ length: 30 }, (_, n) => `task-user-${String(29 - n).padStart(4, '0')}`));
    expect(oldest.total).toBe(130);
    expect(oldest.items[0].metadata.prompt).toBe(PROMPT);

    const picked = await getTaskView({ kind: 'queue', selected: 'task-user-0002' });
    expect(picked.user.completedCount).toBe(130);
    expect(picked.user.tasks.find(t => t.id === 'task-user-0002')).toMatchObject({ status: 'completed', metadata: { prompt: PROMPT } });
    expect((await getTaskView({ kind: 'bare' })).user.completedNextCursor).toBe('task-user-0105');
  });

  it('window view slices the working set in queue order with true totals and scalar metadata only', async () => {
    await seedViews();
    const raw = await getAllTasks();
    const { result, cloned } = await withSpy(() => getTaskView({ kind: 'window', offset: 2, limit: 3 }));
    expect(result.user).toEqual({ type: 'user', tasks: raw.user.tasks.slice(2, 5) });
    expect(result.cos.tasks).toEqual(raw.cos.tasks.slice(2, 5));
    expect(result.totals).toEqual({ user: raw.user.tasks.length, cos: raw.cos.tasks.length });
    expect(cloned).toBeLessThan(JSON.stringify(raw).length / 10);
  });

  it('empty queues keep the getUserTasks/getCosTasks shape', async () => {
    const raw = await getAllTasks();
    const bare = await getTaskView({ kind: 'bare' });
    expect(bare.user).toMatchObject({ tasks: [], type: 'user', completedCount: 0, completedNextCursor: null });
    expect(bare.cos.autoApproved).toEqual([]);
    expect(raw.cos.autoApproved).toEqual([]);
    expect((await getTaskView({ kind: 'queue' })).cos.completedCount).toBe(0);
    expect(await getTaskView({ kind: 'completed', source: 'user', limit: 5 })).toEqual({ items: [], total: 0, nextCursor: null });
    expect((await getTaskView({ kind: 'window', offset: 0, limit: 5 })).totals).toEqual({ user: 0, cos: 0 });
  });

  it('never leaks the cache: caller mutation, internal writes and out-of-band changes', async () => {
    await seedViews(30);
    const first = await getTaskView({ kind: 'bare' });
    first.user.tasks[0].description = 'mutated in place';
    first.user.tasks.push({ id: 'ghost' });
    first.user.grouped.pending.length = 0;
    const page = await getTaskView({ kind: 'completed', source: 'user', limit: 5 });
    page.items[0].metadata.prompt = 'poisoned';

    const again = await getTaskView({ kind: 'bare' });
    expect(again.user.tasks.find(t => t.id === 'ghost')).toBeUndefined();
    expect(again.user.tasks[0].description).toBe('Example user task 1000');
    expect(again.user.grouped.pending).toHaveLength(1);
    expect((await getTaskView({ kind: 'completed', source: 'user', limit: 5 })).items[0].metadata.prompt).toBe(PROMPT);

    // Internal write: the derived partitions drop with the snapshot.
    await updateTask('task-user-1000', { status: 'completed' }, 'user');
    const written = await getTaskView({ kind: 'queue' });
    expect(written.user.tasks.map(t => t.id)).toEqual(['task-user-1001', 'task-user-1002']);
    expect(written.user.completedCount).toBe(31);

    // Out-of-band change (another writer flips a status): the version bump drops the snapshot.
    await seed('user', (await stored('user')).map(t => (t.id === 'task-user-1001' ? { ...t, status: 'completed' } : t)));
    const external = await getTaskView({ kind: 'queue' });
    expect(external.user.tasks.map(t => t.id)).toEqual(['task-user-1002']);
    expect(external.user.completedCount).toBe(32);
  });
});

describe('cosTaskStore.getAllTasks / getTaskById', () => {
  it('getAllTasks merges user + internal sources', async () => {
    await addTask({ description: 'u1' }, 'user');
    await addTask({ description: 's1', approvalRequired: false }, 'internal');
    const all = await getAllTasks();
    expect(all.user.tasks).toHaveLength(1);
    expect(all.cos.tasks).toHaveLength(1);
  });

  it('getTaskById finds a user task and tags taskType', async () => {
    const created = await addTask({ description: 'find me', id: 'task-find' }, 'user');
    const found = await getTaskById(created.id);
    expect(found.id).toBe(created.id);
    expect(found.taskType).toBe('user');
  });

  it('getTaskById finds an internal task and tags taskType', async () => {
    const created = await addTask({ description: 'sys task', id: 'sys-task', approvalRequired: false }, 'internal');
    const found = await getTaskById(created.id);
    expect(found.taskType).toBe('internal');
  });

  it('looks up one task without cloning either backlog, and isolates returned metadata', async () => {
    const tasks = Array.from({ length: 1000 }, (_, index) => ({
      id: `task-${index}`, description: `Example task ${index}`, status: 'pending',
      priority: 'MEDIUM', metadata: { prompt: 'Example prompt', reviewers: ['codex'] }
    }));
    await seed('user', tasks);
    mock.loads = 0;
    const clone = vi.spyOn(globalThis, 'structuredClone');
    const found = await getTaskById('task-999');
    expect(clone.mock.calls.map(([value]) => value.id)).toEqual(['task-999']);
    clone.mockRestore();
    found.metadata.reviewers.push('changed');
    expect((await getTaskById('task-999')).metadata.reviewers).toEqual(['codex']);
    expect(mock.loads).toBe(1);
  });

  it('prefers the user queue when both queues hold the id, and falls back to the internal one', async () => {
    const task = { id: 'sys-legacy', description: 'first', status: 'pending', priority: 'HIGH', metadata: {} };
    await seed('user', [task]);
    await seed('internal', [{ ...task, description: 'internal' }]);
    expect(await getTaskById(task.id)).toMatchObject({ description: 'first', taskType: 'user' });
    await deleteTask(task.id, 'user');
    expect(await getTaskById(task.id)).toMatchObject({ description: 'internal', taskType: 'internal' });
  });

  it('invalidates the ID index after store mutations, out-of-band changes, and deletion', async () => {
    await addTask({ id: 'task-index', description: 'before' }, 'user');
    expect((await getTaskById('task-index')).description).toBe('before');
    await updateTask('task-index', { description: 'after' }, 'user');
    expect((await getTaskById('task-index')).description).toBe('after');
    await seed('user', (await stored('user')).map((t) => ({ ...t, description: 'external' })));
    expect((await getTaskById('task-index')).description).toBe('external');
    await deleteTask('task-index', 'user');
    expect(await getTaskById('task-index')).toBeNull();
  });

  it('getTaskById returns null when no source has the id', async () => {
    expect(await getTaskById('nope')).toBeNull();
  });
});

const STORE_SRC = realReadFileSync(join(import.meta.dirname, 'cosTaskStore.js'), 'utf-8');

describe('working-set cache — no bypass (source guards, #3497)', () => {
  const readSource = name => realReadFileSync(join(import.meta.dirname, name), 'utf-8');
  const codeLines = source => source.split('\n')
    .filter(line => !line.trim().startsWith('//') && !line.trim().startsWith('*'));
  const workingSet = codeLines(readSource('cosTaskWorkingSet.js')).join('\n');
  const outsideAccessors = [
    STORE_SRC, readSource('cosTaskViews.js'), readSource('cosTaskReaper.js'), readSource('cosTaskChallenges.js'),
  ].flatMap(codeLines);

  it('every working-set read goes through the snapshot cache', () => {
    // A read path calling the repository directly still works, but skips the
    // version check, the shared load, and the copy-on-read that keeps a caller's
    // in-place mutations out of the cache.
    const bypasses = outsideAccessors.filter(line => /\b(loadTaskWorkingSet|readTaskListVersion)\(/.test(line));
    expect(bypasses, `direct repository read(s): ${bypasses.join(' | ')}`).toEqual([]);
    expect(workingSet.match(/\bloadTaskWorkingSet\(/g)).toHaveLength(1);
    expect(workingSet.match(/\breadTaskListVersion\(/g)).toHaveLength(1);
  });

  it('every list save goes through writeTaskList', () => {
    // A save calling the repository directly leaves the cached working set
    // stale until its version is next checked, and skips the diff that keeps a
    // one-field change a one-row write.
    const bypasses = outsideAccessors.filter(line => /\bapplyTaskListSave\(/.test(line));
    expect(bypasses, `direct applyTaskListSave call(s): ${bypasses.join(' | ')}`).toEqual([]);
    expect(workingSet.match(/\bapplyTaskListSave\(/g)).toHaveLength(1);
  });

  it('writeTaskList persists a row diff, never the whole queue', () => {
    expect(workingSet).toMatch(/planListSave\(\{ previous: snapshot\.rows, next: tasks, source \}\)/);
    expect([workingSet, ...outsideAccessors].join('\n')).not.toMatch(/generateTasksMarkdown|parseTasksMarkdown|atomicWrite/);
  });
});
describe('cosTaskStore completed history older than the working set', () => {
  const DAY = 86_400_000;
  const CLOCK = Date.parse('2026-10-20T12:00:00Z');
  const id = (n) => `task-example-${String(n).padStart(4, '0')}`;
  const done = (n, ageDays, extra = {}) => ({
    id: id(n), description: `Example task ${n}`, status: 'completed', priority: 'MEDIUM',
    metadata: { updatedAt: new Date(CLOCK - ageDays * DAY).toISOString(), prompt: `Prompt body ${n}.` }, ...extra,
  });
  const pending = (n) => ({ id: id(n), description: `Example task ${n}`, status: 'pending', priority: 'MEDIUM', metadata: {} });
  // 105 completed tasks, ids 1..105, ages 200 days (id 1) to 96 days (id 105): the
  // newest 100 by completion stay in the working set; ids 1..5 are older history.
  const seedHistory = async () => {
    const history = Array.from({ length: 105 }, (_, index) => done(index + 1, 200 - index));
    await seed('user', [pending(900), ...history]);
  };
  const inWorkingSet = async (taskId) => (await getUserTasks()).tasks.some((task) => task.id === taskId);

  it('keeps the oldest completed tasks out of the working set but reachable by id', async () => {
    await seedHistory();
    expect(await inWorkingSet(id(1))).toBe(false);
    expect(await inWorkingSet(id(5))).toBe(false);
    expect(await inWorkingSet(id(6))).toBe(true);
    expect(await getTaskById(id(1))).toMatchObject({ id: id(1), status: 'completed', taskType: 'user', metadata: { prompt: 'Prompt body 1.' } });
    expect(await findTaskWithSource(id(1))).toMatchObject({ source: 'user' });
    expect(await getTaskById(id(999))).toBeNull();
  });

  it('keeps the cached working set bounded when a write completes another task', async () => {
    await seedHistory();
    await getUserTasks();
    await updateTask(id(900), { status: 'completed' }, 'user', { now: CLOCK });
    const completed = (await getUserTasks()).tasks.filter((task) => task.status === 'completed');
    expect(completed).toHaveLength(100);
    expect(await inWorkingSet(id(6))).toBe(false);
    expect(await getTaskById(id(6))).toMatchObject({ id: id(6), status: 'completed' });
  });

  it('reopens an old completed task in place: the edit applies, it joins the working set, no second row appears', async () => {
    await seedHistory();
    const result = await updateTask(id(1), { status: 'pending', description: 'Reopened task' }, 'user', { now: CLOCK });
    expect(result).toMatchObject({ id: id(1), status: 'pending', description: 'Reopened task' });
    expect(await inWorkingSet(id(1))).toBe(true);
    expect((await getTaskView({ kind: 'completed', source: 'user', limit: 200 })).total).toBe(104);
    expect(mock.events.some((e) => e.name === 'tasks:changed' && e.payload.type === 'user')).toBe(true);
  });

  it('leaves an old completed task untouched when its update is refused', async () => {
    await seedHistory();
    expect(await updateTask(id(1), { status: 'pending' }, 'user', { now: CLOCK, expectedStatus: 'blocked' })).toMatchObject({ statusChanged: true });
    expect((await getTaskById(id(1))).status).toBe('completed');
    expect(await updateTask(id(999), { status: 'pending' }, 'user', { now: CLOCK })).toEqual({ error: 'Task not found', code: 'NOT_FOUND' });
  });

  it('deletes an old completed task and reports an unknown one as not found', async () => {
    await seedHistory();
    expect(await deleteTask(id(1), 'user')).toEqual({ success: true, taskId: id(1) });
    expect(await getTaskById(id(1))).toBeNull();
    expect((await getTaskView({ kind: 'completed', source: 'user', limit: 200 })).total).toBe(104);
    expect(await deleteTask(id(1), 'user')).toEqual({ error: 'Task not found' });
    expect(mock.events.filter((e) => e.payload?.action === 'deleted')).toHaveLength(1);
  });

  it('does not let a peer overwrite or re-introduce completed history this machine already holds', async () => {
    await seedHistory();
    const wire = (task) => ({ id: task.id, taskType: 'user', status: task.status, priority: task.priority, description: task.description, metadata: task.metadata });
    const res = await mergePeerTasks('user', [wire({ ...done(1, 200), description: 'Peer copy' }), wire(done(2000, 1)), wire(pending(2001))], { now: CLOCK });
    expect(res.changed).toBe(true);
    expect((await getTaskById(id(1))).description).toBe('Example task 1');
    expect(await inWorkingSet(id(1))).toBe(false);
    // A completion this machine has never seen, and a new open task, still arrive.
    expect(await inWorkingSet(id(2000))).toBe(true);
    expect(await inWorkingSet(id(2001))).toBe(true);
  });

  it('mints a unique id when a new task collides with a stored one, in the working set or in history', async () => {
    await seedHistory();
    const inHistory = await addTask({ description: 'Collides with history', id: id(1) }, 'user', { raw: true });
    expect(inHistory.id).toBe(`${id(1)}-dup2`);
    const again = await addTask({ description: 'Collides again', id: id(1) }, 'user', { raw: true });
    expect(again.id).toBe(`${id(1)}-dup3`);
    const live = await addTask({ description: 'Collides with an open task', id: id(900) }, 'user', { raw: true });
    expect(live.id).toBe(`${id(900)}-dup2`);
    expect((await getTaskById(id(1))).description).toBe('Example task 1');
    const ids = (await getUserTasks()).tasks.map((task) => task.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('stores two tasks created in the same millisecond as two tasks', async () => {
    const now = Date.parse('2026-10-20T12:00:00Z');
    const first = await addTask({ description: 'First of a burst' }, 'user', { now });
    const second = await addTask({ description: 'Second of a burst' }, 'user', { now });
    expect(second.id).not.toBe(first.id);
    expect((await getUserTasks()).tasks.map((task) => task.description).sort()).toEqual(['First of a burst', 'Second of a burst']);
  });
});
