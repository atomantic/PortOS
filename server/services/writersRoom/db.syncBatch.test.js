/**
 * Unit/integration tests for chunked bulk-locking, sorted write-queue locking,
 * and UNNEST upserts in `writersRoom/db.js`.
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
import { recordEvents } from '../sharing/recordEvents.js';

const testState = vi.hoisted(() => ({
  dataRoot: null,
  baseHashWrites: 0,
  txCount: 0,
  queries: [],
  folders: new Map(),
  exercises: new Map(),
  works: new Map(),
  drafts: new Map(), // id -> { id, work_id, data }
  bindings: [], // { project_kind, project_id, draft_id }
}));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  testState.dataRoot ??= mkdtempSync(join(tmpdir(), 'wr-sync-batch-'));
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
      const m = normalized.match(/FROM\s+(\w+)/i);
      const tbl = m[1] === 'writers_room_folders'
        ? testState.folders
        : m[1] === 'writers_room_exercises'
          ? testState.exercises
          : testState.works;
      const ids = Array.isArray(params[0]) ? params[0] : [params[0]];
      const rows = ids
        .filter((id) => tbl.has(id))
        .sort()
        .map((id) => ({ id, data: structuredClone(tbl.get(id)) }));
      return { rows, rowCount: rows.length };
    }

    if (normalized.startsWith('SELECT') && normalized.includes('FROM writers_room_draft_versions')) {
      const workIds = new Set(Array.isArray(params[0]) ? params[0] : [params[0]]);
      const rows = [...testState.drafts.values()]
        .filter((d) => workIds.has(d.work_id))
        .sort((a, b) => a.work_id.localeCompare(b.work_id) || a.id.localeCompare(b.id))
        .map((d) => ({ work_id: d.work_id, data: structuredClone(d.data) }));
      return { rows, rowCount: rows.length };
    }

    if (normalized.startsWith('INSERT INTO writers_room_folders') && /UNNEST\(/i.test(normalized)) {
      const [ids, , , , datas] = params;
      if (new Set(ids).size !== ids.length) throw new Error('ON CONFLICT DO UPDATE command cannot affect row a second time');
      for (let i = 0; i < ids.length; i += 1) testState.folders.set(ids[i], JSON.parse(datas[i]));
      return { rows: [], rowCount: ids.length };
    }

    if (normalized.startsWith('INSERT INTO writers_room_exercises') && /UNNEST\(/i.test(normalized)) {
      const [ids, , , datas] = params;
      if (new Set(ids).size !== ids.length) throw new Error('ON CONFLICT DO UPDATE command cannot affect row a second time');
      for (let i = 0; i < ids.length; i += 1) testState.exercises.set(ids[i], JSON.parse(datas[i]));
      return { rows: [], rowCount: ids.length };
    }

    if (normalized.startsWith('INSERT INTO writers_room_works')) {
      if (/UNNEST\(/i.test(normalized)) {
        const ids = params[0];
        const datas = params[10];
        if (new Set(ids).size !== ids.length) throw new Error('ON CONFLICT DO UPDATE command cannot affect row a second time');
        for (let i = 0; i < ids.length; i += 1) testState.works.set(ids[i], JSON.parse(datas[i]));
        return { rows: [], rowCount: ids.length };
      }
      testState.works.set(params[0], JSON.parse(params[10]));
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith('INSERT INTO writers_room_draft_versions') && /UNNEST\(/i.test(normalized)) {
      const ids = params[0];
      const workIds = params[1];
      const datas = params[8];
      if (new Set(ids).size !== ids.length) throw new Error('ON CONFLICT DO UPDATE command cannot affect row a second time');
      for (let i = 0; i < ids.length; i += 1) {
        testState.drafts.set(ids[i], { id: ids[i], work_id: workIds[i], data: JSON.parse(datas[i]) });
      }
      return { rows: [], rowCount: ids.length };
    }

    if (normalized.startsWith('DELETE FROM writers_room_draft_versions')) {
      if (normalized.includes('NOT EXISTS')) {
        const [workIds, keepWorkIds, keepDraftIds] = params;
        const targetWorks = new Set(workIds);
        const keepPairs = new Set(keepWorkIds.map((w, i) => `${w}::${keepDraftIds[i]}`));
        for (const [id, d] of testState.drafts) {
          if (targetWorks.has(d.work_id) && !keepPairs.has(`${d.work_id}::${d.id}`)) {
            testState.drafts.delete(id);
          }
        }
      } else {
        const workId = params[0];
        const keep = new Set(params[1] || []);
        for (const [id, d] of testState.drafts) {
          if (d.work_id === workId && !keep.has(d.id)) testState.drafts.delete(id);
        }
      }
      return { rows: [], rowCount: 0 };
    }

    if (normalized.startsWith('DELETE FROM shot_continuity_bindings')) {
      if (normalized.includes('NOT EXISTS')) {
        const [workIds, keepWorkIds, keepDraftIds] = params;
        const targetWorks = new Set(workIds);
        const keepPairs = new Set(keepWorkIds.map((w, i) => `${w}::${keepDraftIds[i]}`));
        testState.bindings = testState.bindings.filter(
          (b) => !(b.project_kind === 'film' && targetWorks.has(b.project_id) && !keepPairs.has(`${b.project_id}::${b.draft_id}`)),
        );
      } else {
        const [workId, keepDraftIds] = params;
        const keep = new Set(keepDraftIds || []);
        testState.bindings = testState.bindings.filter(
          (b) => !(b.project_kind === 'film' && b.project_id === workId && !keep.has(b.draft_id)),
        );
      }
      return { rows: [], rowCount: 0 };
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
const { queueWorkWrite } = await import('./_shared.js');

const makeDraft = (id, extra = {}) => ({
  id,
  label: `Draft ${id}`,
  contentFile: `drafts/${id}.md`,
  contentHash: 'a'.repeat(64),
  wordCount: 10,
  segmentIndex: [],
  createdAt: '2026-06-01T00:00:00.000Z',
  createdFromVersionId: null,
  ...extra,
});

const makeWork = (id, extra = {}) => ({
  id,
  folderId: null,
  title: `Work ${id}`,
  kind: 'short-story',
  status: 'drafting',
  activeDraftVersionId: 'wr-draft-a',
  drafts: [makeDraft('wr-draft-a')],
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  ...extra,
});

describe('writersRoom/db batched sync merges and UNNEST draft upserts', () => {
  beforeEach(() => {
    testState.folders.clear();
    testState.exercises.clear();
    testState.works.clear();
    testState.drafts.clear();
    testState.bindings = [];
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

  it('mergeFoldersFromSync and mergeExercisesFromSync run one transaction and UNNEST upsert per chunk', async () => {
    const folders = Array.from({ length: 105 }, (_, i) => ({
      id: `wr-folder-${String(104 - i).padStart(4, '0')}`,
      parentId: null,
      name: `Folder ${i}`,
      sortOrder: i,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }));
    const folderRes = await db.mergeFoldersFromSync(folders);
    expect(folderRes).toEqual({ applied: true, count: 105 });
    expect(testState.folders.size).toBe(105);
    expect(testState.txCount).toBe(2);
    expect(testState.queries).toHaveLength(4);
    expect(testState.queries[0].sql).toContain('WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE');
    expect(testState.queries[1].sql).toContain('SELECT * FROM UNNEST(');

    testState.queries.length = 0;
    testState.txCount = 0;
    const exercises = [
      null,
      { id: 'wr-ex-0001', workId: null, prompt: 'a', status: 'running', startedAt: '2026-06-01T00:00:00.000Z', finishedAt: null },
      { id: 'wr-ex-0001', workId: null, prompt: 'a', status: 'finished', startedAt: '2026-06-01T00:00:00.000Z', finishedAt: '2026-06-01T01:00:00.000Z' },
      { id: 'wr-ex-0002', workId: null, prompt: 'b', status: 'running', deleted: true, deletedAt: '2026-06-02T00:00:00.000Z', updatedAt: '2026-06-02T00:00:00.000Z', startedAt: '2026-06-01T00:00:00.000Z', finishedAt: null },
    ];
    const exRes = await db.mergeExercisesFromSync(exercises);
    expect(exRes).toEqual({ applied: true, count: 3 });
    expect(testState.exercises.get('wr-ex-0001').status).toBe('finished');
    expect(testState.exercises.get('wr-ex-0002').deleted).toBe(true);
    expect(testState.txCount).toBe(1);
    expect(testState.queries).toHaveLength(2);
  });

  it('persistWorkTx upserts all drafts in one UNNEST query and skips drafts when manifest.drafts is absent', async () => {
    const tenDrafts = Array.from({ length: 10 }, (_, i) => makeDraft(`wr-draft-${i}`));
    await db.writeWork(makeWork('wr-work-1', { drafts: tenDrafts }));
    expect(testState.drafts.size).toBe(10);
    // 1 INSERT work + 1 UNNEST INSERT drafts + 1 DELETE removed drafts + 1 DELETE bindings = 4 queries
    expect(testState.queries).toHaveLength(4);
    expect(testState.queries[1].sql).toContain('INSERT INTO writers_room_draft_versions');
    expect(testState.queries[1].sql).toContain('SELECT * FROM UNNEST(');

    // Tombstone-only persist (drafts absent) must leave existing draft rows untouched.
    testState.queries.length = 0;
    await db.writeWork({
      id: 'wr-work-1',
      title: 'Work wr-work-1',
      deleted: true,
      deletedAt: '2026-06-02T00:00:00.000Z',
      updatedAt: '2026-06-02T00:00:00.000Z',
    });
    expect(testState.queries).toHaveLength(1);
    expect(testState.drafts.size).toBe(10);
  });

  it('mergeWorksFromSync keeps query count bounded per chunk for 100 works with 5 drafts each', async () => {
    const works = Array.from({ length: 100 }, (_, i) =>
      makeWork(`wr-work-${String(99 - i).padStart(4, '0')}`, {
        drafts: Array.from({ length: 5 }, (_, d) => makeDraft(`wr-draft-${String(i).padStart(4, '0')}-${d}`)),
      }),
    );

    const res = await db.mergeWorksFromSync(works);
    expect(res).toEqual({ applied: true, count: 100 });
    expect(testState.works.size).toBe(100);
    expect(testState.drafts.size).toBe(500);
    expect(testState.txCount).toBe(1);
    // 1 SELECT works FOR UPDATE + 1 UNNEST works + 1 UNNEST drafts + 1 DELETE drafts + 1 DELETE bindings = 5 queries
    expect(testState.queries).toHaveLength(5);
    expect(testState.queries[0].sql).toContain('WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE');
    expect(testState.queries[0].params[0]).toEqual([...testState.queries[0].params[0]].sort());
    expect(testState.baseHashWrites).toBe(1);
  });

  it('hydrates existing drafts in one query, prunes removed drafts/bindings, and keeps base hash unchanged on local-wins-combined', async () => {
    const workId = 'wr-work-0001';
    const localDraft = makeDraft('wr-draft-a');
    const baseWork = makeWork(workId, { title: 'Base', drafts: [localDraft], updatedAt: '2026-06-01T00:00:00.000Z' });
    const localWork = makeWork(workId, { title: 'LocalNewer', drafts: [localDraft], updatedAt: '2026-06-05T00:00:00.000Z' });
    const { drafts: _omit, ...workRowData } = localWork;
    testState.works.set(workId, { ...workRowData, deleted: false, deletedAt: null });
    testState.drafts.set('wr-draft-a', { id: 'wr-draft-a', work_id: workId, data: localDraft });
    testState.bindings.push(
      { project_kind: 'film', project_id: workId, draft_id: 'wr-draft-a' },
      { project_kind: 'film', project_id: workId, draft_id: 'wr-draft-orphan' },
    );
    const baseHash = contentHashForRecord('writersRoomWork', baseWork);
    await setSyncBaseHash('writersRoomWork', workId, baseHash);
    await flushBaseHashes();

    const updatedEvents = vi.fn();
    recordEvents.on('updated', updatedEvents);
    try {
      // Remote is older (local wins), but carries an extra draft version -> combined!
      const peerDraft = makeDraft('wr-draft-b', { createdAt: '2026-06-02T00:00:00.000Z' });
      const res = await db.mergeWorksFromSync([
        makeWork(workId, { title: 'PeerOlder', drafts: [localDraft, peerDraft], updatedAt: '2026-06-03T00:00:00.000Z' }),
      ]);

      expect(res).toEqual({ applied: true, count: 1 });
      // Base hash MUST NOT advance when local wins and adopts peer drafts.
      expect(await getSyncBaseHash('writersRoomWork', workId)).toBe(baseHash);
      // No conflict journal entry because local was not overwritten.
      expect(await conflictJournalStore().loadAll()).toHaveLength(0);
      // Both drafts persisted, orphan film binding pruned, combined work announced.
      expect([...testState.drafts.keys()].sort()).toEqual(['wr-draft-a', 'wr-draft-b']);
      expect(testState.bindings).toEqual([{ project_kind: 'film', project_id: workId, draft_id: 'wr-draft-a' }]);
      expect(updatedEvents).toHaveBeenCalledWith({ recordKind: 'writersRoomWork', recordId: workId });
      // Verify single bulk draft hydration query was used.
      expect(testState.queries[1].sql).toContain('WHERE work_id = ANY($1::text[]) ORDER BY work_id, created_at, id');
    } finally {
      recordEvents.off('updated', updatedEvents);
    }
  });

  it('acquires sorted queueWorkWrite locks before opening the chunk transaction', async () => {
    const order = [];
    let release;
    const held = new Promise((resolve) => { release = resolve; });

    const holder = queueWorkWrite('wr-work-0002', async () => {
      order.push('holder-start');
      await held;
      order.push('holder-end');
    });

    const mergePromise = db.mergeWorksFromSync([
      makeWork('wr-work-0003', { drafts: [makeDraft('wr-draft-3')] }),
      makeWork('wr-work-0001', { drafts: [makeDraft('wr-draft-1')] }),
      makeWork('wr-work-0002', { drafts: [makeDraft('wr-draft-2')] }),
    ]);

    await new Promise((resolve) => setTimeout(resolve, 20));
    // Transaction must not have started while queueWorkWrite('wr-work-0002') is held.
    expect(testState.txCount).toBe(0);

    release();
    await holder;
    const res = await mergePromise;
    expect(res).toEqual({ applied: true, count: 3 });
    expect(order).toEqual(['holder-start', 'holder-end']);
    expect(testState.txCount).toBe(1);
    expect(testState.queries[0].params[0]).toEqual(['wr-work-0001', 'wr-work-0002', 'wr-work-0003']);
  });
});
