import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

var tempRoot;
function getTempRoot() {
  if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), 'idealoom-lists-test-'));
  return tempRoot;
}

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => getTempRoot() });
});

import * as lists from './idealoomLists.js';

afterAll(() => { if (tempRoot) rmSync(tempRoot, { recursive: true, force: true }); });

// A well-formed UUID that is never created, for the not-found paths.
const UNKNOWN_ID = 'a1f0c2d4-3b5e-4c7a-9d81-6e2f4b8c0a13';

const draft = {
  prompt: 'Find small practical improvements',
  title: 'Practical improvements',
  category: 'product',
  status: 'draft',
  ideas: ['Improve the empty state', 'Add a clear keyboard shortcut']
};

describe('IdeaLoom local lists', () => {
  it('stores ordered list records separately with local-only defaults', async () => {
    expect(await lists.getSettings()).toEqual({ enabled: false, obsidianVaultId: null, autoSync: false });

    const created = await lists.createList(draft);
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(created.schemaVersion).toBe(1);
    expect(created.ideas).toEqual(draft.ideas);

    const updated = await lists.updateList(created.id, { ideas: [...draft.ideas, 'Keep items ordered'] });
    expect(updated.ideas).toEqual([...draft.ideas, 'Keep items ordered']);
    expect((await lists.listLists()).map(({ id }) => id)).toContain(created.id);
  });

  it('updates integration settings without requiring a vault', async () => {
    expect(await lists.updateSettings({ autoSync: true })).toEqual({ enabled: false, obsidianVaultId: null, autoSync: true });
  });

  it('reads a single list back by id and reports an unknown id as missing', async () => {
    const created = await lists.createList(draft);
    expect(await lists.getList(created.id)).toEqual(created);
    expect(await lists.getList(UNKNOWN_ID)).toBeNull();
  });

  it('deletes a list and reports whether anything was removed', async () => {
    const created = await lists.createList(draft);

    expect(await lists.deleteList(created.id)).toBe(true);
    expect(await lists.getList(created.id)).toBeNull();
    expect((await lists.listLists()).map(({ id }) => id)).not.toContain(created.id);

    // Idempotent: a second delete removed nothing, so the route answers 404
    // rather than a second 204. This is what a bare store.deleteOne() could not
    // report — it resolves to undefined whether or not the record existed.
    expect(await lists.deleteList(created.id)).toBe(false);
    expect(await lists.deleteList(UNKNOWN_ID)).toBe(false);
  });

  it('rejects a malformed id on every id-addressed operation', async () => {
    // The store would THROW on a non-UUID id; the service guards ahead of it so
    // the routes can answer 404 instead of surfacing a 500.
    for (const badId of ['not-a-uuid', '../escape', '__proto__']) {
      expect(await lists.getList(badId)).toBeNull();
      expect(await lists.updateList(badId, { title: 'Nope' })).toBeNull();
      expect(await lists.deleteList(badId)).toBe(false);
    }
  });

  it('loads lists through bounded store.loadAll()', async () => {
    const store = lists.ideaLoomListStore();
    const loadAllSpy = vi.spyOn(store, 'loadAll');
    const created = await lists.createList(draft);

    const all = await lists.listLists();

    expect(loadAllSpy).toHaveBeenCalledOnce();
    expect(all.map(({ id }) => id)).toContain(created.id);
    loadAllSpy.mockRestore();
  });

  it('skips type index writes in upsertImportedList when saveTypeIndex is false and stamps by default', async () => {
    const store = lists.ideaLoomListStore();
    const saveTypeIndexSpy = vi.spyOn(store, 'saveTypeIndex');
    const skippedId = '11111111-2222-4333-8444-555555555551';
    const defaultId = '11111111-2222-4333-8444-555555555552';

    await lists.upsertImportedList(skippedId, draft, { saveTypeIndex: false });
    expect(saveTypeIndexSpy).not.toHaveBeenCalled();

    await lists.ensureTypeIndex();
    expect(saveTypeIndexSpy).toHaveBeenCalledTimes(1);

    await lists.upsertImportedList(defaultId, draft);
    expect(saveTypeIndexSpy).toHaveBeenCalledTimes(2);

    expect((await lists.getList(skippedId))?.title).toBe(draft.title);
    expect((await lists.getList(defaultId))?.title).toBe(draft.title);
    saveTypeIndexSpy.mockRestore();
  });

  it('guards upsertImportedList and updateSyncMetadata against stale digests, deletions, and metadata drift', async () => {
    const id = '11111111-2222-4333-8444-555555555560';
    expect(lists.listRecordDigest(null)).toBeNull();

    const created = await lists.upsertImportedList(id, {
      ...draft,
      sync: { notePath: 'Idea Loom/a.md', lastKnownContentHash: 'hash-1', lastImportedAt: '2026-08-29T10:00:00.000Z' },
    }, {
      saveTypeIndex: false,
      expectedDigest: null,
      expectedNotePath: null,
      expectedContentHash: null,
    });
    expect(created.title).toBe(draft.title);

    const initialDigest = lists.listRecordDigest(created);
    expect(initialDigest).toBe(lists.listRecordDigest({ ...created, sync: { lastImportedAt: '2026-08-29T10:00:00.000Z', notePath: 'Idea Loom/a.md', lastKnownContentHash: 'hash-1' } }));

    // Stale expectedDigest: null cannot overwrite an existing record.
    const createConflict = await lists.upsertImportedList(id, { ...draft, title: 'Stale create' }, {
      saveTypeIndex: false,
      expectedDigest: null,
      expectedNotePath: null,
      expectedContentHash: null,
    });
    expect(createConflict).toEqual({ conflict: true, reason: 'record-created' });
    expect((await lists.getList(id))?.title).toBe(draft.title);

    // Local edit invalidates the previous digest for both upsert and rename metadata updates.
    const edited = await lists.updateList(id, { title: 'User edit' });
    expect(lists.listRecordDigest(edited)).not.toBe(initialDigest);

    const editConflict = await lists.upsertImportedList(id, { ...draft, title: 'Stale import' }, {
      saveTypeIndex: false,
      expectedDigest: initialDigest,
      expectedNotePath: 'Idea Loom/a.md',
      expectedContentHash: 'hash-1',
    });
    expect(editConflict).toEqual({ conflict: true, reason: 'record-changed' });
    expect((await lists.getList(id))?.title).toBe('User edit');

    const renameConflict = await lists.updateSyncMetadata(id, { notePath: 'Idea Loom/b.md' }, {
      expectedDigest: initialDigest,
      expectedNotePath: 'Idea Loom/a.md',
      expectedContentHash: 'hash-1',
    });
    expect(renameConflict).toEqual({ conflict: true, reason: 'record-changed' });
    expect((await lists.getList(id))?.sync?.notePath).toBe('Idea Loom/a.md');

    // Explicit path/hash guards also reject metadata drift without requiring expectedDigest.
    const pathConflict = await lists.updateSyncMetadata(id, { notePath: 'Idea Loom/c.md' }, {
      expectedNotePath: 'Idea Loom/other.md',
    });
    expect(pathConflict).toEqual({ conflict: true, reason: 'note-path-changed' });

    const hashConflict = await lists.upsertImportedList(id, { ...draft, title: 'Hash mismatch' }, {
      saveTypeIndex: false,
      expectedContentHash: 'hash-other',
    });
    expect(hashConflict).toEqual({ conflict: true, reason: 'content-hash-changed' });

    // Matching digest + metadata succeeds.
    const editedDigest = lists.listRecordDigest(edited);
    const renamed = await lists.updateSyncMetadata(id, { notePath: 'Idea Loom/b.md' }, {
      expectedDigest: editedDigest,
      expectedNotePath: 'Idea Loom/a.md',
      expectedContentHash: 'hash-1',
    });
    expect(renamed.sync.notePath).toBe('Idea Loom/b.md');

    // Deleting the record prevents upsert from resurrecting it and prevents rename metadata writes.
    const renamedDigest = lists.listRecordDigest(renamed);
    expect(await lists.deleteList(id)).toBe(true);

    const deleteUpsertConflict = await lists.upsertImportedList(id, { ...draft, title: 'Resurrected' }, {
      saveTypeIndex: false,
      expectedDigest: renamedDigest,
      expectedNotePath: 'Idea Loom/b.md',
      expectedContentHash: 'hash-1',
    });
    expect(deleteUpsertConflict).toEqual({ conflict: true, reason: 'record-deleted' });
    expect(await lists.getList(id)).toBeNull();

    const deleteRenameConflict = await lists.updateSyncMetadata(id, { notePath: 'Idea Loom/d.md' }, {
      expectedDigest: renamedDigest,
      expectedNotePath: 'Idea Loom/b.md',
      expectedContentHash: 'hash-1',
    });
    expect(deleteRenameConflict).toEqual({ conflict: true, reason: 'record-deleted' });
    expect(await lists.getList(id)).toBeNull();
  });
});

// #7261 — the type index's `config.settings` slot IS the user's vault binding,
// read-modify-written on every toggle. An unreadable index must reject the
// write rather than persist DEFAULT_SETTINGS over the binding.
describe('IdeaLoom settings against an unreadable index.json', () => {
  const indexPath = () => join(getTempRoot(), 'brain', 'idealoom-lists', 'index.json');
  const TRUNCATED = '{"schemaVersion": 1, "config": {"settings": {"obsidianVaultId": "vault-1", "enabled": true}';

  it('leaves the file byte-identical and does not persist shipped defaults', async () => {
    mkdirSync(dirname(indexPath()), { recursive: true });
    writeFileSync(indexPath(), TRUNCATED);

    await expect(lists.getSettings()).rejects.toThrow(/Unreadable JSON file/);
    await expect(lists.updateSettings({ autoSync: true })).rejects.toThrow(/Unreadable JSON file/);
    await expect(lists.ensureTypeIndex()).rejects.toThrow(/Unreadable JSON file/);
    await expect(lists.upsertImportedList(UNKNOWN_ID, draft)).rejects.toThrow(/Unreadable JSON file/);

    expect(readFileSync(indexPath(), 'utf8')).toBe(TRUNCATED);

    // Repairing the file restores normal behavior — the binding survived.
    writeFileSync(indexPath(), JSON.stringify({ schemaVersion: 1, type: 'idealoom-lists', config: { settings: { enabled: true, obsidianVaultId: 'vault-1', autoSync: false } } }));
    expect(await lists.updateSettings({ autoSync: true })).toEqual({ enabled: true, obsidianVaultId: 'vault-1', autoSync: true });
  });
});
