/**
 * Unified VaultIndex cache tests: cache hits across readers, in-flight build
 * deduplication, failed build cleanup, TTL expiry, and vault pruning.
 *
 * Kept separate from `obsidian.test.js` because this suite wraps `node:fs/promises`
 * and `../lib/icloudFile.js` with spies to assert exact disk walk and file read counts.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-obsidian-cache-');

const readdirSpy = vi.fn();
const readIfMaterializedSpy = vi.fn();

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual('node:fs/promises');
  readdirSpy.mockImplementation((...args) => actual.readdir(...args));
  return { ...actual, readdir: readdirSpy };
});

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: tempRoot });
});

vi.mock('../lib/icloudFile.js', async () => {
  const actual = await vi.importActual('../lib/icloudFile.js');
  readIfMaterializedSpy.mockImplementation((...args) => actual.readIfMaterialized(...args));
  return { ...actual, readIfMaterialized: readIfMaterializedSpy };
});

const { PATHS } = await import('../lib/fileUtils.js');
const {
  addVault,
  scanVault,
  getVaultFolders,
  getVaultTags,
  getVaultGraph,
  getNote,
  searchVaultMetadata,
  createNote,
  updateNote,
  editNote,
  deleteNote,
} = await import('./obsidian.js');

const VAULT_DIR = join(tempRoot, 'vault');
const VAULTS_JSON = join(PATHS.brain, 'obsidian-vaults.json');
let vaultId;

function resetSpiesToActual() {
  readdirSpy.mockClear();
  readIfMaterializedSpy.mockClear();
}

beforeEach(async () => {
  vi.restoreAllMocks();
  const actualFs = await vi.importActual('node:fs/promises');
  const actualIcloud = await vi.importActual('../lib/icloudFile.js');
  readdirSpy.mockReset().mockImplementation((...args) => actualFs.readdir(...args));
  readIfMaterializedSpy.mockReset().mockImplementation((...args) => actualIcloud.readIfMaterialized(...args));

  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(join(VAULT_DIR, '.obsidian'), { recursive: true });
  mkdirSync(join(VAULT_DIR, 'wiki'), { recursive: true });
  mkdirSync(join(VAULT_DIR, 'empty-dir'), { recursive: true });

  writeFileSync(join(VAULT_DIR, 'index.md'), '---\ntitle: Index Page\ntags: [home]\n---\n# Home\n[[wiki/guide]]\n');
  writeFileSync(join(VAULT_DIR, 'wiki', 'guide.md'), '---\ntags: [docs]\n---\n# Guide\nSee [[index]] #inline\n');

  const vault = await addVault({ name: 'Cache Vault', path: VAULT_DIR });
  vaultId = vault.id;
  resetSpiesToActual();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe('unified VaultIndex cache', () => {
  it('performs only one directory walk and one set of vault reads across all readers within TTL', async () => {
    const scan1 = await scanVault(vaultId);
    expect(scan1.total).toBe(2);

    // 3 directories walked: root, wiki, empty-dir; 2 markdown files read
    const initialDirReads = readdirSpy.mock.calls.length;
    const initialFileReads = readIfMaterializedSpy.mock.calls.length;
    expect(initialDirReads).toBe(3);
    expect(initialFileReads).toBe(2);

    // Subsequent calls within TTL reuse the cached index with zero extra directory walks
    const scan2 = await scanVault(vaultId, { folder: 'wiki' });
    const folders = await getVaultFolders(vaultId);
    const tags = await getVaultTags(vaultId);
    const tagPaths = await getVaultTags(vaultId, { tag: 'inline' });
    const graph = await getVaultGraph(vaultId);
    const search = await searchVaultMetadata('guide', 10);

    expect(scan2.notes.map(n => n.path)).toEqual(['wiki/guide.md']);
    expect(folders.folders).toEqual(['empty-dir', 'wiki']);
    expect(tags.total).toBe(3);
    expect(tagPaths.paths).toEqual(['wiki/guide.md']);
    expect(graph.totalNodes).toBe(2);
    expect(graph.totalEdges).toBe(2);
    expect(search.records.map(r => r.path)).toEqual(['wiki/guide.md']);

    expect(readdirSpy).toHaveBeenCalledTimes(initialDirReads);
    expect(readIfMaterializedSpy).toHaveBeenCalledTimes(initialFileReads);

    // getNote reads only the opened note from disk and serves backlinks from the warm index
    const note = await getNote(vaultId, 'wiki/guide.md', { includeBacklinks: true });
    expect(note.backlinks).toEqual([{ path: 'index.md', name: 'index' }]);
    expect(readdirSpy).toHaveBeenCalledTimes(initialDirReads);
    expect(readIfMaterializedSpy).toHaveBeenCalledTimes(initialFileReads + 1);
  });

  it('deduplicates concurrent index builds for the same vault', async () => {
    const [scan, folders, tags, graph, search, note] = await Promise.all([
      scanVault(vaultId),
      getVaultFolders(vaultId),
      getVaultTags(vaultId),
      getVaultGraph(vaultId),
      searchVaultMetadata('home', 10),
      getNote(vaultId, 'wiki/guide.md', { includeBacklinks: true }),
    ]);

    expect(scan.total).toBe(2);
    expect(folders.folders).toEqual(['empty-dir', 'wiki']);
    expect(tags.total).toBe(3);
    expect(graph.totalEdges).toBe(2);
    expect(search.records.map(r => r.path)).toEqual(['index.md']);
    expect(note.backlinks).toEqual([{ path: 'index.md', name: 'index' }]);

    // Exactly one directory walk (3 dirs) and one pass of vault reads (2 notes) + 1 direct read for getNote
    expect(readdirSpy).toHaveBeenCalledTimes(3);
    expect(readIfMaterializedSpy).toHaveBeenCalledTimes(3);
  });

  it('cleans up the cache entry when an index build throws so a subsequent retry succeeds', async () => {
    const actualFs = await vi.importActual('node:fs/promises');
    readdirSpy.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));

    await expect(scanVault(vaultId)).rejects.toMatchObject({ code: 'EACCES' });

    readdirSpy.mockImplementation((...args) => actualFs.readdir(...args));
    const retry = await scanVault(vaultId);
    expect(retry.total).toBe(2);
  });

  it('rebuilds the index after the 30-second TTL expires', async () => {
    const baseTime = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseTime);

    expect((await scanVault(vaultId)).total).toBe(2);
    expect(readdirSpy).toHaveBeenCalledTimes(3);

    // External edit written outside PortOS is invisible while TTL is warm
    writeFileSync(join(VAULT_DIR, 'external.md'), '# External');
    nowSpy.mockReturnValue(baseTime + 15_000);
    expect((await scanVault(vaultId)).total).toBe(2);
    expect(readdirSpy).toHaveBeenCalledTimes(3);

    // Past the 30s TTL, the index rebuilds and observes the external edit
    nowSpy.mockReturnValue(baseTime + 31_000);
    expect((await scanVault(vaultId)).total).toBe(3);
    expect(readdirSpy).toHaveBeenCalledTimes(6);
  });

  it('evicts the cache on createNote, updateNote, editNote, and deleteNote', async () => {
    await scanVault(vaultId);
    expect(readdirSpy).toHaveBeenCalledTimes(3);

    await createNote(vaultId, 'created.md', '# Created');
    expect((await scanVault(vaultId)).total).toBe(3);
    expect(readdirSpy).toHaveBeenCalledTimes(6);

    await updateNote(vaultId, 'created.md', '# Updated #fresh');
    expect((await getVaultTags(vaultId, { tag: 'fresh' })).paths).toEqual(['created.md']);
    expect(readdirSpy).toHaveBeenCalledTimes(9);

    await editNote(vaultId, 'created.md', (text) => `${text} #edited`);
    expect((await getVaultTags(vaultId, { tag: 'edited' })).paths).toEqual(['created.md']);
    expect(readdirSpy).toHaveBeenCalledTimes(12);

    await deleteNote(vaultId, 'created.md');
    expect((await scanVault(vaultId)).total).toBe(2);
    expect(readdirSpy).toHaveBeenCalledTimes(15);
  });

  it('prunes cache entries when a vault is repointed or removed', async () => {
    expect((await scanVault(vaultId)).notes.map(n => n.path).sort()).toEqual(['index.md', 'wiki/guide.md']);
    expect(readdirSpy).toHaveBeenCalledTimes(3);

    // Repoint the vault to a different directory
    const repointedDir = join(tempRoot, 'repointed-vault');
    mkdirSync(join(repointedDir, '.obsidian'), { recursive: true });
    writeFileSync(join(repointedDir, 'moved.md'), '# Moved');
    writeFileSync(VAULTS_JSON, JSON.stringify({
      vaults: [{ id: vaultId, name: 'Cache Vault', path: repointedDir, addedAt: new Date().toISOString() }]
    }));

    const repointedScan = await scanVault(vaultId);
    expect(repointedScan.notes.map(n => n.path)).toEqual(['moved.md']);
    expect(readdirSpy).toHaveBeenCalledTimes(4);

    // Remove the vault from configuration
    writeFileSync(VAULTS_JSON, JSON.stringify({ vaults: [] }));
    expect(await scanVault(vaultId)).toEqual({ error: 'VAULT_NOT_FOUND' });
  });
});
