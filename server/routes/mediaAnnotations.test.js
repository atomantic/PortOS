import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorEvents, errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Real mediaAnnotations service (annotation store on disk) over a temp data root.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-media-annotations-') }));
afterAll(cleanupTempDataRoots);

// Annotations are keyed by the local instance id; the identity store persists outside the temp
// root, so stub it rather than mint a real identity.
vi.mock('../services/instanceIdentity.js', () => ({
  UNKNOWN_INSTANCE_ID: 'unknown',
  getInstanceId: async () => 'instance-local',
  getSelf: async () => ({ instanceId: 'instance-local', name: 'Local' }),
}));

const { default: mediaAnnotationsRoutes } = await import('./mediaAnnotations.js');

// With an io on the app, the error middleware also raises errorEvents 'error',
// which throws on an EventEmitter with no listener; the server registers one at boot.
errorEvents.on('error', () => {});
const io = recordingOperatorIo();
const app = express();
app.set('io', io);
app.use(express.json());
app.use('/api/media/annotations', mediaAnnotationsRoutes);
app.use(errorMiddleware);

const notBroadcast = () => expect(io.emit).not.toHaveBeenCalledWith('media:annotation:updated', expect.anything());
const BASE = '/api/media/annotations';
const patch = (key, body) => request(app).patch(`${BASE}/${key}`).send(body);
const list = async () => (await request(app).get(BASE)).body.annotations;

describe('/api/media/annotations', () => {
  it('persists a patch so it reads back from the list, and broadcasts it to other views', async () => {
    const res = await patch('image:a.png', { starred: true, note: 'keeper' });
    expect(res.status).toBe(200);
    expect(res.body.entry.own).toMatchObject({ starred: true, note: 'keeper' });
    expect(io.emit).toHaveBeenCalledWith('media:annotation:updated', { key: 'image:a.png', entry: res.body.entry });
    expect((await list())['image:a.png'].own).toMatchObject({ starred: true, note: 'keeper' });
  });

  it('filters the annotation map by kind, exact keys, or their intersection', async () => {
    const image = 'image:filter.png';
    const video = 'video:filter.mp4';
    const reference = 'image-ref:filter,reference.png';
    const entries = {};
    for (const key of [image, video, reference]) {
      const result = await patch(encodeURIComponent(key), { starred: true });
      expect(result.status).toBe(200);
      entries[key] = result.body.entry;
    }

    expect(await list()).toMatchObject(entries);
    const byKind = await request(app).get(`${BASE}?kind=image-ref`);
    expect(byKind.status).toBe(200);
    expect(byKind.body).toEqual({ annotations: { [reference]: entries[reference] } });

    const keys = new URLSearchParams([['keys', image], ['keys', video], ['keys', 'image:missing.png']]);
    const byKeys = await request(app).get(`${BASE}?${keys}`);
    expect(byKeys.status).toBe(200);
    expect(byKeys.body).toEqual({ annotations: { [image]: entries[image], [video]: entries[video] } });

    const bySingleKey = await request(app).get(`${BASE}?keys=${encodeURIComponent(reference)}`);
    expect(bySingleKey.status).toBe(200);
    expect(bySingleKey.body).toEqual(byKind.body);

    keys.set('kind', 'image');
    const both = await request(app).get(`${BASE}?${keys}`);
    expect(both.status).toBe(200);
    expect(both.body).toEqual({ annotations: { [image]: entries[image] } });
  });

  it('rates a song and lists several creative kinds in one read', async () => {
    const take = 'track:trk-1';
    const page = 'html-page:htmlpages-1~2';
    expect((await patch(encodeURIComponent(take), { rating: 'bad', note: 'Muddy low end' })).status).toBe(200);
    expect((await patch(encodeURIComponent(page), { rating: 'good' })).status).toBe(200);
    expect((await patch('image:other.png', { rating: 'good' })).status).toBe(200);
    const res = await request(app).get(`${BASE}?kind=track&kind=html-page`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.annotations).sort()).toEqual([page, take]);
    expect(res.body.annotations[take].own).toMatchObject({ rating: 'bad', note: 'Muddy low end' });
  });

  it('returns compact summary entries when summary=true and preserves full entries otherwise', async () => {
    await patch('image:sum.png', { starred: true, rating: 'good', note: 'detailed note body' });
    await patch('video:sum.mp4', { rating: 'bad' });
    await patch('track:sum-track', { rating: 'good', note: 'not in gallery scope' });

    const summaryRes = await request(app).get(`${BASE}?kind=image&kind=video&summary=true`);
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.annotations['track:sum-track']).toBeUndefined();
    expect(summaryRes.body.annotations['image:sum.png']).toEqual({
      starred: true,
      rating: 'good',
      hasNote: true,
      updatedAt: expect.any(String),
    });
    expect(summaryRes.body.annotations['image:sum.png']).not.toHaveProperty('note');
    expect(summaryRes.body.annotations['image:sum.png']).not.toHaveProperty('others');
    expect(summaryRes.body.annotations['video:sum.mp4']).toEqual({
      starred: false,
      rating: 'bad',
      hasNote: false,
      updatedAt: expect.any(String),
    });

    const fullRes = await request(app).get(`${BASE}?kind=image&summary=false`);
    expect(fullRes.status).toBe(200);
    expect(fullRes.body.annotations['image:sum.png'].own).toMatchObject({ note: 'detailed note body' });
    expect(fullRes.body.annotations['image:sum.png'].others).toEqual([]);

    expect((await request(app).get(`${BASE}?summary=invalid`)).status).toBe(400);
  });

  it('rejects unknown kinds, invalid keys, and more than 100 keys', async () => {
    expect((await request(app).get(`${BASE}?kind=audio`)).status).toBe(400);
    expect((await request(app).get(`${BASE}?keys=unknown&keys=image:a.png`)).status).toBe(400);
    const keys = new URLSearchParams(Array.from({ length: 100 }, (_, index) => ['keys', `image:bounded-${index}.png`]));
    const withinLimit = await request(app).get(`${BASE}?${keys}`);
    expect(withinLimit.status).toBe(200);
    expect(withinLimit.body).toEqual({ annotations: {} });
    keys.append('keys', 'image:one-more.png');
    expect((await request(app).get(`${BASE}?${keys}`)).status).toBe(400);
  });

  it('merges partial patches and clears the entry once nothing is set', async () => {
    await patch('video:b.mp4', { starred: true });
    await patch('video:b.mp4', { rating: 'good' });
    expect((await list())['video:b.mp4'].own).toMatchObject({ starred: true, rating: 'good' });

    await patch('video:b.mp4', { starred: false, rating: null });
    expect((await list())['video:b.mp4']).toBeUndefined();
  });

  it('refuses an empty or over-long patch before touching the store', async () => {
    io.emit.mockClear();
    expect((await patch('image:c.png', {})).status).toBe(400);
    expect((await patch('image:c.png', { note: 'x'.repeat(2001) })).status).toBe(400);
    // "Rejected" is a music video take state, never a media rating.
    expect((await patch('image:c.png', { rating: 'rejected' })).status).toBe(400);
    expect((await list())['image:c.png']).toBeUndefined();
    notBroadcast();
  });

  it('maps the service refusal of a malformed key to 400, stores nothing and broadcasts nothing', async () => {
    io.emit.mockClear();
    const res = await patch('nope', { starred: false });
    expect(res.status).toBe(400);
    expect((await list()).nope).toBeUndefined();
    notBroadcast();
  });

  describe('PATCH /api/media/annotations/bulk', () => {
    const patchBulk = (body) => request(app).patch(`${BASE}/bulk`).send(body);

    it('patches 50 keys in one request and broadcasts one media:annotations:bulk-updated event', async () => {
      io.emit.mockClear();
      const keys = Array.from({ length: 50 }, (_, i) => `image:route-bulk-${i}.png`);
      const res = await patchBulk({ keys, patch: { starred: true } });

      expect(res.status).toBe(200);
      expect(Object.keys(res.body.entries)).toHaveLength(50);
      expect(res.body.entries['image:route-bulk-0.png'].own).toMatchObject({ starred: true });
      expect(io.emit).toHaveBeenCalledTimes(1);
      expect(io.emit).toHaveBeenCalledWith('media:annotations:bulk-updated', { entries: res.body.entries });
      notBroadcast();

      const stored = await list();
      expect(stored['image:route-bulk-49.png'].own).toMatchObject({ starred: true });
    });

    it('prunes entries when bulk-cleared and broadcasts the cleared projections', async () => {
      io.emit.mockClear();
      const keys = ['image:clear-1.png', 'video:clear-2.mp4'];
      await patchBulk({ keys, patch: { starred: true } });
      io.emit.mockClear();

      const res = await patchBulk({ keys, patch: { starred: false } });
      expect(res.status).toBe(200);
      expect(res.body.entries['image:clear-1.png']).toEqual({ own: null, others: [] });
      expect(res.body.entries['video:clear-2.mp4']).toEqual({ own: null, others: [] });
      expect(io.emit).toHaveBeenCalledTimes(1);
      expect(io.emit).toHaveBeenCalledWith('media:annotations:bulk-updated', { entries: res.body.entries });

      const stored = await list();
      expect(stored['image:clear-1.png']).toBeUndefined();
      expect(stored['video:clear-2.mp4']).toBeUndefined();
    });

    it('rejects empty keys, >1000 keys, invalid keys, and invalid patch with 400 and no broadcast', async () => {
      io.emit.mockClear();
      expect((await patchBulk({ keys: [], patch: { starred: true } })).status).toBe(400);
      expect((await patchBulk({ keys: ['not-a-key'], patch: { starred: true } })).status).toBe(400);
      expect((await patchBulk({ keys: ['image:ok.png'], patch: {} })).status).toBe(400);
      expect((await patchBulk({
        keys: Array.from({ length: 1001 }, (_, i) => `image:over-${i}.png`),
        patch: { starred: true },
      })).status).toBe(400);
      notBroadcast();
      expect(io.emit).not.toHaveBeenCalledWith('media:annotations:bulk-updated', expect.anything());
    });
  });
});
