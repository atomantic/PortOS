import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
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
const { recordEvents, registerSubscriptionAdapter, __resetSubscriptionAdapter } = await import('../sharing/recordEvents.js');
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
  const subscribed = vi.fn();
  const updated = vi.fn();
  const invalidated = vi.fn();
  registerSubscriptionAdapter({ autoSubscribeRecordToAllPeers: subscribed });
  recordEvents.on('updated', updated);
  recordEvents.on('invalidated', invalidated);
  try {
    expect(await publishFilmCollection(source, id, new Map())).toMatchObject({ id });
    const bytes = await readFile(join(directory, 'index.json'), 'utf8');
    expect(JSON.parse(bytes)).toMatchObject({ id, name: 'Fictional' });
    expect(await publishFilmCollection(source, id, new Map())).toMatchObject({ id });
    expect(await readFile(join(directory, 'index.json'), 'utf8')).toBe(bytes);
    expect(subscribed).not.toHaveBeenCalled();
    expect(updated).not.toHaveBeenCalled();
    expect(invalidated).toHaveBeenCalledWith({ recordKind: 'mediaCollection', recordId: id });
  } finally {
    recordEvents.off('updated', updated);
    recordEvents.off('invalidated', invalidated);
    __resetSubscriptionAdapter();
  }
});

it('refuses a conflicting destination for a duplicate-content image identity', async () => {
  const digest = createHash('sha256').update('fictional').digest('hex');
  const first = `film-${digest}.png`;
  const second = `film-${digest}-${createHash('sha256').update('second.png').digest('hex')}.png`;
  await mkdir(PATHS.images, { recursive: true });
  await writeFile(join(PATHS.images, first), 'fictional');
  await writeFile(join(PATHS.images, second), 'existing unrelated image');
  const source = sanitizeCollection({ id: 'source', name: 'Fictional', items: [
    { kind: 'image', ref: 'first.png' }, { kind: 'image', ref: 'second.png' },
  ], createdAt: '2026-01-01T00:00:00.000Z' });
  const entry = { filename: first, sha256: digest, size: 9 };
  const published = new Map([['images\u0000first.png', entry], ['images\u0000second.png', entry]]);
  await expect(publishFilmCollection(source, '00000000-0000-4000-8000-000000000003', published)).rejects.toMatchObject({ code: 'FILM_BUNDLE_CONFLICT' });
  expect(await readFile(join(PATHS.images, second), 'utf8')).toBe('existing unrelated image');
});
