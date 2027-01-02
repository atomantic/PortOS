import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { pinPlatform, request } from '../lib/testHelper.js';

const PREFIX = 'portos-apple-photos-';
const photos = vi.hoisted(() => ({ run: null, history: [], emitted: [] }));

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-apple-photos-') }));
vi.mock('../lib/runCliBounded.js', async (importOriginal) => ({
  ...(await importOriginal()),
  runCliBounded: vi.fn((cmd, args, options) => photos.run(cmd, args, options)),
}));
vi.mock('../services/socketIo.js', () => ({ emitToOperators: (event) => photos.emitted.push(event) }));
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => 'inst-a', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../services/mediaAssetIndex/index.js', () => ({ indexImage: vi.fn() }));
vi.mock('../services/videoGen/history.js', () => ({ loadHistory: async () => photos.history }));
vi.mock('../services/videoUpload.js', async (importOriginal) => ({
  detectVideoContainer: (await importOriginal()).detectVideoContainer,
  saveUploadedGalleryVideoFile: vi.fn(async (_path, name, { generation }) => {
    const row = { id: `upload-${photos.history.length}`, title: name, ...generation };
    photos.history.push(row);
    return row;
  }),
}));

const { default: router } = await import('./applePhotos.js');
const { createCollection, getCollection, listCollections, updateCollection } = await import('../services/mediaCollections.js');

const app = express();
app.use(express.json());
app.use('/api/media/apple-photos', router);
app.use(errorMiddleware);
const base = '/api/media/apple-photos';

const ok = (stdout) => ({ code: 0, stdout: `${stdout}\n`, stderr: '' });
const denied = { code: 1, stdout: '', stderr: 'execution error: Not authorized to send Apple events to Photos. (-1743)' };
const MP4 = Buffer.from('\0\0\0\x18ftypisom\0\0\0\0', 'latin1');
const HEIC = Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1');
const portrait = () => sharp({ create: { width: 40, height: 20, channels: 3, background: '#336699' } })
  .withExif({ IFD0: { Make: 'Camera' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();

// Stands in for Photos: an album name, and what exporting each item id writes.
// Each item may be a function(mode) (filename defaults to `${id}.jpg`) or `{ filename, export }`.
function photosWith(name, items, { sandboxExhausted = false } = {}) {
  const exported = [];
  const entries = Object.fromEntries(Object.entries(items).map(([id, spec]) => [
    id,
    typeof spec === 'function' ? { filename: `${id}.jpg`, export: spec } : spec,
  ]));
  photos.run = async (cmd, args) => {
    if (cmd === '/usr/bin/log') {
      const lines = [
        'Filtering the log data using "process == "Photos" AND composedMessage CONTAINS "sandbox_extension_consume failed: 12""',
        'Skipping info and debug messages, pass --info and/or --debug to include.',
        'Timestamp               Ty Process[PID:TID]',
      ];
      if (sandboxExhausted) {
        lines.push('2026-01-01 12:00:00.000 E  Photos[123:456] [com.apple.libsystem.sandbox:] sandbox_extension_consume failed: 12 (Cannot allocate memory)');
      }
      return ok(lines.join('\n'));
    }
    const rest = args.slice(args.indexOf('--') + 1);
    if (rest.length === 1) {
      const rows = Object.entries(entries).map(([id, { filename }]) => `${id}\u001f${filename}`);
      return ok([name, ...rows].join('\u001e'));
    }
    const [dir, mode, ...ids] = rest;
    exported.push({ dir, mode, ids });
    for (const id of ids) {
      const files = await entries[id].export(mode);
      if (files.code) return files;
      for (const [file, bytes] of Object.entries(files)) await writeFile(join(dir, file), bytes);
    }
    return ok('');
  };
  return exported;
}

const expectedStagingDir = () => join(lazyTempDataRoot(PREFIX), 'cache', 'apple-photos-export');

const finished = () => vi.waitFor(async () => {
  const { body } = await request(app).get(base);
  expect(body.run.running).toBe(false);
  return body.run;
});
const importAlbum = async (albumId = 'album-1') => {
  expect((await request(app).post(`${base}/import`).send({ albumId })).status).toBe(202);
  return finished();
};

let restorePlatform;
beforeEach(async () => {
  restorePlatform = pinPlatform('darwin');
  photos.history = [];
  await mkdir(join(lazyTempDataRoot(PREFIX), 'images'), { recursive: true });
});
afterEach(() => restorePlatform());
afterAll(() => cleanupTempDataRoots());

describe('Apple Photos import', () => {
  it('lists albums with their folder', async () => {
    photos.run = async () => ok('b\u001fTrips\u001fYears / 2024\u001ea\u001fFavorites\u001f\u001e');
    const { body } = await request(app).get(`${base}/albums`);
    expect(body.albums).toEqual([
      { id: 'a', name: 'Favorites', folder: '' },
      { id: 'b', name: 'Trips', folder: 'Years / 2024' },
    ]);
  });

  it('says where to allow access when macOS refuses, and refuses off a Mac', async () => {
    photos.run = async () => denied;
    const refused = await request(app).get(`${base}/albums`);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain('Automation');

    const restore = pinPlatform('linux');
    try {
      expect((await request(app).get(base)).body.supported).toBe(false);
      expect((await request(app).post(`${base}/import`).send({ albumId: 'album-1' })).status).toBe(400);
    } finally { restore(); }
  });

  it('files an album into a user collection, reuses one staging dir, and a second import adds only what is new', async () => {
    const items = {
      still: { filename: 'IMG_1.HEIC', export: async () => ({ 'IMG_1.jpeg': await portrait() }) },
      clip: { filename: 'IMG_2.mov', export: async () => ({ 'IMG_2.mov': MP4 }) },
      raw: { filename: 'IMG_3.heic', export: async (mode) => (mode === 'rendered' ? {} : { 'IMG_3.heic': HEIC }) },
    };
    const firstExported = photosWith('Lake Trip', items);
    const run = await importAlbum();
    expect(run).toMatchObject({ albumName: 'Lake Trip', total: 3, imported: 2, existing: 0, failed: 1, error: null });
    expect(photos.emitted).toContain('media:apple-photos:changed');
    expect(firstExported).toEqual([
      { dir: expectedStagingDir(), mode: 'rendered', ids: ['still', 'clip', 'raw'] },
      { dir: expectedStagingDir(), mode: 'originals', ids: ['raw'] },
    ]);
    expect(await readdir(expectedStagingDir())).toEqual([]);

    const collection = await getCollection(run.collectionId);
    expect(collection).toMatchObject({ name: 'Lake Trip', source: 'user' });
    const image = collection.items.find((item) => item.kind === 'image').ref;
    expect(collection.items).toHaveLength(2);
    // Turned upright, without the camera's metadata.
    const saved = await sharp(join(lazyTempDataRoot(PREFIX), 'images', image)).metadata();
    expect(saved).toMatchObject({ format: 'jpeg', width: 20, height: 40 });
    expect(saved.exif).toBeUndefined();
    expect((await readdir(join(lazyTempDataRoot(PREFIX), 'images'))).some((file) => file.endsWith('.tmp'))).toBe(false);

    delete items.raw;
    items.added = { filename: 'IMG_4.jpeg', export: async () => ({ 'IMG_4.jpeg': await portrait() }) };
    const exported = photosWith('Lake Trip', items);
    expect(await importAlbum()).toMatchObject({ collectionId: run.collectionId, imported: 1, existing: 2, failed: 0 });
    expect(exported).toEqual([{ dir: expectedStagingDir(), mode: 'rendered', ids: ['added'] }]);
    expect(await readdir(expectedStagingDir())).toEqual([]);
    expect((await getCollection(run.collectionId)).items).toHaveLength(3);
  });

  it('separates items with the same filename stem into distinct batches', async () => {
    const exported = photosWith('Duplicates', {
      first: { filename: 'IMG_1.HEIC', export: async () => ({ 'IMG_1.jpeg': await portrait() }) },
      second: { filename: 'IMG_1.JPG', export: async () => ({ 'IMG_1.jpeg': await portrait() }) },
    });
    const run = await importAlbum('duplicates');
    expect(run).toMatchObject({ total: 2, imported: 2, existing: 0, failed: 0, error: null });
    expect(exported).toEqual([
      { dir: expectedStagingDir(), mode: 'rendered', ids: ['first'] },
      { dir: expectedStagingDir(), mode: 'rendered', ids: ['second'] },
    ]);
    expect((await getCollection(run.collectionId)).items).toHaveLength(2);
  });

  it('falls back to individual exports when a batch AppleScript call errors', async () => {
    const notFound = { code: 1, stdout: '', stderr: 'execution error: Photos got an error: Can’t get media item id "gone". (-1728)' };
    const exported = photosWith('Partial Error', {
      a: async () => ({ 'a.jpg': await portrait() }),
      gone: async () => notFound,
      b: async () => ({ 'b.jpg': await portrait() }),
    });
    const run = await importAlbum('partial-error');
    expect(run).toMatchObject({ total: 3, imported: 2, failed: 1, error: null });
    expect(exported.map(({ mode, ids }) => ({ mode, ids }))).toEqual([
      { mode: 'rendered', ids: ['a', 'gone', 'b'] },
      { mode: 'rendered', ids: ['a'] },
      { mode: 'rendered', ids: ['gone'] },
      { mode: 'rendered', ids: ['b'] },
    ]);
    expect((await getCollection(run.collectionId)).items).toHaveLength(2);
  });

  it('falls back to single-item rendered export when a batch writes an unexpected filename', async () => {
    const exported = photosWith('Renamed', {
      'ren-1': { filename: 'IMG_1.HEIC', export: async () => ({ 'IMG_1.jpeg': await portrait() }) },
      'ren-2': { filename: 'IMG_2.HEIC', export: async () => ({ 'DIFFERENT_NAME.jpeg': await portrait() }) },
    });
    const run = await importAlbum('renamed');
    expect(run).toMatchObject({ total: 2, imported: 2, failed: 0, error: null });
    expect(exported.map(({ mode, ids }) => ({ mode, ids }))).toEqual([
      { mode: 'rendered', ids: ['ren-1', 'ren-2'] },
      { mode: 'rendered', ids: ['ren-2'] },
    ]);
    expect(await readdir(expectedStagingDir())).toEqual([]);
    expect((await getCollection(run.collectionId)).items).toHaveLength(2);
  });

  it('stops early and advises restarting Photos when macOS reports sandbox exhaustion', async () => {
    const exported = photosWith('Huge', {
      'huge-1': { filename: 'a.jpg', export: async () => ({ 'a.jpg': await portrait() }) },
      'huge-2': { filename: 'a.heic', export: async () => ({}) },
      'huge-3': { filename: 'b.jpg', export: async () => ({}) },
    }, { sandboxExhausted: true });
    const run = await importAlbum('huge');
    expect(run).toMatchObject({ total: 3, imported: 1, failed: 0 });
    expect(run.error).toContain('Quit and reopen Photos');
    expect(exported.map(({ mode, ids }) => ({ mode, ids }))).toEqual([
      { mode: 'rendered', ids: ['huge-1'] },
      { mode: 'rendered', ids: ['huge-2', 'huge-3'] },
      { mode: 'originals', ids: ['huge-2'] },
    ]);
    expect((await getCollection(run.collectionId)).items).toHaveLength(1);
  });

  it('gives each album its own collection, and finds it again after either is renamed', async () => {
    const unrelated = await createCollection({ name: 'Summer' });
    const item = (id) => ({ [id]: async () => ({ 'a.jpg': await portrait() }) });
    photosWith('Summer', item('beach'));
    const first = await importAlbum('folder-a/summer');
    photosWith('Summer', item('hills'));
    const second = await importAlbum('folder-b/summer');
    expect((await getCollection(unrelated.id)).items).toEqual([]);
    expect((await getCollection(first.collectionId)).name).toBe('Summer (2)');
    expect((await getCollection(second.collectionId)).name).toBe('Summer (3)');

    await updateCollection(first.collectionId, { name: 'Beach days' });
    photosWith('Summer by the sea', { ...item('beach'), ...item('dunes') });
    expect(await importAlbum('folder-a/summer')).toMatchObject({ collectionId: first.collectionId, imported: 1, existing: 1 });
    const kept = await getCollection(first.collectionId);
    expect(kept).toMatchObject({ name: 'Beach days' });
    expect(kept.items).toHaveLength(2);
  });

  it('keeps what was imported when macOS access is withdrawn part way', async () => {
    photosWith('Garden', {
      'garden-1': { filename: 'a.jpg', export: async () => ({ 'a.jpg': await portrait() }) },
      'garden-2': { filename: 'a.heic', export: async () => denied },
      'garden-3': { filename: 'c.jpg', export: async () => denied },
    });
    const run = await importAlbum('garden');
    expect(run).toMatchObject({ imported: 1, failed: 0 });
    expect(run.error).toContain('Automation');
    expect((await getCollection(run.collectionId)).items).toHaveLength(1);
  });

  it('cancels during an export, refuses a second import meanwhile, and creates no collection for an empty album', async () => {
    photosWith('Slow', { late: async () => ({}) });
    const read = photos.run;
    photos.run = (cmd, args, { signal }) => (cmd !== '/usr/bin/osascript' || args.slice(args.indexOf('--') + 1).length < 3
      ? read(cmd, args)
      : new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ code: -1, stdout: '', stderr: 'timed out' }));
      }));
    const { body } = await request(app).post(`${base}/import`).send({ albumId: 'slow' });
    await vi.waitFor(async () => expect((await request(app).get(base)).body.run.total).toBe(1));
    expect((await request(app).post(`${base}/import`).send({ albumId: 'album-1' })).status).toBe(409);
    expect((await request(app).post(`${base}/cancel`).send({ runId: body.run.runId })).status).toBe(202);
    expect(await finished()).toMatchObject({ canceled: true, imported: 0, failed: 0, error: null });
    expect((await request(app).post(`${base}/cancel`).send({})).status).toBe(404);

    const before = (await listCollections()).length;
    await createCollection({ name: 'Unrelated' });
    photosWith('Nothing', {});
    expect((await importAlbum('empty')).error).toContain('empty');
    expect(await listCollections()).toHaveLength(before + 1);
  });
});
