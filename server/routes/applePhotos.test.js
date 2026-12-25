import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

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
function photosWith(name, items) {
  const exported = [];
  photos.run = async (_cmd, args) => {
    const [first, dir, mode] = args.slice(args.indexOf('--') + 1);
    if (!dir) return ok([name, ...Object.keys(items)].join('\u001e'));
    exported.push(`${first}:${mode}`);
    const files = await items[first](mode);
    if (files.code) return files;
    for (const [file, bytes] of Object.entries(files)) await writeFile(join(dir, file), bytes);
    return ok(Object.keys(files)[0] ?? first);
  };
  return exported;
}

const finished = () => vi.waitFor(async () => {
  const { body } = await request(app).get(base);
  expect(body.run.running).toBe(false);
  return body.run;
});
const importAlbum = async (albumId = 'album-1') => {
  expect((await request(app).post(`${base}/import`).send({ albumId })).status).toBe(202);
  return finished();
};

const { platform } = process;
beforeEach(async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  photos.history = [];
  await mkdir(join(lazyTempDataRoot(PREFIX), 'images'), { recursive: true });
});
afterEach(() => Object.defineProperty(process, 'platform', { value: platform }));
afterAll(() => cleanupTempDataRoots());

describe('Apple Photos import', () => {
  it('lists albums with their folder and item count', async () => {
    photos.run = async () => ok('b\u001fTrips\u001fYears / 2024\u001f12\u001ea\u001fFavorites\u001f\u001f3\u001e');
    const { body } = await request(app).get(`${base}/albums`);
    expect(body.albums).toEqual([
      { id: 'a', name: 'Favorites', folder: '', count: 3 },
      { id: 'b', name: 'Trips', folder: 'Years / 2024', count: 12 },
    ]);
  });

  it('says where to allow access when macOS refuses, and refuses off a Mac', async () => {
    photos.run = async () => denied;
    const refused = await request(app).get(`${base}/albums`);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain('Automation');

    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect((await request(app).get(base)).body.supported).toBe(false);
    expect((await request(app).post(`${base}/import`).send({ albumId: 'album-1' })).status).toBe(400);
  });

  it('files an album into a user collection, and a second import adds only what is new', async () => {
    const items = {
      still: async () => ({ 'IMG_1.jpeg': await portrait() }),
      clip: async () => ({ 'IMG_2.mov': MP4 }),
      raw: async (mode) => (mode === 'rendered' ? {} : { 'IMG_3.heic': HEIC }),
    };
    photosWith('Lake Trip', items);
    const run = await importAlbum();
    expect(run).toMatchObject({ albumName: 'Lake Trip', total: 3, imported: 2, existing: 0, failed: 1, error: null });
    expect(photos.emitted).toContain('media:apple-photos:changed');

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
    items.added = async () => ({ 'IMG_4.jpeg': await portrait() });
    const exported = photosWith('Lake Trip', items);
    expect(await importAlbum()).toMatchObject({ collectionId: run.collectionId, imported: 1, existing: 2, failed: 0 });
    expect(exported).toEqual(['added:rendered']);
    expect((await getCollection(run.collectionId)).items).toHaveLength(3);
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
    photosWith('Garden', { one: async () => ({ 'a.jpg': await portrait() }), two: async () => denied, three: async () => denied });
    const run = await importAlbum('garden');
    expect(run).toMatchObject({ imported: 1, failed: 0 });
    expect(run.error).toContain('Automation');
    expect((await getCollection(run.collectionId)).items).toHaveLength(1);
  });

  it('cancels during an export, refuses a second import meanwhile, and creates no collection for an empty album', async () => {
    photosWith('Slow', { late: async () => ({}) });
    const read = photos.run;
    photos.run = (cmd, args, { signal }) => (args.length < 6 ? read(cmd, args) : new Promise((resolve) => {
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
