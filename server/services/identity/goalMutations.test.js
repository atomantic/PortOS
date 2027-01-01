import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';

const h = vi.hoisted(() => ({ document: null, readBarrier: null, aiBarrier: null, mirror: null }));
// Detached snapshots reproduce real read/modify/write races without touching a
// filesystem, database, provider, or the user's MortalLoom store.
vi.mock('../../lib/fileUtils.js', () => ({
  PATHS: { digitalTwin: '/isolated-test/digital-twin', meatspace: '/isolated-test/meatspace' },
  ensureDir: async () => {},
  readJSONFileStrict: async path => {
    const value = path.endsWith('goals.json') ? structuredClone(h.document) : {};
    const barrier = path.endsWith('goals.json') && h.readBarrier;
    if (barrier) {
      h.readBarrier = null;
      barrier.entered.resolve();
      await barrier.release.promise;
    }
    return { ok: true, value };
  },
  readJSONFile: async () => structuredClone(h.document),
  // Only the goals document is stored; the other files a goals write keeps are not under test.
  atomicWrite: vi.fn(async (path, value) => { if (path.endsWith('goals.json')) h.document = structuredClone(value); })
}));
vi.mock('../mortalLoomStore.js', () => ({
  mlGetProfileIfEnabled: async () => null,
  isMortalLoomEnabled: async () => h.mirror !== null,
  mlArrayIfEnabled: async () => structuredClone(h.mirror),
  mlApplyGoalChanges: vi.fn(async (_before, goals) => { h.mirror = structuredClone(goals); }),
  mlStorePath: async () => 'scratch-store'
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'instance-a', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../askConversations.js', () => ({ eraseSourceIds: async () => 0 }));
vi.mock('../goalCopies.js', () => ({ forgetGoalCopies: async () => {} }));
vi.mock('../userTimezone.js', () => ({ userLocalToday: async () => '2026-01-01' }));
vi.mock('../meatspace/meatspaceCalendar.js', () => ({ getActivities: async () => [] }));
vi.mock('../genome.js', () => ({ getGenomeSummary: async () => null }));
vi.mock('../provider/providers.js', () => ({ getActiveProvider: async () => ({ id: 'example', type: 'api', defaultModel: 'example' }), getProviderById: async () => null }));
vi.mock('../aiProvider.js', () => ({
  parseLLMJSON: JSON.parse,
  callProviderAISimple: async () => {
    h.aiBarrier.entered.resolve();
    await h.aiBarrier.release.promise;
    return { text: JSON.stringify({ status: 'on-track', assessment: 'Example assessment' }) };
  }
}));

import { atomicWrite } from '../../lib/fileUtils.js';
import { mutateGoals } from './store.js';
import * as goals from './goals.js';
import * as todos from './todos.js';

const barrier = () => ({ entered: Promise.withResolvers(), release: Promise.withResolvers() });
const goal = () => ({ id: 'example', title: 'Example goal', status: 'active', milestones: [], progress: 0, todos: [] });
beforeEach(() => {
  h.document = { goals: [goal()] };
  h.readBarrier = null;
  h.aiBarrier = null;
  h.mirror = null;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shared goal document writers', () => {
  it('retains todo and goal edits behind an overlapping progress/check-in write', async () => {
    const held = barrier();
    const progressing = mutateGoals(async doc => {
      held.entered.resolve();
      await held.release.promise;
      doc.goals[0].progress = 40;
      doc.goals[0].checkIns = [{ id: 'queued-check-in' }];
      return doc;
    });
    await held.entered.promise;
    const adding = todos.addTodo('example', { title: 'Practice' });
    const editing = goals.updateGoal('example', { title: 'Updated goal' });
    // Flush ready I/O on the isolated adapter while the first writer is held.
    await setImmediate();
    expect(atomicWrite).not.toHaveBeenCalled();
    held.release.resolve();
    const [, todo] = await Promise.all([progressing, adding, editing]);
    expect(h.document.goals[0]).toMatchObject({
      title: 'Updated goal', progress: 40,
      checkIns: [{ id: 'queued-check-in' }], todos: [{ id: todo.id, title: 'Practice' }]
    });
    await Promise.all([
      todos.updateTodo('example', todo.id, { status: 'done' }),
      goals.addProgressEntry('example', { date: '2026-01-01', note: 'Example progress' })
    ]);
    expect(h.document.goals[0].todos[0]).toMatchObject({ status: 'done', completedAt: expect.any(String) });
    expect(h.document.goals[0].progressLog).toHaveLength(1);
    await Promise.all([todos.deleteTodo('example', todo.id), goals.updateGoalProgress('example', 60)]);
    expect(h.document.goals[0]).toMatchObject({ todos: [], progress: 60 });
  });

  it('never writes stale normalization over a concurrent goal edit', async () => {
    h.readBarrier = barrier();
    const held = h.readBarrier;
    const reading = goals.getGoals();
    await held.entered.promise;
    await goals.addProgressEntry('example', { date: '2026-01-01', note: 'Retain me' });
    await goals.updateGoal('example', { title: 'Retain title' });
    held.release.resolve();
    expect((await reading).goals[0]).toMatchObject({ title: 'Example goal', tags: [] });
    expect(atomicWrite).toHaveBeenCalledTimes(2);
    atomicWrite.mockClear();
    expect((await goals.getGoals()).goals[0]).toMatchObject({ title: 'Retain title', progressLog: [{ note: 'Retain me' }], tags: [] });
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('keeps slow AI work outside the queue and appends to the latest goal', async () => {
    h.aiBarrier = barrier();
    const checking = goals.checkInGoal('example');
    await h.aiBarrier.entered.promise;
    await Promise.all([
      goals.updateGoal('example', { title: 'Edited during AI' }),
      todos.addTodo('example', { title: 'Added during AI' }),
      goals.updateGoalProgress('example', 25)
    ]);
    h.aiBarrier.release.resolve();
    const checkIn = await checking;
    expect(h.document.goals[0]).toMatchObject({ title: 'Edited during AI', progress: 25,
      todos: [{ title: 'Added during AI' }], checkIns: [{ id: checkIn.id }] });
  });

  it('does not resurrect a goal deleted during an AI check-in', async () => {
    h.aiBarrier = barrier();
    const checking = goals.checkInGoal('example');
    await h.aiBarrier.entered.promise;
    await goals.deleteGoal('example');
    h.aiBarrier.release.resolve();
    await expect(checking).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(h.document.goals).toEqual([]);
  });

  it('preserves missing-record results without writing or mirroring', async () => {
    expect(await todos.addTodo('missing', { title: 'Absent' })).toBeNull();
    expect(await todos.updateTodo('example', 'missing', { title: 'Absent' })).toBeNull();
    expect(await todos.deleteTodo('example', 'missing')).toBeNull();
    expect(await goals.completeMilestoneTask('example', 'missing', 'missing')).toBeNull();
    expect(atomicWrite).not.toHaveBeenCalled();
    await expect(goals.acceptGoalPhases('missing', [])).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('stamps a todo completion once, preserves it on repeat, and clears it when reopened', async () => {
    const todo = await todos.addTodo('example', { title: 'Practice' });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const completed = await todos.updateTodo('example', todo.id, { status: 'done' });
    const completedAt = completed.completedAt;
    expect(completedAt).toEqual(expect.any(String));
    expect(completedAt).toBe('2026-01-01T00:00:00.000Z');

    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    const repeated = await todos.updateTodo('example', todo.id, { status: 'done' });
    expect(repeated.completedAt).toBe(completedAt);

    const reopened = await todos.updateTodo('example', todo.id, { status: 'in-progress' });
    expect(reopened.completedAt).toBeNull();
  });

  it('changes and deletes one milestone and leaves the others', async () => {
    h.document.goals[0].milestones = [
      { id: 'm1', title: 'Drfat', description: '', targetDate: '2026-02-01', completedAt: null, tasks: [] },
      { id: 'm2', title: 'Second', completedAt: '2026-01-01T00:00:00.000Z', tasks: [] },
    ];
    await goals.updateMilestone('example', 'm1', { title: 'Draft', description: 'Ten pages', targetDate: null });
    expect(h.document.goals[0].milestones[0]).toMatchObject({ id: 'm1', title: 'Draft', description: 'Ten pages', targetDate: null });
    await goals.deleteMilestone('example', 'm1');
    expect(h.document.goals[0].milestones.map(({ id }) => id)).toEqual(['m2']);
    expect(await goals.updateMilestone('example', 'm1', { title: 'Gone' })).toBeNull();
    expect(await goals.deleteMilestone('missing', 'm2')).toBeNull();
  });

  it('changes one task of a milestone and keeps its state', async () => {
    const task = { id: 't1', title: 'Mesure', priority: 'low', estimateMinutes: 30, status: 'done', completedAt: '2026-01-01T00:00:00.000Z' };
    h.document.goals[0].milestones = [{ id: 'm1', title: 'Prepare', completedAt: null, tasks: [task, { id: 't2', title: 'Cut' }] }];
    await goals.updateMilestoneTask('example', 'm1', 't1', { title: 'Measure', estimateMinutes: null });
    expect(h.document.goals[0].milestones[0].tasks).toEqual([{ ...task, title: 'Measure', estimateMinutes: null, updatedAt: expect.any(String) }, { id: 't2', title: 'Cut' }]);
    expect(await goals.updateMilestoneTask('example', 'm1', 'missing', { title: 'Gone' })).toBeNull();
    expect(await goals.updateMilestoneTask('example', 'missing', 't1', { title: 'Gone' })).toBeNull();
  });

  it('adds and deletes a single task of a milestone', async () => {
    h.document.goals[0].milestones = [{ id: 'm1', title: 'Prepare', completedAt: null, tasks: [{ id: 't1', title: 'Cut' }] }, { id: 'm2', title: 'From an older version' }];
    await goals.addMilestoneTask('example', 'm1', { title: 'Measure', priority: 'high' });
    expect(h.document.goals[0].milestones[0].tasks).toEqual([
      { id: 't1', title: 'Cut' },
      expect.objectContaining({ id: expect.stringMatching(/^ms-task-/), title: 'Measure', priority: 'high', estimateMinutes: null, status: 'pending' }),
    ]);
    await goals.addMilestoneTask('example', 'm2', { title: 'First', estimateMinutes: 20 });
    expect(h.document.goals[0].milestones[1].tasks).toMatchObject([{ title: 'First', priority: 'medium', estimateMinutes: 20 }]);
    await goals.deleteMilestoneTask('example', 'm1', 't1');
    expect(h.document.goals[0].milestones[0].tasks.map(({ title }) => title)).toEqual(['Measure']);
    expect(await goals.addMilestoneTask('example', 'missing', { title: 'Gone' })).toBeNull();
    expect(await goals.deleteMilestoneTask('example', 'm1', 't1')).toBeNull();
  });

  it('corrects a progress entry and the link to an activity in place', async () => {
    const entry = await goals.addProgressEntry('example', { date: '2025-12-20', note: 'Practsied', durationMinutes: 30 });
    await goals.updateProgressEntry('example', entry.id, { note: 'Practised', durationMinutes: null });
    expect(h.document.goals[0].progressLog).toEqual([{ ...entry, note: 'Practised', durationMinutes: null, updatedAt: expect.any(String) }]);
    expect(await goals.updateProgressEntry('example', 'missing', { note: 'Gone' })).toBeNull();

    await goals.linkActivity('example', { activityName: 'Walk', requiredFrequency: 4, note: 'By the river' });
    await goals.linkActivity('example', { activityName: 'Read' });
    await goals.linkActivity('example', { activityName: 'Walk', requiredFrequency: null, note: '' });
    expect(h.document.goals[0].linkedActivities).toEqual([
      { activityName: 'Walk', requiredFrequency: null, note: '' }, { activityName: 'Read', requiredFrequency: null, note: '' },
    ]);
  });

  it('keeps the day a goal was completed or given up until it is active again', async () => {
    const day = ({ completedDate, abandonedDate }) => [completedDate ?? null, abandonedDate ?? null];
    expect(day(await goals.updateGoal('example', { status: 'completed' }))).toEqual(['2026-01-01', null]);
    h.document.goals[0].completedDate = '2025-12-24';
    expect(day(await goals.updateGoal('example', { title: 'Renamed', status: 'completed' }))).toEqual(['2025-12-24', null]);
    expect(day(await goals.updateGoal('example', { status: 'active' }))).toEqual([null, null]);
    expect(day(await goals.updateGoal('example', { status: 'abandoned' }))).toEqual([null, '2026-01-01']);
  });

  it('returns null when updating or deleting a todo under an unknown goal', async () => {
    expect(await todos.updateTodo('missing', 'todo-1', { title: 'No goal' })).toBeNull();
    expect(await todos.deleteTodo('missing', 'todo-1')).toBeNull();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('stores explicit todo priority and estimate and applies defaults when omitted', async () => {
    const prioritized = await todos.addTodo('example', { title: 'Long run', priority: 'high', estimateMinutes: 90 });
    expect(prioritized).toMatchObject({ priority: 'high', estimateMinutes: 90 });

    const defaults = await todos.addTodo('example', { title: 'Stretch' });
    expect(defaults).toMatchObject({ priority: 'medium', estimateMinutes: null });
  });

  it('mirrors the serialized final document and keeps explicit imports local', async () => {
    h.mirror = [goal()];
    await Promise.all([todos.addTodo('example', { title: 'Mirrored todo' }), goals.updateGoalProgress('example', 50)]);
    expect(h.mirror[0]).toMatchObject({ progress: 50, todos: [{ title: 'Mirrored todo' }] });
    await mutateGoals(doc => {
      doc.goals.push({ id: 'imported' });
      return doc;
    }, { localOnly: true });
    expect(h.document.goals.map(g => g.id)).toEqual(['example', 'imported']);
    expect(h.mirror.map(g => g.id)).toEqual(['example']);
  });
});
