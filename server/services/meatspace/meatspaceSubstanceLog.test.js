import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../lib/fileUtils.js', () => ({
  tryReadFile: vi.fn().mockResolvedValue(null),
  readJSONFile: vi.fn(),
  PATHS: { root: '/mock', data: '/mock/data', meatspace: '/mock/data/meatspace', runs: '/mock/data/runs' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  unlinkGuarded: vi.fn().mockResolvedValue(undefined),
  atomicWrite: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('../settings.js', () => ({ getSettings: vi.fn() }));
vi.mock('../mortalLoomStore.js', () => ({
  isMortalLoomEnabled: vi.fn().mockResolvedValue(false),
  readDailyLogIfEnabled: vi.fn().mockResolvedValue(null),
  mlGetProfileIfEnabled: vi.fn().mockResolvedValue(null),
  mlArrayIfEnabled: vi.fn().mockResolvedValue(null),
  mlPush: vi.fn(), mlPatchById: vi.fn(), mlRemoveById: vi.fn(), mlIdAtDateIndex: vi.fn()
}));

import { readJSONFile, atomicWrite } from '../../lib/fileUtils.js';
import { isMortalLoomEnabled, readDailyLogIfEnabled, mlPush, mlPatchById, mlRemoveById, mlIdAtDateIndex } from '../mortalLoomStore.js';
import { getSettings } from '../settings.js';
import * as alcohol from './meatspaceAlcohol.js';
import { invalidateMortalLoomChanges } from './meatspaceEvents.js';
import * as nicotine from './meatspaceNicotine.js';

const cases = [
  {
    name: 'alcohol', key: 'alcohol', items: 'drinks', total: 'standardDrinks', result: 'drink',
    input: { name: 'Example Lager', oz: 12, abv: 5, count: 1, date: '2024-06-01' },
    update: { oz: 24 }, movedTotal: 2,
    log: alcohol.logDrink, edit: alcohol.updateDrink, remove: alcohol.removeDrink,
    persisted: { name: 'Example Lager', abv: 5, oz: 12, count: 1 },
    buttons: { get: alcohol.getCustomDrinks, add: alcohol.addCustomDrink, edit: alcohol.updateCustomDrink, remove: alcohol.removeCustomDrink, field: 'drinks', input: { name: 'Example Beer', oz: 12, abv: 5 } },
    collection: 'alcoholDrinks', zeroAmount: 0
  },
  {
    name: 'nicotine', key: 'nicotine', items: 'items', total: 'totalMg', result: 'item',
    input: { product: 'Example Pouch', mgPerUnit: 3, count: 1, date: '2024-06-01' },
    update: { mgPerUnit: 4 }, movedTotal: 4,
    log: nicotine.logNicotine, edit: nicotine.updateNicotine, remove: nicotine.removeNicotine,
    persisted: { product: 'Example Pouch', mgPerUnit: 3, count: 1 },
    buttons: { get: nicotine.getCustomProducts, add: nicotine.addCustomProduct, edit: nicotine.updateCustomProduct, remove: nicotine.removeCustomProduct, field: 'products', input: { name: 'Example Pouch', mgPerUnit: 3 } },
    collection: 'nicotineEntries', zeroAmount: 0
  }
];

let store;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2024-06-01T12:00:00Z'));
  getSettings.mockResolvedValue({ timezone: 'UTC' });
  store = { entries: [], lastEntryDate: null };
  readJSONFile.mockImplementation(async () => structuredClone(store));
  isMortalLoomEnabled.mockResolvedValue(false);
  readDailyLogIfEnabled.mockResolvedValue(null);
  atomicWrite.mockImplementation(async (path, data) => {
    if (String(path).endsWith('daily-log.json')) store = structuredClone(data);
  });
});

afterEach(() => vi.useRealTimers());

it('refreshes the nicotine summary on a MortalLoom nicotine change', async () => {
  const date = '2024-06-01';
  const item = { product: 'Example Pouch', mgPerUnit: 3, count: 1, date };
  invalidateMortalLoomChanges({ nicotineEntries: [item] }, { nicotineEntries: [] });
  expect((await nicotine.getNicotineSummary()).recentEntries).toEqual([]);

  store.entries = [{ date, nicotine: { items: [item], totalMg: 3 } }];
  expect((await nicotine.getNicotineSummary()).recentEntries).toEqual([]);
  invalidateMortalLoomChanges({ nicotineEntries: [] }, { nicotineEntries: [item] });
  expect((await nicotine.getNicotineSummary()).recentEntries).toEqual(store.entries);
});

describe.each(cases)('$name event log', ({ key, items, total, result, input, update, movedTotal, log, edit, remove, persisted, buttons, collection, zeroAmount }) => {
  it('stores the configured local day for undated logs and preserves explicit dates', async () => {
    const now = new Date('2026-12-02T01:00:00Z');
    vi.setSystemTime(now);
    getSettings.mockResolvedValue({ timezone: 'America/Los_Angeles' });
    const { date: _date, ...undated } = input;

    expect(await log(undated)).toMatchObject({ date: '2026-12-01' });
    expect(await log(input)).toMatchObject({ date: input.date });
    expect(store.entries.map(entry => entry.date).sort()).toEqual([input.date, '2026-12-01']);
    const stored = store.entries.find(entry => entry.date === '2026-12-01');
    expect(stored[key][items][0].createdAt).toBe(now.toISOString());
  });

  it('keeps each repeated log separate, edits one, moves it, and removes it', async () => {
    const first = await log(input);
    const second = await log(input);
    const day = () => store.entries.find(entry => entry.date === input.date);
    expect(day()[key][items]).toHaveLength(2);
    expect(first[result].id).not.toBe(second[result].id);
    expect(day()[key][items][0]).toMatchObject(persisted);
    expect(Object.keys(day()[key])).toEqual([items, total]);

    await edit(input.date, 1, update);
    expect(day()[key][items][0]).toEqual(first[result]);
    expect(day()[key][items][1]).toMatchObject({ ...persisted, ...update, id: second[result].id });

    const moved = await edit(input.date, 1, { date: '2024-06-02' });
    expect(moved.date).toBe('2024-06-02');
    expect(moved.dayTotal).toBe(movedTotal);
    expect(day()[key][items]).toHaveLength(1);
    expect(store.entries.find(entry => entry.date === '2024-06-02')[key]).toMatchObject({
      [items]: [expect.objectContaining({ ...persisted, ...update, id: second[result].id })],
      [total]: movedTotal
    });
    expect(store.lastEntryDate).toBe('2024-06-02');

    const removed = await remove('2024-06-02', 0);
    expect(removed.id).toBe(second[result].id);
    expect(store.entries.find(entry => entry.date === '2024-06-02')[key]).toBeUndefined();
  });

  it('targets the event identity after a prior row disappears, never the stale-index neighbour', async () => {
    const first = await log(input);
    const second = await log(input);
    const third = await log(input);
    await remove(input.date, 0, first[result].id);
    await edit(input.date, 1, { ...update, id: second[result].id });
    const rows = () => store.entries.find(entry => entry.date === input.date)[key][items];
    expect(rows()[0]).toMatchObject({ ...update, id: second[result].id });
    expect(rows()[1]).toEqual(third[result]);
    expect((await remove(input.date, 1, second[result].id)).id).toBe(second[result].id);
    expect(rows()).toEqual([third[result]]);
    expect(store.eventTombstones.map(tombstone => tombstone.id).sort()).toEqual([first[result].id, second[result].id].sort());

    const before = structuredClone(store);
    expect(await edit(input.date, 0, { ...update, id: second[result].id })).toBeNull();
    expect(await remove(input.date, 0, second[result].id)).toBeNull();
    expect(store).toEqual(before);
  });

  it('refuses a stale date after an identified event moves and keeps legacy index addressing', async () => {
    store.entries = [{ date: input.date, [key]: { [items]: [{ ...persisted }], [total]: 1 } }];
    expect(await edit(input.date, 0, update)).toMatchObject({ [result]: update });
    const event = store.entries[0][key][items][0];
    await edit(input.date, 0, { id: event.id, date: '2024-06-02' });
    expect(await remove(input.date, 0, event.id)).toBeNull();
    expect(await edit(input.date, 0, { id: event.id, ...update })).toBeNull();
    expect((await remove('2024-06-02', 0)).id).toBe(event.id);
    store.entries = [{ date: input.date, [key]: { [items]: [{ ...persisted }], [total]: 1 } }];
    expect(await remove(input.date, 0)).toEqual(persisted);
  });

  it('uses the supplied MortalLoom identity and returns a miss without editing its neighbour', async () => {
    isMortalLoomEnabled.mockResolvedValue(true);
    readDailyLogIfEnabled.mockResolvedValue({ entries: [] });
    const records = new Map([['target', { ...persisted, id: 'target', date: input.date }], ['neighbour', { ...persisted, id: 'neighbour', date: input.date }]]);
    mlIdAtDateIndex.mockResolvedValue('neighbour');
    mlPatchById.mockImplementation(async (_collection, id, patch, { expectedDate }) => {
      const record = records.get(id);
      if (!record || record.date !== expectedDate) return null;
      Object.assign(record, patch);
      return record;
    });
    mlRemoveById.mockImplementation(async (_collection, id, { expectedDate }) => {
      const record = records.get(id) ?? null;
      if (!record || record.date !== expectedDate) return null;
      records.delete(id);
      return record;
    });
    await edit(input.date, 1, { ...update, id: 'target' });
    expect(records.get('target')).toMatchObject(update);
    expect(records.get('neighbour')).toEqual({ ...persisted, id: 'neighbour', date: input.date });
    expect((await remove(input.date, 1, 'target')).id).toBe('target');
    expect(await edit(input.date, 1, { ...update, id: 'target' })).toBeNull();
    expect(await remove(input.date, 1, 'target')).toBeNull();
    expect(records.has('neighbour')).toBe(true);
    records.get('neighbour').date = '2024-06-02';
    expect(await edit(input.date, 1, { ...update, id: 'neighbour' })).toBeNull();
    expect(await remove(input.date, 1, 'neighbour')).toBeNull();
    expect(records.get('neighbour')).toEqual({ ...persisted, id: 'neighbour', date: '2024-06-02' });
    expect(mlIdAtDateIndex).not.toHaveBeenCalled();
  });

  it('preserves the logged amount for an explicit zero count', async () => {
    const logged = await log({ ...input, count: 0 });
    expect(logged[key === 'alcohol' ? 'standardDrinks' : 'totalMg']).toBe(zeroAmount);
  });

  it('keeps the MortalLoom collection and public return shapes', async () => {
    isMortalLoomEnabled.mockResolvedValue(true);
    readDailyLogIfEnabled.mockResolvedValue({ entries: [{ date: input.date, [key]: { [total]: movedTotal } }] });
    mlIdAtDateIndex.mockResolvedValue('event-id');
    mlPatchById.mockResolvedValue({ ...persisted, date: '2024-06-02' });
    mlRemoveById.mockResolvedValue({ ...persisted, id: 'event-id' });
    expect(await log(input)).toMatchObject({ [result]: persisted, date: input.date });
    expect(mlPush).toHaveBeenCalledWith(collection, { ...persisted, date: input.date });
    expect(await edit(input.date, 0, { date: '2024-06-02' })).toMatchObject({
      [result]: persisted, date: '2024-06-02'
    });
    expect(mlPatchById).toHaveBeenCalledWith(collection, 'event-id', { date: '2024-06-02' }, { expectedDate: input.date });
    expect(await remove(input.date, 0)).toMatchObject(persisted);
    expect(mlRemoveById).toHaveBeenCalledWith(collection, 'event-id', { expectedDate: input.date });
  });

  it('round-trips custom buttons in their existing file shape', async () => {
    let buttonsStore = { [buttons.field]: [] };
    readJSONFile.mockImplementation(async path => String(path).endsWith('daily-log.json') ? structuredClone(store) : structuredClone(buttonsStore));
    atomicWrite.mockImplementation(async (path, data) => {
      if (!String(path).endsWith('daily-log.json')) buttonsStore = structuredClone(data);
    });
    expect(await buttons.add(buttons.input)).toEqual(buttons.input);
    expect(buttonsStore).toEqual({ [buttons.field]: [buttons.input] });
    expect(await buttons.get()).toEqual([buttons.input]);
    expect(await buttons.edit(0, { name: 'Renamed' })).toEqual({ ...buttons.input, name: 'Renamed' });
    expect(await buttons.remove(0)).toEqual({ ...buttons.input, name: 'Renamed' });
    expect(buttonsStore).toEqual({ [buttons.field]: [] });
  });

  it('serializes overlapping button edits so none is lost', async () => {
    let buttonsStore = { [buttons.field]: [{ ...buttons.input, name: 'Existing' }] };
    readJSONFile.mockImplementation(async path => {
      const snapshot = structuredClone(String(path).endsWith('daily-log.json') ? store : buttonsStore);
      await new Promise(resolve => setTimeout(resolve, 5));
      return snapshot;
    });
    atomicWrite.mockImplementation(async (path, data) => {
      if (!String(path).endsWith('daily-log.json')) buttonsStore = structuredClone(data);
    });
    await Promise.all([
      buttons.add({ ...buttons.input, name: 'P' }),
      buttons.add({ ...buttons.input, name: 'Q' }),
      buttons.remove(0)
    ]);
    expect(buttonsStore[buttons.field].map(b => b.name).sort()).toEqual(['P', 'Q']);
  });
});


it('uses the configured local day in both summaries and refreshes the cache when that day changes', async () => {
  vi.setSystemTime(new Date('2026-12-02T01:00:00Z'));
  getSettings.mockResolvedValue({ timezone: 'America/Los_Angeles' });
  await alcohol.logDrink({ date: '2026-12-01', name: 'Example Lager', oz: 12, abv: 5, count: 2 });
  await nicotine.logNicotine({ date: '2026-12-01', product: 'Example Pouch', mgPerUnit: 3, count: 2 });
  await alcohol.logDrink({ date: '2026-12-02', name: 'Example Lager', oz: 12, abv: 5 });

  expect(await alcohol.getAlcoholSummary()).toMatchObject({
    today: 2,
    recentEntries: [{ date: '2026-12-01' }],
  });
  expect(await nicotine.getNicotineSummary()).toMatchObject({ today: 6, todayCount: 2 });

  getSettings.mockResolvedValue({ timezone: 'UTC' });
  expect(await alcohol.getAlcoholSummary()).toMatchObject({
    today: 1,
    recentEntries: [{ date: '2026-12-02' }, { date: '2026-12-01' }],
  });
  expect(await nicotine.getNicotineSummary()).toMatchObject({ today: 0, todayCount: 0 });
});

it('includes the new local day east of UTC and refreshes at local midnight within the cache TTL', async () => {
  getSettings.mockResolvedValue({ timezone: 'Asia/Tokyo' });
  await alcohol.logDrink({ date: '2026-12-02', name: 'Example Lager', oz: 12, abv: 5 });

  vi.setSystemTime(new Date('2026-12-01T14:59:00Z'));
  expect(await alcohol.getAlcoholSummary()).toMatchObject({ today: 0, recentEntries: [] });
  vi.setSystemTime(new Date('2026-12-01T15:01:00Z'));
  expect(await alcohol.getAlcoholSummary()).toMatchObject({
    today: 1,
    recentEntries: [{ date: '2026-12-02' }],
  });
  vi.setSystemTime(new Date('2026-12-01T22:00:00Z'));
  expect(await alcohol.getAlcoholSummary()).toMatchObject({ today: 1 });
});
