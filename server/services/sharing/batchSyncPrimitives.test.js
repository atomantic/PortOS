/**
 * Regression suite verifying O(1)-per-chunk SQL query counts and exact sync/GC
 * semantics across all five federated stores backed by jsonbLeafDb +
 * dualCollectionStore.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'batch-sync-primitives-test-'));

// In-memory PostgreSQL table simulator that parses and executes the exact SQL
// emitted by jsonbLeafDb, creativeCommissions/db.js, and feedbackDb.js while
// counting every SQL round-trip (including BEGIN/COMMIT when requested).
const tables = new Map();
const queryLog = [];
let injectFailOnTableWrite = null;
let onTableDeleteHook = null;

function getTable(name) {
  let tbl = tables.get(name);
  if (!tbl) {
    tbl = new Map();
    tables.set(name, tbl);
  }
  return tbl;
}

function execSql(sql, params = []) {
  const norm = sql.replace(/\s+/g, ' ').trim();
  queryLog.push({ sql: norm, params });

  // SELECT id, data FROM <table> WHERE id = ANY($1::text[])[ AND deleted = FALSE]
  let m = norm.match(/^SELECT id, data FROM ([a-z_]+) WHERE id = ANY\(\$1::text\[\]\)( AND deleted = FALSE)?$/);
  if (m) {
    const [, table, liveOnly] = m;
    const tbl = getTable(table);
    const ids = params[0] || [];
    const rows = [];
    for (const id of ids) {
      const row = tbl.get(id);
      if (!row) continue;
      if (liveOnly && row.deleted === true) continue;
      rows.push({ id: row.id, data: row.data });
    }
    return { rows };
  }

  // SELECT data FROM <table> WHERE id = $1[ AND deleted = FALSE]
  m = norm.match(/^SELECT data FROM ([a-z_]+) WHERE id = \$1( AND deleted = FALSE)?$/);
  if (m) {
    const [, table, liveOnly] = m;
    const row = getTable(table).get(params[0]);
    if (!row || (liveOnly && row.deleted === true)) return { rows: [] };
    return { rows: [{ data: row.data }] };
  }

  // SELECT id FROM <table> WHERE deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < $1
  m = norm.match(/^SELECT id FROM ([a-z_]+) WHERE deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < \$1$/);
  if (m) {
    const [, table] = m;
    const cutoff = Date.parse(params[0]);
    const rows = [];
    for (const row of getTable(table).values()) {
      if (row.deleted === true && row.deleted_at && Date.parse(row.deleted_at) < cutoff) {
        rows.push({ id: row.id });
      }
    }
    return { rows };
  }

  // SELECT id FROM creative_commissions WHERE id = ANY($1::text[]) AND deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < $2
  m = norm.match(/^SELECT id FROM ([a-z_]+) WHERE id = ANY\(\$1::text\[\]\) AND deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < \$2$/);
  if (m) {
    const [, table] = m;
    const tbl = getTable(table);
    const cutoff = Date.parse(params[1]);
    const rows = [];
    for (const id of params[0] || []) {
      const row = tbl.get(id);
      if (row?.deleted === true && row.deleted_at && Date.parse(row.deleted_at) < cutoff) {
        rows.push({ id: row.id });
      }
    }
    return { rows };
  }

  // SELECT data FROM commission_feedback WHERE commission_id = ANY($1::text[]) AND deleted = FALSE ...
  m = norm.match(/^SELECT data FROM commission_feedback WHERE commission_id = ANY\(\$1::text\[\]\) AND deleted = FALSE/);
  if (m) {
    const want = new Set(params[0] || []);
    const rows = [];
    for (const row of getTable('commission_feedback').values()) {
      if (row.deleted !== true && want.has(row.commission_id)) rows.push({ data: row.data });
    }
    return { rows };
  }

  // INSERT INTO <table> (<cols>) VALUES ... ON CONFLICT (id) DO UPDATE SET ...
  m = norm.match(/^INSERT INTO ([a-z_]+) \(([^)]+)\) VALUES .+ ON CONFLICT \(id\) DO UPDATE SET /);
  if (m) {
    const [, table, colList] = m;
    if (injectFailOnTableWrite === table) {
      throw new Error(`simulated write failure on ${table}`);
    }
    const cols = colList.split(',').map((c) => c.trim());
    const colCount = cols.length;
    const tbl = getTable(table);
    for (let i = 0; i < params.length; i += colCount) {
      const row = {};
      for (let c = 0; c < colCount; c += 1) {
        const col = cols[c];
        const val = params[i + c];
        row[col] = col === 'data' && typeof val === 'string' ? JSON.parse(val) : val;
      }
      tbl.set(row.id, row);
    }
    return { rows: [] };
  }

  // DELETE FROM <table> WHERE id = ANY($1::text[])
  m = norm.match(/^DELETE FROM ([a-z_]+) WHERE id = ANY\(\$1::text\[\]\)$/);
  if (m) {
    const [, table] = m;
    const tbl = getTable(table);
    const ids = params[0] || [];
    for (const id of ids) tbl.delete(id);
    if (onTableDeleteHook) onTableDeleteHook(table, ids);
    return { rows: [] };
  }

  // DELETE FROM <table> WHERE id = $1
  m = norm.match(/^DELETE FROM ([a-z_]+) WHERE id = \$1$/);
  if (m) {
    const [, table] = m;
    getTable(table).delete(params[0]);
    return { rows: [] };
  }

  throw new Error(`Unexpected SQL in mock PG: ${norm}`);
}

const mockQuery = vi.fn(async (sql, params) => execSql(sql, params));
const mockWithTransaction = vi.fn(async (fn) => {
  const snapshot = new Map(
    [...tables.entries()].map(([name, tbl]) => [name, new Map(tbl)]),
  );
  const txClient = { query: vi.fn(async (sql, params) => execSql(sql, params)) };
  try {
    return await fn(txClient);
  } catch (err) {
    tables.clear();
    for (const [name, tbl] of snapshot) tables.set(name, tbl);
    throw err;
  }
});

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, data: TEST_DATA_ROOT } };
});

vi.mock('../../lib/db.js', () => ({
  checkHealth: vi.fn(async () => ({ connected: true })),
  ensureSchema: vi.fn(async () => {}),
  query: (...args) => mockQuery(...args),
  withTransaction: (...args) => mockWithTransaction(...args),
}));

vi.mock('./recordEvents.js', () => ({
  emitRecordUpdated: vi.fn(),
  emitRecordDeleted: vi.fn(),
  emitRecordInvalidated: vi.fn(),
  autoSubscribeRecordToAllPeers: vi.fn(async () => {}),
}));

vi.mock('../mediaCollections.js', () => ({
  unlinkCollectionsForSeries: vi.fn(async () => {}),
}));

// Force PostgreSQL backend selection before importing the stores.
const envOrig = {
  NODE_ENV: process.env.NODE_ENV,
  MEMORY_BACKEND: process.env.MEMORY_BACKEND,
  VITEST: process.env.VITEST,
};
process.env.NODE_ENV = 'production';
delete process.env.MEMORY_BACKEND;
delete process.env.VITEST;

const { mergeCommissionsFromSync, pruneTombstonedCommissions, commissionEvents } = await import('../creativeCommissions/store.js');
const { mergeCommissionFeedbackFromSync } = await import('../creativeCommissions/feedbackStore.js');
const { mergeStoryboardsFromSync, pruneTombstonedStoryboards } = await import('../storyboards/sync.js');
const { mergeLoomsFromSync, pruneTombstonedLooms } = await import('../fableLoom/sync.js');
const { mergeSeriesFromSync, pruneTombstonedSeries } = await import('../pipeline/seriesSync.js');
const {
  __resetBaseHashCacheForTests,
  contentHashForRecord,
  getSyncBaseHash,
  setSyncBaseHash,
} = await import('../../lib/conflictJournal.js');

afterAll(() => {
  if (envOrig.NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = envOrig.NODE_ENV;
  if (envOrig.MEMORY_BACKEND === undefined) delete process.env.MEMORY_BACKEND;
  else process.env.MEMORY_BACKEND = envOrig.MEMORY_BACKEND;
  if (envOrig.VITEST === undefined) delete process.env.VITEST;
  else process.env.VITEST = envOrig.VITEST;
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  tables.clear();
  queryLog.length = 0;
  injectFailOnTableWrite = null;
  onTableDeleteHook = null;
  __resetBaseHashCacheForTests();
  mockQuery.mockClear();
  mockWithTransaction.mockClear();
});

const pad = (n) => String(n).padStart(4, '0');

describe('batch sync & tombstone GC SQL query-count regressions (N=100)', () => {
  it('mergeCommissionsFromSync ingests 100 commissions in <= 4 SQL queries and preserves sequential duplicate fold', async () => {
    const events = [];
    const listener = (evt) => events.push(evt);
    commissionEvents.on('commission:changed', listener);
    try {
      const batch = Array.from({ length: 100 }, (_, i) => ({
        id: `commission-00000000-0000-4000-8000-00000000${pad(i)}`,
        name: `Commission ${i}`,
        targetAbility: 'music',
        brief: { intent: `Intent ${i}` },
        briefUpdatedAt: '2026-04-01T00:00:00.000Z',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
      }));
      const res = await mergeCommissionsFromSync(batch);
      expect(res).toEqual({ applied: true, count: 100 });
      expect(getTable('creative_commissions').size).toBe(100);
      expect(queryLog.length).toBeLessThanOrEqual(4);
      expect(events).toContainEqual({ action: 'merge' });

      // Duplicate ID in same batch follows sequential fold (later newer wins).
      queryLog.length = 0;
      const dupId = batch[0].id;
      await mergeCommissionsFromSync([
        { ...batch[0], name: 'Mid', briefUpdatedAt: '2026-04-02T00:00:00.000Z', updatedAt: '2026-04-02T00:00:00.000Z' },
        { ...batch[0], name: 'Final', briefUpdatedAt: '2026-04-03T00:00:00.000Z', updatedAt: '2026-04-03T00:00:00.000Z' },
      ]);
      expect(getTable('creative_commissions').get(dupId).data.name).toBe('Final');
    } finally {
      commissionEvents.off('commission:changed', listener);
    }
  });

  it('mergeCommissionFeedbackFromSync ingests 100 reactions across 25 commissions in <= 5 SQL queries', async () => {
    const batch = Array.from({ length: 100 }, (_, i) => ({
      id: `cfeedback-run-${pad(i)}`,
      commissionId: `comm-00000000-0000-4000-8000-00000000${pad(i % 25)}`,
      runId: `run-${pad(i)}`,
      rating: 'up',
      note: `note ${i}`,
      at: '2026-04-01T00:00:00.000Z',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    }));
    const res = await mergeCommissionFeedbackFromSync(batch);
    expect(res).toEqual({ applied: true, count: 100 });
    expect(getTable('commission_feedback').size).toBe(100);
    expect(queryLog.length).toBeLessThanOrEqual(5);
  });

  it('mergeStoryboardsFromSync ingests 100 boards in <= 4 SQL queries and preserves byId first-seen deduplication', async () => {
    const batch = Array.from({ length: 100 }, (_, i) => ({
      id: `sb-00000000-0000-4000-8000-00000000${pad(i)}`,
      name: `Board ${i}`,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      beats: [],
    }));
    // Append a duplicate of batch[0] with a different name — first-seen must win.
    batch.push({ ...batch[0], name: 'Duplicate-Should-Lose', updatedAt: '2026-05-01T00:00:00.000Z' });
    const res = await mergeStoryboardsFromSync(batch);
    expect(res).toEqual({ applied: true, count: 100 });
    expect(getTable('storyboards').size).toBe(100);
    expect(getTable('storyboards').get(batch[0].id).data.name).toBe('Board 0');
    expect(queryLog.length).toBeLessThanOrEqual(4);
  });

  it('mergeLoomsFromSync ingests 100 looms in <= 4 SQL queries and preserves byId first-seen deduplication', async () => {
    const batch = Array.from({ length: 100 }, (_, i) => ({
      id: `loom-test-${pad(i)}`,
      name: `Loom ${i}`,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      episodes: [],
    }));
    batch.push({ ...batch[0], name: 'Duplicate-Should-Lose', updatedAt: '2026-05-01T00:00:00.000Z' });
    const res = await mergeLoomsFromSync(batch);
    expect(res).toEqual({ applied: true, count: 100 });
    expect(getTable('fableloom_stories').size).toBe(100);
    expect(getTable('fableloom_stories').get(batch[0].id).data.name).toBe('Loom 0');
    expect(queryLog.length).toBeLessThanOrEqual(4);
  });

  it('mergeSeriesFromSync ingests 100 series in <= 4 SQL queries and preserves sequential duplicate fold', async () => {
    const batch = Array.from({ length: 100 }, (_, i) => ({
      id: `ser-00000000-0000-4000-8000-00000000${pad(i)}`,
      name: `Series ${i}`,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    }));
    const res = await mergeSeriesFromSync(batch);
    expect(res).toEqual({ applied: true, count: 100 });
    expect(getTable('pipeline_series').size).toBe(100);
    expect(queryLog.length).toBeLessThanOrEqual(4);

    queryLog.length = 0;
    const dupId = batch[0].id;
    await mergeSeriesFromSync([
      { ...batch[0], name: 'Mid', updatedAt: '2026-04-02T00:00:00.000Z' },
      { ...batch[0], name: 'Final', updatedAt: '2026-04-03T00:00:00.000Z' },
    ]);
    expect(getTable('pipeline_series').get(dupId).data.name).toBe('Final');
  });

  it('pruneTombstonedStoryboards, pruneTombstonedLooms, and pruneTombstonedSeries each prune 100 tombstones in <= 5 SQL queries', async () => {
    const cutoff = Date.parse('2026-03-01T00:00:00.000Z');
    const oldTs = '2026-01-01T00:00:00.000Z';

    for (let i = 0; i < 100; i += 1) {
      const sbId = `sb-00000000-0000-4000-8000-00000000${pad(i)}`;
      getTable('storyboards').set(sbId, {
        id: sbId, deleted: true, deleted_at: oldTs,
        data: { id: sbId, name: `SB ${i}`, deleted: true, deletedAt: oldTs, updatedAt: oldTs, createdAt: oldTs, beats: [] },
      });
      const loomId = `loom-dead-${pad(i)}`;
      getTable('fableloom_stories').set(loomId, {
        id: loomId, deleted: true, deleted_at: oldTs,
        data: { id: loomId, name: `Loom ${i}`, deleted: true, deletedAt: oldTs, updatedAt: oldTs, createdAt: oldTs, episodes: [] },
      });
      const serId = `ser-00000000-0000-4000-8000-00000000${pad(i)}`;
      getTable('pipeline_series').set(serId, {
        id: serId, deleted: true, deleted_at: oldTs,
        data: { id: serId, name: `Series ${i}`, deleted: true, deletedAt: oldTs, updatedAt: oldTs, createdAt: oldTs },
      });
    }

    queryLog.length = 0;
    expect(await pruneTombstonedStoryboards(cutoff)).toEqual({ pruned: 100 });
    expect(getTable('storyboards').size).toBe(0);
    expect(queryLog.length).toBeLessThanOrEqual(5);

    queryLog.length = 0;
    expect(await pruneTombstonedLooms(cutoff)).toEqual({ pruned: 100 });
    expect(getTable('fableloom_stories').size).toBe(0);
    expect(queryLog.length).toBeLessThanOrEqual(5);

    queryLog.length = 0;
    expect(await pruneTombstonedSeries(cutoff)).toEqual({ pruned: 100 });
    expect(getTable('pipeline_series').size).toBe(0);
    expect(queryLog.length).toBeLessThanOrEqual(5);
  });

  it('pruneTombstonedCommissions prunes 100 commissions with 3 live feedback rows each in <= 6 SQL queries and aborts delete if feedback tombstoning fails', async () => {
    const cutoff = Date.parse('2026-03-01T00:00:00.000Z');
    const oldTs = '2026-01-01T00:00:00.000Z';

    for (let i = 0; i < 100; i += 1) {
      const cid = `comm-00000000-0000-4000-8000-00000000${pad(i)}`;
      getTable('creative_commissions').set(cid, {
        id: cid, deleted: true, deleted_at: oldTs,
        data: { id: cid, name: `C ${i}`, deleted: true, deletedAt: oldTs, updatedAt: oldTs, createdAt: oldTs },
      });
      for (let f = 0; f < 3; f += 1) {
        const fid = `cfeedback-run-${pad(i)}-${f}`;
        getTable('commission_feedback').set(fid, {
          id: fid, commission_id: cid, deleted: false, deleted_at: null,
          data: { id: fid, commissionId: cid, runId: `run-${pad(i)}-${f}`, rating: 'up', at: oldTs, createdAt: oldTs, updatedAt: oldTs, deleted: false, deletedAt: null },
        });
      }
    }

    // Failure in feedback tombstoning must abort before commission deleteRawMany.
    injectFailOnTableWrite = 'commission_feedback';
    await expect(pruneTombstonedCommissions(cutoff)).rejects.toThrow('simulated write failure on commission_feedback');
    expect(getTable('creative_commissions').size).toBe(100);

    // Retry succeeds cleanly in <= 6 SQL queries, tombstoning all 300 feedback rows and deleting all 100 commissions.
    injectFailOnTableWrite = null;
    queryLog.length = 0;
    const res = await pruneTombstonedCommissions(cutoff);
    expect(res.pruned).toBe(100);
    expect(getTable('creative_commissions').size).toBe(0);
    const liveFeedback = [...getTable('commission_feedback').values()].filter((r) => r.deleted !== true);
    expect(liveFeedback).toHaveLength(0);
    expect(queryLog.length).toBeLessThanOrEqual(6);
  });

  it('pruneTombstonedCommissions fails closed on malformed live feedback rows (invalid payload or null JSONB) and leaves commissions unpruned', async () => {
    const cutoff = Date.parse('2026-03-01T00:00:00.000Z');
    const oldTs = '2026-01-01T00:00:00.000Z';
    const cid = 'comm-00000000-0000-4000-8000-000000009999';
    getTable('creative_commissions').set(cid, {
      id: cid, deleted: true, deleted_at: oldTs,
      data: { id: cid, name: 'C-malformed', deleted: true, deletedAt: oldTs, updatedAt: oldTs, createdAt: oldTs },
    });
    // Live feedback row with valid id + commission_id but unusable rating (sanitizer returns null).
    getTable('commission_feedback').set('cfeedback-malformed-1', {
      id: 'cfeedback-malformed-1', commission_id: cid, deleted: false, deleted_at: null,
      data: { id: 'cfeedback-malformed-1', commissionId: cid, rating: 0, deleted: false },
    });

    await expect(pruneTombstonedCommissions(cutoff)).rejects.toThrow(
      'Malformed live feedback record cannot be tombstoned before commission prune: cfeedback-malformed-1',
    );
    expect(getTable('creative_commissions').has(cid)).toBe(true);
    expect(getTable('commission_feedback').get('cfeedback-malformed-1')).toMatchObject({
      commission_id: cid,
      deleted: false,
    });

    // Live feedback row with JSON null payload (no id) also fails closed without deleting the commission.
    getTable('commission_feedback').set('cfeedback-malformed-1', {
      id: 'cfeedback-malformed-1', commission_id: cid, deleted: false, deleted_at: null,
      data: null,
    });
    await expect(pruneTombstonedCommissions(cutoff)).rejects.toThrow(
      'Malformed live feedback record without a valid id cannot be tombstoned before commission prune',
    );
    expect(getTable('creative_commissions').has(cid)).toBe(true);
  });

  it('prune-vs-resurrection interleaving preserves the resurrected record base hash inside the record lock across fableLoom, storyboards, series, and commissions', async () => {
    const cutoff = Date.parse('2026-03-01T00:00:00.000Z');
    const oldTs = '2026-01-01T00:00:00.000Z';
    const freshTs = '2026-04-10T00:00:00.000Z';

    // 1. FableLoom
    const loomId = 'loom-interleave-0001';
    const deadLoom = { id: loomId, name: 'Dead Loom', deleted: true, deletedAt: oldTs, updatedAt: oldTs, createdAt: oldTs, episodes: [] };
    const liveLoom = { id: loomId, name: 'Resurrected Loom', deleted: false, deletedAt: null, updatedAt: freshTs, createdAt: oldTs, episodes: [] };
    getTable('fableloom_stories').set(loomId, { id: loomId, deleted: true, deleted_at: oldTs, data: deadLoom });
    await setSyncBaseHash('fableLoom', loomId, 'old-loom-base');
    let loomResurrectPromise = null;
    onTableDeleteHook = (table) => {
      if (table === 'fableloom_stories' && !loomResurrectPromise) {
        loomResurrectPromise = mergeLoomsFromSync([liveLoom]);
      }
    };
    await pruneTombstonedLooms(cutoff);
    await loomResurrectPromise;
    expect(getTable('fableloom_stories').get(loomId)?.data?.name).toBe('Resurrected Loom');
    expect(await getSyncBaseHash('fableLoom', loomId)).toBe(
      contentHashForRecord('fableLoom', getTable('fableloom_stories').get(loomId).data),
    );

    // 2. Storyboards
    const sbId = 'sb-00000000-0000-4000-8000-000000001111';
    const deadSb = { id: sbId, name: 'Dead Board', deleted: true, deletedAt: oldTs, updatedAt: oldTs, createdAt: oldTs, beats: [] };
    const liveSb = { id: sbId, name: 'Resurrected Board', deleted: false, deletedAt: null, updatedAt: freshTs, createdAt: oldTs, beats: [] };
    getTable('storyboards').set(sbId, { id: sbId, deleted: true, deleted_at: oldTs, data: deadSb });
    await setSyncBaseHash('storyboard', sbId, 'old-sb-base');
    let sbResurrectPromise = null;
    onTableDeleteHook = (table) => {
      if (table === 'storyboards' && !sbResurrectPromise) {
        sbResurrectPromise = mergeStoryboardsFromSync([liveSb]);
      }
    };
    await pruneTombstonedStoryboards(cutoff);
    await sbResurrectPromise;
    expect(getTable('storyboards').get(sbId)?.data?.name).toBe('Resurrected Board');
    expect(await getSyncBaseHash('storyboard', sbId)).toBe(
      contentHashForRecord('storyboard', getTable('storyboards').get(sbId).data),
    );

    // 3. Pipeline Series
    const serId = 'ser-00000000-0000-4000-8000-000000001111';
    const deadSer = { id: serId, name: 'Dead Series', deleted: true, deletedAt: oldTs, updatedAt: oldTs, createdAt: oldTs };
    const liveSer = { id: serId, name: 'Resurrected Series', deleted: false, deletedAt: null, updatedAt: freshTs, createdAt: oldTs };
    getTable('pipeline_series').set(serId, { id: serId, deleted: true, deleted_at: oldTs, data: deadSer });
    await setSyncBaseHash('series', serId, 'old-ser-base');
    let serResurrectPromise = null;
    onTableDeleteHook = (table) => {
      if (table === 'pipeline_series' && !serResurrectPromise) {
        serResurrectPromise = mergeSeriesFromSync([liveSer]);
      }
    };
    await pruneTombstonedSeries(cutoff);
    await serResurrectPromise;
    expect(getTable('pipeline_series').get(serId)?.data?.name).toBe('Resurrected Series');
    expect(await getSyncBaseHash('series', serId)).toBe(
      contentHashForRecord('series', getTable('pipeline_series').get(serId).data),
    );

    // 4. Creative Commissions
    const cid = 'commission-00000000-0000-4000-8000-000000001111';
    const deadComm = { id: cid, name: 'Dead Comm', deleted: true, deletedAt: oldTs, briefUpdatedAt: oldTs, updatedAt: oldTs, createdAt: oldTs };
    const liveComm = { id: cid, name: 'Resurrected Comm', targetAbility: 'music', brief: { intent: 'Live' }, deleted: false, deletedAt: null, briefUpdatedAt: freshTs, updatedAt: freshTs, createdAt: oldTs };
    getTable('creative_commissions').set(cid, { id: cid, deleted: true, deleted_at: oldTs, data: deadComm });
    await setSyncBaseHash('creativeCommission', cid, 'old-comm-base');
    let commResurrectPromise = null;
    onTableDeleteHook = (table) => {
      if (table === 'creative_commissions' && !commResurrectPromise) {
        commResurrectPromise = mergeCommissionsFromSync([liveComm]);
      }
    };
    await pruneTombstonedCommissions(cutoff);
    await commResurrectPromise;
    expect(getTable('creative_commissions').get(cid)?.data?.name).toBe('Resurrected Comm');
    expect(await getSyncBaseHash('creativeCommission', cid)).toBe(
      contentHashForRecord('creativeCommission', getTable('creative_commissions').get(cid).data),
    );
  });

  it('existing-record write failure leaves sync base hashes untouched until durable persistence succeeds across all five domains', async () => {
    const t1 = '2026-04-01T00:00:00.000Z';
    const t2 = '2026-04-02T00:00:00.000Z';

    // 1. FableLoom
    const loomId = 'loom-fail-0001';
    await mergeLoomsFromSync([{ id: loomId, name: 'Loom v1', createdAt: t1, updatedAt: t1, episodes: [] }]);
    const loomBase1 = await getSyncBaseHash('fableLoom', loomId);
    injectFailOnTableWrite = 'fableloom_stories';
    await expect(mergeLoomsFromSync([{ id: loomId, name: 'Loom v2', createdAt: t1, updatedAt: t2, episodes: [] }]))
      .rejects.toThrow('simulated write failure on fableloom_stories');
    expect(await getSyncBaseHash('fableLoom', loomId)).toBe(loomBase1);
    injectFailOnTableWrite = null;
    await mergeLoomsFromSync([{ id: loomId, name: 'Loom v2', createdAt: t1, updatedAt: t2, episodes: [] }]);
    expect(await getSyncBaseHash('fableLoom', loomId)).not.toBe(loomBase1);

    // 2. Storyboards
    const sbId = 'sb-00000000-0000-4000-8000-000000002222';
    await mergeStoryboardsFromSync([{ id: sbId, name: 'Board v1', createdAt: t1, updatedAt: t1, beats: [] }]);
    const sbBase1 = await getSyncBaseHash('storyboard', sbId);
    injectFailOnTableWrite = 'storyboards';
    await expect(mergeStoryboardsFromSync([{ id: sbId, name: 'Board v2', createdAt: t1, updatedAt: t2, beats: [] }]))
      .rejects.toThrow('simulated write failure on storyboards');
    expect(await getSyncBaseHash('storyboard', sbId)).toBe(sbBase1);
    injectFailOnTableWrite = null;
    await mergeStoryboardsFromSync([{ id: sbId, name: 'Board v2', createdAt: t1, updatedAt: t2, beats: [] }]);
    expect(await getSyncBaseHash('storyboard', sbId)).not.toBe(sbBase1);

    // 3. Pipeline Series
    const serId = 'ser-00000000-0000-4000-8000-000000002222';
    await mergeSeriesFromSync([{ id: serId, name: 'Series v1', createdAt: t1, updatedAt: t1 }]);
    const serBase1 = await getSyncBaseHash('series', serId);
    injectFailOnTableWrite = 'pipeline_series';
    await expect(mergeSeriesFromSync([{ id: serId, name: 'Series v2', createdAt: t1, updatedAt: t2 }]))
      .rejects.toThrow('simulated write failure on pipeline_series');
    expect(await getSyncBaseHash('series', serId)).toBe(serBase1);
    injectFailOnTableWrite = null;
    await mergeSeriesFromSync([{ id: serId, name: 'Series v2', createdAt: t1, updatedAt: t2 }]);
    expect(await getSyncBaseHash('series', serId)).not.toBe(serBase1);

    // 4. Commission Feedback
    const fbId = 'cfeedback-fail-0001';
    const fbCid = 'commission-00000000-0000-4000-8000-000000002222';
    await mergeCommissionFeedbackFromSync([{
      id: fbId, commissionId: fbCid, runId: 'run-fail-1', rating: 'up', note: 'v1', at: t1, createdAt: t1, updatedAt: t1,
    }]);
    const fbBase1 = await getSyncBaseHash('commissionFeedback', fbId);
    injectFailOnTableWrite = 'commission_feedback';
    await expect(mergeCommissionFeedbackFromSync([{
      id: fbId, commissionId: fbCid, runId: 'run-fail-1', rating: 'down', note: 'v2', at: t2, createdAt: t1, updatedAt: t2,
    }])).rejects.toThrow('simulated write failure on commission_feedback');
    expect(await getSyncBaseHash('commissionFeedback', fbId)).toBe(fbBase1);
    injectFailOnTableWrite = null;
    await mergeCommissionFeedbackFromSync([{
      id: fbId, commissionId: fbCid, runId: 'run-fail-1', rating: 'down', note: 'v2', at: t2, createdAt: t1, updatedAt: t2,
    }]);
    expect(await getSyncBaseHash('commissionFeedback', fbId)).not.toBe(fbBase1);

    // 5. Creative Commissions
    const cid = 'commission-00000000-0000-4000-8000-000000003333';
    await mergeCommissionsFromSync([{
      id: cid, name: 'Comm v1', targetAbility: 'music', brief: { intent: 'v1' }, briefUpdatedAt: t1, createdAt: t1, updatedAt: t1,
    }]);
    const commBase1 = await getSyncBaseHash('creativeCommission', cid);
    injectFailOnTableWrite = 'creative_commissions';
    await expect(mergeCommissionsFromSync([{
      id: cid, name: 'Comm v2', targetAbility: 'music', brief: { intent: 'v2' }, briefUpdatedAt: t2, createdAt: t1, updatedAt: t2,
    }])).rejects.toThrow('simulated write failure on creative_commissions');
    expect(await getSyncBaseHash('creativeCommission', cid)).toBe(commBase1);
    injectFailOnTableWrite = null;
    await mergeCommissionsFromSync([{
      id: cid, name: 'Comm v2', targetAbility: 'music', brief: { intent: 'v2' }, briefUpdatedAt: t2, createdAt: t1, updatedAt: t2,
    }]);
    expect(await getSyncBaseHash('creativeCommission', cid)).not.toBe(commBase1);
  });
});
