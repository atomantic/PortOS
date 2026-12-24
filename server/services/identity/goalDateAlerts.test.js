// The date alerts against the real goal store, scheduler, delivery claims and notification store, all in a
// temporary data folder. The clock, the timezone, this machine's id and its peers are fakes.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const h = vi.hoisted(() => ({ self: 'instance-b', peers: [] }));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('goal-dates-'),
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => h.self, UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../instances.js', () => ({ getPeers: async () => h.peers }));
vi.mock('../userTimezone.js', () => ({ getUserTimezone: async () => 'America/Los_Angeles' }));
vi.mock('../mortalLoomStore.js', () => ({
  isMortalLoomEnabled: async () => false, mlArrayIfEnabled: async () => null, mlApplyGoalChanges: async () => {},
}));

import { _stopGoalDateAlerts, initGoalDateAlerts } from './goalDateAlerts.js';
import { editGoals } from './store.js';
import { clearAll, getNotifications, notificationEvents } from '../notifications.js';

const goal = (overrides = {}) => ({ id: 'goal-1', title: 'Example goal', status: 'active', targetDate: '2026-03-10', milestones: [], ...overrides });
/** A goal write by the user on this machine. */
const save = (...goals) => editGoals((doc) => { doc.goals = goals; });
/** Goals that came from another machine keep what that machine stored. */
const receive = (...goals) => editGoals((doc) => { doc.goals = goals; }, { localOnly: true });

const alerts = vi.fn();
const titles = async () => (await getNotifications({ type: 'goal_check_in' })).map(({ title }) => title).sort();
const alerted = () => alerts.mock.calls.map(([{ title }]) => title);
// Pacific time in March: 08:00Z is midnight before the clock change on the 8th, 07:00Z after it.
const at = (iso) => vi.setSystemTime(new Date(iso));
/** Let the queued work of an event run to its end. */
const settle = async () => { await _stopGoalDateAlerts(); await initGoalDateAlerts(); };
const passTime = async (ms) => { await vi.advanceTimersByTimeAsync(ms); await settle(); };
const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  h.self = 'instance-b';
  h.peers = [];
  notificationEvents.on('added', alerts);
});
afterEach(async () => {
  await _stopGoalDateAlerts();
  await receive();
  await clearAll();
  notificationEvents.off('added', alerts);
  alerts.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(cleanupTempDataRoots);

describe('goal dates', () => {
  it('alerts once in the morning of the day, for the goal and for an open milestone', async () => {
    at('2026-03-09T20:00:00Z');
    await initGoalDateAlerts();
    await save(
      goal({ id: 'goal-day-1' }),
      goal({ id: 'goal-day-2', title: 'Example later', targetDate: '2026-06-01', milestones: [
        { id: 'ms-1', title: 'Example step', targetDate: '2026-03-10', completedAt: null },
        { id: 'ms-2', title: 'Example done step', targetDate: '2026-03-10', completedAt: '2026-03-01T00:00:00Z' },
      ] }),
      goal({ id: 'goal-day-3', title: 'Example paused', status: 'paused' }),
    );
    await vi.advanceTimersByTimeAsync(19 * HOUR);
    expect(alerted()).toEqual([]);

    await vi.advanceTimersByTimeAsync(HOUR);
    await vi.waitFor(() => expect(alerted()).toEqual(['Today is the date for: Example goal', 'Today is the date for: Example step']));
    expect(alerts.mock.calls).toMatchObject([
      [{ link: '/goals/list/goal-day-1' }], [{ link: '/goals/list/goal-day-2', description: 'Milestone of Example later' }],
    ]);

    await passTime(48 * HOUR);
    expect(alerts).toHaveBeenCalledTimes(2);
  });

  it('catches up later the same day, repeats nothing after a restart or a dismissal, and lets a past date rest', async () => {
    at('2026-03-10T22:00:00Z');
    await save(goal({ id: 'goal-late-1' }), goal({ id: 'goal-late-2', title: 'Example past', targetDate: '2026-03-09' }));
    await initGoalDateAlerts();
    expect(alerted()).toEqual(['Today is the date for: Example goal']);

    await settle();
    await clearAll();
    await settle();
    expect(await titles()).toEqual([]);
    expect(alerts).toHaveBeenCalledOnce();
  });

  it.each([
    ['finished', { status: 'completed' }], ['paused', { status: 'paused' }], ['moved', { targetDate: '2026-04-01' }], ['deleted', null],
  ])('takes the notification away when the goal is %s', async (name, change) => {
    at('2026-03-10T22:00:00Z');
    const id = `goal-end-${name}`;
    await save(goal({ id }));
    await initGoalDateAlerts();
    expect(await titles()).toHaveLength(1);

    await save(...(change ? [goal({ id, ...change })] : []));
    await vi.waitFor(async () => expect(await titles()).toEqual([]));
  });

  it('alerts again for a moved date', async () => {
    at('2026-03-10T22:00:00Z');
    await save(goal({ id: 'goal-moved' }));
    await initGoalDateAlerts();
    await save(goal({ id: 'goal-moved', targetDate: '2026-03-12' }));
    await settle();
    await passTime(48 * HOUR);
    expect(alerts).toHaveBeenCalledTimes(2);
  });

  it('alerts on one machine: where the date was set, else the first of those that share goals', async () => {
    at('2026-03-10T22:00:00Z');
    h.peers = [
      { instanceId: 'instance-a', enabled: true, syncCategories: { goals: true } },
      { instanceId: 'instance-0', enabled: true, syncCategories: { goals: false } },
    ];
    await receive(
      goal({ id: 'goal-peer', title: 'Set on the peer', dateInstanceId: 'instance-a' }),
      goal({ id: 'goal-old', title: 'Set before the update' }),
      goal({ id: 'goal-gone', title: 'Set on a removed machine', dateInstanceId: 'instance-z' }),
    );
    await initGoalDateAlerts();
    expect(alerted()).toEqual([]);

    // The same goals as the peer sees them: all three are its business.
    h.self = 'instance-a';
    h.peers = [{ instanceId: 'instance-b', enabled: true, syncCategories: { goals: true } }];
    await settle();
    expect(alerted().sort()).toEqual(['Set before the update', 'Set on a removed machine', 'Set on the peer'].map(t => `Today is the date for: ${t}`));
  });

  it('records the machine only when a date changes', async () => {
    at('2026-03-01T12:00:00Z');
    await receive(goal({ dateInstanceId: 'instance-a' }));
    const edited = await editGoals((doc) => { doc.goals[0].title = 'Renamed'; return doc.goals[0]; });
    expect(edited.dateInstanceId).toBe('instance-a');
    const moved = await editGoals((doc) => { doc.goals[0].targetDate = '2026-05-01'; return doc.goals[0]; });
    expect(moved.dateInstanceId).toBe('instance-b');
  });
});
