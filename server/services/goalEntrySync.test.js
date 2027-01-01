import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { mockPathsDataRoot, mockNoPeers, mockNoPeerSync, mockTestIdentity } from '../lib/mockPathsDataRoot.js';

// Two machines share one temp data root: a test swaps which document sits in goals.json.
// The real goal writers, snapshot and merge run; no database or live peer is touched (#28235).
// The companion app's store is a scratch file, off unless a test turns it on (#28246).
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-goal-entry-sync-' });
vi.mock('../lib/fileUtils.js', async (original) => new Proxy(makeProxy(await original()), {
  get: (target, key) => key === 'dataPath' ? (...parts) => join(tempRoot, ...parts) : target[key],
}));
const h = vi.hoisted(() => ({ mortalloom: undefined }));
vi.mock('./settings.js', async (original) => ({ ...await original(), getSettings: async () => ({ mortalloom: h.mortalloom }) }));
// Stands in for the native atomic-replace helper of the shared store.
vi.mock('../lib/childProcess.js', async (original) => {
  const { promisify } = await import('node:util');
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: async (file, [action, target, _mode, _before, after]) => {
    if (file === '/usr/bin/swiftc') return { stdout: '', stderr: '' };
    if (action !== 'commit') throw new Error('Unexpected helper command');
    await writeFile(target, await readFile(after), { mode: 0o600 });
    return { stdout: 'ok' };
  } });
  return { ...await original(), execFile };
});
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
const { editGoals } = await import('./identity/store.js');
const { restoreMortalLoomSnapshot } = await import('./mortalLoomStore.js');
const { appendTurn, createConversation, getConversation } = await import('./askConversations.js');
const { queueCheckinsWrite } = await import('./telegramCheckins.js');
const { listMortalLoomSnapshots, mortalLoomRevision } = await import('./mortalLoomCommit.js');
const { computeEffectiveExcludes, isRestorePreservedPath } = await import('./backup/excludes.js');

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
  h.mortalloom = undefined;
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

describe('entries deleted in the companion app (#28246)', () => {
  const GOAL = 'AAAAAAAA-0000-4000-8000-000000000001';
  const FIVE_K = 'BBBBBBBB-0000-4000-8000-000000000002';
  const TEN_K = 'CCCCCCCC-0000-4000-8000-000000000003';
  const PEER = 'DDDDDDDD-0000-4000-8000-000000000004';
  const CHECK_IN = 'EEEEEEEE-0000-4000-8000-000000000005';
  const storePath = join(tempRoot, 'app', 'MortalLoom.json');
  const memoryPath = join(PATHS.digitalTwin, 'mortalloom-goal-entries.json');

  const native = (id) => ({ id, title: `Milestone ${id}`, completed: false });
  const checkIn = { id: CHECK_IN, date: '2026-01-02', progressPct: 10, note: 'From the app' };
  const appGoal = (fields = {}) => ({
    id: GOAL, title: 'Run a marathon', createdDate: '2026-01-01', status: 'active',
    milestones: [native(FIVE_K)], checkIns: [checkIn], ...fields,
  });
  const appStore = (fields) => ({
    profile: { lifestyle: { smokingStatus: 'never', dietQuality: 'good', stressLevel: 'low', exerciseMinutesPerWeek: 0, sleepHoursPerNight: 8 } },
    alcoholDrinks: [], alcoholPresets: [], nicotineEntries: [], nicotinePresets: [], bloodTests: [], eyeExams: [], epigeneticTests: [],
    ...fields,
  });
  const putStore = async (...goalList) => {
    await mkdir(dirname(storePath), { recursive: true });
    await writeFile(storePath, JSON.stringify(appStore({ goals: goalList })));
  };
  const readStore = async () => JSON.parse(await readFile(storePath, 'utf8'));
  const emptied = () => appGoal({ milestones: [], checkIns: [] });

  /** The PortOS copy of the app's goal, with milestone ids as `local` writes them. */
  const portosDoc = ({ milestoneId = FIVE_K, ...extra } = {}) => documentWith(marathon({
    id: GOAL, milestones: [milestone(milestoneId)], checkIns: [{ ...checkIn }], ...extra,
  }));
  /** A write on the machine that syncs with the app. */
  const withApp = async (doc, minute, action) => {
    h.mortalloom = { enabled: true, path: storePath };
    return onMachine(doc, at(minute), action);
  };
  /** Any write that touches nothing the app shares. */
  const write = () => todos.addTodo(GOAL, { title: 'buy shoes' });
  const rename = () => goals.updateGoal(GOAL, { title: 'Run the city marathon' });
  /** The other machine has no app, and a data folder of its own. */
  const onPeer = async (work) => {
    const memory = await readFile(memoryPath, 'utf8').catch(() => null);
    const app = h.mortalloom;
    h.mortalloom = undefined;
    const result = await work();
    h.mortalloom = app;
    if (memory === null) await rm(memoryPath, { force: true });
    else await writeFile(memoryPath, memory);
    return result;
  };
  const peerPull = (doc, from) => onPeer(async () => only((await pull(doc, from)).doc));
  /** This machine takes the other copy; its app sync stays as it was. */
  const take = async (doc, from) => (await pull(doc, from)).doc;

  it.each([['the app id', FIVE_K], ['a prefixed PortOS id', `ms-${FIVE_K}`]])(
    'removes the deleted milestone and check-in from the peer, kept under %s', async (_label, milestoneId) => {
      await putStore(appGoal());
      const start = portosDoc({ milestoneId });
      const seen = await withApp(start, 1, write);
      await putStore(emptied());
      const renamed = await withApp(seen, 2, rename);

      expect(only(renamed).removedEntries).toEqual({ [milestoneId]: at(2), [CHECK_IN]: at(2) });
      const peer = await peerPull(start, renamed);
      expect(peer).toMatchObject({ title: 'Run the city marathon', milestones: [], checkIns: [] });
    });

  it('records nothing for entries the app never held', async () => {
    await putStore(appGoal());
    const seen = await withApp(portosDoc(), 1, write);
    // Shares its UUID with the app's check-in, but the `ci-` row is PortOS's own.
    const portosOnly = { id: `ci-${CHECK_IN}`, date: '2026-01-03', assessment: 'PortOS only' };
    const fromPeer = portosDoc({ milestones: [milestone(FIVE_K), milestone(PEER)], checkIns: [checkIn, portosOnly] });
    const merged = await take(seen, fromPeer);
    await putStore(appGoal({ checkIns: [] }));
    const next = await withApp(merged, 2, rename);

    expect(only(next).removedEntries).toEqual({ [CHECK_IN]: at(2) });
    const peer = await peerPull(fromPeer, next);
    expect(idsOf(peer.milestones)).toEqual([FIVE_K, PEER]);
    expect(idsOf(peer.checkIns)).toEqual([portosOnly.id]);
  });

  it('records nothing on the first write after the update', async () => {
    await putStore(emptied());
    expect(only(await withApp(portosDoc(), 1, rename))).not.toHaveProperty('removedEntries');
  });

  it('records nothing and keeps what it knew while the app store is missing', async () => {
    await putStore(appGoal());
    const seen = await withApp(portosDoc(), 1, write);
    await rm(storePath);
    const during = await withApp(seen, 2, write);
    expect(only(during)).not.toHaveProperty('removedEntries');

    await putStore(emptied());
    expect(Object.keys(only(await withApp(during, 3, write)).removedEntries)).toEqual([CHECK_IN, FIVE_K].sort());
  });

  it.each([['corrupt', '{"goals": ['], ['a goals value that is no list', JSON.stringify({ goals: {} })]])(
    'writes and records nothing when the app store is %s', async (_label, content) => {
      await putStore(appGoal());
      const seen = await withApp(portosDoc(), 1, write);
      await writeFile(storePath, content);
      await expect(withApp(seen, 2, write)).rejects.toThrow();
      expect(await read()).toEqual(seen);
    });

  it('records nothing when the app store has no goals list', async () => {
    await putStore(appGoal());
    const seen = await withApp(portosDoc(), 1, write);
    await writeFile(storePath, JSON.stringify(appStore({})));
    expect(only(await withApp(seen, 2, write))).not.toHaveProperty('removedEntries');
  });

  it('records nothing for a goal without entry lists', async () => {
    await putStore(appGoal());
    const seen = await withApp(portosDoc(), 1, write);
    const { milestones: _milestones, checkIns: _checkIns, ...bare } = appGoal();
    await putStore(bare);
    expect(only(await withApp(seen, 2, write))).not.toHaveProperty('removedEntries');
  });

  it.each([['corrupt', '{"goals": {'], ['about another store file', null]])(
    'records nothing when the remembered file is %s', async (_label, content) => {
      await putStore(appGoal());
      const seen = await withApp(portosDoc(), 1, write);
      const memory = JSON.parse(await readFile(memoryPath, 'utf8'));
      await writeFile(memoryPath, content ?? JSON.stringify({ ...memory, storePath: join(tempRoot, 'old.json') }));
      await putStore(emptied());
      expect(only(await withApp(seen, 2, write))).not.toHaveProperty('removedEntries');
    });

  it('starts over after a goal write with sync off', async () => {
    await putStore(appGoal());
    const seen = await withApp(portosDoc(), 1, write);
    h.mortalloom = { enabled: false, path: storePath };
    const off = await onMachine(seen, at(2), write);
    await putStore(emptied());
    expect(only(await withApp(off, 3, write))).not.toHaveProperty('removedEntries');
  });

  it('remembers what a write pushed into the app, so that a later deletion there is recorded', async () => {
    await putStore(appGoal());
    const added = await withApp(portosDoc(), 1, () => goals.addMilestone(GOAL, { title: '10k' }));
    const addedId = only(added).milestones[1].id;
    expect((await readStore()).goals[0].milestones).toHaveLength(2);
    await putStore(appGoal());
    expect(Object.keys(only(await withApp(added, 2, write)).removedEntries)).toEqual([addedId]);
  });

  it('records a deletion that happens in the app while a write that pushes is running', async () => {
    await putStore(appGoal());
    h.mortalloom = { enabled: true, path: storePath };
    const during = await onMachine(portosDoc(), at(1), () => editGoals(async (doc) => {
      await putStore(appGoal({ milestones: [] }));
      doc.goals[0].title = 'Run the city marathon';
    }));
    expect(only(await withApp(during, 2, write)).removedEntries).toEqual({ [FIVE_K]: at(2) });
  });

  it('repeats no record and adds none when a crash left the older memory', async () => {
    await putStore(appGoal({ milestones: [native(FIVE_K), native(TEN_K)] }));
    const seen = await withApp(portosDoc({ milestones: [milestone(FIVE_K), milestone(TEN_K)] }), 1, write);
    const older = await readFile(memoryPath, 'utf8');
    await putStore(appGoal({ milestones: [native(TEN_K)] }));
    const recorded = await withApp(seen, 2, write);
    await writeFile(memoryPath, older);
    expect(only(await withApp(recorded, 3, write)).removedEntries).toEqual({ [FIVE_K]: at(2) });
  });

  it('gives an entry that the app holds again back to the peer', async () => {
    await putStore(appGoal());
    const start = portosDoc();
    const seen = await withApp(start, 1, write);
    await putStore(emptied());
    const recorded = await withApp(seen, 2, write);
    const without = await onPeer(async () => take(start, recorded));
    expect(only(without).milestones).toEqual([]);

    await putStore(appGoal());
    const back = await withApp(recorded, 3, write);
    const peer = await peerPull(without, back);
    expect(idsOf(peer.milestones)).toEqual([FIVE_K]);
    expect(idsOf(peer.checkIns)).toEqual([CHECK_IN]);
    // It also survives the peer's copy, which still carries the old removal, coming home.
    expect(idsOf(only(await take(back, documentWith(peer))).milestones)).toEqual([FIVE_K]);
  });

  it('does not take a peer deletion of an entry the app still holds for a re-added one', async () => {
    await putStore(appGoal());
    const start = portosDoc();
    const seen = await withApp(start, 1, write);
    const deleted = await onPeer(() => onMachine(start, at(2), () => goals.deleteMilestone(GOAL, FIVE_K)));
    const merged = await take(seen, deleted);
    const next = await withApp(merged, 3, write);
    expect((await peerPull(deleted, next)).milestones).toEqual([]);
  });

  it('treats a restored recovery copy as a rollback, not as deletions', async () => {
    await putStore(appGoal());
    const added = await withApp(portosDoc(), 1, () => goals.addMilestone(GOAL, { title: '10k' }));
    const [copy] = await listMortalLoomSnapshots(storePath);
    await restoreMortalLoomSnapshot({ id: copy.id, expectedRevision: mortalLoomRevision(await readFile(storePath)) });
    expect((await readStore()).goals[0].milestones).toHaveLength(1);
    expect(only(await withApp(added, 2, write))).not.toHaveProperty('removedEntries');
  });

  it('keeps the remembered file out of backups and restores', () => {
    const file = 'digital-twin/mortalloom-goal-entries.json';
    expect(memoryPath.endsWith(file)).toBe(true);
    expect(computeEffectiveExcludes()).toContain(`/${file}`);
    expect(isRestorePreservedPath(file)).toBe(true);
  });

  // Uses only the helpers above, so that it stands on its own (#28252).
  describe('whole goals deleted in the companion app (#28252)', () => {
    const TOP = '11111111-0000-4000-8000-000000000001';
    const MIDDLE = '22222222-0000-4000-8000-000000000002';
    const CHILD = '33333333-0000-4000-8000-000000000003';
    const PEER_CHILD = '44444444-0000-4000-8000-000000000004';
    const PEER_ROOT = '55555555-0000-4000-8000-000000000005';

    const row = (id, parentId = null) => ({ id, title: `Goal ${id}`, createdDate: '2026-01-01', status: 'active', parentId, milestones: [], checkIns: [] });
    const held = (id, parentId = null, extra = {}) => marathon({ id, title: `Goal ${id}`, parentId, milestones: [], ...extra });
    /** A write that changes nothing of its own. */
    const nothing = () => editGoals(() => {});
    const parents = (doc) => Object.fromEntries(doc.goals.map(({ id, parentId }) => [id, parentId]));
    const tombstoned = (doc) => (doc.goalTombstones ?? []).map(({ id }) => id).sort();
    /** One goal in the app and in PortOS, seen by one write, then deleted in the app. */
    const deletedInApp = async (extra) => {
      const start = documentWith(held(GOAL, null, extra));
      await putStore(row(GOAL));
      const seen = await withApp(start, 1, nothing);
      await putStore();
      return { start, seen };
    };
    const expectKept = (doc) => {
      expect(idsOf(doc.goals)).toContain(GOAL);
      expect(tombstoned(doc)).toEqual([]);
    };

    it.each([['the app id', (id) => id], ['a prefixed PortOS id', (id) => `goal-${id}`]])(
      'removes the goal here and on the peer and moves its children up, kept under %s', async (_label, local) => {
        const top = local(TOP);
        const goal = local(GOAL);
        const start = documentWith(
          held(top), held(goal, top), held(local(CHILD), goal), held(local(PEER_CHILD), goal), held(local(PEER_ROOT)),
        );
        await putStore(row(TOP), row(GOAL, TOP), row(CHILD, GOAL));
        const seen = await withApp(start, 1, nothing);
        await putStore(row(TOP), row(CHILD, GOAL));
        const next = await withApp(seen, 2, nothing);

        const kept = { [top]: null, [local(CHILD)]: top, [local(PEER_CHILD)]: top, [local(PEER_ROOT)]: null };
        expect(parents(next)).toEqual(kept);
        expect(next.goalTombstones).toEqual([{ id: goal, deletedAt: at(2) }]);
        expect((await readStore()).goals.find(({ id }) => id === CHILD).parentId).toBe(TOP);
        const peer = await onPeer(() => take(start, next));
        expect(parents(peer)).toEqual(kept);
        expect(parents(await take(next, peer))).toEqual(kept);
      });

    it('moves children to the nearest surviving ancestor when a whole chain was deleted', async () => {
      const start = documentWith(held(TOP), held(MIDDLE, TOP), held(GOAL, MIDDLE), held(CHILD, GOAL), held(PEER_CHILD, GOAL));
      await putStore(row(TOP), row(MIDDLE, TOP), row(GOAL, MIDDLE), row(CHILD, GOAL));
      const seen = await withApp(start, 1, nothing);
      await putStore(row(TOP), row(CHILD, GOAL));
      const next = await withApp(seen, 2, nothing);

      expect(parents(next)).toEqual({ [TOP]: null, [CHILD]: TOP, [PEER_CHILD]: TOP });
      expect(tombstoned(next)).toEqual([MIDDLE, GOAL].sort());
      expect(parents(await onPeer(() => take(start, next)))).toEqual(parents(next));
    });

    it('records a goal that the app drops while a write that pushes is running', async () => {
      await putStore(row(GOAL), row(TOP));
      h.mortalloom = { enabled: true, path: storePath };
      const during = await onMachine(documentWith(held(GOAL), held(TOP)), at(1), () => editGoals(async (doc) => {
        await putStore(row(TOP));
        doc.goals.find(({ id }) => id === TOP).title = 'Renamed';
      }));
      expect(tombstoned(await withApp(during, 2, nothing))).toEqual([GOAL]);
    });

    it('erases the copies of a goal that the app deleted', async () => {
      const chat = await createConversation({ title: 'About goals' });
      await appendTurn(chat.id, {
        role: 'assistant', content: 'See your goal', sources: [{ id: `goal:${GOAL}`, kind: 'goal', title: 'Goal', snippet: 'Quoted' }],
      });
      const { seen } = await deletedInApp();
      await withApp(seen, 2, nothing);
      await vi.waitFor(async () => {
        expect((await getConversation(chat.id)).turns[0].sources[0]).toMatchObject({ erased: true, snippet: '' });
      });
    });

    // The Telegram check-in log saves its answer on the goal while it holds its own write queue.
    it('lets a write finish for a caller that holds a queue the cleanup needs', async () => {
      await putStore(row(GOAL), row(TOP));
      const seen = await withApp(documentWith(held(GOAL), held(TOP)), 1, nothing);
      await putStore(row(TOP));
      const answer = (note) => queueCheckinsWrite(() => goals.addProgressEntry(TOP, { date: '2026-01-05', note }));
      const next = await withApp(seen, 2, async () => {
        await answer('First');
        await answer('Second');
      });
      expect(next.goals.find(({ id }) => id === TOP).progressLog.map(({ note }) => note).sort()).toEqual(['First', 'Second']);
      expect(tombstoned(next)).toEqual([GOAL]);
    });

    it('records no deleted goal on the first write after the update', async () => {
      await putStore();
      expectKept(await withApp(documentWith(held(GOAL)), 1, write));
    });

    it.each([['corrupt', '{"goals": {'], ['about another store file', null]])(
      'records no deleted goal when the remembered file is %s', async (_label, content) => {
        const { seen } = await deletedInApp();
        const memory = JSON.parse(await readFile(memoryPath, 'utf8'));
        await writeFile(memoryPath, content ?? JSON.stringify({ ...memory, storePath: join(tempRoot, 'old.json') }));
        expectKept(await withApp(seen, 2, write));
      });

    it('records no deleted goal after a write with sync off, or from a local-only write', async () => {
      const { seen } = await deletedInApp();
      const local = await withApp(seen, 2, () => editGoals((doc) => { doc.birthDate = '1990-01-01'; }, { localOnly: true }));
      expectKept(local);
      h.mortalloom = { enabled: false, path: storePath };
      const off = await onMachine(local, at(3), write);
      expectKept(off);
      expectKept(await withApp(off, 4, write));
    });

    it.each([
      ['is missing', () => rm(storePath)],
      ['has no goals list', () => writeFile(storePath, JSON.stringify(appStore({})))],
    ])('records no deleted goal while the app store %s, and does later', async (_label, damage) => {
      const { seen } = await deletedInApp();
      await damage();
      const during = await withApp(seen, 2, write);
      expectKept(during);
      await putStore();
      expect(tombstoned(await withApp(during, 3, nothing))).toEqual([GOAL]);
    });

    it('treats a restored recovery copy as a rollback, not as a deleted goal', async () => {
      await putStore(row(GOAL));
      const added = await withApp(documentWith(held(GOAL)), 1, () => goals.createGoal({ title: 'Learn the cello' }));
      const [copy] = await listMortalLoomSnapshots(storePath);
      await restoreMortalLoomSnapshot({ id: copy.id, expectedRevision: mortalLoomRevision(await readFile(storePath)) });
      expect((await readStore()).goals).toHaveLength(1);
      const next = await withApp(added, 2, nothing);
      expect(next.goals.map(({ title }) => title)).toContain('Learn the cello');
      expect(tombstoned(next)).toEqual([]);
    });

    it('records no deleted goal from a store that lost too many, and does not forget them', async () => {
      const start = documentWith(held(GOAL), held(MIDDLE), held(CHILD));
      await putStore(row(GOAL), row(MIDDLE), row(CHILD));
      // A push, so that PortOS has a verified baseline of three goals.
      const seen = await withApp(start, 1, () => goals.updateGoal(GOAL, { title: 'Renamed' }));
      await putStore();
      const during = await withApp(seen, 2, () => editGoals((doc) => { doc.birthDate = '1990-01-01'; }));
      expect(during.birthDate).toBe('1990-01-01');
      expect(idsOf(during.goals)).toEqual([GOAL, MIDDLE, CHILD]);
      expect(tombstoned(during)).toEqual([]);

      await putStore(row(GOAL), row(MIDDLE));
      expect(tombstoned(await withApp(during, 3, nothing))).toEqual([CHILD]);
    });

    // A peer clock ran ahead in the second case, so the deletion is stamped past this machine's clock.
    it.each([['', T0], [' that is stamped in the future', at(30)]])(
      'shows a goal the app holds again on both machines, after a deletion%s', async (_label, updatedAt) => {
        const { start, seen } = await deletedInApp({ updatedAt });
        const recorded = await withApp(seen, 2, nothing);
        const without = await onPeer(() => take(start, recorded));
        expect(without.goals).toEqual([]);

        await putStore(row(GOAL));
        const back = await withApp(recorded, 3, nothing);
        const peer = await onPeer(() => take(without, back));
        expect(idsOf(peer.goals)).toEqual([GOAL]);
        expect(idsOf((await take(back, peer)).goals)).toEqual([GOAL]);
      });

    it('does not revive a goal that another machine deleted while the app still holds it', async () => {
      const start = documentWith(held(GOAL));
      await putStore(row(GOAL));
      const seen = await withApp(start, 1, nothing);
      const deleted = await onPeer(() => onMachine(start, at(2), () => goals.deleteGoal(GOAL)));
      const merged = await take(seen, deleted);
      const next = await withApp(merged, 3, nothing);
      expect((await onPeer(() => take(deleted, next))).goals).toEqual([]);
    });
  });
});
