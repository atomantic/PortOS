import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { todayInTimezone } from '../lib/timezone.js';

vi.mock('./userTimezone.js', () => ({ getUserTimezone: vi.fn() }));
const { getUserTimezone } = await import('./userTimezone.js');
const { createNativeUsageStore, usageDayKeyer } = await import('./nativeUsageDayStore.js');

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SYDNEY = 'Australia/Sydney';
const LA = 'America/Los_Angeles';
const at = (iso) => Date.parse(iso);
const record = (iso, output = 1, model = 'model-a') => ({ ms: at(iso), output, model });

let dir, file, disk, scans;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'portos-usage-days-'));
  file = join(dir, 'usage.json');
  disk = [];
  scans = [];
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** An app whose dated records are `disk`, filed by whatever `dayOf` the store passes. */
function createStore({ incomplete = () => null, ...options } = {}) {
  return createNativeUsageStore({
    family: 'claude', file, fields: ['messages', 'output'], ...options,
    scan: async ({ fromMs, dayOf }) => {
      scans.push(fromMs);
      const reason = incomplete(fromMs);
      if (reason) return { incomplete: reason, filesScanned: 1 };
      const days = {};
      for (const { ms, output, model } of disk) {
        if (fromMs != null && ms < fromMs) continue;
        const row = (days[dayOf(ms)] ??= {})[model] ??= { messages: 0, output: 0 };
        row.messages += 1;
        row.output += output;
      }
      return { days, filesScanned: disk.length };
    },
  });
}
const daysIn = (zone, records) => {
  const days = {};
  for (const { ms, output, model } of records) {
    const row = (days[todayInTimezone(zone, new Date(ms))] ??= {})[model] ??= { messages: 0, output: 0 };
    row.messages += 1;
    row.output += output;
  }
  return days;
};
const total = (days) => Object.values(days).flatMap(Object.values).reduce((sum, row) => sum + row.output, 0);
const saved = async () => JSON.parse(await readFile(file, 'utf8'));
/** A history file as the release before `dayZone` wrote it. */
const writeLegacy = (records, extra = {}) => writeFile(file, JSON.stringify({
  days: daysIn('UTC', records), updatedAt: new Date(NOW - HOUR).toISOString(), coverageStart: '2026-06-01', scanVersion: 1, ...extra,
}));
const hourly = (from, to, step = 5) => {
  const records = [];
  for (let ms = at(from), i = 1; ms <= at(to); ms += step * HOUR, i += 1) records.push({ ms, output: i, model: i % 3 ? 'model-a' : 'model-b' });
  return records;
};

describe('native usage history in the configured timezone', () => {
  it.each([SYDNEY, LA, 'Europe/Berlin', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Australia/Lord_Howe'])(
    'rebuilds a file with no dayZone once for %s: the window matches a fresh scan, older days are unchanged', async (zone) => {
      getUserTimezone.mockResolvedValue(zone);
      const pruned = [record('2026-08-03T01:00:00Z', 70), record('2026-11-02T22:00:00Z', 80)];
      disk = hourly('2026-11-24T00:00:00Z', '2026-12-20T11:00:00Z');
      await writeLegacy([...pruned, ...disk]);
      const store = createStore();
      const result = await store.refresh({ now: NOW });

      expect(result).toMatchObject({ refreshed: true, dayZone: zone });
      expect(result.days).toEqual({ ...daysIn('UTC', pruned), ...daysIn(zone, disk) });
      expect(await saved()).toMatchObject({ dayZone: zone, days: result.days });

      const again = await store.refresh({ now: NOW + 10 * 60_000 });
      expect(again.days).toEqual(result.days);
      expect(scans[0]).toBeNull();
      // The second pass reads recent days only, from a local midnight.
      expect(scans).toHaveLength(2);
      expect(todayInTimezone(zone, new Date(scans[1]))).not.toBe(todayInTimezone(zone, new Date(scans[1] - 1)));
    });

  it('leaves a UTC install on incremental scans', async () => {
    getUserTimezone.mockResolvedValue('UTC');
    disk = [record('2026-12-19T23:30:00Z')];
    await writeLegacy(disk);
    expect((await createStore().refresh({ now: NOW })).days).toEqual(daysIn('UTC', disk));
    expect(scans).toEqual([at('2026-12-17T00:00:00Z')]);
  });

  it('files a first scan wholly in the configured timezone', async () => {
    getUserTimezone.mockResolvedValue(LA);
    disk = [record('2026-07-02T03:00:00Z'), record('2026-12-20T04:00:00Z')];
    const result = await createStore().refresh({ now: NOW });
    expect(result.days).toEqual(daysIn(LA, disk));
    expect(result.earlierZones).toEqual([]);
  });

  it('moves the window again when the timezone setting changes later, and back', async () => {
    disk = hourly('2026-11-24T00:00:00Z', '2026-12-20T11:00:00Z');
    await writeLegacy(disk);
    const store = createStore();
    for (const [i, zone] of [SYDNEY, LA, 'UTC', SYDNEY].entries()) {
      getUserTimezone.mockResolvedValue(zone);
      const result = await store.refresh({ now: NOW + i * 10 * 60_000 });
      expect(result.days).toEqual(daysIn(zone, disk));
      // Changing back and forth does not pile up zone entries.
      expect(result.earlierZones).toHaveLength(1);
    }
  });

  it('reads the timezone once per refresh', async () => {
    getUserTimezone.mockReset().mockResolvedValueOnce(SYDNEY).mockResolvedValue(LA);
    disk = hourly('2026-12-10T00:00:00Z', '2026-12-20T11:00:00Z');
    await writeLegacy(disk);
    expect((await createStore().refresh({ now: NOW })).days).toEqual(daysIn(SYDNEY, disk));
  });

  it('replaces nothing and keeps the saved zone when a full read is incomplete, but still counts recent days', async () => {
    getUserTimezone.mockResolvedValue(SYDNEY);
    const before = hourly('2026-11-24T00:00:00Z', '2026-12-20T05:00:00Z');
    await writeLegacy(before);
    disk = [...before, record('2026-12-20T11:30:00Z', 500)];
    let blocked = true;
    const store = createStore({ incomplete: (fromMs) => (blocked && fromMs == null ? 'unreadable_file' : null) });
    const held = await store.refresh({ now: NOW });
    expect(held).toMatchObject({ refreshed: true, incomplete: 'unreadable_file', dayZone: 'UTC' });
    expect(held.days).toEqual(daysIn('UTC', disk));

    blocked = false;
    const moved = await store.refresh({ now: NOW + 10 * 60_000 });
    expect(moved).toMatchObject({ dayZone: SYDNEY });
    expect(moved.days).toEqual(daysIn(SYDNEY, disk));
  });

  it('leaves the file untouched when every read is incomplete', async () => {
    getUserTimezone.mockResolvedValue(SYDNEY);
    await writeLegacy(hourly('2026-12-10T00:00:00Z', '2026-12-20T05:00:00Z'));
    const original = await readFile(file, 'utf8');
    expect(await createStore({ incomplete: () => 'unreadable_file' }).refresh({ now: NOW }))
      .toMatchObject({ refreshed: false, incomplete: 'unreadable_file', dayZone: 'UTC' });
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it.each([SYDNEY, LA])('moves only saved days wholly inside the retention window for %s, and counts every record once', async (zone) => {
    getUserTimezone.mockResolvedValue(zone);
    // The window opens 2026-11-20T12:00Z, so 11-20 is only partly inside it and 11-21 is the first whole day.
    disk = hourly('2026-11-18T01:00:00Z', '2026-12-20T11:00:00Z', 1);
    await writeLegacy(disk);
    const store = createStore();
    const { days } = await store.refresh({ now: NOW });
    const cut = at('2026-11-21T00:00:00Z');
    const utc = daysIn('UTC', disk);
    for (const day of ['2026-11-18', '2026-11-19']) expect(days[day]).toEqual(utc[day]);
    expect(total({ edge: days['2026-11-20'] })).toBeGreaterThanOrEqual(total({ edge: utc['2026-11-20'] }));
    const kept = daysIn('UTC', disk.filter(({ ms }) => ms < cut));
    const moved = daysIn(zone, disk.filter(({ ms }) => ms >= cut));
    expect(total(days)).toBe(total(kept) + total(moved));
    expect(total(days)).toBe(total(utc));
    const local = daysIn(zone, disk);
    for (const day of Object.keys(local).filter((key) => key > '2026-11-21')) expect(days[day]).toEqual(local[day]);
  });

  it('drops a day whose records all moved to another day, and keeps one whose files are gone', async () => {
    getUserTimezone.mockResolvedValue(SYDNEY);
    const late = record('2026-12-10T23:00:00Z', 5); // 2026-12-11 in Sydney
    const deleted = [record('2026-12-05T10:00:00Z', 30), record('2026-12-05T11:00:00Z', 9)];
    await writeLegacy([late, ...deleted]);
    disk = [late, deleted[1]];
    const { days } = await createStore().refresh({ now: NOW });
    expect(days).toEqual({
      '2026-12-05': { 'model-a': { messages: 2, output: 39 } },
      '2026-12-11': { 'model-a': { messages: 1, output: 5 } },
    });
  });

  it('adds what a newer scanVersion finds while moving days, in the window and before it', async () => {
    getUserTimezone.mockResolvedValue(LA);
    const known = [record('2026-10-02T03:00:00Z', 10), record('2026-12-10T03:00:00Z', 20)];
    await writeLegacy(known);
    disk = [...known, record('2026-10-02T04:00:00Z', 1), record('2026-12-10T04:00:00Z', 2)];
    const store = createStore({ scanVersion: 2 });
    const result = await store.refresh({ now: NOW });
    expect(result).toMatchObject({ scanVersion: 2, dayZone: LA });
    expect(result.days).toEqual({
      '2026-10-02': { 'model-a': { messages: 2, output: 11 } },
      '2026-12-09': { 'model-a': { messages: 2, output: 22 } },
    });
    await store.refresh({ now: NOW + 10 * 60_000 });
    expect(scans.map((fromMs) => fromMs == null)).toEqual([true, false]);
  });

  it('files old records under their original days in a full rescan after a zone change', async () => {
    getUserTimezone.mockResolvedValue(SYDNEY);
    disk = hourly('2026-10-20T00:00:00Z', '2026-12-20T11:00:00Z', 7);
    await writeLegacy(disk);
    const moved = await createStore().refresh({ now: NOW });
    const rescanned = await createStore({ scanVersion: 2 }).refresh({ now: NOW + 40 * DAY });
    expect(rescanned.days).toEqual(moved.days);
    expect(total(rescanned.days)).toBe(total(daysIn('UTC', disk)));
  });

  it.each([
    [SYDNEY, '2026-12-06'], // 12-05 UTC starts at 11:00 in Sydney, so that local day is not whole
    [LA, '2026-12-05'],
  ])('keeps coverage on whole days for %s', async (zone, expected) => {
    getUserTimezone.mockResolvedValue(zone);
    disk = hourly('2026-12-05T00:00:00Z', '2026-12-20T11:00:00Z');
    await writeLegacy(disk, { coverageStart: '2026-12-05' });
    expect((await createStore().refresh({ now: NOW })).coverageStart).toBe(expected);
    // Coverage older than the moved days is unaffected.
    await writeLegacy(disk, { coverageStart: '2026-09-01' });
    expect((await createStore().refresh({ now: NOW })).coverageStart).toBe('2026-09-01');
  });

  it.each([{ dayZone: 'Not/AZone' }, { dayZone: 7 }, { dayZone: 'UTC', earlierZones: [{ zone: 'UTC' }] }])(
    'stops on damaged day zones instead of guessing (%j)', async (extra) => {
      getUserTimezone.mockResolvedValue(LA);
      await writeLegacy([record('2026-12-10T03:00:00Z')], extra);
      const original = await readFile(file, 'utf8');
      await expect(createStore().refresh({ now: NOW })).rejects.toThrow();
      expect(await readFile(file, 'utf8')).toBe(original);
    });

  it('keys both sides of a daylight-saving change by the local calendar', () => {
    const dayOf = usageDayKeyer({ dayZone: LA });
    // Spring forward 2026-03-08 and fall back 2026-11-01.
    expect(['2026-03-08T07:59:00Z', '2026-03-08T08:00:00Z', '2026-03-09T06:59:00Z', '2026-03-09T07:00:00Z'].map((iso) => dayOf(at(iso))))
      .toEqual(['2026-03-07', '2026-03-08', '2026-03-08', '2026-03-09']);
    expect(['2026-11-01T06:59:00Z', '2026-11-01T07:00:00Z', '2026-11-02T07:59:00Z', '2026-11-02T08:00:00Z'].map((iso) => dayOf(at(iso))))
      .toEqual(['2026-10-31', '2026-11-01', '2026-11-01', '2026-11-02']);
  });
});
