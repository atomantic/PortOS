/**
 * Unit/integration tests for chunked bulk-locking and UNNEST upserts in
 * `moodBoard/db.mergeBoardsFromSync`.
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
} from '../../lib/conflictJournal.js';

const testState = vi.hoisted(() => ({
  dataRoot: null,
  baseHashWrites: 0,
  txCount: 0,
  queries: [],
  rows: new Map(),
}));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  testState.dataRoot ??= mkdtempSync(join(tmpdir(), 'mood-board-sync-batch-'));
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

vi.mock('../../lib/db.js', () => {
  async function exec(sql, params = []) {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    testState.queries.push({ sql: normalized, params });

    if (normalized.startsWith('SELECT') && normalized.includes('FOR UPDATE')) {
      const ids = Array.isArray(params[0]) ? params[0] : [params[0]];
      const rows = ids
        .filter((id) => testState.rows.has(id))
        .sort()
        .map((id) => ({ id, data: structuredClone(testState.rows.get(id)) }));
      return { rows, rowCount: rows.length };
    }

    if (normalized.startsWith('INSERT INTO mood_boards') && /UNNEST\(/i.test(normalized)) {
      const [ids, , datas] = params;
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

const db = await import('./db.js');

const makeBoard = (id, overrides = {}) => ({
  id,
  name: `Board ${id}`,
  description: '',
  items: [],
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  deleted: false,
  deletedAt: null,
  ...overrides,
});

describe('moodBoard/db.mergeBoardsFromSync batching', () => {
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

  it('chunks large sync batches with one FOR UPDATE and one UNNEST upsert per chunk', async () => {
    const incoming = Array.from({ length: 115 }, (_, i) =>
      makeBoard(`mb-${String(114 - i).padStart(3, '0')}`),
    );
    const res = await db.mergeBoardsFromSync(incoming);

    expect(res).toEqual({ applied: true, count: 115 });
    expect(testState.rows.size).toBe(115);
    expect(testState.txCount).toBe(2);
    expect(testState.queries).toHaveLength(4);
    expect(testState.queries[0].sql).toContain('WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE');
    expect(testState.queries[1].sql).toContain('SELECT * FROM UNNEST(');
    expect(testState.baseHashWrites).toBe(1);
  });

  it('preserves pre-v2 senderSchemaVersions video pins while batching', async () => {
    const videoPin = {
      id: 'mbi-vid-1',
      type: 'video',
      mediaKey: 'video:clip.mp4',
      imageUrl: null,
      text: null,
      prompt: 'waves',
      caption: null,
      source: null,
      createdAt: '2026-06-01T00:00:00.000Z',
    };
    testState.rows.set('mb-video', makeBoard('mb-video', {
      name: 'Local',
      items: [videoPin],
      updatedAt: '2026-06-01T00:00:00.000Z',
    }));

    const res = await db.mergeBoardsFromSync(
      [makeBoard('mb-video', { name: 'RenamedByOldPeer', items: [], updatedAt: '2026-06-02T00:00:00.000Z' })],
      { senderSchemaVersions: { moodBoards: 1 } },
    );

    expect(res).toEqual({ applied: true, count: 1 });
    const stored = testState.rows.get('mb-video');
    expect(stored.name).toBe('RenamedByOldPeer');
    expect(stored.items).toEqual([videoPin]);
  });

  it('folds duplicates, drops malformed entries, keeps tombstones, and journals diverged overwrites', async () => {
    const base = makeBoard('mb-div', { name: 'Base', updatedAt: '2026-06-01T00:00:00.000Z' });
    const localEdit = makeBoard('mb-div', { name: 'LocalEdit', updatedAt: '2026-06-02T00:00:00.000Z' });
    testState.rows.set('mb-div', localEdit);
    testState.rows.set('mb-tomb', makeBoard('mb-tomb', {
      name: 'Deleted',
      updatedAt: '2026-06-05T00:00:00.000Z',
      deleted: true,
      deletedAt: '2026-06-05T00:00:00.000Z',
    }));
    await setSyncBaseHash('moodBoard', 'mb-div', contentHashForRecord('moodBoard', base));
    await flushBaseHashes();

    const remoteFinal = makeBoard('mb-div', { name: 'RemoteV2', updatedAt: '2026-06-04T00:00:00.000Z' });
    const res = await db.mergeBoardsFromSync([
      null,
      { id: '' },
      makeBoard('mb-div', { name: 'RemoteV1', updatedAt: '2026-06-03T00:00:00.000Z' }),
      remoteFinal,
      makeBoard('mb-tomb', { name: 'OldLive', updatedAt: '2026-06-01T00:00:00.000Z', deleted: false, deletedAt: null }),
    ], { source: { via: 'peer-sync', peerId: 'peer-b' } });

    expect(res).toEqual({ applied: true, count: 2 });
    expect(testState.rows.get('mb-div').name).toBe('RemoteV2');
    expect(testState.rows.get('mb-tomb').deleted).toBe(true);
    expect(testState.txCount).toBe(1);
    expect(testState.queries).toHaveLength(2);
    expect(testState.queries[1].params[0]).toEqual(['mb-div']);

    const journal = await conflictJournalStore().loadAll();
    expect(journal).toHaveLength(1);
    expect(journal[0].localSnapshot.name).toBe('LocalEdit');
    expect(await getSyncBaseHash('moodBoard', 'mb-div')).toBe(contentHashForRecord('moodBoard', remoteFinal));
  });
});
