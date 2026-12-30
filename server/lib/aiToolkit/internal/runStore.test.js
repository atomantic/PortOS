import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWrite } from '../../fileCore.js';
import {
  compareRunRecords,
  createRunStore,
  parseStartTimeMs,
  selectRunPage,
} from './runStore.js';

function baselineListRuns(metadataList, limit = 50, offset = 0, source = 'all', status = 'all') {
  const filtered = metadataList.filter((run) => {
    const runSource = run.source || 'devtools';
    const runStatus = run.success === true ? 'success' : run.success === false ? 'failed' : 'running';
    return (source === 'all' || runSource === source) && (status === 'all' || runStatus === status);
  });
  filtered.sort((a, b) => new Date(b.startTime) - new Date(a.startTime) || String(a.id).localeCompare(String(b.id)));
  const safeOffset = Math.max(0, offset);
  const safeLimit = Math.max(0, limit);
  return {
    total: filtered.length,
    runs: filtered.slice(safeOffset, safeOffset + safeLimit).map((run) => structuredClone(run)),
  };
}

function makeSyntheticRecords(count) {
  const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
  const sources = ['devtools', 'pipeline', 'cos-agent', 'html-pages'];
  const statuses = [true, false, null];
  const metadataList = new Array(count);
  const cachedRecords = new Array(count);

  // Deterministic pseudo-random shuffle so timestamps are not pre-sorted.
  let seed = 0x5eed1234;
  for (let i = 0; i < count; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    // Intentional timestamp collisions (~10% share a timestamp) to exercise id tie-breaking.
    const offsetSec = (seed % Math.max(1, Math.floor(count * 0.9))) * 10;
    const id = `run-${String(i).padStart(5, '0')}`;
    const startTime = new Date(baseMs + offsetSec * 1000).toISOString();
    const metadata = {
      id,
      source: sources[i % sources.length],
      startTime,
      endTime: new Date(baseMs + (offsetSec + 5) * 1000).toISOString(),
      success: statuses[i % statuses.length],
    };
    metadataList[i] = metadata;
    cachedRecords[i] = {
      signature: `1:100:${i}`,
      runId: id,
      metadata,
      startTimeMs: parseStartTimeMs(metadata.startTime),
      idStr: String(metadata.id),
    };
  }
  return { metadataList, cachedRecords };
}

describe('runStore — pre-parsed timestamps and bounded top-K selection', () => {
  const tempDirs = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const setupStore = async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-run-store-'));
    tempDirs.push(dataDir);
    const runsPath = join(dataDir, 'runs');
    const store = createRunStore({ runsPath, withAssetPublication: (work) => work() });
    const seed = async (id, patch = {}) => {
      await mkdir(join(runsPath, id), { recursive: true });
      const record = {
        id,
        source: 'devtools',
        startTime: '2026-01-01T00:00:00.000Z',
        endTime: '2026-01-01T00:01:00.000Z',
        success: true,
        ...patch,
      };
      await atomicWrite(join(runsPath, id, 'metadata.json'), record);
      return record;
    };
    return { runsPath, store, seed };
  };

  it('normalizes valid, missing, and malformed startTime values to a strictly transitive order', () => {
    const validNew = { startTimeMs: parseStartTimeMs('2026-05-01T12:00:00.000Z'), idStr: 'z-new' };
    const validOld = { startTimeMs: parseStartTimeMs('2026-01-01T00:00:00.000Z'), idStr: 'a-old' };
    const validPreEpoch = { startTimeMs: parseStartTimeMs(-1000), idStr: 'm-pre-epoch' };
    const missingUndef = { startTimeMs: parseStartTimeMs(undefined), idStr: 'b-undef' };
    const missingNull = { startTimeMs: parseStartTimeMs(null), idStr: 'a-null' };
    const malformed = { startTimeMs: parseStartTimeMs('not-a-timestamp'), idStr: 'c-bad' };
    const emptyStr = { startTimeMs: parseStartTimeMs(''), idStr: 'd-empty' };
    const nanNum = { startTimeMs: parseStartTimeMs(Number.NaN), idStr: 'e-nan' };
    const outOfRangePos = { startTimeMs: parseStartTimeMs(1e20), idStr: 'f-oor-pos' };
    const outOfRangeNeg = { startTimeMs: parseStartTimeMs(-1e20), idStr: 'g-oor-neg' };
    const justPastMax = { startTimeMs: parseStartTimeMs(8.64e15 + 1), idStr: 'h-past-max' };
    const maxBoundary = { startTimeMs: parseStartTimeMs(8.64e15), idStr: 'z-max' };
    const minBoundary = { startTimeMs: parseStartTimeMs(-8.64e15), idStr: 'a-min' };

    expect(missingUndef.startTimeMs).toBe(Number.NEGATIVE_INFINITY);
    expect(missingNull.startTimeMs).toBe(Number.NEGATIVE_INFINITY);
    expect(malformed.startTimeMs).toBe(Number.NEGATIVE_INFINITY);
    expect(emptyStr.startTimeMs).toBe(Number.NEGATIVE_INFINITY);
    expect(nanNum.startTimeMs).toBe(Number.NEGATIVE_INFINITY);
    expect(outOfRangePos.startTimeMs).toBe(Number.NEGATIVE_INFINITY);
    expect(outOfRangeNeg.startTimeMs).toBe(Number.NEGATIVE_INFINITY);
    expect(justPastMax.startTimeMs).toBe(Number.NEGATIVE_INFINITY);
    expect(maxBoundary.startTimeMs).toBe(8.64e15);
    expect(minBoundary.startTimeMs).toBe(-8.64e15);

    // Matches Date TimeClip truncation toward zero and -0 normalization.
    expect(parseStartTimeMs(1700000000000.9)).toBe(1700000000000);
    expect(parseStartTimeMs(-1000.9)).toBe(-1000);
    expect(Object.is(parseStartTimeMs(-0.5), 0)).toBe(true);

    const items = [
      nanNum,
      outOfRangePos,
      malformed,
      validOld,
      missingUndef,
      maxBoundary,
      validNew,
      emptyStr,
      outOfRangeNeg,
      validPreEpoch,
      minBoundary,
      justPastMax,
      missingNull,
    ];
    const sorted = [...items].sort(compareRunRecords);
    expect(sorted.map((r) => r.idStr)).toEqual([
      'z-max',
      'z-new',
      'a-old',
      'm-pre-epoch',
      'a-min',
      'a-null',
      'b-undef',
      'c-bad',
      'd-empty',
      'e-nan',
      'f-oor-pos',
      'g-oor-neg',
      'h-past-max',
    ]);

    // Verify strict weak ordering transitivity across all triples.
    for (let i = 0; i < sorted.length; i++) {
      expect(compareRunRecords(sorted[i], sorted[i])).toBe(0);
      for (let j = i + 1; j < sorted.length; j++) {
        expect(compareRunRecords(sorted[i], sorted[j])).toBeLessThan(0);
        expect(compareRunRecords(sorted[j], sorted[i])).toBeGreaterThan(0);
      }
    }
  });

  it('breaks equal-timestamp ties by id ascending in both bounded-heap and full-sort modes', async () => {
    const { store, seed } = await setupStore();
    const shared = '2026-06-01T10:00:00.000Z';
    await seed('run-c', { startTime: shared });
    await seed('run-a', { startTime: shared });
    await seed('run-b', { startTime: shared });
    await seed('run-d', { startTime: shared });
    await seed('run-newer', { startTime: '2026-06-01T10:05:00.000Z' });
    await seed('run-older', { startTime: '2026-06-01T09:55:00.000Z' });

    // Bounded heap path (windowSize 3 < 6).
    const page1 = await store.listRuns(3, 0);
    expect(page1.total).toBe(6);
    expect(page1.runs.map((r) => r.id)).toEqual(['run-newer', 'run-a', 'run-b']);

    // Bounded heap path with non-zero offset (windowSize 4 < 6).
    const page2 = await store.listRuns(2, 2);
    expect(page2.total).toBe(6);
    expect(page2.runs.map((r) => r.id)).toEqual(['run-b', 'run-c']);

    // Full-sort fallback path (limit = MAX_SAFE_INTEGER).
    const full = await store.listRuns(Number.MAX_SAFE_INTEGER, 0);
    expect(full.total).toBe(6);
    expect(full.runs.map((r) => r.id)).toEqual([
      'run-newer',
      'run-a',
      'run-b',
      'run-c',
      'run-d',
      'run-older',
    ]);
  });

  it('handles missing/malformed startTime, offset >= total, limit <= 0, and deep offsets deterministically', async () => {
    const { store, seed } = await setupStore();
    await seed('valid-1', { startTime: '2026-02-01T00:00:00.000Z' });
    await seed('valid-2', { startTime: '2026-02-02T00:00:00.000Z' });
    await seed('bad-b', { startTime: 'not-a-date' });
    await seed('bad-a', { startTime: null });
    await seed('bad-c', { startTime: undefined });

    const all = await store.listRuns(50, 0);
    expect(all.total).toBe(5);
    expect(all.runs.map((r) => r.id)).toEqual(['valid-2', 'valid-1', 'bad-a', 'bad-b', 'bad-c']);

    // Deep offset inside valid range (bounded heap path: offset 3 + limit 1 = 4 < 5).
    const deep = await store.listRuns(1, 3);
    expect(deep.total).toBe(5);
    expect(deep.runs.map((r) => r.id)).toEqual(['bad-b']);

    // offset === total and offset > total.
    expect(await store.listRuns(10, 5)).toEqual({ total: 5, runs: [] });
    expect(await store.listRuns(10, 99)).toEqual({ total: 5, runs: [] });

    // limit === 0 and negative limit.
    expect(await store.listRuns(0, 0)).toEqual({ total: 5, runs: [] });
    expect(await store.listRuns(-5, 0)).toEqual({ total: 5, runs: [] });
    expect(await store.listRuns(0, 0, 'devtools', 'success')).toEqual({ total: 5, runs: [] });
    expect(await store.listRuns(0, 0, 'nonexistent', 'success')).toEqual({ total: 0, runs: [] });
  });

  it('matches baseline total and exact run ID ordering across pagination, filters, and MAX_SAFE_INTEGER', () => {
    const { metadataList, cachedRecords } = makeSyntheticRecords(600);
    const cases = [
      [50, 0, 'all', 'all'],
      [100, 0, 'all', 'all'],
      [50, 100, 'all', 'all'],
      [25, 275, 'all', 'all'],
      [50, 0, 'pipeline', 'all'],
      [30, 10, 'devtools', 'failed'],
      [100, 50, 'all', 'running'],
      [Number.MAX_SAFE_INTEGER, 0, 'all', 'all'],
      [Number.MAX_SAFE_INTEGER, 0, 'html-pages', 'success'],
      [50, 600, 'all', 'all'],
      [0, 0, 'all', 'all'],
    ];

    for (const [limit, offset, source, status] of cases) {
      const actual = selectRunPage(cachedRecords, limit, offset, source, status);
      const expected = baselineListRuns(metadataList, limit, offset, source, status);
      expect(actual.total).toBe(expected.total);
      expect(actual.runs.map((r) => r.id)).toEqual(expected.runs.map((r) => r.id));
    }
  });

  it('avoids Date parsing during warm-cache listRuns and re-parses when metadata.json changes on disk', async () => {
    const { runsPath, store, seed } = await setupStore();
    for (let i = 0; i < 40; i++) {
      const minute = String(i).padStart(2, '0');
      await seed(`run-${minute}`, { startTime: `2026-03-01T00:${minute}:00.000Z` });
    }

    // Warm the cache from disk.
    const initial = await store.listRuns(10, 0);
    expect(initial.total).toBe(40);
    expect(initial.runs[0].id).toBe('run-39');

    // Spy on Date constructor and Date.parse while querying the warm cache.
    const RealDate = globalThis.Date;
    let dateCtorCalls = 0;
    const parseSpy = vi.spyOn(RealDate, 'parse');
    function CountingDate(...args) {
      dateCtorCalls++;
      return new RealDate(...args);
    }
    CountingDate.parse = RealDate.parse.bind(RealDate);
    CountingDate.now = RealDate.now.bind(RealDate);
    CountingDate.UTC = RealDate.UTC.bind(RealDate);
    CountingDate.prototype = RealDate.prototype;
    vi.stubGlobal('Date', CountingDate);

    try {
      const warmBounded = await store.listRuns(10, 5);
      const warmFull = await store.listRuns(Number.MAX_SAFE_INTEGER, 0);
      expect(warmBounded.total).toBe(40);
      expect(warmBounded.runs[0].id).toBe('run-34');
      expect(warmFull.total).toBe(40);
      expect(warmFull.runs[0].id).toBe('run-39');
      expect(dateCtorCalls).toBe(0);
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }

    // External rewrite of metadata.json must invalidate the cached entry and re-parse startTimeMs.
    await atomicWrite(join(runsPath, 'run-00', 'metadata.json'), {
      id: 'run-00',
      source: 'devtools',
      startTime: '2026-03-02T00:00:00.000Z',
      endTime: '2026-03-02T00:01:00.000Z',
      success: true,
    });
    const afterPatch = await store.listRuns(5, 0);
    expect(afterPatch.runs[0].id).toBe('run-00');
  });

  it('preserves scan-ordinal tie-breaking when duplicate metadata.id records share a timestamp', async () => {
    const shared = '2026-06-01T10:00:00.000Z';
    const makeRecord = (runId, id, startTime, marker) => {
      const metadata = {
        id,
        source: 'devtools',
        startTime,
        endTime: startTime,
        success: true,
        marker,
      };
      return {
        signature: `1:100:${runId}`,
        runId,
        metadata,
        startTimeMs: parseStartTimeMs(startTime),
        idStr: String(id),
      };
    };

    const records = [
      makeRecord('dir-a', 'dup-id', shared, 'first'),
      makeRecord('dir-b', 'dup-id', shared, 'second'),
      makeRecord('dir-c', 'run-newer', '2026-06-01T10:05:00.000Z', 'newer'),
      makeRecord('dir-d', 'run-older', '2026-06-01T09:55:00.000Z', 'older'),
    ];
    const metadataList = records.map((r) => r.metadata);

    // Bounded heap path (windowSize 2 < 4) must keep the first duplicate, matching stable full sort.
    const boundedTop2 = selectRunPage(records, 2, 0);
    const baselineTop2 = baselineListRuns(metadataList, 2, 0);
    expect(boundedTop2.runs.map((r) => r.marker)).toEqual(['newer', 'first']);
    expect(boundedTop2.runs.map((r) => r.marker)).toEqual(baselineTop2.runs.map((r) => r.marker));

    // Bounded heap path covering both duplicates (windowSize 3 < 4) preserves first before second.
    const boundedTop3 = selectRunPage(records, 3, 0);
    const baselineTop3 = baselineListRuns(metadataList, 3, 0);
    expect(boundedTop3.runs.map((r) => r.marker)).toEqual(['newer', 'first', 'second']);
    expect(boundedTop3.runs.map((r) => r.marker)).toEqual(baselineTop3.runs.map((r) => r.marker));

    // Full-sort fallback path agrees on the exact same order.
    const full = selectRunPage(records, Number.MAX_SAFE_INTEGER, 0);
    expect(full.runs.map((r) => r.marker)).toEqual(['newer', 'first', 'second', 'older']);

    // Verify end-to-end through createRunStore when two directories hold duplicate metadata.id.
    const { runsPath, store, seed } = await setupStore();
    await seed('dir-1', { id: 'dup-id', startTime: shared, marker: 'dir-1' });
    await seed('dir-2', { id: 'dup-id', startTime: shared, marker: 'dir-2' });
    await seed('dir-3', { id: 'run-newer', startTime: '2026-06-01T10:05:00.000Z', marker: 'newer' });
    await seed('dir-4', { id: 'run-older', startTime: '2026-06-01T09:55:00.000Z', marker: 'older' });
    // Also verify out-of-range numeric startTime is treated as invalid (never newest).
    await seed('dir-5', { id: 'run-oor', startTime: 1e20, marker: 'oor' });
    expect(runsPath).toBeTruthy();

    const storeBounded = await store.listRuns(2, 0);
    const storeFull = await store.listRuns(Number.MAX_SAFE_INTEGER, 0);
    expect(storeBounded.runs.map((r) => r.marker)).toEqual(storeFull.runs.slice(0, 2).map((r) => r.marker));
    expect(storeFull.runs[0].marker).toBe('newer');
    expect(storeFull.runs[storeFull.runs.length - 1].marker).toBe('oor');
  });

  it('matches baseline at 2,000 runs with zero Date allocations in selectRunPage', () => {
    const { metadataList, cachedRecords } = makeSyntheticRecords(2_000);
    const baselineResult = baselineListRuns(metadataList, 50, 0);

    const RealDate = globalThis.Date;
    let dateCtorCalls = 0;
    const parseSpy = vi.spyOn(RealDate, 'parse');
    function CountingDate(...args) {
      dateCtorCalls++;
      return new RealDate(...args);
    }
    CountingDate.parse = RealDate.parse.bind(RealDate);
    CountingDate.now = RealDate.now.bind(RealDate);
    CountingDate.UTC = RealDate.UTC.bind(RealDate);
    CountingDate.prototype = RealDate.prototype;
    vi.stubGlobal('Date', CountingDate);

    let optimizedResult;
    try {
      optimizedResult = selectRunPage(cachedRecords, 50, 0);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(optimizedResult.total).toBe(baselineResult.total);
    expect(optimizedResult.runs.map((r) => r.id)).toEqual(baselineResult.runs.map((r) => r.id));
    expect(dateCtorCalls).toBe(0);
    expect(parseSpy).not.toHaveBeenCalled();
  });
});
