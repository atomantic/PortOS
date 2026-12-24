import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'identity-missing-markers-test-'));
const IDENTITY_DIR = join(TEST_DATA_ROOT, 'digital-twin');

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), {
    dataRoot: TEST_DATA_ROOT,
    extraOverrides: () => ({ digitalTwin: IDENTITY_DIR }),
  }));

const {
  SLEEP_MARKERS, CAFFEINE_MARKERS, LONGEVITY_MARKERS, CARDIOVASCULAR_MARKERS,
  extractSleepMarkers, extractCaffeineMarkers, extractLongevityMarkers, extractCardiovascularMarkers, computeLifeExpectancy,
} = await import('./markers.js');
const { getChronotype } = await import('./chronotype.js');
const { getLongevity } = await import('./longevity.js');
const { getDeathClock } = await import('../meatspace/meatspace.js');
const { getCrossInsights } = await import('./insights.js');
const { mergeChronotype, mergeLongevity } = await import('../../lib/digitalTwin/syncMerge.js');
const { PATHS } = await import('../../lib/fileUtils.js');
const { CHRONOTYPE_FILE, LONGEVITY_FILE, SSA_BASELINE_LIFE_EXPECTANCY } = await import('./store.js');

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(IDENTITY_DIR, { recursive: true, force: true });
  mkdirSync(IDENTITY_DIR, { recursive: true });
});

const DERIVED_AT = '2026-01-01T00:00:00.000Z';
const missing = (extra) => ({ genotype: null, status: 'not_found', signal: 0, ...extra });
const OLD_LONGEVITY = {
  longevityMarkers: {
    foxo3a: { rsid: 'rs2802292', status: 'beneficial', weight: 0.25, signal: 1 },
    cetp: missing({ rsid: 'rs5882', weight: 0.2 }),
  },
  cardiovascularMarkers: { lpa: missing({ rsid: 'rs10455872', weight: 0.15 }) },
  lifeExpectancy: { baseline: 78.5, adjusted: 81.3, longevityAdjustment: 2.78, cardiovascularAdjustment: 0 },
  confidence: 0.27, derivedAt: DERIVED_AT,
};
const readStored = (file) => JSON.parse(readFileSync(file, 'utf8'));

describe('genome markers the uploaded file does not contain (#26707)', () => {
  it.each([
    ['sleep', extractSleepMarkers, Object.keys(SLEEP_MARKERS)],
    ['caffeine', extractCaffeineMarkers, Object.keys(CAFFEINE_MARKERS)],
    ['longevity', extractLongevityMarkers, Object.keys(LONGEVITY_MARKERS)],
    ['cardiovascular', extractCardiovascularMarkers, Object.keys(CARDIOVASCULAR_MARKERS)],
  ])('leaves them out of the %s markers', (_name, extract, rsids) => {
    const [first, ...rest] = rsids;
    const absent = rest.map((rsid) => ({ rsid, genotype: null, status: 'not_found' }));
    const found = { rsid: first, genotype: 'AA', status: 'beneficial' };

    expect(extract(Object.fromEntries(absent.entries()))).toEqual({});
    expect(extract(Object.fromEntries([...absent, found].entries()))).toEqual(extract({ 0: found }));
    expect(Object.keys(extract({ 0: found }))).toHaveLength(1);
  });

  it('gives no confidence and no adjustment without a found marker', () => {
    expect(computeLifeExpectancy({}, {}, null)).toMatchObject({
      confidence: 0, lifeExpectancy: { adjusted: SSA_BASELINE_LIFE_EXPECTANCY, longevityAdjustment: 0, cardiovascularAdjustment: 0 },
    });
  });

  it('corrects a stored chronotype on the next read and keeps the saved times', async () => {
    const behavioralData = { preferredWakeTime: '05:15', preferredSleepTime: '21:15' };
    writeFileSync(CHRONOTYPE_FILE, JSON.stringify({
      type: 'intermediate', confidence: 0.7, behavioralData, derivedAt: DERIVED_AT,
      geneticMarkers: { cry1: missing({ rsid: 'rs2287161' }), clockGene: { rsid: 'rs1801260', genotype: 'AA', status: 'beneficial', signal: -1 } },
      caffeineMarkers: { cyp1a2: missing({ rsid: 'rs762551' }), ada: missing({ rsid: 'rs73598374' }) },
      recommendations: { wakeTime: '07:00', sleepTime: '23:00', caffeineCutoff: '14:00' },
    }));

    const insights = await getCrossInsights();
    expect(insights.insights.map(({ id }) => id)).not.toContain('caffeine-chronotype');

    const corrected = await getChronotype();
    expect(corrected).toMatchObject({
      type: 'morning', scores: { genetic: -1 }, behavioralData, derivedAt: DERIVED_AT,
      recommendations: { wakeTime: '05:15', sleepTime: '21:15' }, caffeineMarkers: {},
    });
    expect(Object.keys(corrected.geneticMarkers)).toEqual(['clockGene']);
    expect(readStored(CHRONOTYPE_FILE)).toEqual(corrected);
  });

  it('corrects a stored life expectancy on the next read', async () => {
    writeFileSync(LONGEVITY_FILE, JSON.stringify(OLD_LONGEVITY));

    const corrected = await getLongevity();
    expect(corrected).toMatchObject({
      cardiovascularMarkers: {}, confidence: 0.09, derivedAt: DERIVED_AT,
      lifeExpectancy: { adjusted: 83.5, longevityAdjustment: 5, cardiovascularAdjustment: 0 },
    });
    expect(Object.keys(corrected.longevityMarkers)).toEqual(['foxo3a']);
    expect(readStored(LONGEVITY_FILE)).toEqual(corrected);
  });

  it('shows the corrected life expectancy on the Death Clock', async () => {
    writeFileSync(LONGEVITY_FILE, JSON.stringify(OLD_LONGEVITY));
    mkdirSync(PATHS.meatspace, { recursive: true });
    writeFileSync(join(PATHS.meatspace, 'config.json'), JSON.stringify({ birthDate: '1970-03-01' }));

    expect((await getDeathClock()).lifeExpectancy.genomeAdjusted).toBe(83.5);
  });

  it('does not take them for evidence in a sync', () => {
    const now = '2026-02-01T00:00:00.000Z';
    const old = { derivedAt: DERIVED_AT, geneticMarkers: { cry1: missing() }, longevityMarkers: { cetp: missing() } };
    expect(mergeChronotype({ geneticMarkers: {}, derivedAt: now }, old).changed).toBe(false);
    expect(mergeLongevity({ longevityMarkers: {}, derivedAt: now }, old, SSA_BASELINE_LIFE_EXPECTANCY).changed).toBe(false);
  });
});
