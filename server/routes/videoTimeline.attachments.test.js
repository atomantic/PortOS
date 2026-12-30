import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

// The real route and the real service: placement ids and attachments through the request schema, the lane validators and the file.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'timeline-attachments-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
vi.mock('../services/videoGen/history.js', () => ({ loadHistory: async () => [], mutateVideoHistory: async (fn) => fn([]) }));
vi.mock('../services/settings.js', () => ({ getSettings: async () => ({}) }));

const { default: videoTimelineRoutes } = await import('./videoTimeline.js');
const { lastRenderOf, timelineCutHash } = await import('../lib/video/timelineRenders.js');
const app = express();
app.use(express.json());
app.use('/api/video-timeline', videoTimelineRoutes);
app.use(errorMiddleware);
afterAll(cleanup);

const FILE = join(tempRoot, 'video-projects.json');
const TAKE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const clip = (clipId, outSec) => ({ type: 'clip', clipId, inSec: 0, outSec });
const thunder = { assetKind: 'music', assetFile: 'thunder.wav', startSec: 2.4, durationSec: 1 };
const score = { assetKind: 'music', assetFile: 'score.wav', startSec: 0, durationSec: 5 };
const title = { assetKind: 'images', assetFile: 'title.png', startSec: 2.4, durationSec: 1 };

const url = '/api/video-timeline/projects/p1';
const read = async () => (await request(app).get(url)).body;
const patch = (body) => request(app).patch(url).send(body);
const current = (body) => patch({ ...body, supportsAttachments: true });
const seed = (project) => writeFileSync(FILE, JSON.stringify([{ id: 'p1', name: 'Cut', updatedAt: 'u1', schemaVersion: 2, clips: [], ...project }]));

// Clip A plays 0s to 2s and clip B 2s to 6s. The thunder and the title are attached to B.
async function attachedProject() {
  await current({ segments: [clip(TAKE, 2), clip(OTHER, 4)], overlays: [title], audio: { tracks: [thunder, score] } });
  const { segments, overlays, audio } = await read();
  const attachment = { parentId: segments[1].placementId, offsetSec: 0.4 };
  const res = await current({
    segments, overlays: [{ ...overlays[0], attachment }], audio: { ...audio, tracks: [{ ...audio.tracks[0], attachment }, audio.tracks[1]] },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

beforeEach(() => seed({ segments: [], overlays: [], audio: { clipVolume: 1, tracks: [] } }));

describe('placement ids', () => {
  it('come with the first save, tell two uses of one take apart and stay through later saves', async () => {
    const first = (await patch({ segments: [clip(TAKE, 2), clip(TAKE, 2)], overlays: [title], audio: { tracks: [thunder] } })).body;
    const ids = [...first.segments, ...first.overlays, ...first.audio.tracks].map((entry) => entry.placementId);
    expect(new Set(ids).size).toBe(4);
    expect(ids).not.toContain(TAKE);

    const { segments, overlays, audio } = await read();
    const second = (await patch({ segments: segments.toReversed(), overlays, audio })).body;
    expect(second.segments.map((s) => s.placementId)).toEqual([ids[1], ids[0]]);
    expect([second.overlays[0].placementId, second.audio.tracks[0].placementId]).toEqual(ids.slice(2));
  });

  it('are not written by a read, of a v1 project either', async () => {
    seed({ schemaVersion: undefined, clips: [{ clipId: TAKE, inSec: 0, outSec: 2 }] });
    const before = readFileSync(FILE, 'utf8');
    const project = await read();
    expect(project.segments).toMatchObject([{ clipId: TAKE }]);
    expect(project.segments[0]).not.toHaveProperty('placementId');
    expect(await read()).toEqual(project);
    expect(readFileSync(FILE, 'utf8')).toBe(before);
  });

  it('refuses a malformed id, a malformed link and two entries with one id', async () => {
    const twin = { ...thunder, placementId: 'same' };
    for (const body of [
      { segments: [{ ...clip(TAKE, 2), placementId: 'a b' }] },
      { overlays: [{ ...title, attachment: { parentId: 'x' } }] },
      { overlays: [{ ...title, placementId: 'same' }], audio: { tracks: [twin] } },
      { audio: { tracks: [twin, twin] } },
    ]) expect((await current(body)).status).toBe(400);
    expect((await read()).updatedAt).toBe('u1');
  });
});

describe('attachments', () => {
  it('are saved with their offset taken from the start, and change neither the render nor its identity', async () => {
    seed({ segments: [clip(TAKE, 2), clip(OTHER, 4)], clips: [{ clipId: TAKE, inSec: 0, outSec: 2 }, { clipId: OTHER, inSec: 0, outSec: 4 }], overlays: [title], audio: { clipVolume: 1, tracks: [thunder, score] } });
    // A render approved by a build that knew neither ids nor links.
    const approved = { id: 'h1', createdAt: '2026-01-01T00:00:00.000Z', filename: 'cut.mp4', timelineCutHash: timelineCutHash(await read()) };
    const saved = await attachedProject();
    expect(saved.audio.tracks[0]).toMatchObject({ startSec: 2.4, attachment: { parentId: saved.segments[1].placementId, offsetSec: 0.4 } });
    expect(saved.audio.tracks[1]).not.toHaveProperty('attachment');
    expect(lastRenderOf(approved, await read()).lastRender).not.toHaveProperty('olderCut');

    const tracks = saved.audio.tracks.map((track, index) => (index ? track : { ...track, startSec: 3, attachment: { ...track.attachment, offsetSec: 9 } }));
    const dragged = (await current({ audio: { ...saved.audio, tracks } })).body;
    expect(dragged.audio.tracks[0]).toMatchObject({ startSec: 3, attachment: { offsetSec: 1 } });
    expect(lastRenderOf(approved, dragged).lastRender.olderCut).toBe(true);
  });

  it('refuses a link to a picture that is not in the cut', async () => {
    const { segments, overlays, audio, updatedAt } = await attachedProject();
    const res = await current({ segments: segments.slice(0, 1), overlays, audio });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not in this timeline/);
    expect((await read()).updatedAt).toBe(updatedAt);
  });

  it('follow a save of the pictures alone, and refuse one that would strand them', async () => {
    const { segments, updatedAt } = await attachedProject();
    const moved = (await patch({ segments: segments.toReversed() })).body;
    expect([moved.overlays[0], moved.audio.tracks[0], moved.audio.tracks[1]].map((entry) => entry.startSec)).toEqual([0.4, 0.4, 0]);
    expect(moved.updatedAt >= updatedAt).toBe(true);

    for (const left of [segments.slice(0, 1), segments.map(({ placementId: _id, ...segment }) => segment)]) {
      const refused = await patch({ segments: left });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'ATTACHMENT_CONFLICT', context: { attached: [{ lane: 'overlay' }, { lane: 'audio' }] } });
    }
    expect((await read()).updatedAt).toBe(moved.updatedAt);
  });

  it('refuses every write of an older client that would erase them, and takes the ones that would not', async () => {
    const { segments, overlays, audio, updatedAt } = await attachedProject();
    const plain = ({ attachment: _attachment, placementId: _id, ...entry }) => entry;
    const oldAudio = { ...audio, tracks: audio.tracks.map(plain) };
    for (const body of [
      { segments, overlays, audio },
      { segments: segments.map(plain), overlays: overlays.map(plain), audio: oldAudio },
      { audio: oldAudio },
      { overlays: [] },
      { clips: segments.map(({ clipId, inSec, outSec }) => ({ clipId, inSec, outSec })) },
    ]) {
      const res = await patch(body);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'SCHEMA_TOO_NEW' });
    }
    expect((await read()).updatedAt).toBe(updatedAt);
    expect((await patch({ name: 'Renamed' })).status).toBe(200);
    expect((await read()).audio.tracks[0]).toHaveProperty('attachment');
  });

  it('still takes a clips-only save of a project without attachments that has ids', async () => {
    await patch({ segments: [clip(TAKE, 2)] });
    const saved = await patch({ clips: [{ clipId: OTHER, inSec: 1, outSec: 3 }] });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.segments).toMatchObject([{ clipId: OTHER, placementId: expect.any(String) }]);
  });

  it('keep the picture a rolled-back build moved, and are pinned when it removed the picture', async () => {
    const { clips } = await attachedProject();
    const [stored] = JSON.parse(readFileSync(FILE, 'utf8'));
    seed({ ...stored, clips: clips.toReversed() });
    expect((await read()).audio.tracks[0].attachment.parentId).toBe(stored.segments[1].placementId);
    seed({ ...stored, clips: clips.slice(0, 1) });
    const { audio } = await read();
    expect(audio.tracks[0]).toMatchObject({ startSec: 2.4 });
    expect(audio.tracks[0]).not.toHaveProperty('attachment');
  });

  it('refuses the second of two concurrent saves and keeps the ids and links of the first', async () => {
    const { segments, overlays, audio, updatedAt } = await attachedProject();
    const save = (over) => current({ segments, overlays, audio, expectedUpdatedAt: updatedAt, ...over });
    const louder = { ...audio, clipVolume: 2 };
    const [first, second] = await Promise.all([save({ audio: louder }), save({ overlays: [] })]);
    expect([first.status, second.status]).toEqual([200, 409]);
    expect(await read()).toMatchObject({ segments, overlays, audio: louder });
  });
});
