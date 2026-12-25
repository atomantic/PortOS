/**
 * Unified VaultIndex cache tests: cache hits across readers, in-flight build
 * deduplication, failed build cleanup, TTL expiry, and vault pruning.
 *
 * Kept separate from `obsidian.test.js` because this suite wraps `node:fs/promises`
 * and `../lib/icloudFile.js` with spies to assert exact disk walk and file read counts.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-obsidian-cache-');

const readdirSpy = vi.fn();
const statSpy = vi.fn();
const readIfMaterializedSpy = vi.fn();

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual('node:fs/promises');
  readdirSpy.mockImplementation((...args) => actual.readdir(...args));
  statSpy.mockImplementation((...args) => actual.stat(...args));
  return { ...actual, readdir: readdirSpy, stat: statSpy };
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
  statSpy.mockClear();
  readIfMaterializedSpy.mockClear();
}

beforeEach(async () => {
  vi.restoreAllMocks();
  const actualFs = await vi.importActual('node:fs/promises');
  const actualIcloud = await vi.importActual('../lib/icloudFile.js');
  readdirSpy.mockReset().mockImplementation((...args) => actualFs.readdir(...args));
  statSpy.mockReset().mockImplementation((...args) => actualFs.stat(...args));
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

  it('uses a cheap directory-only walk for cold getVaultFolders without reading markdown files', async () => {
    const coldFolders = await getVaultFolders(vaultId);
    expect(coldFolders.folders).toEqual(['empty-dir', 'wiki']);
    // Cold folder listing walks directories only (3 dirs) and reads zero markdown files or file stats
    expect(readdirSpy).toHaveBeenCalledTimes(3);
    expect(readIfMaterializedSpy).toHaveBeenCalledTimes(0);
    expect(statSpy).toHaveBeenCalledTimes(0);

    // Once a full reader warms the index, getVaultFolders reuses it with zero extra readdir calls
    await scanVault(vaultId);
    const warmDirReads = readdirSpy.mock.calls.length;
    const warmFileReads = readIfMaterializedSpy.mock.calls.length;
    const warmFolders = await getVaultFolders(vaultId);
    expect(warmFolders.folders).toEqual(['empty-dir', 'wiki']);
    expect(readdirSpy).toHaveBeenCalledTimes(warmDirReads);
    expect(readIfMaterializedSpy).toHaveBeenCalledTimes(warmFileReads);
  });

  it('preserves 2048-unit prefix-scan metadata for scanVault while using full frontmatter for tags, graph, backlinks, and search', async () => {
    const padding = 'x'.repeat(2100);
    writeFileSync(
      join(VAULT_DIR, 'long-fm.md'),
      `---\ntitle: Long Frontmatter Note\naliases:\n  - Long Alias\ntags: [long-fm-tag]\ndescription: ${padding}\n---\n# Deep Heading\nBody #late-body-tag\n`
    );
    writeFileSync(
      join(VAULT_DIR, 'linker.md'),
      '---\ntags: [ref]\n---\nLinks to [[Long Alias]]\n'
    );

    const scan = await scanVault(vaultId);
    const scannedLong = scan.notes.find(n => n.path === 'long-fm.md');
    // Closing `---` is past 2048 code units, matching historical prefix-scan behavior
    expect(scannedLong.hasFrontmatter).toBe(false);
    expect(scannedLong.title).toBeNull();
    expect(scannedLong.aliases).toEqual([]);
    expect(scannedLong.tags).toEqual([]);

    // Full-file readers still see full frontmatter title, aliases, tags, and headings
    const tags = await getVaultTags(vaultId);
    expect(tags.tags.map(t => t.tag)).toEqual(expect.arrayContaining(['long-fm-tag', 'late-body-tag']));

    const graph = await getVaultGraph(vaultId);
    expect(graph.edges).toContainEqual({ source: 'linker.md', target: 'long-fm.md' });

    const note = await getNote(vaultId, 'long-fm.md', { includeBacklinks: true });
    expect(note.backlinks).toEqual([{ path: 'linker.md', name: 'linker' }]);

    const search = await searchVaultMetadata('long frontmatter note', 10);
    expect(search.records.map(r => r.path)).toEqual(['long-fm.md']);
  });

  it('propagates non-eviction read errors to strict readers while searchVaultMetadata returns partial failedRead and cold getVaultFolders succeeds', async () => {
    const actualIcloud = await vi.importActual('../lib/icloudFile.js');
    readIfMaterializedSpy.mockImplementation((filePath, opts) => {
      if (filePath.endsWith('guide.md')) {
        return Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
      }
      return actualIcloud.readIfMaterialized(filePath, opts);
    });

    await expect(scanVault(vaultId)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(getVaultTags(vaultId)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(getVaultGraph(vaultId)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(getNote(vaultId, 'index.md', { includeBacklinks: true })).rejects.toMatchObject({ code: 'EACCES' });

    // searchVaultMetadata preserves partial results + failedRead
    const search = await searchVaultMetadata('home', 10);
    expect(search.records.map(r => r.path)).toEqual(['index.md']);
    expect(search.failedRead).toMatchObject({ reason: { code: 'EACCES' } });

    // Cold getVaultFolders does not read markdown files, so a file read error does not break it
    const folders = await getVaultFolders(vaultId);
    expect(folders.folders).toEqual(['empty-dir', 'wiki']);

    // Failed build was not cached, so recovery succeeds immediately once readable
    readIfMaterializedSpy.mockImplementation((...args) => actualIcloud.readIfMaterialized(...args));
    expect((await scanVault(vaultId)).total).toBe(2);
  });

  it('propagates stat errors to strict readers while searchVaultMetadata returns partial failedRead', async () => {
    const actualFs = await vi.importActual('node:fs/promises');
    statSpy.mockImplementation((filePath, ...rest) => {
      if (typeof filePath === 'string' && filePath.endsWith('guide.md')) {
        return Promise.reject(Object.assign(new Error('i/o error'), { code: 'EIO' }));
      }
      return actualFs.stat(filePath, ...rest);
    });

    await expect(scanVault(vaultId)).rejects.toMatchObject({ code: 'EIO' });
    await expect(getVaultTags(vaultId)).rejects.toMatchObject({ code: 'EIO' });
    await expect(getVaultGraph(vaultId)).rejects.toMatchObject({ code: 'EIO' });
    await expect(getNote(vaultId, 'index.md', { includeBacklinks: true })).rejects.toMatchObject({ code: 'EIO' });

    const search = await searchVaultMetadata('home', 10);
    expect(search.records.map(r => r.path)).toEqual(['index.md']);
    expect(search.failedRead).toMatchObject({ reason: { code: 'EIO' } });

    // Recovery succeeds immediately once stat succeeds
    statSpy.mockImplementation((...args) => actualFs.stat(...args));
    expect((await scanVault(vaultId)).total).toBe(2);
  });

  it('propagates inaccessible subdirectory readdir errors to strict readers and getVaultFolders while searchVaultMetadata returns partial failedRead', async () => {
    const actualFs = await vi.importActual('node:fs/promises');
    readdirSpy.mockImplementation((dirPath, ...rest) => {
      if (typeof dirPath === 'string' && basename(dirPath) === 'wiki') {
        return Promise.reject(Object.assign(new Error('subdir denied'), { code: 'EACCES' }));
      }
      return actualFs.readdir(dirPath, ...rest);
    });

    await expect(scanVault(vaultId)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(getVaultTags(vaultId)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(getVaultGraph(vaultId)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(getVaultFolders(vaultId)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(getNote(vaultId, 'index.md', { includeBacklinks: true })).rejects.toMatchObject({ code: 'EACCES' });

    const search = await searchVaultMetadata('home', 10);
    expect(search.records.map(r => r.path)).toEqual(['index.md']);
    expect(search.failedRead).toMatchObject({ reason: { code: 'EACCES' } });

    // Recovery succeeds immediately once the subdirectory is readable again
    readdirSpy.mockImplementation((...args) => actualFs.readdir(...args));
    expect((await scanVault(vaultId)).total).toBe(2);
    expect((await getVaultFolders(vaultId)).folders).toEqual(['empty-dir', 'wiki']);
  });

  it('reserves evicted note path identities so another note alias cannot hijack links', async () => {
    const actualIcloud = await vi.importActual('../lib/icloudFile.js');
    writeFileSync(join(VAULT_DIR, 'impostor.md'), '---\naliases: [guide]\n---\n# Impostor\n');
    writeFileSync(join(VAULT_DIR, 'index.md'), '---\ntitle: Index Page\n---\nSee [[guide]]\n');

    readIfMaterializedSpy.mockImplementation((filePath, opts) => {
      if (filePath.endsWith('guide.md')) {
        return Promise.reject(Object.assign(new Error('evicted'), { code: 'ICLOUD_NOT_MATERIALIZED' }));
      }
      return actualIcloud.readIfMaterialized(filePath, opts);
    });

    const graph = await getVaultGraph(vaultId);
    expect(graph.skippedUnavailable).toBe(1);
    expect(graph.edges).toEqual([]);

    const impostor = await getNote(vaultId, 'impostor.md', { includeBacklinks: true });
    expect(impostor.backlinks).toEqual([]);
  });

  it('uses a prefix-only, folder-scoped cold scan for scanVault({ folder }) so unrelated unreadable notes do not block healthy folders', async () => {
    const actualIcloud = await vi.importActual('../lib/icloudFile.js');
    const actualFs = await vi.importActual('node:fs/promises');
    mkdirSync(join(VAULT_DIR, 'other'), { recursive: true });
    writeFileSync(join(VAULT_DIR, 'other', 'broken.md'), '# Broken\n');

    readIfMaterializedSpy.mockImplementation((filePath, opts) => {
      if (basename(filePath) === 'index.md' || basename(filePath) === 'broken.md') {
        return Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
      }
      return actualIcloud.readIfMaterialized(filePath, opts);
    });
    readdirSpy.mockImplementation((dirPath, ...rest) => {
      if (typeof dirPath === 'string' && basename(dirPath) === 'other') {
        return Promise.reject(Object.assign(new Error('other dir denied'), { code: 'EACCES' }));
      }
      return actualFs.readdir(dirPath, ...rest);
    });

    // Cold folder-scoped scan skips unrelated dirs/notes and reads only the 8KB prefix for wiki/guide.md
    const result = await scanVault(vaultId, { folder: 'wiki' });
    expect(result.notes.map(n => n.path)).toEqual(['wiki/guide.md']);
    expect(result.total).toBe(1);
    expect(result.skippedUnavailable).toBe(0);

    // Only root and wiki were walked (empty-dir and other were skipped)
    expect(readdirSpy).toHaveBeenCalledTimes(2);
    // Only wiki/guide.md was read, using the prefixBytes window
    expect(readIfMaterializedSpy).toHaveBeenCalledTimes(1);
    expect(readIfMaterializedSpy).toHaveBeenCalledWith(
      join(VAULT_DIR, 'wiki', 'guide.md'),
      expect.objectContaining({ prefixBytes: 2048 * 4 })
    );

    // An unreadable note inside the requested folder still propagates its error
    readIfMaterializedSpy.mockImplementation((filePath, opts) => {
      if (basename(filePath) === 'guide.md') {
        return Promise.reject(Object.assign(new Error('wiki denied'), { code: 'EACCES' }));
      }
      return actualIcloud.readIfMaterialized(filePath, opts);
    });
    await expect(scanVault(vaultId, { folder: 'wiki' })).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('allows scanVault({ folder }) to succeed when sharing an in-flight full build that hits an unrelated unreadable note', async () => {
    const actualIcloud = await vi.importActual('../lib/icloudFile.js');
    readIfMaterializedSpy.mockImplementation((filePath, opts) => {
      if (basename(filePath) === 'index.md') {
        return Promise.reject(Object.assign(new Error('root note denied'), { code: 'EACCES' }));
      }
      return actualIcloud.readIfMaterialized(filePath, opts);
    });

    const [search, folderScan] = await Promise.all([
      searchVaultMetadata('guide', 10),
      scanVault(vaultId, { folder: 'wiki' }),
    ]);

    expect(search.records.map(r => r.path)).toEqual(['wiki/guide.md']);
    expect(search.failedRead).toMatchObject({ reason: { code: 'EACCES' } });
    expect(folderScan.notes.map(n => n.path)).toEqual(['wiki/guide.md']);
    expect(folderScan.total).toBe(1);
  });
});
