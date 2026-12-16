import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';
import footageArchive from './footageArchive.js';
import { saveUploadedGalleryVideoFile } from '../services/videoUpload.js';

vi.mock('../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-footage-archive-'),
}));
vi.mock('../services/videoUpload.js', () => ({ saveUploadedGalleryVideoFile: vi.fn() }));
afterAll(cleanupTempDataRoots);

const { PATHS } = await import('../lib/paths.js');
const app = express();
app.use(express.json());
app.use('/api/media/archive', footageArchive);
app.use(errorMiddleware);

const base = '/api/media/archive';
const shot = {
  id: 'factory-1', title: 'Factory wide shot', durationSeconds: 19,
  collection: 'Factories', description: 'Workers loading carts',
  visualNotes: 'Locked-off low angle', tags: ['Machinery'],
  sourceUrl: 'https://catalog.archives.gov/id/123',
  rights: 'public-domain', credit: 'Courtesy: National Archives and Records Administration',
};
const second = {
  ...shot, id: 'factory-2', title: 'River crossing', durationSeconds: 4,
  collection: 'Rivers', rights: 'review-needed',
};
const manifest = { version: 1, source: 'public-footage', shots: [shot, second] };
const media = () => join(PATHS.data, 'footage-archive', 'media');
const importFixture = () => request(app).put(`${base}/manifest`).send(manifest);

beforeEach(async () => {
  await mkdir(media(), { recursive: true });
});

it('labels the minimal shipped sample and indexes it without contacting upstream', async () => {
  const transport = globalThis.fetch;
  const fetchSpy = vi.fn((url, ...args) => {
    expect(new URL(url).hostname).toBe('127.0.0.1');
    return transport(url, ...args);
  });
  vi.stubGlobal('fetch', fetchSpy);
  try {
    const res = await request(app).get(`${base}?q=industrial`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ starter: true, total: 1, catalogCount: 1 });
    expect(res.body.items[0]).not.toHaveProperty('localVideoUrl');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('indexes imported tags and notes with collection, rights and duration filters', async () => {
  expect((await importFixture()).body).toEqual({ count: 2 });
  const exported = await request(app).get(`${base}/manifest`);
  expect(exported.headers['content-disposition']).toContain('public-footage.json');
  expect(exported.body).toEqual(manifest);
  const res = await request(app).get(`${base}?q=machinery+locked-off&collection=Factories&minDuration=10&rights=public-domain&limit=1`);
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ starter: false, total: 1, catalogCount: 2, limit: 1, items: [{ id: shot.id }] });
  const paged = await request(app).get(`${base}?offset=1&limit=1`);
  expect(paged.body).toMatchObject({ offset: 1, total: 2, items: [{ id: second.id }] });
});

it('rejects duplicate IDs, path components, and unsafe links without replacing the catalog', async () => {
  await importFixture();
  for (const shots of [[shot, shot], [{ ...shot, id: '../private' }], [{ ...shot, sourceUrl: 'javascript:alert(1)' }]]) {
    expect((await request(app).put(`${base}/manifest`).send({ ...manifest, shots })).status).toBe(400);
  }
  expect((await request(app).get(base)).body.catalogCount).toBe(2);
});

it('plays local files with range requests; cannot expose arbitrary or symlinked files', async () => {
  await importFixture();
  const bytes = Buffer.from('0123456789');
  await writeFile(join(media(), `${shot.id}.mp4`), bytes);
  await symlink(join(media(), `${shot.id}.mp4`), join(media(), `${second.id}.mp4`));
  const list = await request(app).get(`${base}?local=1`);
  expect(list.body.localCount).toBe(1);
  expect(list.body.items).toEqual([expect.objectContaining({ id: shot.id, localVideoUrl: `${base}/${shot.id}/video` })]);
  const clip = await request(app).get(`${base}/${shot.id}/video`).set('Range', 'bytes=0-3');
  expect(clip.status).toBe(206);
  expect(clip.headers['content-range']).toBe('bytes 0-3/10');
  expect(clip.headers['content-type']).toMatch(/^video\/mp4/);
  expect((await request(app).get(`${base}/${second.id}/video`)).status).toBe(404);
  expect((await request(app).get(`${base}/ghost/video`)).status).toBe(404);
});

it('copies a local clip into the existing gallery importer with provenance', async () => {
  await importFixture();
  await writeFile(join(media(), `${shot.id}.mp4`), 'fixture');
  vi.mocked(saveUploadedGalleryVideoFile).mockResolvedValueOnce({ id: 'upload-example' });
  const res = await request(app).post(`${base}/${shot.id}/gallery-copy`);
  expect(res.status).toBe(201);
  expect(res.body).toEqual({ id: 'upload-example' });
  expect(saveUploadedGalleryVideoFile).toHaveBeenCalledWith(join(media(), `${shot.id}.mp4`), shot.title,
    { archiveSource: expect.objectContaining({ id: shot.id, sourceUrl: shot.sourceUrl, credit: shot.credit, rights: shot.rights }) });
});
