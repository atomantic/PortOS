/**
 * File-backend partial batch failure parity tests across all five federated
 * domains (FableLoom, Storyboards, Pipeline Series, Creative Commissions, and
 * Commission Feedback).
 *
 * Uses the real collectionStore on a temp directory with targeted failure
 * injection on a second record ID so item 1 genuinely persists/deletes on disk
 * while item 2 throws — verifying exact committed-ID tracking (including
 * FableLoom's custom queueMediaWrite file overrides), base-hash stamping and
 * eviction under lock, record invalidation/delete events, cascade side effects,
 * and equal-timestamp retry safety.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'file-fallback-partial-batch-'));

let failSaveId = null;
let failSaveAtCall = 0;
let saveCalls = [];
let failDeleteAtCall = 0;
let deleteCalls = [];

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, data: TEST_DATA_ROOT } };
});

vi.mock('../../lib/collectionStore.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createCollectionStore: (opts) => {
      const cs = actual.createCollectionStore(opts);
      return {
        ...cs,
        saveOneNow: async (id, record) => {
          saveCalls.push(id);
          if ((failSaveId && id === failSaveId) || (failSaveAtCall > 0 && saveCalls.length === failSaveAtCall)) {
            throw new Error(`injected file save failure on ${id}`);
          }
          return cs.saveOneNow(id, record);
        },
        deleteOneNow: async (id) => {
          deleteCalls.push(id);
          if (failDeleteAtCall > 0 && deleteCalls.length === failDeleteAtCall) {
            throw new Error(`injected file delete failure on ${id}`);
          }
          return cs.deleteOneNow(id);
        },
      };
    },
  };
});

const emitRecordInvalidated = vi.fn();
const emitRecordDeleted = vi.fn();
vi.mock('./recordEvents.js', () => ({
  emitRecordUpdated: vi.fn(),
  emitRecordDeleted: (...args) => emitRecordDeleted(...args),
  emitRecordInvalidated: (...args) => emitRecordInvalidated(...args),
  autoSubscribeRecordToAllPeers: vi.fn(async () => {}),
}));

const unlinkCollectionsForSeries = vi.fn(async () => {});
vi.mock('../mediaCollections.js', () => ({
  unlinkCollectionsForSeries: (...args) => unlinkCollectionsForSeries(...args),
}));

const { getCommittedBatchIds } = await import('../../lib/dualCollectionStore.js');
const {
  __resetBaseHashCacheForTests: resetConflictJournal,
  contentHashForRecord,
  flushBaseHashes,
  getSyncBaseHash,
  setSyncBaseHash,
} = await import('../../lib/conflictJournal.js');

const fableLoomStore = await import('../fableLoom/store.js');
const { mergeLoomsFromSync, pruneTombstonedLooms } = await import('../fableLoom/sync.js');

const storyboardStore = await import('../storyboards/store.js');
const { mergeStoryboardsFromSync, pruneTombstonedStoryboards, STORYBOARD_KIND } = await import('../storyboards/sync.js');

const { getPipelineMutationEpoch } = await import('../pipeline/syncEpoch.js');
const { seriesStore } = await import('../pipeline/seriesSanitize.js');
const { _resetSeriesStore } = await import('../pipeline/seriesStore/store.js');
const { mergeSeriesFromSync, pruneTombstonedSeries } = await import('../pipeline/seriesSync.js');

const {
  commissionStore,
  commissionEvents,
  CREATIVE_COMMISSION_KIND,
  mergeCommissionsFromSync,
  pruneTombstonedCommissions,
} = await import('../creativeCommissions/store.js');
const { COMMISSION_FEEDBACK_KIND } = await import('../creativeCommissions/feedbackLogic.js');
const {
  mergeCommissionFeedbackFromSync,
  pruneTombstonedCommissionFeedback,
  tombstoneFeedbackForCommissions,
} = await import('../creativeCommissions/feedbackStore.js');

afterAll(() => {
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

beforeEach(async () => {
  failSaveId = null;
  failSaveAtCall = 0;
  saveCalls = [];
  failDeleteAtCall = 0;
  deleteCalls = [];
  emitRecordInvalidated.mockClear();
  emitRecordDeleted.mockClear();
  unlinkCollectionsForSeries.mockClear();
  for (const sub of ['fableloom', 'storyboards', 'pipeline-series', 'creative-commissions', 'commission-feedback', 'sharing', 'conflict-journal']) {
    rmSync(join(TEST_DATA_ROOT, sub), { recursive: true, force: true });
  }
  fableLoomStore._resetFableLoomBackend();
  _resetSeriesStore();
  resetConflictJournal();
});

describe('file-backend partial batch failure parity', () => {
  it('fableLoom: finalizes committed prefix base hash + invalidation on partial write and evicts committed prefix hash on partial prune', async () => {
    const oldLoom1 = { id: 'loom-a1', name: 'Old 1', episodes: [], updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    const oldLoom2 = { id: 'loom-a2', name: 'Old 2', episodes: [], updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    await fableLoomStore.writeRawMany([[oldLoom1.id, oldLoom1], [oldLoom2.id, oldLoom2]]);
    await setSyncBaseHash('fableLoom', oldLoom1.id, 'old-hash-1');
    await setSyncBaseHash('fableLoom', oldLoom2.id, 'old-hash-2');
    await flushBaseHashes();

    const newLoom1 = { id: 'loom-a1', name: 'New 1', episodes: [], updatedAt: '2026-02-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    const newLoom2 = { id: 'loom-a2', name: 'New 2', episodes: [], updatedAt: '2026-02-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    failSaveId = 'loom-a2';

    const writeErr = await mergeLoomsFromSync([newLoom1, newLoom2]).catch((err) => err);
    expect(writeErr).toBeInstanceOf(Error);
    expect(writeErr.message).toMatch('injected file save failure on loom-a2');
    expect(getCommittedBatchIds(writeErr)).toEqual(['loom-a1']);

    // loom-a1 persisted on disk, stamped its new base hash, and emitted invalidation.
    const persisted1 = await fableLoomStore.readRaw('loom-a1');
    const persisted2 = await fableLoomStore.readRaw('loom-a2');
    expect(persisted1.name).toBe('New 1');
    expect(persisted2.name).toBe('Old 2');
    expect(await getSyncBaseHash('fableLoom', 'loom-a1')).toBe(contentHashForRecord('fableLoom', persisted1));
    expect(await getSyncBaseHash('fableLoom', 'loom-a2')).toBe('old-hash-2');
    expect(emitRecordInvalidated).toHaveBeenCalledTimes(1);
    expect(emitRecordInvalidated).toHaveBeenCalledWith('fableLoom', 'loom-a1', { deleted: false });

    // Retry with identical timestamps repairs loom-a2 while loom-a1 already has its finalized hash.
    failSaveId = null;
    emitRecordInvalidated.mockClear();
    const retryRes = await mergeLoomsFromSync([newLoom1, newLoom2]);
    expect(retryRes).toEqual({ applied: true, count: 1 });
    const persisted2After = await fableLoomStore.readRaw('loom-a2');
    expect(persisted2After.name).toBe('New 2');
    expect(await getSyncBaseHash('fableLoom', 'loom-a2')).toBe(contentHashForRecord('fableLoom', persisted2After));
    expect(emitRecordInvalidated).toHaveBeenCalledTimes(1);
    expect(emitRecordInvalidated).toHaveBeenCalledWith('fableLoom', 'loom-a2', { deleted: false });

    // Partial file delete during pruneTombstonedLooms: evict only committed prefix hash.
    const t1 = { id: 'loom-t1', name: 'T1', episodes: [], deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    const t2 = { id: 'loom-t2', name: 'T2', episodes: [], deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    await fableLoomStore.writeRawMany([[t1.id, t1], [t2.id, t2]]);
    await setSyncBaseHash('fableLoom', t1.id, 'hash-t1');
    await setSyncBaseHash('fableLoom', t2.id, 'hash-t2');
    await flushBaseHashes();

    deleteCalls = [];
    failDeleteAtCall = 2;
    const delErr = await pruneTombstonedLooms(Date.parse('2026-03-01T00:00:00.000Z')).catch((err) => err);
    expect(delErr).toBeInstanceOf(Error);
    const [committedDelId, failedDelId] = deleteCalls;
    expect(getCommittedBatchIds(delErr)).toEqual([committedDelId]);
    expect(await fableLoomStore.readRaw(committedDelId)).toBeNull();
    expect(await fableLoomStore.readRaw(failedDelId)).not.toBeNull();
    expect(await getSyncBaseHash('fableLoom', committedDelId)).toBeNull();
    expect(await getSyncBaseHash('fableLoom', failedDelId)).toBe(failedDelId === 'loom-t1' ? 'hash-t1' : 'hash-t2');
  });

  it('storyboards: finalizes committed prefix base hash on partial write and evicts committed prefix hash on partial prune', async () => {
    const old1 = { id: 'sb-p1', name: 'Board 1', beats: [], updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    const old2 = { id: 'sb-p2', name: 'Board 2', beats: [], updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    await storyboardStore.writeRawMany([[old1.id, old1], [old2.id, old2]]);
    await setSyncBaseHash(STORYBOARD_KIND, old1.id, 'sb-old-1');
    await setSyncBaseHash(STORYBOARD_KIND, old2.id, 'sb-old-2');
    await flushBaseHashes();

    failSaveId = 'sb-p2';
    const err = await mergeStoryboardsFromSync([
      { ...old1, name: 'Board 1 v2', updatedAt: '2026-02-01T00:00:00.000Z' },
      { ...old2, name: 'Board 2 v2', updatedAt: '2026-02-01T00:00:00.000Z' },
    ]).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(getCommittedBatchIds(err)).toEqual(['sb-p1']);
    const saved1 = await storyboardStore.readRaw('sb-p1');
    expect(saved1.name).toBe('Board 1 v2');
    expect(await getSyncBaseHash(STORYBOARD_KIND, 'sb-p1')).toBe(contentHashForRecord(STORYBOARD_KIND, saved1));
    expect(await getSyncBaseHash(STORYBOARD_KIND, 'sb-p2')).toBe('sb-old-2');

    failSaveId = null;
    await storyboardStore.writeRawMany([
      ['sb-d1', { id: 'sb-d1', name: 'D1', beats: [], deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' }],
      ['sb-d2', { id: 'sb-d2', name: 'D2', beats: [], deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' }],
    ]);
    await setSyncBaseHash(STORYBOARD_KIND, 'sb-d1', 'sb-del-1');
    await setSyncBaseHash(STORYBOARD_KIND, 'sb-d2', 'sb-del-2');
    await flushBaseHashes();

    deleteCalls = [];
    failDeleteAtCall = 2;
    const delErr = await pruneTombstonedStoryboards(Date.parse('2026-03-01T00:00:00.000Z')).catch((e) => e);
    expect(delErr).toBeInstanceOf(Error);
    const [committedDelId, failedDelId] = deleteCalls;
    expect(getCommittedBatchIds(delErr)).toEqual([committedDelId]);
    expect(await getSyncBaseHash(STORYBOARD_KIND, committedDelId)).toBeNull();
    expect(await getSyncBaseHash(STORYBOARD_KIND, failedDelId)).toBe(failedDelId === 'sb-d1' ? 'sb-del-1' : 'sb-del-2');
  });

  it('pipeline series: finalizes committed prefix base hash, mutation epoch, and cascade delete effects on partial write; evicts committed prefix hash and counts pruned on partial prune', async () => {
    const s = seriesStore();
    const old1 = { id: 'ser-p1', name: 'Series 1', deleted: false, updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    const old2 = { id: 'ser-p2', name: 'Series 2', deleted: false, updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    await s.saveManyNow([[old1.id, old1], [old2.id, old2]]);
    await setSyncBaseHash('series', old1.id, 'ser-old-1');
    await setSyncBaseHash('series', old2.id, 'ser-old-2');
    await flushBaseHashes();

    const epochBefore = getPipelineMutationEpoch();
    failSaveId = 'ser-p2';
    const err = await mergeSeriesFromSync([
      { ...old1, deleted: true, deletedAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z' },
      { ...old2, deleted: true, deletedAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z' },
    ]).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(getCommittedBatchIds(err)).toEqual(['ser-p1']);
    expect(getPipelineMutationEpoch()).toBeGreaterThan(epochBefore);

    const saved1 = await s.loadOne('ser-p1');
    expect(saved1.deleted).toBe(true);
    expect(await getSyncBaseHash('series', 'ser-p1')).toBe(contentHashForRecord('series', saved1));
    expect(await getSyncBaseHash('series', 'ser-p2')).toBe('ser-old-2');
    expect(unlinkCollectionsForSeries).toHaveBeenCalledTimes(1);
    expect(unlinkCollectionsForSeries).toHaveBeenCalledWith('ser-p1');
    expect(emitRecordDeleted).toHaveBeenCalledTimes(1);
    expect(emitRecordDeleted).toHaveBeenCalledWith('series', 'ser-p1');

    // Partial file delete during pruneTombstonedSeries: catches chunk error, counts committed prefix, evicts only committed hash.
    failSaveId = null;
    await s.saveManyNow([
      ['ser-d1', { id: 'ser-d1', name: 'D1', deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' }],
      ['ser-d2', { id: 'ser-d2', name: 'D2', deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' }],
    ]);
    await setSyncBaseHash('series', 'ser-d1', 'ser-del-1');
    await setSyncBaseHash('series', 'ser-d2', 'ser-del-2');
    await flushBaseHashes();

    deleteCalls = [];
    failDeleteAtCall = 2;
    const pruneRes = await pruneTombstonedSeries(Date.parse('2026-03-01T00:00:00.000Z'));
    expect(pruneRes).toEqual({ pruned: 1 });
    const [committedDelId, failedDelId] = deleteCalls;
    expect(await s.loadOne(committedDelId)).toBeNull();
    expect(await s.loadOne(failedDelId)).not.toBeNull();
    expect(await getSyncBaseHash('series', committedDelId)).toBeNull();
    expect(await getSyncBaseHash('series', failedDelId)).toBe(failedDelId === 'ser-d1' ? 'ser-del-1' : 'ser-del-2');
  });

  it('creativeCommissions: finalizes committed prefix base hash, invalidation, and commission:changed events on partial write; evicts committed prefix hash on partial prune', async () => {
    const store = commissionStore();
    const c1 = { id: 'commission-p1', name: 'C1', briefUpdatedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', deleted: false };
    const c2 = { id: 'commission-p2', name: 'C2', briefUpdatedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', deleted: false };
    await store.writeRawMany([[c1.id, c1], [c2.id, c2]]);
    await setSyncBaseHash(CREATIVE_COMMISSION_KIND, c1.id, 'comm-old-1');
    await setSyncBaseHash(CREATIVE_COMMISSION_KIND, c2.id, 'comm-old-2');
    await flushBaseHashes();

    const events = [];
    const listener = (payload) => events.push(payload);
    commissionEvents.on('commission:changed', listener);
    try {
      failSaveId = 'commission-p2';
      const err = await mergeCommissionsFromSync([
        { ...c1, deleted: true, deletedAt: '2026-02-01T00:00:00.000Z', briefUpdatedAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z' },
        { ...c2, deleted: true, deletedAt: '2026-02-01T00:00:00.000Z', briefUpdatedAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z' },
      ]).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(getCommittedBatchIds(err)).toEqual(['commission-p1']);
    } finally {
      commissionEvents.off('commission:changed', listener);
    }

    const saved1 = await store.readRaw('commission-p1', { includeDeleted: true });
    expect(saved1.deleted).toBe(true);
    expect(await getSyncBaseHash(CREATIVE_COMMISSION_KIND, 'commission-p1')).toBe(contentHashForRecord(CREATIVE_COMMISSION_KIND, saved1));
    expect(await getSyncBaseHash(CREATIVE_COMMISSION_KIND, 'commission-p2')).toBe('comm-old-2');
    expect(emitRecordInvalidated).toHaveBeenCalledTimes(1);
    expect(emitRecordInvalidated).toHaveBeenCalledWith(CREATIVE_COMMISSION_KIND, 'commission-p1');
    expect(events).toEqual([
      { action: 'merge' },
      { id: 'commission-p1', action: 'delete' },
    ]);

    // Partial file delete during pruneTombstonedCommissions.
    failSaveId = null;
    await store.writeRawMany([
      ['commission-d1', { id: 'commission-d1', name: 'D1', deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', briefUpdatedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' }],
      ['commission-d2', { id: 'commission-d2', name: 'D2', deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', briefUpdatedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' }],
    ]);
    await setSyncBaseHash(CREATIVE_COMMISSION_KIND, 'commission-d1', 'comm-del-1');
    await setSyncBaseHash(CREATIVE_COMMISSION_KIND, 'commission-d2', 'comm-del-2');
    await flushBaseHashes();

    deleteCalls = [];
    failDeleteAtCall = 2;
    const delErr = await pruneTombstonedCommissions(Date.parse('2026-03-01T00:00:00.000Z')).catch((e) => e);
    expect(delErr).toBeInstanceOf(Error);
    const [committedDelId, failedDelId] = deleteCalls;
    expect(getCommittedBatchIds(delErr)).toEqual([committedDelId]);
    expect(await getSyncBaseHash(CREATIVE_COMMISSION_KIND, committedDelId)).toBeNull();
    expect(await getSyncBaseHash(CREATIVE_COMMISSION_KIND, failedDelId)).toBe(failedDelId === 'commission-d1' ? 'comm-del-1' : 'comm-del-2');
  });

  it('commissionFeedback: finalizes committed prefix base hash on partial merge, emits delete for committed prefix on partial pre-prune tombstone, and evicts committed prefix hash on partial prune', async () => {
    const fb1 = { id: 'cfeedback-p1', commissionId: 'commission-fb', rating: 'up', note: 'v1', at: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', deleted: false };
    const fb2 = { id: 'cfeedback-p2', commissionId: 'commission-fb', rating: 'up', note: 'v1', at: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', deleted: false };
    await mergeCommissionFeedbackFromSync([fb1, fb2]);
    await setSyncBaseHash(COMMISSION_FEEDBACK_KIND, fb1.id, 'fb-old-1');
    await setSyncBaseHash(COMMISSION_FEEDBACK_KIND, fb2.id, 'fb-old-2');
    await flushBaseHashes();

    failSaveId = 'cfeedback-p2';
    const mergeErr = await mergeCommissionFeedbackFromSync([
      { ...fb1, note: 'v2', updatedAt: '2026-02-01T00:00:00.000Z' },
      { ...fb2, note: 'v2', updatedAt: '2026-02-01T00:00:00.000Z' },
    ]).catch((e) => e);
    expect(mergeErr).toBeInstanceOf(Error);
    expect(getCommittedBatchIds(mergeErr)).toEqual(['cfeedback-p1']);
    expect(await getSyncBaseHash(COMMISSION_FEEDBACK_KIND, 'cfeedback-p1')).not.toBe('fb-old-1');
    expect(await getSyncBaseHash(COMMISSION_FEEDBACK_KIND, 'cfeedback-p2')).toBe('fb-old-2');

    // Partial tombstoneFeedbackForCommissions emits delete only for committed prefix and rethrows.
    failSaveId = null;
    saveCalls = [];
    failSaveAtCall = 2;
    emitRecordDeleted.mockClear();
    const tombErr = await tombstoneFeedbackForCommissions(['commission-fb']).catch((e) => e);
    failSaveAtCall = 0;
    expect(tombErr).toBeInstanceOf(Error);
    const [committedTombId] = saveCalls;
    expect(getCommittedBatchIds(tombErr)).toEqual([committedTombId]);
    expect(emitRecordDeleted).toHaveBeenCalledTimes(1);
    expect(emitRecordDeleted).toHaveBeenCalledWith(COMMISSION_FEEDBACK_KIND, committedTombId);

    // Partial pruneTombstonedCommissionFeedback evicts base hash only for committed deleted prefix.
    failSaveId = null;
    await mergeCommissionFeedbackFromSync([
      { ...fb1, id: 'cfeedback-d1', deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-02-02T00:00:00.000Z' },
      { ...fb2, id: 'cfeedback-d2', deleted: true, deletedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-02-02T00:00:00.000Z' },
    ]);
    await setSyncBaseHash(COMMISSION_FEEDBACK_KIND, 'cfeedback-d1', 'fb-del-1');
    await setSyncBaseHash(COMMISSION_FEEDBACK_KIND, 'cfeedback-d2', 'fb-del-2');
    await flushBaseHashes();

    deleteCalls = [];
    failDeleteAtCall = 2;
    const pruneErr = await pruneTombstonedCommissionFeedback(Date.parse('2026-03-01T00:00:00.000Z')).catch((e) => e);
    expect(pruneErr).toBeInstanceOf(Error);
    const [committedDelId, failedDelId] = deleteCalls;
    expect(getCommittedBatchIds(pruneErr)).toEqual([committedDelId]);
    expect(await getSyncBaseHash(COMMISSION_FEEDBACK_KIND, committedDelId)).toBeNull();
    expect(await getSyncBaseHash(COMMISSION_FEEDBACK_KIND, failedDelId)).toBe(failedDelId === 'cfeedback-d1' ? 'fb-del-1' : 'fb-del-2');
  });
});
