import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
import { timelineCutHash } from '../lib/video/timelineRenders.js';

// A timeline clip names a video-history row, and that store holds more than
// UUID generations: Media Gen uploads and Runway Creative imports mint
// `upload-<hex8>` ids. This drives the real route AND the real service (only
// the data root, the history store and the probes are doubled) so the route
// schema and the service validator are both on the path — a GUID gate in
// either one 400s the save.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'timeline-history-ids-' });

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makeProxy(actual);
});

const h = vi.hoisted(() => ({ history: [] }));

vi.mock('../services/videoGen/history.js', () => ({
  loadHistory: async () => h.history,
  mutateVideoHistory: async (fn) => fn([]),
}));

vi.mock('../lib/ffmpeg.js', async () => {
  const actual = await vi.importActual('../lib/ffmpeg.js');
  return {
    ...actual,
    // A path is enough to get the render past its ffmpeg check; every case
    // that reaches the route's render refuses at source resolution, before a
    // process could be spawned.
    findFfmpeg: async () => '/usr/bin/ffmpeg',
    hasAudioStream: async () => true,
    probeVideoDuration: async () => null,
  };
});

const { default: videoTimelineRoutes } = await import('./videoTimeline.js');
const { resolveTimeline, buildFfmpegArgs, createProject: createCut } = await import('../services/videoTimeline/local.js');

const VIDEOS = join(tempRoot, 'videos');
const IMAGES = join(tempRoot, 'images');
const UPLOAD_ID = 'upload-1a2b3c4d';
const RUNWAY_IMPORT_ID = 'upload-9f8e7d6c';
const GENERATED_ID = '11111111-1111-4111-8111-111111111111';

const historyEntry = (id, over = {}) => ({
  id, filename: `${id}.mp4`, width: 1280, height: 720, fps: 24, numFrames: 120, ...over,
});

const overlay = {
  type: 'image', assetKind: 'images', assetFile: 'title.png',
  startSec: 0.5, durationSec: 2, x: 0.1, y: 0.1, width: 0.4, opacity: 1,
};

let app;
beforeEach(() => {
  for (const dir of [VIDEOS, IMAGES]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(tempRoot, 'video-projects.json'), '[]');
  for (const id of [UPLOAD_ID, RUNWAY_IMPORT_ID, GENERATED_ID]) writeFileSync(join(VIDEOS, `${id}.mp4`), 'x');
  writeFileSync(join(IMAGES, 'title.png'), 'x');
  h.history = [
    historyEntry(UPLOAD_ID, { source: 'upload' }),
    historyEntry(RUNWAY_IMPORT_ID, { source: 'upload' }),
    historyEntry(GENERATED_ID),
  ];
  app = express();
  app.use(express.json());
  app.use('/api/video-timeline', videoTimelineRoutes);
  app.use(errorMiddleware);
});

afterAll(() => cleanup());

const createProject = async () => {
  const res = await request(app).post('/api/video-timeline/projects').send({ name: 'Imported cut' });
  expect(res.status).toBe(201);
  return res.body.id;
};

describe('Video Timeline — uploaded and imported history clips', () => {
  it('saves, reloads and renders a layered timeline led by an uploaded clip with an image overlay', async () => {
    const id = await createProject();
    const saved = await request(app).patch(`/api/video-timeline/projects/${id}`).send({
      segments: [
        { type: 'clip', clipId: UPLOAD_ID, inSec: 0, outSec: 2 },
        { type: 'clip', clipId: RUNWAY_IMPORT_ID, inSec: 0.5, outSec: 3, fadeInSec: 0.25 },
        { type: 'clip', clipId: GENERATED_ID, inSec: 0, outSec: 1 },
      ],
      overlays: [overlay],
    });
    expect(saved.status).toBe(200);

    const reloaded = await request(app).get(`/api/video-timeline/projects/${id}`);
    expect(reloaded.status).toBe(200);
    expect(reloaded.body.segments.map((s) => s.clipId)).toEqual([UPLOAD_ID, RUNWAY_IMPORT_ID, GENERATED_ID]);
    expect(reloaded.body.overlays).toHaveLength(1);

    const timeline = await resolveTimeline(reloaded.body);
    expect(timeline.segments.map((s) => s.videoPath)).toEqual([
      join(VIDEOS, `${UPLOAD_ID}.mp4`),
      join(VIDEOS, `${RUNWAY_IMPORT_ID}.mp4`),
      join(VIDEOS, `${GENERATED_ID}.mp4`),
    ]);
    const { args } = buildFfmpegArgs(timeline, join(VIDEOS, 'out.mp4'));
    expect(args).toContain(join(VIDEOS, `${UPLOAD_ID}.mp4`));
    expect(args).toContain(join(IMAGES, 'title.png'));
  });

  it('keeps independent film crops through edits and flags a render made with the old framing', async () => {
    const canvas = { width: 1440, height: 1080 };
    const clip = { type: 'clip', clipId: UPLOAD_ID, inSec: 0, outSec: 2, mirror: true, crop: { x: 0, y: 50 } };
    const still = { type: 'still', assetKind: 'images', assetFile: 'title.png', durationSec: 1, crop: { x: 50, y: 100 } };
    const { id } = await createCut('Framing', { canvas, segments: [{ type: 'clip', clipId: UPLOAD_ID, inSec: 0, outSec: 2 }, { ...still, crop: undefined }] });
    const url = `/api/video-timeline/projects/${id}`;
    const render = { id: 'render', timelineProjectId: id, ...canvas };
    h.history.push(render);
    expect((await request(app).get(url)).body.lastRender).toEqual({ historyId: 'render', canvas });
    const saved = await request(app).patch(url).send({ segments: [clip, still] });
    expect(saved.status).toBe(200);
    expect((await request(app).get(url)).body.lastRender.olderCut).toBe(true);
    render.timelineCutHash = timelineCutHash(saved.body);
    const { body } = await request(app).get(url);
    expect(body.lastRender).toEqual({ historyId: 'render', canvas });
    expect((await resolveTimeline(body)).segments).toMatchObject([
      { mirror: true, crop: clip.crop }, { crop: still.crop },
    ]);
    for (const crop of [{ x: -1, y: 50 }, { x: 50, y: 101 }, { x: '5', y: 50 }, { x: 50 }]) {
      const res = await request(app).patch(url).send({ segments: [{ ...clip, crop }, still] });
      expect(res.status).toBe(400);
    }
    const shifted = await request(app).patch(url).send({ segments: [{ ...clip, crop: { x: 80, y: 50 } }, still] });
    expect(shifted.status).toBe(200);
    expect((await request(app).get(url)).body.lastRender.olderCut).toBe(true);
  });

  it('keeps an older clips-only save working, duplicate placements included', async () => {
    const id = await createProject();
    const clips = [
      { clipId: UPLOAD_ID, inSec: 0, outSec: 2 },
      { clipId: GENERATED_ID, inSec: 0, outSec: 1 },
      { clipId: UPLOAD_ID, inSec: 2, outSec: 4 },
    ];
    const saved = await request(app).patch(`/api/video-timeline/projects/${id}`).send({ clips });
    expect(saved.status).toBe(200);
    expect(saved.body.clips).toEqual(clips);

    const reloaded = await request(app).get(`/api/video-timeline/projects/${id}`);
    const timeline = await resolveTimeline(reloaded.body);
    expect(timeline.segments).toHaveLength(3);
    expect(timeline.segments[2].videoPath).toBe(join(VIDEOS, `${UPLOAD_ID}.mp4`));
  });

  it.each([
    ['a parent-directory hop', '../video-projects'],
    ['a nested path', 'videos/upload-1a2b3c4d'],
    ['an absolute path', '/etc/passwd'],
    ['an embedded dot-dot', 'upload..1a2b'],
    ['a hidden-file name', '.upload-1a2b3c4d'],
  ])('refuses %s as a clip source in both PATCH shapes', async (_label, clipId) => {
    const id = await createProject();
    for (const body of [
      { segments: [{ type: 'clip', clipId, inSec: 0, outSec: 1 }] },
      { clips: [{ clipId, inSec: 0, outSec: 1 }] },
    ]) {
      const res = await request(app).patch(`/api/video-timeline/projects/${id}`).send(body);
      expect(res.status).toBe(400);
    }
    const reloaded = await request(app).get(`/api/video-timeline/projects/${id}`);
    expect(reloaded.body.segments).toEqual([]);
  });

  it('refuses to render an upload-style clip that names no history entry', async () => {
    const id = await createProject();
    const saved = await request(app).patch(`/api/video-timeline/projects/${id}`).send({
      segments: [
        { type: 'clip', clipId: UPLOAD_ID, inSec: 0, outSec: 1 },
        { type: 'clip', clipId: 'upload-deadbeef', inSec: 0, outSec: 1 },
      ],
    });
    expect(saved.status).toBe(200);

    const res = await request(app).post(`/api/video-timeline/projects/${id}/render`).send({});
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).toContain('upload-deadbeef');
  });

  it('refuses to render a history entry whose filename escapes data/videos', async () => {
    h.history.push(historyEntry('upload-0badf00d', { filename: '../video-projects.json' }));
    const id = await createProject();
    await request(app).patch(`/api/video-timeline/projects/${id}`).send({
      segments: [{ type: 'clip', clipId: 'upload-0badf00d', inSec: 0, outSec: 1 }],
    });

    const res = await request(app).post(`/api/video-timeline/projects/${id}/render`).send({});
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).toContain('upload-0badf00d');
  });
});

describe('Video Timeline — the size and frame rate of a cut (#28368)', () => {
  const WIDE = { canvas: { width: 1920, height: 1080 }, fps: 24 };
  const wide = { type: 'clip', clipId: GENERATED_ID, inSec: 0, outSec: 2 };
  const phone = { type: 'clip', clipId: UPLOAD_ID, inSec: 0, outSec: 2 };
  const url = (id) => `/api/video-timeline/projects/${id}`;
  const stored = () => JSON.parse(readFileSync(join(tempRoot, 'video-projects.json'), 'utf8'))[0];
  const frame = ({ canvas, fps }) => ({ canvas, fps });
  const NONE = { canvas: undefined, fps: undefined };
  const exported = async (project) => {
    const { canonW: width, canonH: height, fps } = await resolveTimeline(project);
    return { canvas: { width, height }, fps };
  };
  // A cut as the last version saved it: with neither.
  const olderCut = (segments) => {
    const project = {
      id: 'older-cut', name: 'Older cut', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', schemaVersion: 2,
      segments: segments.map((segment) => ({ fadeInSec: 0, fadeOutSec: 0, volume: 1, ...segment })), overlays: [], audio: { clipVolume: 1, tracks: [] },
    };
    writeFileSync(join(tempRoot, 'video-projects.json'), JSON.stringify([project]));
    return project;
  };
  const rendered = (project, over) => h.history.push({
    id: 'render', timelineProjectId: project.id, filename: 'render.mp4', createdAt: '2026-01-02T00:00:00.000Z', width: 1920, height: 1080, fps: 24, ...over,
  });
  const lastRender = async (id) => (await request(app).get(url(id))).body.lastRender;

  beforeEach(() => {
    h.history = [historyEntry(GENERATED_ID, { width: 1920, height: 1080 }), historyEntry(UPLOAD_ID, { width: 1080, height: 1920, fps: 60, numFrames: 300 })];
  });

  it('stores those of the first clip with the first save that has one, and exports at them after another clip moves to the front', async () => {
    const id = await createProject();
    expect(frame((await request(app).patch(url(id)).send({ name: 'Still empty' })).body)).toEqual(NONE);
    const saved = await request(app).patch(url(id)).send({ segments: [wide, phone] });
    expect(frame(saved.body)).toEqual(WIDE);

    const moved = await request(app).patch(url(id)).send({ segments: [phone, wide] });
    expect(moved.status).toBe(200);
    expect(frame(stored())).toEqual(WIDE);
    expect(await exported(moved.body)).toEqual(WIDE);
    const { args } = buildFfmpegArgs(await resolveTimeline(moved.body), join(VIDEOS, 'out.mp4'));
    expect(args.join(' ')).toContain('fps=24');
    expect(args.join(' ')).not.toContain('fps=60');

    const copy = await request(app).post(`${url(id)}/duplicate`).send({});
    expect(frame(copy.body)).toEqual(WIDE);
  });

  it('stores only what a clip states, so a clip without a size or rate, or one whose record is missing, fixes no default', async () => {
    const [record, other] = h.history;
    h.history = [{ ...record, fps: 30 }, { ...other, width: undefined, height: undefined, fps: undefined }];
    const id = await createProject();
    const send = async (segments) => {
      const saved = await request(app).patch(url(id)).send({ segments });
      expect(saved.status).toBe(200);
      return frame(saved.body);
    };
    // A downloaded clip has no record of its size or rate.
    expect(await send([phone])).toEqual(NONE);
    expect(frame((await request(app).get(url(id))).body)).toEqual(NONE);
    expect(await send([phone, wide])).toEqual({ ...WIDE, fps: 30 });
    expect(await exported(stored())).toEqual({ ...WIDE, fps: 30 });

    // An upload can have a size alone.
    h.history[1] = { ...other, fps: undefined };
    const { id: upload } = olderCut([phone]);
    expect(frame((await request(app).patch(url(upload)).send({ name: 'Upload' })).body)).toEqual({ canvas: { width: 1080, height: 1920 }, fps: undefined });

    // The first clip may state another size than the second while its record is missing.
    h.history = [record];
    const { id: missing } = olderCut([phone, wide]);
    expect(frame((await request(app).patch(url(missing)).send({ name: 'Missing' })).body)).toEqual(NONE);
    h.history = [record, other];
    expect(await exported(stored())).toEqual({ canvas: { width: 1080, height: 1920 }, fps: 60 });
  });

  it('keeps saving a cut whose first clip has a rate above the limit', async () => {
    h.history[1] = { ...h.history[1], fps: 300 };
    const { id } = olderCut([phone]);
    for (const change of [{ name: 'Fast' }, { canvas: { width: 1080, height: 1080 } }, { segments: [phone, wide] }]) {
      const saved = await request(app).patch(url(id)).send(change);
      expect(saved.status, JSON.stringify(change)).toBe(200);
      expect(saved.body).not.toHaveProperty('fps');
    }
  });

  it('gives an older cut those it rendered with, also when the save that stores them moves the clips', async () => {
    const { id } = olderCut([wide, phone]);
    expect(frame((await request(app).get(url(id))).body)).toEqual(WIDE);
    expect(frame(stored())).toEqual(NONE);
    const moved = await request(app).patch(url(id)).send({ segments: [phone, wide] });
    expect(frame(moved.body)).toEqual(WIDE);
    expect(await exported(stored())).toEqual(WIDE);
  });

  it('keeps the last export of an unchanged older cut current, and calls it older once the cut exports at another size or rate', async () => {
    const project = olderCut([wide, phone]);
    // The hash as the last version made it: of the cut without its size and rate.
    rendered(project, { timelineCutHash: timelineCutHash({ ...(await request(app).get(url(project.id))).body, ...NONE }) });
    expect(await lastRender(project.id)).not.toHaveProperty('olderCut');
    await request(app).patch(url(project.id)).send({ name: 'Renamed', segments: stored().segments });
    expect(frame(stored())).toEqual(WIDE);
    expect(await lastRender(project.id)).not.toHaveProperty('olderCut');
    const again = await request(app).post(`${url(project.id)}/render`).send({ again: false });
    expect(again.body.code).toBe('RENDER_UNCHANGED');

    for (const change of [{ fps: 30 }, { canvas: { width: 1280, height: 720 } }]) {
      expect((await request(app).patch(url(project.id)).send(change)).status).toBe(200);
      expect(await lastRender(project.id)).toMatchObject({ olderCut: true });
      await request(app).patch(url(project.id)).send(WIDE);
      expect(await lastRender(project.id)).not.toHaveProperty('olderCut');
    }
  });

  it('saves a chosen size and rate, takes those of the clips again for null, and refuses what an export cannot have', async () => {
    const { id } = olderCut([phone, wide]);
    const chosen = { canvas: { width: 1440, height: 1080 }, fps: 29.97 };
    expect(frame((await request(app).patch(url(id)).send(chosen)).body)).toEqual(chosen);
    expect(await exported(stored())).toEqual(chosen);
    for (const change of [
      { fps: 0 }, { fps: 241 }, { fps: '24' }, { canvas: { width: 1921, height: 1080 } }, { canvas: { width: 1920 } },
      { canvas: { width: 9000, height: 1080 } }, { canvas: { ...WIDE.canvas, fit: 'crop' } },
    ]) expect((await request(app).patch(url(id)).send(change)).status, JSON.stringify(change)).toBe(400);
    expect(frame(stored())).toEqual(chosen);
    const cleared = await request(app).patch(url(id)).send({ canvas: null, fps: null });
    expect(frame(cleared.body)).toEqual({ canvas: { width: 1080, height: 1920 }, fps: 60 });
  });
});
