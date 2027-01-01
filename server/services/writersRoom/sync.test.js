/**
 * Writers Room federation facade (#1565) — file-backend round-trip.
 *
 * Mirrors creativeDirector/projectsFile.test.js: runs against a tmpdir in the
 * normal (non-DB) suite so it covers the work-specific sync side effects without
 * Postgres — LWW merge (insert / older-loses / newer-wins), soft-delete
 * tombstone (dropped from live reads, surfaced to federation), tombstone hard-
 * prune (the .md dir + base hash gone), and the file-primary draft-body manifest
 * build + receiver diff. The PostgreSQL backend shares the same `mergeWorkRecord`
 * decision (db.js), so its gated round-trip doesn't need to re-pin these.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'wr-sync-test-'));
const writeCounter = { baseHash: 0 };

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    PATHS: { ...actual.PATHS, data: TEST_DATA_ROOT },
    atomicWrite: async (path, data) => {
      if (typeof path === 'string' && path.endsWith('sync_base_hashes.json')) writeCounter.baseHash += 1;
      return actual.atomicWrite(path, data);
    },
  };
});

const sync = await import('./sync.js');
const { writersRoomStore, _resetWritersRoomStore } = await import('./store.js');
const cj = await import('../../lib/conflictJournal.js');
const { WRITERS_ROOM_WORK_KIND, WRITERS_ROOM_FOLDER_KIND } = await import('./syncLogic.js');
const { wrWorkDir, wrDraftPath, wrManifestPath } = await import('./_shared.js');
const { recordEvents } = await import('../sharing/recordEvents.js');

const WR = join(TEST_DATA_ROOT, 'writers-room');
const WORK = 'wr-work-11111111-1111-1111-1111-111111111111';
const WORK_TWO = 'wr-work-33333333-3333-3333-3333-333333333333';
const WORK_NEW = 'wr-work-66666666-6666-6666-6666-666666666666';
const DRAFT = 'wr-draft-22222222-2222-2222-2222-222222222222';

const work = (extra = {}) => ({
  id: WORK,
  title: 'A Tale',
  kind: 'short-story',
  status: 'drafting',
  activeDraftVersionId: DRAFT,
  drafts: [{ id: DRAFT, label: 'Draft 1', contentFile: `drafts/${DRAFT}.md`, contentHash: 'h', wordCount: 3, segmentIndex: [], createdAt: '2026-01-01T00:00:00.000Z' }],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...extra,
});

function writeBody(text) {
  mkdirSync(join(wrWorkDir(WORK), 'drafts'), { recursive: true });
  writeFileSync(wrDraftPath(WORK, DRAFT), text);
}

describe('Writers Room federation facade — file backend', () => {
  beforeEach(() => {
    rmSync(WR, { recursive: true, force: true });
    _resetWritersRoomStore();
    cj.__resetBaseHashCacheForTests();
    writeCounter.baseHash = 0;
  });
  afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

  it('inserts a remote work and seeds its base hash', async () => {
    const res = await sync.mergeWorksFromSync([work()]);
    expect(res).toEqual({ applied: true, count: 1 });
    const got = await sync.getWorkForSync(WORK);
    expect(got.title).toBe('A Tale');
    expect(got.drafts).toHaveLength(1);
  });

  it('LWW: older remote loses, newer wins', async () => {
    await sync.mergeWorksFromSync([work({ updatedAt: '2026-01-02T00:00:00.000Z', title: 'Local' })]);
    const older = await sync.mergeWorksFromSync([work({ updatedAt: '2026-01-01T00:00:00.000Z', title: 'Older' })]);
    expect(older).toEqual({ applied: false, count: 0 });
    expect((await sync.getWorkForSync(WORK)).title).toBe('Local');
    const newer = await sync.mergeWorksFromSync([work({ updatedAt: '2026-01-03T00:00:00.000Z', title: 'Newer' })]);
    expect(newer).toEqual({ applied: true, count: 1 });
    expect((await sync.getWorkForSync(WORK)).title).toBe('Newer');
  });

  describe('draft versions only one machine has (#25324)', () => {
    const DRAFT_TWO = 'wr-draft-77777777-7777-7777-7777-777777777777';
    const [first] = work().drafts;
    const second = { ...first, id: DRAFT_TWO, label: 'Draft 2', contentFile: `drafts/${DRAFT_TWO}.md`, contentHash: 'h2', createdAt: '2026-01-02T00:00:00.000Z' };
    const events = { updated: vi.fn(), invalidated: vi.fn() };
    beforeEach(() => {
      for (const [name, fn] of Object.entries(events)) { fn.mockClear(); recordEvents.on(name, fn); }
    });
    afterEach(() => {
      for (const [name, fn] of Object.entries(events)) recordEvents.off(name, fn);
    });

    it('a peer rename keeps the local version and is pushed back exactly once', async () => {
      await writersRoomStore().writeWork(work({ drafts: [first, second], activeDraftVersionId: DRAFT_TWO }));
      const rename = work({ title: 'Renamed', updatedAt: '2026-01-03T00:00:00.000Z' });
      expect(await sync.mergeWorksFromSync([rename])).toEqual({ applied: true, count: 1 });
      const stored = await sync.getWorkForSync(WORK);
      expect(stored).toMatchObject({ title: 'Renamed', activeDraftVersionId: DRAFT_TWO });
      expect(stored.drafts).toEqual([first, second]);
      expect(events.updated.mock.calls).toEqual([[{ recordKind: WRITERS_ROOM_WORK_KIND, recordId: WORK }]]);

      expect(await sync.mergeWorksFromSync([rename])).toEqual({ applied: false, count: 0 });
      expect(events.updated).toHaveBeenCalledTimes(1);
      expect(events.invalidated).not.toHaveBeenCalled();
      expect(await sync.getWorkForSync(WORK)).toEqual(stored);
    });

    it('a newer local copy adopts the peer version, asks for its text and still journals a later overwrite of the local edit', async () => {
      await sync.mergeWorksFromSync([work()]);
      const base = await cj.getSyncBaseHash(WRITERS_ROOM_WORK_KIND, WORK);
      await writersRoomStore().writeWork(work({ title: 'Local rename', updatedAt: '2026-01-05T00:00:00.000Z' }));
      const peer = work({ drafts: [first, second], updatedAt: '2026-01-04T00:00:00.000Z' });
      expect(await sync.mergeWorksFromSync([peer])).toEqual({ applied: true, count: 1 });
      const stored = await sync.getWorkForSync(WORK);
      expect(stored).toMatchObject({ title: 'Local rename', activeDraftVersionId: DRAFT });
      expect(stored.drafts).toEqual([first, second]);
      expect(events.updated).toHaveBeenCalledTimes(1);
      const expectedHashes = new Map(stored.drafts.map((d) => [d.id, d.contentHash]));
      expect(await sync.diffWorkBodyManifest([{ workId: WORK, draftId: DRAFT_TWO, sha256: 'h2' }], { expectedHashes })).toHaveLength(1);

      expect(await cj.getSyncBaseHash(WRITERS_ROOM_WORK_KIND, WORK)).toBe(base);
      await sync.mergeWorksFromSync([{ ...peer, title: 'Peer rename', updatedAt: '2026-01-06T00:00:00.000Z' }]);
      expect((await cj.conflictJournalStore().loadAll()).map((entry) => entry.localSnapshot.title)).toContain('Local rename');
    });

    it('a peer copy that lacks nothing is announced to pages only', async () => {
      await sync.mergeWorksFromSync([work()]);
      await sync.mergeWorksFromSync([work({ drafts: [first, second], updatedAt: '2026-01-03T00:00:00.000Z' })]);
      expect(events.updated).not.toHaveBeenCalled();
      expect(events.invalidated).toHaveBeenCalledTimes(2);
    });
  });

  it('passes the sender versions to the merge, so an older sender cannot erase a poster', async () => {
    await sync.mergeWorksFromSync([work({ posterFile: 'poster.png' })]);
    const rename = work({ title: 'Renamed', updatedAt: '2026-01-03T00:00:00.000Z' });
    await sync.mergeWorksFromSync([rename], { senderSchemaVersions: { writersRoomWorks: 1 } });
    expect(await sync.getWorkForSync(WORK)).toMatchObject({ title: 'Renamed', posterFile: 'poster.png' });
    await sync.mergeWorksFromSync([{ ...rename, updatedAt: '2026-01-04T00:00:00.000Z' }], { senderSchemaVersions: { writersRoomWorks: 6 } });
    expect(await sync.getWorkForSync(WORK)).not.toHaveProperty('posterFile');
  });

  it('a newer tombstone overwrites a live local and hides it from live reads', async () => {
    await sync.mergeWorksFromSync([work({ updatedAt: '2026-01-02T00:00:00.000Z' })]);
    await sync.mergeWorksFromSync([work({ updatedAt: '2026-01-05T00:00:00.000Z', deleted: true, deletedAt: '2026-01-05T00:00:00.000Z' })]);
    expect(await writersRoomStore().readWork(WORK)).toBeNull(); // live read filters it
    const tomb = await sync.getWorkForSync(WORK);
    expect(tomb.deleted).toBe(true);
    expect(await sync.listWorksForIntegrity()).toContainEqual(expect.objectContaining({ id: WORK, deleted: true, drafts: expect.any(Array) }));
    expect((await writersRoomStore().listWorkIds())).not.toContain(WORK); // live-only listing
    expect((await sync.listWorkIdsForSync({ includeDeleted: true }))).toContain(WORK);
  });

  it('uses the sync clock for legacy works and does not hide a corrupt work in the integrity inventory', async () => {
    const legacy = work();
    delete legacy.updatedAt;
    await writersRoomStore().writeWork(legacy);
    expect(await sync.listWorksForIntegrity()).toContainEqual(expect.objectContaining({ id: WORK, updatedAt: legacy.createdAt }));
    writeFileSync(wrManifestPath(WORK), '{');
    await expect(sync.listWorksForIntegrity()).rejects.toMatchObject({ code: 'CORRUPTED_MANIFEST' });
  });

  it('pruneTombstonedWorks rm\'s the dir for an old tombstone and leaves a fresh one', async () => {
    await sync.mergeWorksFromSync([work({ updatedAt: '2026-01-05T00:00:00.000Z', deleted: true, deletedAt: '2026-01-05T00:00:00.000Z' })]);
    expect(existsSync(wrWorkDir(WORK))).toBe(true);
    // Cutoff before the tombstone → not pruned.
    expect(await sync.pruneTombstonedWorks(Date.parse('2026-01-04T00:00:00.000Z'))).toEqual({ pruned: 0 });
    expect(existsSync(wrWorkDir(WORK))).toBe(true);
    // Cutoff after the tombstone → pruned + dir gone.
    expect(await sync.pruneTombstonedWorks(Date.parse('2026-02-01T00:00:00.000Z'))).toEqual({ pruned: 1 });
    expect(existsSync(wrWorkDir(WORK))).toBe(false);
    expect(await sync.getWorkForSync(WORK)).toBeNull();
  });

  it('retains local-only deterministic owner tombstones when pruning ordinary peer tombstones', async () => {
    const id = 'WR-WORK-F11E-' + 'B'.repeat(64);
    const tombstone = work({ id, deleted: true, deletedAt: '2000-01-01T00:00:00Z', updatedAt: '2000-01-01T00:00:00Z', timelineImport: { projectId: 'fixture' } });
    await writersRoomStore().writeWork(tombstone);
    await sync.mergeWorksFromSync([work({ deleted: true, deletedAt: '2001-01-01T00:00:00Z', updatedAt: '2001-01-01T00:00:00Z' })]);
    expect(await sync.pruneTombstonedWorks(Date.parse('2026-01-01T00:00:00Z'))).toEqual({ pruned: 1 });
    expect(await writersRoomStore().readWork(id, { includeDeleted: true })).toMatchObject({ id, deleted: true });
    expect(existsSync(wrWorkDir(id))).toBe(true);
    expect(await sync.getWorkForSync(id)).toBeNull();
    expect(await sync.diffWorkBodyManifest([{ workId: id, draftId: 'wr-draft-aaaa', sha256: 'a'.repeat(64) }])).toEqual([]);
  });

  it('pruneTombstonedWorks batches base-hash eviction for multiple tombstones', async () => {
    await sync.mergeWorksFromSync([
      work({ id: WORK, updatedAt: '2000-01-02T00:00:00.000Z', deleted: true, deletedAt: '2000-01-01T00:00:00.000Z' }),
      work({ id: WORK_TWO, updatedAt: '2000-01-03T00:00:00.000Z', deleted: true, deletedAt: '2000-01-02T00:00:00.000Z' }),
      work({ id: WORK_NEW, updatedAt: '2099-01-02T00:00:00.000Z', deleted: true, deletedAt: '2099-01-01T00:00:00.000Z' }),
    ]);
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_WORK_KIND, WORK)).not.toBeNull();
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_WORK_KIND, WORK_TWO)).not.toBeNull();

    writeCounter.baseHash = 0;
    const result = await sync.pruneTombstonedWorks(Date.parse('2025-01-01T00:00:00.000Z'));
    expect(result).toEqual({ pruned: 2 });
    expect(writeCounter.baseHash).toBe(1);
    cj.__resetBaseHashCacheForTests();
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_WORK_KIND, WORK)).toBeNull();
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_WORK_KIND, WORK_TWO)).toBeNull();
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_WORK_KIND, WORK_NEW)).not.toBeNull();
  });

  it('builds a draft-body manifest from the on-disk .md and diffs it against local', async () => {
    writeBody('Once upon a time.');
    const manifest = await sync.buildWorkBodyManifest(work());
    expect(manifest).toHaveLength(1);
    expect(manifest[0]).toMatchObject({ kind: 'writers-room-draft', workId: WORK, draftId: DRAFT });
    expect(typeof manifest[0].sha256).toBe('string');

    // Identical hash → nothing missing (present + match, regardless of the gate).
    expect(await sync.diffWorkBodyManifest(manifest)).toEqual([]);
    expect(await sync.diffWorkBodyManifest(manifest, { expectedHashes: new Map([[DRAFT, manifest[0].sha256]]) })).toEqual([]);

    // Present-but-different local body:
    const stale = [{ ...manifest[0], sha256: 'f'.repeat(64) }];
    const expected = stale.map((e) => ({ kind: e.kind, workId: e.workId, draftId: e.draftId, sha256: e.sha256 }));
    // …no persisted hash agrees (stale losing push) → NOT pulled.
    expect(await sync.diffWorkBodyManifest(stale)).toEqual([]);
    expect(await sync.diffWorkBodyManifest(stale, { expectedHashes: new Map([[DRAFT, manifest[0].sha256]]) })).toEqual([]);
    // …persisted manifest hash matches the sender's → pulled (also on a retry push).
    expect(await sync.diffWorkBodyManifest(stale, { expectedHashes: new Map([[DRAFT, stale[0].sha256]]) })).toEqual(expected);
  });

  it('diffWorkBodyManifest reports an absent local body as missing and rejects bad ids', async () => {
    const entry = { kind: 'writers-room-draft', workId: WORK, draftId: DRAFT, sha256: 'a'.repeat(64) };
    expect(await sync.diffWorkBodyManifest([entry])).toEqual([entry]); // no .md on disk
    // Path-traversal / malformed ids never reach an FS op.
    expect(await sync.diffWorkBodyManifest([{ ...entry, workId: '../etc' }])).toEqual([]);
    expect(await sync.diffWorkBodyManifest([{ ...entry, draftId: 'x/../y' }])).toEqual([]);
  });
});

// ---------- folders + exercises (body-less records, #1645) ----------

const FOLDER = 'wr-folder-44444444-4444-4444-4444-444444444444';
const FOLDER_TWO = 'wr-folder-77777777-7777-7777-7777-777777777777';
const FOLDER_NEW = 'wr-folder-88888888-8888-8888-8888-888888888888';
const EXERCISE = 'wr-ex-55555555-5555-5555-5555-555555555555';
const folder = (extra = {}) => ({
  id: FOLDER, name: 'Drafts', parentId: null, sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', ...extra,
});
const exercise = (extra = {}) => ({
  id: EXERCISE, workId: null, prompt: 'Write fast', durationSeconds: 600,
  startingWords: 0, endingWords: null, wordsAdded: null, appendedText: null,
  status: 'running', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, ...extra,
});

describe('Writers Room folder federation facade — file backend', () => {
  beforeEach(() => {
    rmSync(WR, { recursive: true, force: true });
    _resetWritersRoomStore();
    cj.__resetBaseHashCacheForTests();
    writeCounter.baseHash = 0;
  });
  afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

  it('inserts a remote folder; LWW older-loses / newer-wins', async () => {
    expect(await sync.mergeFoldersFromSync([folder()])).toEqual({ applied: true, count: 1 });
    expect((await sync.getFolderForSync(FOLDER)).name).toBe('Drafts');
    expect(await sync.mergeFoldersFromSync([folder({ updatedAt: '2026-01-01T00:00:00.000Z', name: 'Older' })])).toEqual({ applied: false, count: 0 });
    expect(await sync.mergeFoldersFromSync([folder({ updatedAt: '2026-01-03T00:00:00.000Z', name: 'Newer' })])).toEqual({ applied: true, count: 1 });
    expect((await sync.getFolderForSync(FOLDER)).name).toBe('Newer');
  });

  it('a newer tombstone hides the folder from live reads and prunes after the cutoff', async () => {
    await sync.mergeFoldersFromSync([folder({ updatedAt: '2026-01-02T00:00:00.000Z' })]);
    await sync.mergeFoldersFromSync([folder({ updatedAt: '2026-01-05T00:00:00.000Z', deleted: true, deletedAt: '2026-01-05T00:00:00.000Z' })]);
    expect(await writersRoomStore().readFolder(FOLDER)).toBeNull(); // live read filters it
    expect((await sync.listFolderIdsForSync())).not.toContain(FOLDER);
    expect((await sync.listFolderIdsForSync({ includeDeleted: true }))).toContain(FOLDER);
    expect(await sync.listFoldersForIntegrity()).toContainEqual(expect.objectContaining({ id: FOLDER, deleted: true }));
    expect(await sync.pruneTombstonedFolders(Date.parse('2026-01-04T00:00:00.000Z'))).toEqual({ pruned: 0 });
    expect(await sync.pruneTombstonedFolders(Date.parse('2026-02-01T00:00:00.000Z'))).toEqual({ pruned: 1 });
    expect(await sync.getFolderForSync(FOLDER)).toBeNull();
  });

  it('uses the sync clock for legacy folders without updatedAt', async () => {
    const legacy = folder();
    delete legacy.updatedAt;
    await writersRoomStore().writeFolder(legacy);
    expect(await sync.listFoldersForIntegrity()).toContainEqual(expect.objectContaining({ id: FOLDER, updatedAt: legacy.createdAt }));
  });

  it('pruneTombstonedFolders batches base-hash eviction for multiple tombstones', async () => {
    await sync.mergeFoldersFromSync([
      folder({ id: FOLDER, updatedAt: '2000-01-02T00:00:00.000Z', deleted: true, deletedAt: '2000-01-01T00:00:00.000Z' }),
      folder({ id: FOLDER_TWO, updatedAt: '2000-01-03T00:00:00.000Z', deleted: true, deletedAt: '2000-01-02T00:00:00.000Z' }),
      folder({ id: FOLDER_NEW, updatedAt: '2099-01-02T00:00:00.000Z', deleted: true, deletedAt: '2099-01-01T00:00:00.000Z' }),
    ]);
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_FOLDER_KIND, FOLDER)).not.toBeNull();
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_FOLDER_KIND, FOLDER_TWO)).not.toBeNull();

    writeCounter.baseHash = 0;
    const result = await sync.pruneTombstonedFolders(Date.parse('2025-01-01T00:00:00.000Z'));
    expect(result).toEqual({ pruned: 2 });
    expect(writeCounter.baseHash).toBe(1);
    cj.__resetBaseHashCacheForTests();
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_FOLDER_KIND, FOLDER)).toBeNull();
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_FOLDER_KIND, FOLDER_TWO)).toBeNull();
    expect(await cj.getSyncBaseHash(WRITERS_ROOM_FOLDER_KIND, FOLDER_NEW)).not.toBeNull();
  });
});

describe('Writers Room exercise federation facade — file backend', () => {
  beforeEach(() => {
    rmSync(WR, { recursive: true, force: true });
    _resetWritersRoomStore();
    cj.__resetBaseHashCacheForTests();
    writeCounter.baseHash = 0;
  });
  afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

  it('inserts a remote exercise; the finish transition (finishedAt advances) wins LWW', async () => {
    expect(await sync.mergeExercisesFromSync([exercise()])).toEqual({ applied: true, count: 1 });
    // listExercisesForSync derives updatedAt from finishedAt ?? startedAt.
    expect((await sync.listExercisesForSync()).find((e) => e.id === EXERCISE).updatedAt).toBe('2026-01-01T00:00:00.000Z');
    const finished = await sync.mergeExercisesFromSync([exercise({ status: 'finished', finishedAt: '2026-01-01T00:10:00.000Z', wordsAdded: 42 })]);
    expect(finished).toEqual({ applied: true, count: 1 });
    expect((await sync.getExerciseForSync(EXERCISE)).status).toBe('finished');
  });

  it('an older exercise push loses LWW against the finished local', async () => {
    await sync.mergeExercisesFromSync([exercise({ status: 'finished', finishedAt: '2026-01-01T00:10:00.000Z' })]);
    // A stale "running" push (older derived key) must not resurrect the running state.
    expect(await sync.mergeExercisesFromSync([exercise()])).toEqual({ applied: false, count: 0 });
    expect((await sync.getExerciseForSync(EXERCISE)).status).toBe('finished');
  });

  it('lists exercise tombstones with the same clock used by sync', async () => {
    await sync.mergeExercisesFromSync([exercise({ status: 'finished', finishedAt: '2026-01-01T00:10:00.000Z' })]);
    await sync.mergeExercisesFromSync([exercise({ deleted: true, deletedAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' })]);
    expect(await sync.listExercisesForIntegrity()).toEqual([expect.objectContaining({ id: EXERCISE, deleted: true, updatedAt: '2026-01-02T00:00:00.000Z' })]);
    expect(await sync.listExercisesForSync()).toEqual([]);
  });
});
