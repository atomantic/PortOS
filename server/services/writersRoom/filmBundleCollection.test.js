import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-film-collection-' });
vi.mock('../../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../../lib/paths.js', async original => makeProxy(await original()));
vi.mock('../instances.js', async original => mockNoPeers(await original()));
vi.mock('../sharing/peerSync.js', async original => mockNoPeerSync(await original()));
const { PATHS } = await import('../../lib/fileUtils.js');
const { sanitizeCollection } = await import('../mediaCollections/collectionStore.js');
const { publishFilmCollection } = await import('./filmBundleCollection.js');
afterAll(cleanup);

it('refuses a corrupt pre-existing collection without replacing its bytes', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const directory = join(PATHS.data, 'media-collections', id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'index.json'), 'unrelated invalid data');
  const source = sanitizeCollection({ id: 'source', name: 'Fictional', items: [], createdAt: '2026-01-01T00:00:00.000Z' });
  await expect(publishFilmCollection(source, id, new Map())).rejects.toMatchObject({ code: 'FILM_BUNDLE_CONFLICT' });
  expect(await readFile(join(directory, 'index.json'), 'utf8')).toBe('unrelated invalid data');
});

it('resumes an empty claimed directory and reuses the complete record on retry', async () => {
  const id = '00000000-0000-4000-8000-000000000002';
  const directory = join(PATHS.data, 'media-collections', id);
  await mkdir(directory, { recursive: true });
  const source = sanitizeCollection({ id: 'source', name: 'Fictional', items: [], createdAt: '2026-01-01T00:00:00.000Z' });
  expect(await publishFilmCollection(source, id, new Map())).toBe(id);
  const bytes = await readFile(join(directory, 'index.json'), 'utf8');
  expect(JSON.parse(bytes)).toMatchObject({ id, name: 'Fictional' });
  expect(await publishFilmCollection(source, id, new Map())).toBe(id);
  expect(await readFile(join(directory, 'index.json'), 'utf8')).toBe(bytes);
});
