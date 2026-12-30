/**
 * A note renamed or moved in the vault, run through the real list store and the
 * real Obsidian service over a temporary data root and vault folder.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

var tempRoot;
function getTempRoot() {
  if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), 'idealoom-rename-test-'));
  return tempRoot;
}

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => getTempRoot() });
});

import * as lists from './idealoomLists.js';
import * as obsidian from './obsidian.js';
import { exportToObsidian, importFromObsidian } from './idealoomObsidian.js';

const RENAMED = 'Idea Loom/Archive/renamed.md';
let vaultPath;
let listId;
let originalPath;

// Local-change detection compares timestamps, so each user action gets its own.
const tick = () => vi.setSystemTime(Date.now() + 1000);
const noteFiles = () => readdirSync(join(vaultPath, 'Idea Loom'), { recursive: true })
  .filter((name) => name.endsWith('.md'));
const editList = async (ideas) => {
  tick();
  const { title, prompt, category, status } = await lists.getList(listId);
  await lists.updateList(listId, { title, prompt, category, status, ideas });
};
const renameNote = () => {
  mkdirSync(join(vaultPath, 'Idea Loom/Archive'), { recursive: true });
  renameSync(join(vaultPath, originalPath), join(vaultPath, RENAMED));
};
const editRenamedNote = () => {
  const file = join(vaultPath, RENAMED);
  writeFileSync(file, readFileSync(file, 'utf8').replace('1. First idea', '1. Vault edit'));
};

afterAll(() => {
  vi.useRealTimers();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vaultPath = mkdtempSync(join(getTempRoot(), 'vault-'));
  mkdirSync(join(vaultPath, 'Idea Loom'));
  const vault = await obsidian.addVault({ name: 'Example Vault', path: vaultPath });
  await lists.updateSettings({ enabled: true, obsidianVaultId: vault.id });
  for (const list of await lists.listLists()) await lists.deleteList(list.id);
  ({ id: listId } = await lists.createList({
    title: 'Example', prompt: 'What next?', category: 'product', status: 'draft', ideas: ['First idea'],
  }));
  tick();
  originalPath = (await exportToObsidian()).details.exported[0].notePath;
});

describe('IdeaLoom note renamed in the vault', () => {
  it('keeps local edits on import and exports them to the renamed note', async () => {
    renameNote();
    await editList(['First idea', 'Second idea']);
    tick();

    const imported = await importFromObsidian();

    expect(imported.counts).toMatchObject({ imported: 0, skipped: 1, missing: 0, conflicted: 0 });
    expect(imported.details.skipped[0]).toMatchObject({ reason: 'note-moved', path: RENAMED, id: listId });
    expect((await lists.getList(listId)).ideas).toEqual(['First idea', 'Second idea']);

    tick();
    expect((await exportToObsidian()).counts).toMatchObject({ exported: 1, missing: 0 });
    expect(noteFiles()).toEqual(['Archive/renamed.md']);
    expect(readFileSync(join(vaultPath, RENAMED), 'utf8')).toContain('2. Second idea');
  });

  it('reports a conflict when the renamed note and the list both changed', async () => {
    renameNote();
    editRenamedNote();
    await editList(['First idea', 'Second idea']);

    const result = await importFromObsidian();

    expect(result.counts).toMatchObject({ conflicted: 1, imported: 0 });
    expect((await lists.getList(listId)).ideas).toEqual(['First idea', 'Second idea']);
  });

  it('imports a renamed and edited note when the list has no local changes', async () => {
    renameNote();
    editRenamedNote();
    tick();

    const result = await importFromObsidian();

    expect(result.counts).toMatchObject({ imported: 1, conflicted: 0 });
    expect((await lists.getList(listId)).ideas).toEqual(['Vault edit']);
  });

  it('returns conflict instead of overwriting newer rename metadata during a paused rename import', async () => {
    renameNote();
    tick();

    const store = lists.ideaLoomListStore();
    const { queueRecordWrite } = store;
    const NEWER_PATH = 'Idea Loom/Archive/newer-rename.md';
    let intercepted = false;
    const spy = vi.spyOn(store, 'queueRecordWrite').mockImplementation(async (id, fn) => {
      if (!intercepted && id === listId) {
        intercepted = true;
        // Apply a newer rename before the paused import's queued write executes.
        await queueRecordWrite(id, async () => {
          const current = await store.loadOne(id);
          await store.saveOneNow(id, { ...current, sync: { ...current.sync, notePath: NEWER_PATH } });
        });
      }
      return queueRecordWrite(id, fn);
    });

    const result = await importFromObsidian();
    spy.mockRestore();

    expect(result.counts).toMatchObject({ conflicted: 1, skipped: 0, imported: 0 });
    expect(result.details.conflicted[0]).toMatchObject({ id: listId, path: RENAMED, reason: 'record-changed' });
    expect((await lists.getList(listId))?.sync?.notePath).toBe(NEWER_PATH);
  });

  it('returns conflict instead of reporting note-moved when a list is deleted during a paused rename import', async () => {
    renameNote();
    tick();

    const store = lists.ideaLoomListStore();
    const { queueRecordWrite } = store;
    let intercepted = false;
    const spy = vi.spyOn(store, 'queueRecordWrite').mockImplementation(async (id, fn) => {
      if (!intercepted && id === listId) {
        intercepted = true;
        await queueRecordWrite(id, () => store.deleteOneNow(id));
      }
      return queueRecordWrite(id, fn);
    });

    const result = await importFromObsidian();
    spy.mockRestore();

    expect(result.counts).toMatchObject({ conflicted: 1, skipped: 0, imported: 0 });
    expect(result.details.conflicted[0]).toMatchObject({ id: listId, path: RENAMED, reason: 'record-deleted' });
    expect(await lists.getList(listId)).toBeNull();
  });
});
