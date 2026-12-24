import { mkdir, rm, statfs, symlink, writeFile } from 'node:fs/promises';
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
// The sync keeps 10 GiB free on the archive volume; report that here, never the host's real free space.
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal(),
  statfs: vi.fn(async () => ({ bsize: 4096, bavail: 2 ** 30 })),
}));
vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal(),
  setTimeout: async (_delay, _value, { signal } = {}) => signal?.throwIfAborted(),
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

it('syncs source metadata and saves a poster and MP4 on the instance, not in the browser', async () => {
  const transport = globalThis.fetch;
  const id = 'public-test-187';
  const jpeg = Buffer.from('ffd8ffe00000000000000000ffd9', 'hex');
  const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex');
  const baseUrl = 'https://publicfootagearchive.com';
  const binary = (body, mime) => new Response(body, { headers: { 'Content-Type': mime, 'Content-Length': String(body.length) } });
  const origin = vi.fn(async (url, options) => {
    if (new URL(url).hostname === '127.0.0.1') return transport(url, options);
    expect(options.redirect).toBe('error');
    const clip = { id, length: 4, caption: 'A wave rolls onto a beach', from: 2 };
    switch (url) {
      case `${baseUrl}/data/about.json`: return Response.json({ shots: 3782 });
      case `${baseUrl}/data/films.json`: return Response.json([{ title: 'Ocean', item: 'gov.archives.arc.1234', shots: [clip] }]);
      case `${baseUrl}/api/shot?in=&id=${id}`: return Response.json({ shot: { ...clip, rights: 'Public domain: a work of the US government' } });
      case `${baseUrl}/media/${id}.jpg`: return binary(jpeg, 'image/jpeg');
      case `${baseUrl}/download/${id}`: return binary(mp4, 'video/mp4');
      default: throw new Error(`Unexpected source request: ${url}`);
    }
  });
  vi.stubGlobal('fetch', origin);
  const { drainDetachedWrites } = await import('../lib/fileWriteQueue.js');
  try {
    await request(app).put(`${base}/manifest`).send({ ...manifest, shots: [] });
    const started = await request(app).post(`${base}/sync`).send({ kind: 'catalog' });
    expect(started.status).toBe(202);
    await drainDetachedWrites();
    const list = await request(app).get(`${base}?q=beach`);
    expect(list.body).toMatchObject({ catalogCount: 1, indexedCount: 1, reportedCount: 3782, items: [{
      id, posterUrl: `${base}/${id}/poster`, sourceUrl: 'https://catalog.archives.gov/id/1234',
    }] });
    expect(list.body.items[0]).not.toHaveProperty('sourceStartSeconds');
    expect((await request(app).get(`${base}/${id}/poster`)).headers['content-type']).toBe('image/jpeg');
    expect((await request(app).post(`${base}/sync`).send({ kind: 'video', id })).status).toBe(202);
    await drainDetachedWrites();
    expect((await request(app).get(`${base}/sync`)).body.sync).toMatchObject({ status: 'complete', saved: 1 });
    expect((await request(app).get(`${base}/${id}/video`).set('Range', 'bytes=4-7')).body.toString()).toBe('ftyp');
    await request(app).post(`${base}/sync`).send({ kind: 'video', id });
    await drainDetachedWrites();
    expect(origin.mock.calls.filter(([url]) => url === `${baseUrl}/download/${id}`)).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('pauses the sync and downloads nothing when the archive volume is low on space', async () => {
  const transport = globalThis.fetch;
  const origin = vi.fn(async (url, options) => {
    if (new URL(url).hostname === '127.0.0.1') return transport(url, options);
    // The rights check comes before the space check; no media request may follow.
    if (url.includes('/api/shot?')) return Response.json({ shot: { id: shot.id, rights: 'Public domain: a work of the US government' } });
    throw new Error(`Unexpected source request: ${url}`);
  });
  vi.stubGlobal('fetch', origin);
  vi.mocked(statfs).mockResolvedValueOnce({ bsize: 4096, bavail: 1024 });
  const { drainDetachedWrites } = await import('../lib/fileWriteQueue.js');
  try {
    await rm(join(media(), `${shot.id}.mp4`), { force: true });
    await importFixture();
    expect((await request(app).post(`${base}/sync`).send({ kind: 'video', id: shot.id })).status).toBe(202);
    await drainDetachedWrites();
    expect((await request(app).get(`${base}/sync`)).body.sync.error).toContain('keep at least 10 GiB free');
    expect(origin.mock.calls.filter(([url]) => /\/(download|media)\//.test(url) && new URL(url).hostname !== '127.0.0.1')).toHaveLength(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('discovers new unique IDs from the random browse feed and stops when it matches the reported count', async () => {
  const transport = globalThis.fetch;
  const first = { id: 'browse-1', length: 5, caption: 'An empty beach' };
  const second = { id: 'browse-2', length: 5, caption: 'A harbor' };
  let calls = 0;
  vi.stubGlobal('fetch', async (url, options) => {
    if (new URL(url).hostname === '127.0.0.1') return transport(url, options);
    switch (new URL(url).pathname) {
      case '/data/about.json': return Response.json({ shots: 2 });
      case '/data/films.json': return Response.json([{ title: 'Ocean', shots: [first] }]);
      case '/api/search': return Response.json(++calls === 1 ? [first] : [first, second]);
      default: throw new Error(`Unexpected source request: ${url}`);
    }
  });
  const { drainDetachedWrites } = await import('../lib/fileWriteQueue.js');
  try {
    await request(app).put(`${base}/manifest`).send({ ...manifest, shots: [{ ...shot, id: first.id, visualNotes: 'Keep this note' }] });
    expect((await request(app).post(`${base}/sync`).send({ kind: 'discover' })).status).toBe(202);
    await drainDetachedWrites();
    expect((await request(app).get(`${base}/sync`)).body.sync).toMatchObject({ status: 'complete', saved: 1, done: 2, total: 2 });
    const list = (await request(app).get(base)).body;
    expect(list).toMatchObject({ catalogCount: 2, localCount: 0, indexedCount: 2, items: [
      { id: first.id, visualNotes: 'Keep this note' }, { id: second.id, title: second.caption },
    ] });
    expect(calls).toBe(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('serves stored posters and clips without reading the manifest; empty files and malformed ids are refused', async () => {
  await writeFile(join(PATHS.data, 'footage-archive', 'public-footage.json'), '{not json');
  await writeFile(join(media(), `${shot.id}.mp4`), Buffer.from('0123456789'));
  await writeFile(join(media(), `${shot.id}.jpg`), Buffer.from('jpeg'));
  await writeFile(join(media(), 'empty-1.mp4'), '');
  expect((await request(app).get(`${base}/${shot.id}/video`)).status).toBe(200);
  expect((await request(app).get(`${base}/${shot.id}/poster`)).status).toBe(200);
  expect((await request(app).get(`${base}/empty-1/video`)).status).toBe(404);
  expect((await request(app).get(`${base}/Bad.Id/video`)).status).toBe(400);
  expect((await request(app).get(`${base}/..%2Fsecret/poster`)).status).toBe(400);
});
