/**
 * Scheduled runs that a stopped PortOS lost (#28342): the real store, scheduler
 * and eventScheduler across a simulated restart. Autonomy is off, so a run that
 * does happen records a skipped row without reaching a model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ mode: 'off', projects: [], model: vi.fn(), blocked: vi.fn(async () => {}) }));
const records = vi.hoisted(() => new Map());
vi.mock('../../lib/collectionStore.js', () => ({ createCollectionStore: ({ type }) => ({
  saveTypeIndex: async () => {},
  loadAll: async () => [...records].filter(([key]) => key.startsWith(`${type}:`)).map(([, record]) => record),
  loadOne: async (id) => records.get(`${type}:${id}`) ?? null,
  saveOne: async (id, record) => { records.set(`${type}:${id}`, record); },
  saveOneNow: async (id, record) => { records.set(`${type}:${id}`, record); },
}) }));
vi.mock('../sharing/recordEvents.js', () => ({
  emitRecordUpdated: vi.fn(), emitRecordDeleted: vi.fn(), emitRecordInvalidated: vi.fn(), autoSubscribeRecordToAllPeers: vi.fn(async () => {}),
}));
vi.mock('../settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { getSettings: async () => ({}), getSettingsWithStatus: async () => ({ corrupt: false, settings: {} }), settingsEvents: new EventEmitter() };
});
vi.mock('../userTimezone.js', () => ({ getUserTimezone: async () => 'UTC' }));
vi.mock('../cos/cosState.js', () => ({ loadState: async () => ({ config: {} }) }));
vi.mock('../../lib/domainAutonomy.js', () => ({ getCreativeAutonomyMode: () => f.mode }));
vi.mock('../domainUsage.js', () => ({ getDomainBudgetStatus: async () => ({ withinBudget: true }), recordDomainUsage: vi.fn() }));
vi.mock('../creativeDirector/local.js', () => ({
  getProjectStatusesByIds: async () => [], getProjectsByIds: async () => [], listProjectsByCommissionId: async () => f.projects,
}));
vi.mock('../creativeSketches/sketchWriter.js', () => ({ resolveSketchWriter: async () => ({}) }));
vi.mock('../creativeDirector/agentBridge.js', () => ({ getStageAssignment: async () => ({}), stageProviderProblem: async () => null }));
vi.mock('../creativeSketches/sketchSet.js', () => ({ runSketchSet: f.model, stopSketchSet: vi.fn(async () => {}) }));
vi.mock('./surface.js', () => ({ surfaceCommissionBlocked: f.blocked, surfaceCommissionHistoryLoss: vi.fn(async () => {}) }));

const { createCommission, getCommission, updateCommission, removeCommissionRun, mergeCommissionRecord } = await import('./store.js');
const { startCommissionScheduler, stopCommissionScheduler, runScheduledCommission } = await import('./scheduler.js');
const { getEvent } = await import('../eventScheduler.js');
const { sanitizeRecordForWire } = await import('../../lib/syncWire.js');

const DAILY = { kind: 'DAILY', atLocalTime: '06:00', timezone: 'UTC' };
const at = (iso) => vi.setSystemTime(new Date(iso));
const create = (schedule = DAILY) => createCommission({
  name: 'Example job', targetAbility: 'video', enabled: true, brief: { intent: 'Example.', constraints: {} }, schedule,
});
const catchUp = (id) => getEvent(`creative-commission-catchup-${id}`);
const runsOf = async (id) => (await getCommission(id)).runs;
const restart = async (iso) => {
  stopCommissionScheduler();
  at(iso);
  await startCommissionScheduler();
};
const passCatchUpDelay = async (id) => {
  await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
  expect(await runsOf(id)).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  vi.useRealTimers();
  await vi.waitFor(async () => expect((await getCommission(id)).openSlotAt).toBeUndefined());
};

beforeEach(() => {
  vi.useFakeTimers();
  at('2027-03-01T05:00:00Z');
  Object.assign(f, { mode: 'off', projects: [] });
  f.model.mockReset();
  f.blocked.mockClear();
});

afterEach(() => {
  stopCommissionScheduler();
  records.clear();
  vi.useRealTimers();
});

describe('a slot that passed while PortOS was stopped', () => {
  it.each([
    ['one daily slot', DAILY, '2027-03-01T07:00:00Z'],
    ['two daily slots', DAILY, '2027-03-02T07:00:00Z'],
    ['a weekly cron', { kind: 'CUSTOM', cron: '0 6 * * 3', timezone: 'UTC' }, '2027-03-04T07:00:00Z'],
    ['an every-two-weeks recurrence', {
      kind: 'RECURRENCE', timezone: 'UTC',
      recurrence: { frequency: 'weekly', interval: 2, weekdays: [1], time: '06:00', anchorDate: '2027-03-01' },
    }, '2027-03-16T07:00:00Z'],
  ])('runs %s once, five minutes after start', async (_, schedule, startedAt) => {
    const { id } = await create(schedule);
    await restart(startedAt);

    await passCatchUpDelay(id);

    expect(await runsOf(id)).toEqual([expect.objectContaining({ trigger: 'schedule', status: 'skipped' })]);
    // The next start has nothing left to make up.
    await restart(new Date(Date.now() + 60_000).toISOString());
    expect(catchUp(id)).toBeNull();
  });

  it('owes nothing for the off week of an every-two-weeks recurrence', async () => {
    const { id } = await create({
      kind: 'RECURRENCE', timezone: 'UTC',
      recurrence: { frequency: 'weekly', interval: 2, weekdays: [1], time: '06:00', anchorDate: '2027-03-01' },
    });
    await updateCommission(id, { enabled: false });
    at('2027-03-02T05:00:00Z');
    await updateCommission(id, { enabled: true });
    await restart('2027-03-09T07:00:00Z');
    expect(catchUp(id)).toBeNull();
  });

  it.each([
    ['a schedule edit', async (id) => updateCommission(id, { schedule: { ...DAILY, atLocalTime: '06:30' } })],
    ['resuming a paused commission', async (id) => {
      await updateCommission(id, { enabled: false });
      await updateCommission(id, { enabled: true });
    }],
    ['a paused commission', async (id) => updateCommission(id, { enabled: false })],
  ])('makes no catch-up run after %s', async (_, change) => {
    const { id } = await create();
    at('2027-03-02T07:00:00Z');
    await change(id);
    await restart('2027-03-02T08:00:00Z');
    expect(catchUp(id)).toBeNull();
    expect(await runsOf(id)).toHaveLength(0);
  });

  it('makes no catch-up run after the history row of a run that happened was removed', async () => {
    const { id } = await create();
    at('2027-03-01T06:00:00Z');
    await runScheduledCommission(id);
    await removeCommissionRun(id, (await runsOf(id))[0].id);

    await restart('2027-03-01T08:00:00Z');

    expect(catchUp(id)).toBeNull();
  });

  it('starts the clock for a commission from before the slot was kept', async () => {
    const { id } = await create();
    const key = `creative-commissions:${id}`;
    const { lastSlotAt: _, ...old } = records.get(key);
    records.set(key, old);

    await restart('2027-03-05T07:00:00Z');

    expect(catchUp(id)).toBeNull();
    expect((await getCommission(id)).lastSlotAt).toBe('2027-03-05T07:00:00.000Z');
  });
});

describe('a run that a restart interrupted', () => {
  // The model call never returns: the process stops inside it.
  const stopDuringModelCall = async () => {
    f.mode = 'execute';
    f.model.mockImplementation(() => new Promise(() => {}));
    const { id } = await create();
    const key = `creative-commissions:${id}`;
    records.set(key, { ...records.get(key), sketchSet: { counts: { image: 1 } } });
    at('2027-03-01T06:00:00Z');
    runScheduledCommission(id);
    await vi.waitFor(() => expect(f.model).toHaveBeenCalled());
    f.model.mockClear();
    return id;
  };

  it('is recorded once as failed and announced, without another model call', async () => {
    const id = await stopDuringModelCall();

    await restart('2027-03-01T06:02:00Z');
    await restart('2027-03-01T06:03:00Z');

    expect(await runsOf(id)).toEqual([expect.objectContaining({
      status: 'failed', trigger: 'schedule', error: 'PortOS restarted while this run was starting. Press Run now to try again.',
    })]);
    expect(f.blocked).toHaveBeenCalledTimes(1);
    expect(catchUp(id)).toBeNull();
    expect(f.model).not.toHaveBeenCalled();
  });

  it('records the project it had already made as started', async () => {
    const id = await stopDuringModelCall();
    f.projects = [{ id: 'cd-example', createdAt: '2027-03-01T06:00:01.000Z' }];

    await restart('2027-03-01T06:02:00Z');

    expect(await runsOf(id)).toEqual([expect.objectContaining({ status: 'started', projectId: 'cd-example' })]);
    expect(f.blocked).not.toHaveBeenCalled();
  });
});

describe('slot times and other machines', () => {
  it('neither sends them nor takes them from a sender', async () => {
    const local = await create();
    const sent = { ...local, openSlotAt: local.lastSlotAt };
    const wire = sanitizeRecordForWire('creativeCommission', sent);
    expect(wire).not.toHaveProperty('lastSlotAt');
    expect(wire).not.toHaveProperty('openSlotAt');

    const inserted = mergeCommissionRecord(null, sent).next;
    expect(inserted).not.toHaveProperty('lastSlotAt');
    expect(inserted).not.toHaveProperty('openSlotAt');

    const newer = { ...sent, name: 'Renamed', lastSlotAt: '2030-01-01T00:00:00.000Z', briefUpdatedAt: '2030-01-01T00:00:00.000Z' };
    const merged = mergeCommissionRecord(local, newer).next;
    expect(merged).toMatchObject({ name: 'Renamed', lastSlotAt: local.lastSlotAt });
    expect(merged.openSlotAt).toBeUndefined();
  });
});
