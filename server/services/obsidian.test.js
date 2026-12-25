/**
 * The Obsidian adapter against a REAL temp vault, including `editNote`, the
 * write both vault mirrors (Daily Log, YouTube ingest) go through.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { homedir } from 'node:os';
import { mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, linkSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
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
  editNote,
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

describe('the dates of a note that PortOS writes', () => {
  it.runIf(process.platform === 'darwin').each([
    ['updateNote', () => updateNote(vaultId, 'note.md', 'After')],
    ['editNote', () => editNote(vaultId, 'note.md', () => 'After')],
  ])('%s keeps the creation date and moves the modification date', async (_name, write) => {
    const file = join(VAULT_DIR, 'note.md');
    writeFileSync(file, 'Before');
    const created = new Date('2020-01-02T03:04:05.000Z');
    utimesSync(file, created, created);
    expect(statSync(file).birthtimeMs).toBe(created.getTime());

    await write();

    expect(readFileSync(file, 'utf8')).toBe('After');
    expect(statSync(file).birthtimeMs).toBe(created.getTime());
    expect(Date.now() - statSync(file).mtimeMs).toBeLessThan(60_000);
  });
});

describe('obsidian.updateNote on the version that was opened', () => {
  const file = (path) => join(VAULT_DIR, path);

  it('leaves a note alone that changed on disk after it was opened', async () => {
    writeFileSync(file('note.md'), 'Opened');
    const opened = await getNote(vaultId, 'note.md');
    writeFileSync(file('note.md'), 'Opened\n\nAdded in Obsidian');

    const result = await updateNote(vaultId, 'note.md', 'Opened and edited', { ifMatch: opened.contentHash });

    expect(result).toMatchObject({ error: 'NOTE_CHANGED' });
    expect(readFileSync(file('note.md'), 'utf-8')).toBe('Opened\n\nAdded in Obsidian');
  });

  it('saves again and again from the version each save returns, starting with a new note', async () => {
    const created = await createNote(vaultId, 'note.md', 'One');
    const second = await updateNote(vaultId, 'note.md', 'Two', { ifMatch: created.contentHash });
    const third = await updateNote(vaultId, 'note.md', 'Three', { ifMatch: second.contentHash });
    expect(third).toMatchObject({ content: 'Three' });
    expect(readFileSync(file('note.md'), 'utf-8')).toBe('Three');
  });

  it('does not take a new timestamp for a change', async () => {
    writeFileSync(file('note.md'), 'Opened');
    const opened = await getNote(vaultId, 'note.md');
    utimesSync(file('note.md'), new Date(), new Date(Date.now() + 60_000));
    expect(await updateNote(vaultId, 'note.md', 'Edited', { ifMatch: opened.contentHash })).toMatchObject({ content: 'Edited' });
  });

  it('accepts the same save again when its answer was lost', async () => {
    writeFileSync(file('note.md'), 'Opened');
    const { contentHash: ifMatch } = await getNote(vaultId, 'note.md');
    await updateNote(vaultId, 'note.md', 'Edited', { ifMatch });
    expect(await updateNote(vaultId, 'note.md', 'Edited', { ifMatch })).toMatchObject({ content: 'Edited' });
  });

  it('replaces a note in one step, also one with a very long name', async () => {
    const path = `${'long title '.repeat(21)}.md`;
    writeFileSync(file(path), 'Before');
    // The other link to the file still sees the old text: the note was replaced, not emptied and written again.
    linkSync(file(path), file('link.md'));
    expect(await updateNote(vaultId, path, 'After')).toMatchObject({ content: 'After' });
    expect(readFileSync(file('link.md'), 'utf-8')).toBe('Before');
    expect(readdirSync(VAULT_DIR).sort()).toEqual(['.obsidian', 'link.md', path]);
  });
});

describe('obsidian.editNote', () => {
  const put = (path, content) => editNote(vaultId, path, () => content);

  it('creates the note when it does not exist yet, including missing folders', async () => {
    const path = 'Consumed/YouTube/note.md';
    expect(await put(path, '# hello')).toBe(true);
    expect(readFileSync(join(VAULT_DIR, path), 'utf-8')).toBe('# hello');
  });

  it('hands an existing note to the edit and writes the result', async () => {
    const path = 'Daily Log/2026-04-17.md';
    await put(path, 'first');
    expect(await editNote(vaultId, path, (note) => `${note} second`)).toBe(true);
    expect(await getNote(vaultId, path)).toMatchObject({ content: 'first second' });
  });

  it('no-ops (rather than erroring) when the vault folder is gone', async () => {
    rmSync(VAULT_DIR, { recursive: true, force: true });
    expect(await put('note.md', 'x')).toBe(false);
  });

  it('no-ops for an unknown vault id', async () => {
    expect(await editNote('does-not-exist', 'note.md', () => 'x')).toBe(false);
  });

  it('refuses a path that escapes the vault', async () => {
    expect(await put('../escaped.md', 'x')).toBe(false);
    expect(existsSync(join(tempRoot, 'escaped.md'))).toBe(false);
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

describe('vault index write invalidation', () => {
  it('immediately reflects createNote, updateNote, editNote, and deleteNote across scan, folders, tags, graph, and backlinks', async () => {
    await createNote(vaultId, 'target.md', '---\ntags: [core]\n---\n# Target');
    // Warm the vault index across readers
    expect((await scanVault(vaultId)).total).toBe(1);
    expect((await getVaultTags(vaultId)).tags).toEqual([{ tag: 'core', count: 1 }]);
    expect((await getNote(vaultId, 'target.md')).backlinks).toEqual([]);

    // createNote in a new folder with a tag and wikilink to target.md
    await createNote(vaultId, 'projects/linker.md', '# Linker\n#alpha [[target]]');
    expect((await scanVault(vaultId)).total).toBe(2);
    expect((await scanVault(vaultId, { folder: 'projects' })).notes.map(n => n.path)).toEqual(['projects/linker.md']);
    expect((await getVaultTags(vaultId, { tag: 'alpha' })).paths).toEqual(['projects/linker.md']);
    expect((await getVaultGraph(vaultId)).edges).toEqual([{ source: 'projects/linker.md', target: 'target.md' }]);
    expect((await getNote(vaultId, 'target.md')).backlinks).toEqual([{ path: 'projects/linker.md', name: 'linker' }]);

    // updateNote changes tag and removes wikilink
    await updateNote(vaultId, 'projects/linker.md', '# Linker\n#beta');
    expect((await getVaultTags(vaultId, { tag: 'alpha' })).paths).toEqual([]);
    expect((await getVaultTags(vaultId, { tag: 'beta' })).paths).toEqual(['projects/linker.md']);
    expect((await getVaultGraph(vaultId)).edges).toEqual([]);
    expect((await getNote(vaultId, 'target.md')).backlinks).toEqual([]);

    // editNote restores wikilink and adds a tag
    expect(await editNote(vaultId, 'projects/linker.md', (text) => `${text}\n#gamma [[target]]`)).toBe(true);
    expect((await getVaultTags(vaultId, { tag: 'gamma' })).paths).toEqual(['projects/linker.md']);
    expect((await getNote(vaultId, 'target.md')).backlinks).toEqual([{ path: 'projects/linker.md', name: 'linker' }]);

    // deleteNote removes note from scan, tags, graph, and backlinks
    expect(await deleteNote(vaultId, 'projects/linker.md')).toBe(true);
    expect((await scanVault(vaultId)).notes.map(n => n.path)).toEqual(['target.md']);
    expect((await getVaultTags(vaultId, { tag: 'gamma' })).paths).toEqual([]);
    expect((await getNote(vaultId, 'target.md')).backlinks).toEqual([]);
  });
});
