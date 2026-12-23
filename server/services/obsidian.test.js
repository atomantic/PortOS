/**
 * `upsertNote` — the "write a note whether or not it already exists" adapter
 * primitive both vault mirrors (Daily Log, YouTube ingest) go through.
 *
 * Exercised against a REAL temp vault rather than mocked `createNote`/
 * `updateNote`: the whole point of the helper is the ordering rule between
 * those two (createNote refuses an existing file, updateNote refuses a missing
 * one), and a test that stubs both would only re-assert the order it was handed.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { homedir } from 'os';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync } from 'fs';
import { join, isAbsolute } from 'path';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// obsidian.js captures PATHS.brain at module load for its vaults file, so the
// root is fixed for the whole file and per-test isolation comes from wiping the
// dir in beforeEach.
const tempRoot = createTempDataRoot('portos-obsidian-');

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: tempRoot });
});

const {
  addVault,
  getVaults,
  scanVault,
  searchVaultMetadata,
  getVaultTags,
  getVaultGraph,
  upsertNote,
  getNote,
  createNote,
  updateNote,
  deleteNote,
  detectVaults,
  DEFAULT_ICLOUD_OBSIDIAN,
} = await import('./obsidian.js');

const VAULT_DIR = join(tempRoot, 'vault');
let vaultId;

beforeEach(async () => {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(join(VAULT_DIR, '.obsidian'), { recursive: true });
  const vault = await addVault({ name: 'Test Vault', path: VAULT_DIR });
  vaultId = vault.id;
});

afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe('obsidian.addVault', () => {
  it('preserves concurrent registrations and rejects a racing duplicate path', async () => {
    const second = join(tempRoot, 'second-vault');
    const third = join(tempRoot, 'third-vault');
    mkdirSync(second);
    mkdirSync(third);

    const [, , duplicate] = await Promise.all([
      addVault({ path: second }),
      addVault({ path: third }),
      addVault({ path: second }),
    ]);

    expect(duplicate).toMatchObject({ error: 'DUPLICATE_PATH' });
    expect((await getVaults()).map(({ path }) => path)).toEqual([VAULT_DIR, second, third]);
  });
});

describe('obsidian.upsertNote', () => {
  it('creates the note when it does not exist yet, including missing folders', async () => {
    const path = 'Consumed/YouTube/note.md';
    expect(await upsertNote(vaultId, path, '# hello')).toBe(path);
    expect(readFileSync(join(VAULT_DIR, path), 'utf-8')).toBe('# hello');
  });

  it('overwrites the note when it already exists', async () => {
    const path = 'Daily Log/2026-04-17.md';
    await upsertNote(vaultId, path, 'first');
    expect(await upsertNote(vaultId, path, 'second')).toBe(path);
    expect(readFileSync(join(VAULT_DIR, path), 'utf-8')).toBe('second');
    // One note, not two — the create fallback must not have forked a duplicate.
    expect(await getNote(vaultId, path)).toMatchObject({ content: 'second' });
  });

  it('no-ops (rather than erroring) when the vault folder is gone', async () => {
    rmSync(VAULT_DIR, { recursive: true, force: true });
    expect(await upsertNote(vaultId, 'note.md', 'x')).toBeNull();
  });

  it('no-ops for an unknown vault id', async () => {
    expect(await upsertNote('does-not-exist', 'note.md', 'x')).toBeNull();
  });

  it('refuses a path that escapes the vault', async () => {
    expect(await upsertNote(vaultId, '../escaped.md', 'x')).toBeNull();
    expect(existsSync(join(tempRoot, 'escaped.md'))).toBe(false);
  });

  it('leaves an existing note untouched when the write is refused', async () => {
    // A path that resolves inside the vault stays writable; the guard above must
    // not be so broad that ordinary nested paths start failing.
    writeFileSync(join(VAULT_DIR, 'keep.md'), 'original');
    await upsertNote(vaultId, '../escaped.md', 'x');
    expect(readFileSync(join(VAULT_DIR, 'keep.md'), 'utf-8')).toBe('original');
  });
});

// #9007: a remote caller that had already registered an existing host
// directory as a vault (e.g. the home directory) must not be able to use note
// CRUD to read/overwrite/delete anything outside the `.md` notes the scanner
// itself recognizes.
describe('obsidian note CRUD extension enforcement (#9007)', () => {
  it('createNote rejects a fully out-of-vault path and creates no directories', async () => {
    const result = await createNote(vaultId, '../newdir/escaped.md', 'x');
    expect(result).toMatchObject({ error: 'INVALID_PATH' });
    expect(existsSync(join(tempRoot, 'newdir'))).toBe(false);
  });

  it('getNote returns the markdown once as content, not duplicated as body', async () => {
    writeFileSync(join(VAULT_DIR, 'fm.md'), '---\ntitle: T\n---\n\nhello');
    const note = await getNote(vaultId, 'fm.md');
    expect(note.content).toBe('---\ntitle: T\n---\n\nhello');
    expect(note.frontmatter).toEqual({ title: 'T' });
    expect(note).not.toHaveProperty('body');
  });

  it('getNote/updateNote/deleteNote refuse a non-.md path even when the file exists', async () => {
    writeFileSync(join(VAULT_DIR, 'secret.env'), 'API_KEY=x');

    expect(await getNote(vaultId, 'secret.env')).toMatchObject({ error: 'INVALID_PATH' });
    expect(await updateNote(vaultId, 'secret.env', 'y')).toMatchObject({ error: 'INVALID_PATH' });
    expect(await deleteNote(vaultId, 'secret.env')).toMatchObject({ error: 'INVALID_PATH' });

    // Untouched: neither the read nor the write/delete attempt changed it.
    expect(readFileSync(join(VAULT_DIR, 'secret.env'), 'utf-8')).toBe('API_KEY=x');
  });

  it('still serves ordinary .md notes after the extension check is added', async () => {
    writeFileSync(join(VAULT_DIR, 'ok.md'), 'hello');
    expect(await getNote(vaultId, 'ok.md')).toMatchObject({ content: 'hello' });
  });

  it('createNote refuses to create directories through an existing in-vault symlink that escapes it', async () => {
    const outsideDir = join(tempRoot, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(VAULT_DIR, 'linked'));

    const result = await createNote(vaultId, 'linked/newdir/escaped.md', 'x');
    expect(result).toMatchObject({ error: 'INVALID_PATH' });
    // The escaping segment must never have been created on the far side of
    // the symlink — this is the directory-creation-through-a-mid-path-symlink
    // case a single recursive `ensureDir(fullDirString)` cannot see (#9007).
    expect(existsSync(join(outsideDir, 'newdir'))).toBe(false);
  });
});

describe('DEFAULT_ICLOUD_OBSIDIAN & detectVaults', () => {
  it('DEFAULT_ICLOUD_OBSIDIAN resolves using os.homedir() as an absolute path', () => {
    expect(DEFAULT_ICLOUD_OBSIDIAN).toBe(
      join(homedir(), 'Library/Mobile Documents/iCloud~md~obsidian/Documents')
    );
    expect(isAbsolute(DEFAULT_ICLOUD_OBSIDIAN)).toBe(true);
  });

  it('detectVaults returns empty array when directory does not exist', async () => {
    const missing = join(tempRoot, 'non-existent-dir');
    expect(await detectVaults(missing)).toEqual([]);
  });

  it('detectVaults discovers directories containing .obsidian', async () => {
    const base = join(tempRoot, 'mock-icloud');
    const validVault = join(base, 'VaultOne');
    const notAVault = join(base, 'PlainFolder');
    const dotFolder = join(base, '.hidden');

    mkdirSync(join(validVault, '.obsidian'), { recursive: true });
    mkdirSync(notAVault, { recursive: true });
    mkdirSync(join(dotFolder, '.obsidian'), { recursive: true });

    const detected = await detectVaults(base);
    expect(detected).toEqual([
      { name: 'VaultOne', path: validVault },
    ]);
  });
});

describe('obsidian.scanVault metadata prefix', () => {
  it('parses frontmatter/tags from the same 2048-code-unit window as a full read, incl. multibyte', async () => {
    // 3-byte chars push the tag past the 2048-unit boundary only if bytes were mis-sliced.
    const pad = '漢'.repeat(2100);
    writeFileSync(join(VAULT_DIR, 'multi.md'), `---\ntitle: x\n---\n#early ${pad} #late-beyond-window ${'y'.repeat(50_000)}`);
    writeFileSync(join(VAULT_DIR, 'short.md'), '#tiny');
    const { notes, total } = await scanVault(vaultId);
    expect(total).toBe(2);
    const multi = notes.find((n) => n.name === 'multi');
    expect(multi.hasFrontmatter).toBe(true);
    expect(multi.tags).toContain('early');
    expect(multi.tags).not.toContain('late-beyond-window');
    expect(multi.size).toBeGreaterThan(50_000);
    expect(notes.find((n) => n.name === 'short').tags).toContain('tiny');
  });
});

describe('palette note metadata search', () => {
  it('finds saved titles, paths and headings across vaults and refreshes after writes', async () => {
    const wiki = join(VAULT_DIR, 'wiki');
    const other = join(tempRoot, 'another-vault');
    mkdirSync(wiki);
    mkdirSync(other);
    const second = await addVault({ path: other });
    writeFileSync(join(wiki, 'Example #1.md'),
      `---\ntitle: Example title\n---\n${'unindexed prose\n'.repeat(300)}\n## Example heading ##\n`);
    writeFileSync(join(other, 'Example #1.md'), '## Example heading\n\nSetext heading\n===\n\n~~~md\n# Fenced example\n~~~\n');
    expect((await searchVaultMetadata('example heading', 5)).records.map(({ vaultId, folder }) => [vaultId, folder])).toEqual([
      [vaultId, 'wiki'], [second.id, ''],
    ]);
    expect((await searchVaultMetadata('example title', 5)).records).toMatchObject([{ path: 'wiki/Example #1.md', title: 'Example title' }]);
    expect((await searchVaultMetadata('wiki/example #1.md', 5)).records).toHaveLength(1);
    expect((await searchVaultMetadata('setext heading', 5)).records).toMatchObject([{ vaultId: second.id }]);
    expect((await searchVaultMetadata('fenced example', 5)).records).toEqual([]);
    expect((await searchVaultMetadata('unindexed prose', 5)).records).toEqual([]);

    await updateNote(vaultId, 'wiki/Example #1.md', '# Changed heading');
    expect((await searchVaultMetadata('changed heading', 5)).records).toMatchObject([{ vaultId }]);
    await deleteNote(vaultId, 'wiki/Example #1.md');
    expect((await searchVaultMetadata('changed heading', 5)).records).toEqual([]);

    rmSync(other, { recursive: true });
    await createNote(vaultId, 'fresh.md', '# New heading');
    expect((await searchVaultMetadata('new heading', 1)).records).toMatchObject([{ vaultId, path: 'fresh.md' }]);
  });
});

describe('Wiki vault operations', () => {
  it('finds both frontmatter and late inline tags by vault-relative path', async () => {
    await createNote(vaultId, 'wiki/sources/source.md', '---\ntags: [research]\n---\n# Source');
    await createNote(vaultId, 'raw/capture.md', `${'text '.repeat(500)}#research`);
    await createNote(vaultId, 'wiki/sources/other.md', '#researching');

    const scan = await scanVault(vaultId);
    expect(scan.notes.find(note => note.path === 'raw/capture.md').tags).toEqual([]);
    const result = await getVaultTags(vaultId, { tag: 'research' });
    expect(result.paths.sort()).toEqual(['raw/capture.md', 'wiki/sources/source.md']);
    expect(await getVaultTags(vaultId)).toMatchObject({ tags: [{ tag: 'research', count: 2 }, { tag: 'researching', count: 1 }] });
  });

  it('allows only one concurrent creation and preserves the winning content', async () => {
    const path = 'wiki/concepts/new.md';
    const results = await Promise.all([createNote(vaultId, path, 'first'), createNote(vaultId, path, 'second')]);
    const created = results.filter(result => result.path === path);
    expect(created).toHaveLength(1);
    expect(results.find(result => result.error)).toMatchObject({ error: 'NOTE_EXISTS' });
    expect((await getNote(vaultId, path)).content).toBe(created[0].content);
  });
});

describe('wikilink resolution', () => {
  const write = (path, content) => writeFileSync(join(VAULT_DIR, path), content);
  const targetsOf = async source => (await getVaultGraph(vaultId)).edges
    .filter(edge => edge.source === source).map(edge => edge.target).sort();
  const backlinksOf = async path => (await getNote(vaultId, path)).backlinks.map(link => link.path).sort();

  it('resolves titles, aliases and slug filenames for the graph, backlinks and scan', async () => {
    write('source.md', '[[Lantern Field Guide]] [[lantern-guide]] [[Harbor Ledger|ledger]] [[Page Title]] [[Nowhere]]');
    write('lantern-guide.md', '---\ntitle: "Lantern Field Guide"\n---\n');
    write('ledger.md', '---\naliases:\n  - Harbor Ledger\n---\n');
    write('page-title.md', '---\ntype: page\n---\n\n# Page Title\n');

    // A title and a filename naming one page make one edge; a missing page none.
    expect(await targetsOf('source.md')).toEqual(['lantern-guide.md', 'ledger.md', 'page-title.md']);
    for (const path of ['lantern-guide.md', 'ledger.md', 'page-title.md']) {
      expect(await backlinksOf(path)).toEqual(['source.md']);
    }
    const scan = await scanVault(vaultId);
    expect(scan.notes.find(note => note.name === 'lantern-guide').title).toBe('Lantern Field Guide');
    expect(scan.notes.find(note => note.name === 'ledger').aliases).toEqual(['Harbor Ledger']);
  });

  it('prefers an exact filename over another page title', async () => {
    write('source.md', '[[Atlas]]');
    write('atlas.md', 'body');
    write('a-other.md', '---\ntitle: Atlas\n---\n');

    expect(await targetsOf('source.md')).toEqual(['atlas.md']);
    expect(await backlinksOf('atlas.md')).toEqual(['source.md']);
    expect(await backlinksOf('a-other.md')).toEqual([]);
  });
});
