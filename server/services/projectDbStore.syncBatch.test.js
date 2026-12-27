/**
 * Unit/integration tests for chunked bulk-locking and UNNEST upserts in
 * `projectDbStore.mergeProjectsFromSync`.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getSyncBaseHash,
  setSyncBaseHash,
  contentHashForRecord,
  flushBaseHashes,
  conflictJournalStore,
  __resetBaseHashCacheForTests,
} from '../lib/conflictJournal.js';

const testState = vi.hoisted(() => ({
  dataRoot: null,
  baseHashWrites: 0,
  txCount: 0,
  queries: [],
  rows: new Map(),
}));

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  testState.dataRoot ??= mkdtempSync(join(tmpdir(), 'project-db-sync-batch-'));
  return {
    ...actual,
    PATHS: { ...actual.PATHS, data: testState.dataRoot },
    atomicWrite: async (path, data) => {
      if (typeof path === 'string' && path.endsWith('sync_base_hashes.json')) {
        testState.baseHashWrites += 1;
      }
      return actual.atomicWrite(path, data);
    },
  };
});

vi.mock('../lib/db.js', () => {
  async function exec(sql, params = []) {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    testState.queries.push({ sql: normalized, params });

    if (normalized.startsWith('SELECT 1 FROM ')) {
      const id = params[0];
      const includeDeleted = !normalized.includes('AND deleted = FALSE');
      const row = testState.rows.get(id);
      const rows = row && (includeDeleted || !row.deleted) ? [{ '?column?': 1 }] : [];
      return { rows, rowCount: rows.length };
    }

    if (normalized.startsWith('SELECT id, status, data->>\'failureReason\'')) {
      const ids = Array.isArray(params[0]) ? params[0] : [];
      const includeDeleted = !normalized.includes('AND deleted = FALSE');
      const rows = ids
        .map((id) => testState.rows.get(id))
        .filter((row) => row && (includeDeleted || !row.deleted))
        .map((row) => ({
          id: row.id,
          status: row.status ?? null,
          failureReason: row.failureReason ?? null,
        }));
      return { rows, rowCount: rows.length };
    }

    if (normalized.startsWith('SELECT') && normalized.includes('FOR UPDATE')) {
      const ids = Array.isArray(params[0]) ? params[0] : [params[0]];
      const rows = ids
        .filter((id) => testState.rows.has(id))
        .sort()
        .map((id) => ({ id, data: structuredClone(testState.rows.get(id)) }));
      return { rows, rowCount: rows.length };
    }

    if (normalized.startsWith('INSERT INTO') && /UNNEST\(/i.test(normalized)) {
      const [ids, , datas] = params;
      // Guard: PostgreSQL rejects duplicate primary keys inside a single UNNEST ON CONFLICT DO UPDATE.
      if (new Set(ids).size !== ids.length) {
        throw new Error('ON CONFLICT DO UPDATE command cannot affect row a second time');
      }
      for (let i = 0; i < ids.length; i += 1) {
        testState.rows.set(ids[i], JSON.parse(datas[i]));
      }
      return { rows: [], rowCount: ids.length };
    }

    return { rows: [], rowCount: 0 };
  }

  return {
    query: exec,
    withTransaction: async (fn) => {
      testState.txCount += 1;
      return fn({ query: exec });
    },
  };
});

const { createProjectDbStore } = await import('./projectDbStore.js');
const logic = await import('./creativeDirector/projectsLogic.js');

const store = createProjectDbStore({
  table: 'creative_director_projects',
  kind: 'creativeDirectorProject',
  idPrefix: 'cd',
  logEmoji: '🎬',
  logLabel: 'Creative Director',
  logic,
});

const makeProject = (id, overrides = {}) => ({
  id,
  name: `Project ${id}`,
  status: 'draft',
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  deleted: false,
  deletedAt: null,
  ...overrides,
});

describe('projectDbStore.mergeProjectsFromSync batching', () => {
  beforeEach(() => {
    testState.rows.clear();
    testState.queries.length = 0;
    testState.txCount = 0;
    testState.baseHashWrites = 0;
    rmSync(join(testState.dataRoot, 'sharing'), { recursive: true, force: true });
    rmSync(join(testState.dataRoot, 'conflict-journal'), { recursive: true, force: true });
    __resetBaseHashCacheForTests();
  });

  afterAll(() => {
    if (testState.dataRoot) rmSync(testState.dataRoot, { recursive: true, force: true });
  });

  it('merges a batch in bounded chunks with one FOR UPDATE and one UNNEST upsert per chunk', async () => {
    const incoming = Array.from({ length: 125 }, (_, i) =>
      makeProject(`cd-${String(124 - i).padStart(3, '0')}`),
    );
    const res = await store.mergeProjectsFromSync(incoming);

    expect(res).toEqual({ applied: true, count: 125 });
    expect(testState.rows.size).toBe(125);
    expect(testState.txCount).toBe(2); // chunks of 100 + 25
    expect(testState.queries).toHaveLength(4); // 2 SELECT FOR UPDATE + 2 UNNEST upserts
    expect(testState.queries[0].sql).toContain('WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE');
    expect(testState.queries[0].params[0]).toEqual([...testState.queries[0].params[0]].sort());
    expect(testState.queries[1].sql).toContain('SELECT * FROM UNNEST(');
    expect(testState.baseHashWrites).toBe(1);
  });

  it('enforces LWW tie-breaking and tombstone retention across a mixed chunk', async () => {
    testState.rows.set('cd-live', makeProject('cd-live', { name: 'Local', updatedAt: '2026-06-02T00:00:00.000Z' }));
    testState.rows.set('cd-tie', makeProject('cd-tie', { name: 'LocalTie', updatedAt: '2026-06-02T00:00:00.000Z' }));
    testState.rows.set('cd-tomb', makeProject('cd-tomb', {
      name: 'Deleted',
      updatedAt: '2026-06-03T00:00:00.000Z',
      deleted: true,
      deletedAt: '2026-06-03T00:00:00.000Z',
    }));

    const res = await store.mergeProjectsFromSync([
      makeProject('cd-live', { name: 'RemoteNewer', updatedAt: '2026-06-04T00:00:00.000Z' }),
      makeProject('cd-tie', { name: 'RemoteTie', updatedAt: '2026-06-02T00:00:00.000Z' }), // tie -> local wins
      makeProject('cd-tomb', { name: 'Zombie', updatedAt: '2026-06-01T00:00:00.000Z', deleted: false, deletedAt: null }), // older -> tombstone stays
      makeProject('cd-new-tomb', { updatedAt: '2026-06-05T00:00:00.000Z', deleted: true, deletedAt: '2026-06-05T00:00:00.000Z' }),
    ]);

    expect(res).toEqual({ applied: true, count: 2 });
    expect(testState.rows.get('cd-live').name).toBe('RemoteNewer');
    expect(testState.rows.get('cd-tie').name).toBe('LocalTie');
    expect(testState.rows.get('cd-tomb').deleted).toBe(true);
    expect(testState.rows.get('cd-new-tomb').deleted).toBe(true);
    expect(testState.txCount).toBe(1);
    expect(testState.queries).toHaveLength(2);
  });

  it('folds duplicate IDs sequentially in arrival order and drops malformed records', async () => {
    testState.rows.set('cd-dup', makeProject('cd-dup', { name: 'Base', updatedAt: '2026-06-01T00:00:00.000Z' }));

    const res = await store.mergeProjectsFromSync([
      null,
      { name: 'Missing id' },
      makeProject('cd-dup', { name: 'V2', updatedAt: '2026-06-02T00:00:00.000Z' }),
      makeProject('cd-dup', { name: 'StaleV1', updatedAt: '2026-06-01T12:00:00.000Z' }),
      makeProject('cd-dup', { name: 'V3', updatedAt: '2026-06-03T00:00:00.000Z' }),
      makeProject('cd-valid', { name: 'Valid' }),
    ]);

    expect(res).toEqual({ applied: true, count: 3 });
    expect(testState.rows.get('cd-dup').name).toBe('V3');
    expect(testState.rows.get('cd-valid').name).toBe('Valid');
    expect(testState.txCount).toBe(1);
    expect(testState.queries).toHaveLength(2);
    // UNNEST receives deduplicated IDs only.
    expect(testState.queries[1].params[0]).toEqual(['cd-dup', 'cd-valid']);
  });

  it('journals diverged local overwrites once and updates base hash without spurious duplicate journaling', async () => {
    const base = makeProject('cd-conflict', { name: 'CommonBase', updatedAt: '2026-06-01T00:00:00.000Z' });
    const localEdit = makeProject('cd-conflict', { name: 'LocalEdit', updatedAt: '2026-06-02T00:00:00.000Z' });
    testState.rows.set('cd-conflict', localEdit);
    await setSyncBaseHash('creativeDirectorProject', 'cd-conflict', contentHashForRecord('creativeDirectorProject', base));
    await flushBaseHashes();

    const remoteV1 = makeProject('cd-conflict', { name: 'RemoteV1', updatedAt: '2026-06-03T00:00:00.000Z' });
    const remoteV2 = makeProject('cd-conflict', { name: 'RemoteV2', updatedAt: '2026-06-04T00:00:00.000Z' });

    const res = await store.mergeProjectsFromSync([remoteV1, remoteV2], {
      source: { via: 'peer-sync', peerId: 'peer-1' },
    });

    expect(res).toEqual({ applied: true, count: 2 });
    expect(testState.rows.get('cd-conflict').name).toBe('RemoteV2');

    const journal = await conflictJournalStore().loadAll();
    expect(journal).toHaveLength(1);
    expect(journal[0].recordId).toBe('cd-conflict');
    expect(journal[0].localSnapshot.name).toBe('LocalEdit');
    expect(await getSyncBaseHash('creativeDirectorProject', 'cd-conflict')).toBe(
      contentHashForRecord('creativeDirectorProject', remoteV2),
    );
  });

  it('skips DB transactions entirely for empty or all-malformed batches', async () => {
    expect(await store.mergeProjectsFromSync([null, {}, { id: '' }])).toEqual({ applied: false, count: 0 });
    expect(testState.txCount).toBe(0);
    expect(testState.queries).toHaveLength(0);
  });
});

describe('projectDbStore.getProjectStatusesByIds', () => {
  beforeEach(() => {
    testState.rows.clear();
    testState.queries.length = 0;
  });

  it('queries only id, status, and failureReason without selecting the full data blob', async () => {
    testState.rows.set('cd-1', makeProject('cd-1', { status: 'paused', failureReason: 'Needs a model' }));
    testState.rows.set('cd-2', makeProject('cd-2', { status: 'complete' }));
    testState.rows.set('cd-gone', makeProject('cd-gone', { status: 'failed', failureReason: 'Dropped', deleted: true }));

    const rows = await store.getProjectStatusesByIds(['cd-1', 'cd-1', 'cd-2', 'cd-gone', 'cd-missing', null, '']);
    expect(rows).toEqual([
      { id: 'cd-1', status: 'paused', failureReason: 'Needs a model' },
      { id: 'cd-2', status: 'complete', failureReason: null },
    ]);
    expect(testState.queries).toHaveLength(1);
    expect(testState.queries[0].sql).toBe(
      `SELECT id, status, data->>'failureReason' AS "failureReason" FROM creative_director_projects WHERE id = ANY($1) AND deleted = FALSE ORDER BY created_at ASC, id ASC`,
    );
    expect(testState.queries[0].params).toEqual([['cd-1', 'cd-2', 'cd-gone', 'cd-missing']]);
  });

  it('short-circuits on empty input and supports includeDeleted', async () => {
    expect(await store.getProjectStatusesByIds([])).toEqual([]);
    expect(await store.getProjectStatusesByIds([null, ''])).toEqual([]);
    expect(testState.queries).toHaveLength(0);

    testState.rows.set('cd-gone', makeProject('cd-gone', { status: 'failed', failureReason: 'Stopped', deleted: true }));
    expect(await store.getProjectStatusesByIds(['cd-gone'], { includeDeleted: true })).toEqual([
      { id: 'cd-gone', status: 'failed', failureReason: 'Stopped' },
    ]);
  });
});

describe('projectDbStore.projectExists', () => {
  beforeEach(() => {
    testState.rows.clear();
    testState.queries.length = 0;
  });

  it('checks existence via SELECT 1 without loading the JSONB data column', async () => {
    testState.rows.set('cd-1', makeProject('cd-1'));
    testState.rows.set('cd-gone', makeProject('cd-gone', { deleted: true }));

    expect(await store.projectExists('cd-1')).toBe(true);
    expect(await store.projectExists('cd-gone')).toBe(false);
    expect(await store.projectExists('cd-missing')).toBe(false);
    expect(await store.projectExists('cd-gone', { includeDeleted: true })).toBe(true);

    expect(testState.queries.map((q) => q.sql)).toEqual([
      'SELECT 1 FROM creative_director_projects WHERE id = $1 AND deleted = FALSE',
      'SELECT 1 FROM creative_director_projects WHERE id = $1 AND deleted = FALSE',
      'SELECT 1 FROM creative_director_projects WHERE id = $1 AND deleted = FALSE',
      'SELECT 1 FROM creative_director_projects WHERE id = $1',
    ]);
  });
});

describe('projectDbStore SQL summary projection and sort=updated', () => {
  beforeEach(() => {
    testState.rows.clear();
    testState.queries.length = 0;
  });

  it('listProjectSummaries and getProjectSummariesByIds project summaries in SQL instead of selecting raw data', async () => {
    await store.listProjectSummaries();
    expect(testState.queries).toHaveLength(1);
    const listSql = testState.queries[0].sql;
    expect(listSql).not.toMatch(/SELECT id,\s*data\s+FROM/);
    expect(listSql).toContain('FROM jsonb_to_record(data)');
    expect(listSql).toContain('jsonb_build_object(');
    expect(listSql).toContain('WHERE deleted = FALSE ORDER BY created_at ASC, id ASC');

    testState.queries.length = 0;
    await store.getProjectSummariesByIds(['cd-1']);
    expect(testState.queries).toHaveLength(1);
    const batchSql = testState.queries[0].sql;
    expect(batchSql).not.toMatch(/SELECT id,\s*data\s+FROM/);
    expect(batchSql).toContain('FROM jsonb_to_record(data)');
    expect(batchSql).toContain('WHERE id = ANY($1) AND deleted = FALSE');
  });

  it('listProjectPage({ summary: true, sort: "updated" }) orders by updated_at DESC and uses SQL summary projection', async () => {
    testState.rows.set('cd-1', makeProject('cd-1', { updatedAt: '2026-06-01T00:00:00.000Z' }));
    testState.rows.set('cd-2', makeProject('cd-2', { updatedAt: '2026-06-02T00:00:00.000Z' }));

    await store.listProjectPage({ limit: 10, offset: 0, summary: true, sort: 'updated' }).catch(() => {});
    expect(testState.queries.length).toBeGreaterThanOrEqual(1);
    expect(testState.queries[0].sql).toContain('ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT $1 OFFSET $2');
  });

  it('listProjectPage and listProjectSummaries apply statusFilter=in-progress in SQL before ordering and pagination', async () => {
    await store.listProjectPage({ limit: 10, offset: 0, summary: true, sort: 'updated', statusFilter: 'in-progress' }).catch(() => {});
    expect(testState.queries.length).toBeGreaterThanOrEqual(1);
    expect(testState.queries[0].sql).toContain(
      `WHERE deleted = FALSE AND COALESCE(page_status, '') <> ALL($3::text[]) ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT $1 OFFSET $2`,
    );
    expect(testState.queries[0].sql).toContain(
      `SELECT COUNT(*)::int FROM creative_director_projects WHERE deleted = FALSE AND COALESCE(page_status, '') <> ALL($3::text[])`,
    );
    expect(testState.queries[0].params).toEqual([10, 0, ['complete', 'archived']]);

    testState.queries.length = 0;
    await store.listProjectSummaries({ statusFilter: 'in-progress' });
    expect(testState.queries).toHaveLength(1);
    expect(testState.queries[0].sql).toContain(
      `WHERE deleted = FALSE AND COALESCE(page_status, '') <> ALL($1::text[]) ORDER BY created_at ASC, id ASC`,
    );
    expect(testState.queries[0].params).toEqual([['complete', 'archived']]);
  });
});
