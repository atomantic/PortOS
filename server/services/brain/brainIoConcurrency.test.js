// Concurrency bound regression tests for Brain bulk record I/O.
// Verifies that bulk reads, writes, and deletes across all 11 Brain entity
// stores share one 16-slot gate while single-record interactive lookups bypass it.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('brain-io-concurrency-'),
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'local-instance' }));
vi.mock('../identity.js', () => ({ getGoals: async () => ({ goals: [] }) }));
vi.mock('./brainJournal.js', () => ({
  getJournalGraphSummaries: async () => [],
}));

import * as brainStorage from './brainStorage.js';
import { getBrainGraphSearchIndex } from './brainGraph.js';
import { __resetBrainSearchIndex } from './brainSearchIndex.js';
import { BRAIN_IO_CONCURRENCY, mapBrainBulkIo, storeFor } from './storage/recordStore.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Instrument loadOne, saveOneNow, and deleteOneNow on every Brain collectionStore
 * to track global simultaneous in-flight record I/O across all 11 entity types.
 */
function instrumentAllBrainStores(delayMs = 5) {
  let inFlight = 0;
  let peak = 0;
  let total = 0;
  const spies = [];

  for (const store of brainStorage.brainCollectionStores()) {
    for (const method of ['loadOne', 'saveOneNow', 'deleteOneNow']) {
      const original = store[method].bind(store);
      const spy = vi.spyOn(store, method).mockImplementation(async (...args) => {
        inFlight += 1;
        total += 1;
        if (inFlight > peak) peak = inFlight;
        try {
          await delay(delayMs);
          return await original(...args);
        } finally {
          inFlight -= 1;
        }
      });
      spies.push(spy);
    }
  }

  return {
    get peak() { return peak; },
    get total() { return total; },
    get inFlight() { return inFlight; },
    restore() { for (const spy of spies) spy.mockRestore(); },
  };
}

beforeEach(async () => {
  vi.restoreAllMocks();
  for (const store of brainStorage.brainCollectionStores()) {
    const ids = await store.listIds();
    for (const id of ids) await store.deleteOneNow(id);
  }
  brainStorage.invalidateAllCaches();
  __resetBrainSearchIndex();
});

afterAll(cleanupTempDataRoots);

describe('Brain bulk record I/O concurrency gate', () => {
  it('caps backfillOriginInstanceId across all 11 entity types at BRAIN_IO_CONCURRENCY (16)', async () => {
    const ts = '2026-06-01T00:00:00.000Z';
    const perType = 4; // 11 * 4 = 44 records (> 16)
    for (const type of brainStorage.BRAIN_ENTITY_TYPES) {
      const store = storeFor(type);
      for (let i = 0; i < perType; i += 1) {
        await store.saveOneNow(`rec-${type}-${i}`, {
          name: `${type}-${i}`,
          createdAt: ts,
          updatedAt: ts,
        });
      }
    }

    const tracker = instrumentAllBrainStores(5);
    try {
      await brainStorage.backfillOriginInstanceId();
    } finally {
      tracker.restore();
    }

    expect(tracker.total).toBe(brainStorage.BRAIN_ENTITY_TYPES.length * perType * 2); // loadOne + saveOneNow
    expect(tracker.peak).toBeGreaterThan(1);
    expect(tracker.peak).toBeLessThanOrEqual(BRAIN_IO_CONCURRENCY);
    expect(tracker.inFlight).toBe(0);

    // Every record was backfilled
    for (const type of brainStorage.BRAIN_ENTITY_TYPES) {
      const store = storeFor(type);
      const sample = await store.loadOne(`rec-${type}-0`);
      expect(sample.originInstanceId).toBe('local-instance');
    }
  });

  it('caps pruneTombstones across concurrent entity types at BRAIN_IO_CONCURRENCY (16)', async () => {
    const oldTs = '2025-01-01T00:00:00.000Z';
    const cutoffMs = Date.parse('2026-01-01T00:00:00.000Z');
    const types = ['people', 'projects', 'ideas'];
    const perType = 12; // 3 * 12 = 36 tombstones (> 16)

    for (const type of types) {
      const store = storeFor(type);
      for (let i = 0; i < perType; i += 1) {
        await store.saveOneNow(`tomb-${i}`, {
          _deleted: true,
          updatedAt: oldTs,
          deletedAt: oldTs,
          originInstanceId: 'local-instance',
        });
      }
    }

    const tracker = instrumentAllBrainStores(5);
    let counts;
    try {
      counts = await Promise.all(types.map((type) => brainStorage.pruneTombstones(type, cutoffMs)));
    } finally {
      tracker.restore();
    }

    expect(counts).toEqual([perType, perType, perType]);
    expect(tracker.peak).toBeGreaterThan(1);
    expect(tracker.peak).toBeLessThanOrEqual(BRAIN_IO_CONCURRENCY);
    expect(tracker.inFlight).toBe(0);
  });

  it('caps cold multi-type reads in brainGraph.getBrainGraphSearchIndex and entityFacades.getSummary at 16', async () => {
    const ts = '2026-06-01T00:00:00.000Z';
    const types = ['people', 'projects', 'ideas', 'admin', 'memories', 'songs', 'threads', 'links', 'buckets', 'inbox'];
    const perType = 6; // 10 * 6 = 60 records (> 16)

    for (const type of types) {
      const store = storeFor(type);
      for (let i = 0; i < perType; i += 1) {
        await store.saveOneNow(`item-${String(i).padStart(2, '0')}`, {
          name: `${type} ${i}`,
          title: `${type} ${i}`,
          url: type === 'links' ? `https://example.com/${i}` : undefined,
          capturedText: type === 'inbox' ? `note ${i}` : undefined,
          capturedAt: type === 'inbox' ? ts : undefined,
          status: type === 'inbox' ? 'filed' : 'active',
          originInstanceId: 'local-instance',
          createdAt: ts,
          updatedAt: ts,
        });
      }
    }

    // Cold brainGraph search index (fans out getAll across 7 types)
    const graphTracker = instrumentAllBrainStores(5);
    let graphResult;
    try {
      graphResult = await getBrainGraphSearchIndex();
    } finally {
      graphTracker.restore();
    }

    expect(graphResult.nodes.length).toBe(7 * perType);
    expect(graphTracker.peak).toBeGreaterThan(1);
    expect(graphTracker.peak).toBeLessThanOrEqual(BRAIN_IO_CONCURRENCY);

    // Cold getSummary (fans out resolveRecordIndex across 8 stores)
    brainStorage.invalidateAllCaches();
    const summaryTracker = instrumentAllBrainStores(5);
    let summary;
    try {
      summary = await brainStorage.getSummary();
    } finally {
      summaryTracker.restore();
    }

    expect(summary.counts.people).toBe(perType);
    expect(summary.counts.links).toBe(perType);
    expect(summary.counts.inbox.total).toBe(perType);
    expect(summaryTracker.peak).toBeGreaterThan(1);
    expect(summaryTracker.peak).toBeLessThanOrEqual(BRAIN_IO_CONCURRENCY);
  });

  it('caps listErasures and preserves listIds() ordering in getAll and listLiveIds', async () => {
    const ts = '2026-06-01T00:00:00.000Z';
    const store = storeFor('memories');
    for (let i = 0; i < 24; i += 1) {
      const id = `mem-${String(i).padStart(2, '0')}`;
      await store.saveOneNow(id, i % 2 === 0
        ? { _deleted: true, updatedAt: ts, deletedAt: ts, originInstanceId: 'local-instance', erasing: { sourceRef: id } }
        : { title: `Memory ${i}`, originInstanceId: 'local-instance', createdAt: ts, updatedAt: ts });
    }

    const expectedOrder = await store.listIds();
    const expectedLive = expectedOrder.filter((_, i) => i % 2 === 1);
    const expectedErasing = expectedOrder.filter((_, i) => i % 2 === 0);

    const tracker = instrumentAllBrainStores(4);
    let erasures;
    let all;
    let liveIds;
    try {
      [erasures, all, liveIds] = await Promise.all([
        brainStorage.listErasures(),
        brainStorage.getAll('memories'),
        brainStorage.listLiveIds('memories'),
      ]);
    } finally {
      tracker.restore();
    }

    expect(tracker.peak).toBeLessThanOrEqual(BRAIN_IO_CONCURRENCY);
    expect(erasures).toEqual(expectedErasing);
    expect(all.map((r) => r.id)).toEqual(expectedLive);
    expect(liveIds).toEqual(expectedLive);
  });

  it('releases gate slots on rejection and keeps interactive getById outside the bulk gate', async () => {
    const ts = '2026-06-01T00:00:00.000Z';
    await storeFor('people').saveOneNow('interactive-1', {
      name: 'Ada',
      originInstanceId: 'local-instance',
      createdAt: ts,
      updatedAt: ts,
    });

    // Occupy all 16 bulk gate slots with deferred work
    let releaseHold;
    const hold = new Promise((resolve) => { releaseHold = resolve; });
    let entered = 0;
    let allEnteredResolve;
    const allEntered = new Promise((resolve) => { allEnteredResolve = resolve; });

    const bulkWork = mapBrainBulkIo(Array.from({ length: BRAIN_IO_CONCURRENCY }, (_, i) => i), async () => {
      entered += 1;
      if (entered === BRAIN_IO_CONCURRENCY) allEnteredResolve();
      await hold;
    });

    await allEntered;

    // Interactive lookup must complete immediately even while all 16 bulk slots are held
    const record = await brainStorage.getById('people', 'interactive-1');
    expect(record?.name).toBe('Ada');

    releaseHold();
    await bulkWork;

    // Verify slot release on failure: failing all 16 slots must not leak any slot
    await expect(mapBrainBulkIo(Array.from({ length: BRAIN_IO_CONCURRENCY }, (_, i) => i), async () => {
      throw new Error('simulated disk error');
    })).rejects.toThrow('simulated disk error');

    const afterFailure = await mapBrainBulkIo(Array.from({ length: 20 }, (_, i) => i), async (n) => n * 2);
    expect(afterFailure).toHaveLength(20);
    expect(afterFailure[19]).toBe(38);
  });
});
