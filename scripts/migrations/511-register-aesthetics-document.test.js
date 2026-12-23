import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './511-register-aesthetics-document.js';

let rootDir;
afterEach(async () => {
  if (rootDir) await rm(rootDir, { recursive: true, force: true });
  rootDir = null;
});

const twin = (file) => join(rootDir, 'data/digital-twin', file);

async function setup({ meta, aesthetics = '# Aesthetic Preferences\n\nQuiet colors.' }) {
  rootDir = await mkdtemp(join(tmpdir(), 'portos-aesthetics-'));
  await mkdir(join(rootDir, 'data/digital-twin'), { recursive: true });
  if (meta !== undefined) await writeFile(twin('meta.json'), typeof meta === 'string' ? meta : JSON.stringify(meta));
  if (aesthetics !== null) await writeFile(twin('AESTHETICS.md'), aesthetics);
}
const readMeta = () => readFile(twin('meta.json'), 'utf-8');

describe('511-register-aesthetics-document', () => {
  it('lists the file once and writes nothing on a second run', async () => {
    await setup({ meta: { documents: [{ id: 'a', filename: 'SOUL.md' }], settings: { keep: true } } });
    // Peer sync compares this stamp, so an old file must not look newly written.
    const written = new Date('2026-01-02T03:04:05.000Z');
    await utimes(twin('AESTHETICS.md'), written, written);
    expect(await migration.up({ rootDir })).toEqual({ registered: true });
    const first = await readMeta();
    const meta = JSON.parse(first);
    expect(meta.settings).toEqual({ keep: true });
    expect(meta.documents.filter((d) => d.filename === 'AESTHETICS.md')).toEqual([expect.objectContaining({
      title: 'Aesthetic Preferences', category: 'creative', enabled: true, priority: 30, createdAt: written.toISOString(),
    })]);
    expect(await migration.up({ rootDir })).toEqual({ registered: false });
    expect(await readMeta()).toBe(first);
  });

  it.each([
    ['a deleted document', { meta: { documents: [], deletedDocuments: [{ filename: 'AESTHETICS.md', deletedAt: '2026-01-01T00:00:00.000Z' }] } }],
    ['a blank file', { meta: { documents: [] }, aesthetics: '  \n' }],
    ['a missing file', { meta: { documents: [] }, aesthetics: null }],
    ['an unreadable meta.json', { meta: '{ not json' }],
  ])('leaves meta.json untouched for %s', async (_, options) => {
    await setup(options);
    const before = await readMeta();
    expect(await migration.up({ rootDir })).toEqual({ registered: false });
    expect(await readMeta()).toBe(before);
  });

  it('does not create a missing meta.json', async () => {
    await setup({});
    expect(await migration.up({ rootDir })).toEqual({ registered: false });
    await expect(readMeta()).rejects.toThrow('ENOENT');
  });
});
