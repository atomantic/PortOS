import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { mockPathsDataRoot, mockNoPeers, mockNoPeerSync, mockTestIdentity } from '../lib/mockPathsDataRoot.js';

// Two machines share one temp data root: a test swaps which document sits in goals.json.
// The real goal writers, snapshot and merge run; no database or live peer is touched (#28235).
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-goal-entry-sync-' });
vi.mock('../lib/fileUtils.js', async (original) => new Proxy(makeProxy(await original()), {
  get: (target, key) => key === 'dataPath' ? (...parts) => join(tempRoot, ...parts) : target[key],
}));
vi.mock('./instances.js', async (importOriginal) => mockNoPeers({}, {
  peerLogLabel: (await importOriginal()).peerLogLabel,
  resolveEffectiveCategories: () => ({}),
  updatePeer: async () => {},
}));
vi.mock('./instanceIdentity.js', () => mockTestIdentity());
vi.mock('./sharing/peerOutboundCoverage.js', () => mockNoPeerSync({}, {
  getOutboundCoverageForPeer: async () => ({ universe: new Set(), pipeline: new Set(), mediaCollections: new Set() }),
}));
vi.mock('./mediaJobQueue/index.js', () => ({ getJob: () => null }));
vi.mock('./sharing/annotationIdentity.js', () => ({ resolveBucketSourceName: async () => 'Test' }));
vi.mock('../lib/peer/peerHttpClient.js', () => ({ peerFetch: vi.fn(() => { throw new Error('Unexpected network request'); }) }));
vi.mock('./meatspace/meatspaceCalendar.js', () => ({ getActivities: async () => [] }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => 'UTC', userLocalToday: async () => new Date().toISOString().slice(0, 10) }));
vi.mock('./googleAuth.js', () => ({ getAuthenticatedClient: async () => ({}), needsScopeUpgrade: () => false, getTokens: async () => ({}) }));
vi.mock('./calendarApi.js', () => ({ createCalendarApi: () => ({ deleteEvent: async () => ({}) }) }));

const dataSync = await import('./dataSync.js');
const goals = await import('./identity/goals.js');
const todos = await import('./identity/todos.js');
const { removeScheduledEvents } = await import('./goalCalendarScheduler.js');
const { PATHS } = await import('../lib/fileUtils.js');

const goalsPath = join(PATHS.digitalTwin, 'goals.json');
const read = async () => JSON.parse(await readFile(goalsPath, 'utf8'));
const seed = async (doc) => {
  await mkdir(dirname(goalsPath), { recursive: true });
  await writeFile(goalsPath, JSON.stringify(doc));
};

const T0 = '2026-01-01T00:00:00.000Z';
const at = (minute) => `2026-01-05T09:${String(minute).padStart(2, '0')}:00.000Z`;
const milestone = (id, extra = {}) => ({ id, title: `Milestone ${id}`, targetDate: null, completedAt: null, tasks: [], createdAt: T0, ...extra });
const todo = (id, extra = {}) => ({ id, title: `Todo ${id}`, status: 'pending', completedAt: null, createdAt: T0, ...extra });
const progress = (id, extra = {}) => ({ id, date: '2026-01-01', note: `Note ${id}`, durationMinutes: null, createdAt: T0, ...extra });
const marathon = (extra = {}) => ({
  id: 'goal-marathon', title: 'Run a marathon', status: 'active', horizon: '1-year', parentId: null, tags: [],
  linkedActivities: [], linkedCalendars: [], featureAreas: [], progress: 0, progressHistory: [], progressLog: [], todos: [],
  milestones: [milestone('ms-5k')], checkIns: [], scheduledEvents: [], createdAt: T0, updatedAt: T0, ...extra,
});
const documentWith = (...goalList) => ({ goals: goalList, updatedAt: T0 });
const only = (doc) => doc.goals[0];
const idsOf = (list) => list.map(({ id }) => id);

/** Run `action` at `time` on the machine that holds `doc`; resolve its new document. */
const onMachine = async (doc, time, action) => {
  await seed(doc);
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(time) });
  await action();
  vi.useRealTimers();
  return read();
};
const snapshotOf = async (doc) => {
  await seed(doc);
  return dataSync.getSnapshot('goals');
};
const pull = async (doc, from) => {
  const { data } = await snapshotOf(from);
  await seed(doc);
  const result = await dataSync.applyRemote('goals', structuredClone(data));
  return { doc: await read(), result };
};

/** One sync in each direction, then the proof that both sides agree and that a repeat is silent. */
async function syncBoth(a, b) {
  const nextA = (await pull(a, b)).doc;
  const nextB = (await pull(b, nextA)).doc;
  // The other machine may pull first; the outcome is the same.
  const firstB = (await pull(b, a)).doc;
  const thenA = (await pull(a, firstB)).doc;
  expect(JSON.stringify(nextB.goals)).toBe(JSON.stringify(nextA.goals));
  expect(JSON.stringify(firstB.goals)).toBe(JSON.stringify(nextA.goals));
  expect(JSON.stringify(thenA.goals)).toBe(JSON.stringify(nextA.goals));
  expect((await snapshotOf(nextA)).checksum).toBe((await snapshotOf(nextB)).checksum);
  const idle = { applied: false, count: 0 };
  expect((await pull(nextA, nextB)).result).toEqual(idle);
  expect((await pull(nextB, nextA)).result).toEqual(idle);
  // A copy from before the sync, delivered late, changes nothing either.
  expect((await pull(nextA, b)).result).toEqual(idle);
  expect((await pull(nextB, a)).result).toEqual(idle);
  return only(nextA);
}

beforeEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});
afterEach(() => vi.useRealTimers());
afterAll(cleanup);

describe('entries of one goal changed on two machines between syncs (#28235)', () => {
  const base = () => documentWith(marathon());

  it.each([['the tick is later', at(1), at(2)], ['the tick is earlier', at(2), at(1)]])(
    'keeps the progress entry, the to-do and the ticked milestone when %s', async (_label, addedAt, tickedAt) => {
      const a = await onMachine(base(), addedAt, async () => {
        await goals.addProgressEntry('goal-marathon', { date: '2026-01-05', note: '10 km on the trip' });
        await todos.addTodo('goal-marathon', { title: 'buy shoes' });
      });
      const b = await onMachine(base(), tickedAt, () => goals.completeMilestone('goal-marathon', 'ms-5k'));

      const merged = await syncBoth(a, b);
      expect(merged.progressLog).toEqual([expect.objectContaining({ note: '10 km on the trip' })]);
      expect(merged.todos).toEqual([expect.objectContaining({ title: 'buy shoes' })]);
      expect(merged.milestones).toEqual([expect.objectContaining({ id: 'ms-5k', completedAt: tickedAt })]);
    });

  it('keeps an edit of an entry when the other machine changed only the goal later', async () => {
    const start = documentWith(marathon({
      todos: [todo('todo-1')], progressLog: [progress('prog-1')], milestones: [milestone('ms-5k', { tasks: [todo('ms-task-1')] })],
    }));
    const a = await onMachine(start, at(1), async () => {
      await todos.updateTodo('goal-marathon', 'todo-1', { status: 'done' });
      await goals.updateProgressEntry('goal-marathon', 'prog-1', { note: 'Corrected' });
      await goals.updateMilestone('goal-marathon', 'ms-5k', { title: 'Run 5 km' });
      await goals.completeMilestoneTask('goal-marathon', 'ms-5k', 'ms-task-1');
    });
    // Filling in the fields that a hand-added milestone lacks is no edit of it.
    const b = await onMachine(start, at(2), () => goals.updateGoal('goal-marathon', { title: 'Run the city marathon' }));

    const merged = await syncBoth(a, b);
    expect(merged).toMatchObject({
      title: 'Run the city marathon', todos: [{ status: 'done' }], progressLog: [{ note: 'Corrected' }],
      milestones: [{ title: 'Run 5 km', tasks: [{ status: 'done' }] }],
    });
  });

  it('keeps the newest progress value and one history point a day', async () => {
    const start = documentWith(marathon({ progress: 10, progressHistory: [{ date: '2026-01-05', value: 10, timestamp: at(0) }] }));
    const a = await onMachine(start, at(1), () => goals.updateGoalProgress('goal-marathon', 50));
    const b = await onMachine(start, at(2), () => todos.addTodo('goal-marathon', { title: 'buy shoes' }));

    const merged = await syncBoth(a, b);
    expect(merged.progress).toBe(50);
    expect(merged.progressHistory).toEqual([{ date: '2026-01-05', value: 50, timestamp: at(1) }]);
  });

  it('keeps deleted entries deleted when the machine that still holds them edited the goal later', async () => {
    const start = documentWith(marathon({
      todos: [todo('todo-gone'), todo('todo-kept')], progressLog: [progress('prog-gone'), progress('prog-kept')],
      milestones: [milestone('ms-gone'), milestone('ms-kept', { tasks: [todo('ms-task-gone'), todo('ms-task-kept')] })],
      scheduledEvents: ['gone', 'kept'].map((id) => ({
        id: `sched-${id}`, googleEventId: `evt-${id}`, calendarId: 'primary', milestoneId: `ms-${id}`, date: '2026-02-01', createdAt: T0,
      })),
    }));
    const a = await onMachine(start, at(1), async () => {
      await todos.deleteTodo('goal-marathon', 'todo-gone');
      await goals.deleteProgressEntry('goal-marathon', 'prog-gone');
      await goals.deleteMilestoneTask('goal-marathon', 'ms-kept', 'ms-task-gone');
      await removeScheduledEvents('goal-marathon', { milestoneId: 'ms-gone' });
      await goals.deleteMilestone('goal-marathon', 'ms-gone');
    });
    const b = await onMachine(start, at(2), () => goals.updateGoal('goal-marathon', { title: 'Run the city marathon' }));

    const merged = await syncBoth(a, b);
    expect(merged.title).toBe('Run the city marathon');
    expect(idsOf(merged.todos)).toEqual(['todo-kept']);
    expect(idsOf(merged.progressLog)).toEqual(['prog-kept']);
    expect(idsOf(merged.milestones)).toEqual(['ms-kept']);
    expect(idsOf(merged.milestones[0].tasks)).toEqual(['ms-task-kept']);
    expect(idsOf(merged.scheduledEvents)).toEqual(['sched-kept']);
  });

  it('keeps an entry that was edited after the other machine deleted it', async () => {
    const start = documentWith(marathon({ milestones: [milestone('ms-5k', { tasks: [todo('ms-task-1')] })] }));
    const a = await onMachine(start, at(1), () => goals.deleteMilestone('goal-marathon', 'ms-5k'));
    const b = await onMachine(start, at(2), () => goals.completeMilestoneTask('goal-marathon', 'ms-5k', 'ms-task-1'));
    expect((await syncBoth(a, b)).milestones).toMatchObject([{ id: 'ms-5k', tasks: [{ status: 'done' }] }]);
  });

  it.each(['acceptGoalPhases', 'acceptGoalDecomposition'])('does not bring replaced open milestones back after %s', async (accept) => {
    const start = documentWith(marathon({ milestones: [milestone('ms-done', { completedAt: at(0) }), milestone('ms-open')] }));
    const a = await onMachine(start, at(1), () => goals[accept]('goal-marathon', [
      { title: 'Second', order: 1 }, { title: 'First', order: 0 },
    ]));
    const b = await onMachine(start, at(2), () => todos.addTodo('goal-marathon', { title: 'buy shoes' }));
    expect((await syncBoth(a, b)).milestones.map(({ title }) => title)).toEqual(['Milestone ms-done', 'First', 'Second']);
  });

  it('moves a reviewed calendar entry between goals, and back, without a copy left behind', async () => {
    const review = { date: '2026-01-05', note: 'Long run', durationMinutes: 60 };
    const start = await onMachine(documentWith(marathon(), marathon({ id: 'goal-other' })), at(1), () => (
      goals.reconcileCalendarProgress('calendar-review:x', { ...review, goalId: 'goal-marathon' })
    ));
    const logs = (doc) => doc.goals.map((goal) => goal.progressLog.length);
    const moved = await onMachine(start, at(2), () => goals.reconcileCalendarProgress('calendar-review:x', { ...review, goalId: 'goal-other' }));
    const b = (await pull(start, moved)).doc;
    expect(logs(b)).toEqual([0, 1]);

    const movedBack = await onMachine(b, at(3), () => goals.reconcileCalendarProgress('calendar-review:x', { ...review, goalId: 'goal-marathon' }));
    expect(logs((await pull(moved, movedBack)).doc)).toEqual([1, 0]);
  });

  it('keeps one progress entry when both machines reviewed the same calendar event', async () => {
    const review = (note) => () => goals.reconcileCalendarProgress('calendar-review:x', { goalId: 'goal-marathon', date: '2026-01-05', note });
    const a = await onMachine(base(), at(1), review('First'));
    const b = await onMachine(base(), at(2), review('Second'));
    expect((await syncBoth(a, b)).progressLog).toEqual([expect.objectContaining({ note: 'Second' })]);
  });

  it('chooses the same copy on both machines when every stamp is equal', async () => {
    const copy = (name) => documentWith(marathon({
      title: `Title ${name}`, progress: name === 'a' ? 20 : 30, todos: [todo('todo-1', { title: name }), todo(`todo-${name}`)],
      checkIns: [{ id: `ci-${name}`, date: '2026-01-02', createdAt: T0 }],
    }));
    const merged = await syncBoth(copy('a'), copy('b'));
    expect(idsOf(merged.todos)).toEqual(['todo-1', 'todo-a', 'todo-b']);
    expect(idsOf(merged.checkIns)).toEqual(['ci-a', 'ci-b']);
  });

  it('reaches one result for three machines, whatever the order of the syncs', async () => {
    const start = documentWith(marathon({ todos: [todo('todo-1'), todo('todo-2')] }));
    const a = await onMachine(start, at(1), () => todos.deleteTodo('goal-marathon', 'todo-1'));
    const b = await onMachine(start, at(2), () => todos.updateTodo('goal-marathon', 'todo-2', { status: 'done' }));
    const c = await onMachine(start, at(3), () => goals.addMilestone('goal-marathon', { title: '10k' }));
    const chain = async (first, second, third) => (await pull((await pull(first, second)).doc, third)).doc.goals;
    const expected = await chain(a, b, c);
    expect(expected[0].todos).toEqual([expect.objectContaining({ id: 'todo-2', status: 'done' })]);
    expect(expected[0].milestones.map(({ title }) => title)).toEqual(['Milestone ms-5k', '10k']);
    for (const order of [[a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) expect(await chain(...order)).toEqual(expected);
  });

  it('keeps the newest removal records when a goal has too many', async () => {
    const stamp = (index) => new Date(Date.parse(at(0)) + index).toISOString();
    const records = (from, to) => Object.fromEntries(Array.from({ length: to - from }, (_, index) => [`todo-${from + index}`, stamp(from + index)]));
    const merged = await syncBoth(
      documentWith(marathon({ removedEntries: records(0, 1500) })), documentWith(marathon({ removedEntries: records(1000, 2001) })),
    );
    expect(Object.keys(merged.removedEntries)).toHaveLength(2000);
    expect(merged.removedEntries).not.toHaveProperty('todo-0');
    expect(merged.removedEntries['todo-2000']).toBe(stamp(2000));
  });

  it('gives both machines one checksum when each added a goal of its own', async () => {
    const a = documentWith(marathon(), marathon({ id: 'goal-a' }));
    const b = documentWith(marathon(), marathon({ id: 'goal-b' }));
    const nextA = (await pull(a, b)).doc;
    const nextB = (await pull(b, nextA)).doc;
    expect((await snapshotOf(nextA)).checksum).toBe((await snapshotOf(nextB)).checksum);
  });
});

describe('a goal from an older peer (#28235)', () => {
  it('merges without removal records or entry stamps, and takes its later unstamped edit', async () => {
    const ours = await onMachine(documentWith(marathon({ todos: [todo('todo-1'), todo('todo-gone')] })), at(1), () => todos.deleteTodo('goal-marathon', 'todo-gone'));
    const older = documentWith(marathon({ updatedAt: at(2), todos: [todo('todo-1', { status: 'done' }), todo('todo-gone'), todo('todo-new')] }));
    const merged = await syncBoth(ours, older);
    expect(merged.todos.map(({ id, status }) => [id, status])).toEqual([['todo-1', 'done'], ['todo-new', 'pending']]);
  });

  it('tells a missing, an invalid and an empty list apart', async () => {
    const { progressLog: _log, checkIns: _checkIns, ...rest } = marathon({ updatedAt: at(2), todos: [], milestones: 'broken' });
    const older = documentWith({ ...rest, removedEntries: ['broken'] });
    const { checkIns: _ours, ...ours } = marathon({ todos: [todo('todo-1')], progressLog: [progress('prog-1')] });
    const merged = await syncBoth(documentWith(ours), older);
    expect(idsOf(merged.todos)).toEqual(['todo-1']);
    expect(idsOf(merged.progressLog)).toEqual(['prog-1']);
    expect(idsOf(merged.milestones)).toEqual(['ms-5k']);
    expect(merged).not.toHaveProperty('checkIns');
    expect(merged).not.toHaveProperty('removedEntries');
  });

  it('keeps entries that carry no id', async () => {
    const a = documentWith(marathon({ progressLog: [{ date: '2026-01-02', note: 'Old entry' }] }));
    const b = documentWith(marathon({ updatedAt: at(1), progressLog: [{ date: '2026-01-03', note: 'Other entry' }] }));
    expect((await syncBoth(a, b)).progressLog.map(({ note }) => note)).toEqual(['Old entry', 'Other entry']);
  });
});
