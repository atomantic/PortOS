/**
 * Re-importing a newer export must not inflate daily step/sleep totals when a
 * flush boundary falls inside a day (#17312). Runs the real importer against a
 * temporary health store and reads totals back through the query layer.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

const dataRoot = mkdtempSync(join(tmpdir(), 'portos-health-agg-'));
vi.mock('../lib/fileUtils.js', async () =>
  makePathsProxy(await vi.importActual('../lib/fileUtils.js'), { dataRoot }));

const { PATHS } = await import('../lib/fileUtils.js');
const { ingestHealthData, readDayFile, writeDayFile } = await import('./appleHealthIngest.js');
const { importAppleHealthXml } = await import('./appleHealthXml.js');
const { getAvailableMetrics, getDailyAggregates } = await import('./appleHealthQuery.js');

const day = '2026-01-02';
// The parser hands records over one stream chunk (64KiB) at a time and the
// importer only flushes between chunks, so a flush can land inside a day only
// when the day's records span several chunks. Prepending a different number of
// filler records shifts where each chunk boundary falls, like a newer export.
const FLUSH = 1;
const STEPS = 1200;

const second = (i) => `${String(8 + Math.floor(i / 3600)).padStart(2, '0')}:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
const hr = (n) => Array.from({ length: n }, (_, i) =>
  `<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Watch" unit="count/min" startDate="2026-01-01 00:00:${String(i % 60).padStart(2, '0')} +0000" value="${60 + (i % 20)}"/>`).join('\n');
const steps = (n, src = 'Watch') => Array.from({ length: n }, (_, i) =>
  `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="${src}" unit="count" startDate="${day} ${second(i)} +0000" value="1"/>`).join('\n');
// One-minute Core sleep stages.
const sleep = (n) => Array.from({ length: n }, (_, i) =>
  `<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Watch" startDate="${day} ${second(i)} +0000" endDate="${day} ${second(i + 60)} +0000" value="HKCategoryValueSleepAnalysisAsleepCore"/>`).join('\n');

async function importXml(body, flushInterval = FLUSH) {
  const path = join(dataRoot, 'export.xml');
  await writeFile(path, `<HealthData>\n${body}\n</HealthData>`);
  await importAppleHealthXml(path, null, { flushInterval });
}
const total = async (metric) => (await getDailyAggregates(metric, day, day))[0]?.value;

beforeEach(async () => {
  await rm(dataRoot, { recursive: true, force: true });
  await mkdir(PATHS.health, { recursive: true });
});
afterAll(() => rm(dataRoot, { recursive: true, force: true }));

describe('XML step/sleep aggregation across flush boundaries', () => {
  it('stores one step aggregate per source when flushes land inside the day', async () => {
    await importXml(`${hr(100)}\n${steps(STEPS)}`);
    expect((await readDayFile(day)).metrics.step_count).toHaveLength(1);
    expect(await total('step_count')).toBe(STEPS);
  });

  it('keeps the true step total when a newer export shifts the boundary', async () => {
    for (const filler of [100, 250, 400]) await importXml(`${hr(filler)}\n${steps(STEPS)}`);
    expect((await readDayFile(day)).metrics.step_count).toHaveLength(1);
    expect(await total('step_count')).toBe(STEPS);
  });

  it('keeps the true sleep total when a newer export shifts the boundary', async () => {
    for (const filler of [100, 400]) await importXml(`${hr(filler)}\n${sleep(STEPS)}`);
    expect((await readDayFile(day)).metrics.sleep_analysis).toHaveLength(1);
    expect(await total('sleep_analysis')).toBeCloseTo(STEPS / 60, 5);
  });

  it('repairs a day file that already holds stranded XML partials', async () => {
    const xml = (qty, date) => ({ date, qty, unit: 'count', src: 'Watch', origin: 'xml' });
    await writeDayFile(day, {
      date: day,
      metrics: { step_count: [xml(1067, `${day} 00:00:00 +0000`), xml(1903, `${day} 00:34:57 +0000`), xml(2933, `${day} 00:17:47 +0000`)] },
    });
    expect(await total('step_count')).toBe(5903);
    await importXml(steps(4000), 100);
    expect((await readDayFile(day)).metrics.step_count).toHaveLength(1);
    expect(await total('step_count')).toBe(4000);
  });

  it('leaves HAE points and other XML sources untouched', async () => {
    await ingestHealthData({ data: { metrics: [{ name: 'step_count', data: [{ date: `${day} 09:00:00 +0000`, qty: 777 }] }] } });
    await importXml(`${steps(500, 'Phone')}\n${steps(300, 'Watch')}`, 2);
    await importXml(steps(400, 'Watch'), 2);
    const stored = (await readDayFile(day)).metrics.step_count;
    expect(stored).toHaveLength(3);
    expect(stored).toEqual(expect.arrayContaining([
      expect.objectContaining({ origin: 'hae', qty: 777 }),
      expect.objectContaining({ origin: 'xml', src: 'Phone', qty: 500 }),
      expect.objectContaining({ origin: 'xml', src: 'Watch', qty: 400 }),
    ]));
  });
});

const ACTIVITY_METRICS = [
  ['ActiveEnergyBurned', 'active_energy', 'kcal', 5],
  ['DistanceWalkingRunning', 'walking_running_distance', 'km', 0.25],
  ['FlightsClimbed', 'flights_climbed', 'count', 2],
];

function activityRecord(type, date, qty, unit, src = 'Watch') {
  return `<Record type="HKQuantityTypeIdentifier${type}" sourceName="${src}" unit="${unit}" startDate="${date}" value="${qty}"/>`;
}

describe('XML per-record metrics across exports', () => {
  it('replaces each XML metric across offsets and flushes, repairing old duplicates', async () => {
    const samples = 600; // Enough records for one metric to span multiple parser chunks.
    const previousDate = `${day} 08:00:00 -0700`;
    const nextDate = `${day} 07:00:00 -0800`;
    const activity = (hour, offset) => ACTIVITY_METRICS.flatMap(([type, , unit, qty]) =>
      Array.from({ length: samples }, (_, i) => {
        const time = `${hour}:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
        return activityRecord(type, `${day} ${time} ${offset}`, qty, unit);
      })).join('\n');

    const baseline = activity('08', '-0700');
    const shifted = activity('07', '-0800');
    await importXml(baseline);
    const stored = (await readDayFile(day)).metrics;
    for (const [, metric, , qty] of ACTIVITY_METRICS) {
      expect(stored[metric]).toHaveLength(samples);
      expect(await total(metric)).toBe(samples * qty);
    }

    await importXml(shifted);
    const afterShift = (await readDayFile(day)).metrics;
    for (const [, metric, , qty] of ACTIVITY_METRICS) {
      expect(afterShift[metric]).toHaveLength(samples);
      expect(await total(metric)).toBe(samples * qty);
    }
    expect(afterShift.active_energy[0].date).toBe(nextDate);

    // Simulate a store written by the old importer with both offsets present.
    // The additional XML point uses the legacy source-only origin marker.
    await writeDayFile(day, {
      date: day,
      metrics: {
        ...Object.fromEntries(ACTIVITY_METRICS.map(([, metric]) => [metric, [...stored[metric], ...afterShift[metric]]])),
        active_energy: [...stored.active_energy, ...afterShift.active_energy, { date: previousDate, qty: 99, src: 'Phone' }],
      },
    });
    await ingestHealthData({ data: { metrics: [{
      name: 'active_energy',
      data: [{ date: nextDate, qty: 17, src: 'HAE device', unit: 'kcal' }],
    }] } });
    const beforeRepair = (await readDayFile(day)).metrics;
    const hae = beforeRepair.active_energy.find(point => point.origin === 'hae');

    await importXml(shifted);
    const repaired = (await readDayFile(day)).metrics;
    for (const [, metric] of ACTIVITY_METRICS) {
      expect(repaired[metric].filter(point => point.origin !== 'hae')).toEqual(afterShift[metric]);
    }
    expect(repaired.active_energy.filter(point => point.origin === 'hae')).toEqual([hae]);
  });

  it('removes a sample moved across midnight when its old day has no incoming records', async () => {
    const nextDay = '2026-01-03';
    const record = (date, qty, src) => activityRecord('FlightsClimbed', date, qty, 'count', src);
    const oldDate = `${day} 23:30:00 -0800`;
    const newDate = `${nextDay} 00:30:00 -0700`;
    await importXml([
      record(oldDate, 4),
      record(oldDate, 2, 'Phone'),
      record(`${day} 12:00:00 -0800`, 1),
    ].join('\n'));
    await importXml(record(newDate, 4));

    const metric = 'flights_climbed';
    const { metrics } = await readDayFile(day);
    expect(metrics[metric]).toEqual([
      expect.objectContaining({ src: 'Phone', qty: 2 }),
      expect.objectContaining({ src: 'Watch', qty: 1 }),
    ]);
    expect((await readDayFile(nextDay)).metrics[metric]).toEqual([
      expect.objectContaining({ src: 'Watch', date: newDate, qty: 4 }),
    ]);
    expect(await getDailyAggregates(metric, day, nextDay)).toEqual([
      { date: day, value: 2 },
      { date: nextDay, value: 4 },
    ]);
  });
});

describe('metric names from a real export', () => {
  const hrv = `<Record type="HKQuantityTypeIdentifierHeartRateVariabilitySDNN" sourceName="Watch" unit="ms" startDate="${day} 08:00:00 -0800" value="45"/>`;

  it('reads HRV from an XML import, also from a day stored before HRV was mapped', async () => {
    await importXml(hrv);
    expect(await total('heart_rate_variability_sdnn')).toBe(45);

    const { metrics } = await readDayFile(day);
    await writeDayFile(day, { date: day, metrics: { hkquantitytypeidentifierheartratevariabilitysdnn: metrics.heart_rate_variability_sdnn } });
    expect(await total('heart_rate_variability_sdnn')).toBe(45);
    expect(await getAvailableMetrics()).toContainEqual({ name: 'heart_rate_variability_sdnn', dayCount: 1 });
  });

  it('counts sleep recorded without stages, from an export and from Health Auto Export', async () => {
    const night = (value) => `<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Watch" startDate="${day} 00:30:00 -0800" endDate="${day} 07:30:00 -0800" value="HKCategoryValueSleepAnalysis${value}"/>`;
    await importXml(night('AsleepUnspecified'));
    expect(await total('sleep_analysis')).toBe(7);
    await importXml(night('Asleep'));
    expect(await total('sleep_analysis')).toBe(7);

    await ingestHealthData({ data: { metrics: [{ name: 'sleep_analysis', data: [{ date: `${day} 00:00:00 -0800`, totalSleep: 7.2, deep: 0, rem: 0, core: 0 }] }] } });
    expect(await total('sleep_analysis')).toBe(7.2);
  });
});

describe('the day of a night (#26573)', () => {
  const evening = '2026-01-01';
  const sample = (start, end, { src = 'Watch', value = 'AsleepCore' } = {}) =>
    `<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="${src}" startDate="${start}" endDate="${end}" value="HKCategoryValueSleepAnalysis${value}"/>`;
  // 23:00 to 07:00 in stages, with a sample that ends at midnight and a short time awake.
  const night = (src, offset = '-0800') => [
    sample(`${day} 03:30:00 ${offset}`, `${day} 07:00:00 ${offset}`, { src }),
    sample(`${evening} 23:00:00 ${offset}`, `${day} 00:00:00 ${offset}`, { src }),
    sample(`${day} 00:00:00 ${offset}`, `${day} 03:30:00 ${offset}`, { src, value: 'AsleepDeep' }),
  ].join('\n');
  const sleepByDay = async () => (await getDailyAggregates('sleep_analysis', '2025-12-01', '2026-02-01')).map(({ date, value }) => [date, value]);
  const oldPart = (date, totalSleep, src) => ({ date, totalSleep, deep: 0, rem: 0, core: totalSleep, awake: 0, inBed: 0, asleep: 0, src, origin: 'xml' });

  it('files a night from 23:00 to 07:00 as eight hours on the day of waking, also from two sources', async () => {
    await importXml(night('Watch'));
    expect(await sleepByDay()).toEqual([[day, 8]]);
    await importXml(`${night('Watch')}\n${night('Phone')}`);
    expect(await sleepByDay()).toEqual([[day, 8]]);
    expect((await readDayFile(day)).metrics.sleep_analysis).toHaveLength(2);
  });

  it('uses the offset of the sample, whatever the zone of the server', async () => {
    await importXml(night('Watch', '+1300'));
    expect(await sleepByDay()).toEqual([[day, 8]]);
  });

  it('counts an afternoon nap on its own day', async () => {
    await importXml([night('Watch'), sample(`${evening} 14:00:00 -0800`, `${evening} 15:30:00 -0800`)].join('\n'));
    expect(await sleepByDay()).toEqual([[evening, 1.5], [day, 8]]);
  });

  it('gives the result of a first import when it is repeated and over days filed by the old rule', async () => {
    const body = `${night('Watch')}\n${night('Phone')}`;
    await importXml(body);
    const first = [await readDayFile(evening), await readDayFile(day)].map(({ metrics }) => metrics);
    await importXml(body);
    expect([await readDayFile(evening), await readDayFile(day)].map(({ metrics }) => metrics)).toEqual(first);

    const hae = { date: `${evening} 00:00:00 -0800`, totalSleep: 6.5, origin: 'hae' };
    await writeDayFile(evening, { date: evening, metrics: {
      step_count: [{ date: `${evening} 09:00:00 -0800`, qty: 500, src: 'Watch', origin: 'xml' }],
      sleep_analysis: [oldPart(`${evening} 23:00:00 -0800`, 1, 'Watch'), oldPart(`${evening} 23:00:00 -0800`, 1, 'Phone'), hae],
    } });
    await writeDayFile(day, { date: day, metrics: { sleep_analysis: [oldPart(`${day} 00:00:00 -0800`, 7, 'Watch')] } });
    // Nights that are stored by the old rule stay readable until the next import.
    expect(await sleepByDay()).toEqual([[evening, 6.5], [day, 7]]);

    await importXml(body);
    expect((await readDayFile(day)).metrics).toEqual(first[1]);
    // Other metrics and points of another origin stay.
    expect((await readDayFile(evening)).metrics).toEqual({ step_count: [expect.objectContaining({ qty: 500 })], sleep_analysis: [hae] });
  });

  it('files a night of Health Auto Export by its end and drops the copy under the evening', async () => {
    const point = { date: `${evening} 23:00:00 -0800`, totalSleep: 7.5, deep: 1, rem: 1, core: 5.5, sleepStart: `${evening} 23:00:00 -0800`, sleepEnd: `${day} 07:00:00 -0800` };
    await writeDayFile(evening, { date: evening, metrics: { sleep_analysis: [{ ...point, origin: 'hae' }] } });
    const send = () => ingestHealthData({ data: { metrics: [{ name: 'sleep_analysis', data: [point] }] } });
    await send();
    expect(await sleepByDay()).toEqual([[day, 7.5]]);
    expect(await send()).toMatchObject({ recordsIngested: 0, daysAffected: 0 });
  });
});
