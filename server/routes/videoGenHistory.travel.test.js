/** POST /api/video-gen/history/travel (#25030): each clip's measured screen travel, from real ffmpeg where installed. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { findFfmpeg, runFfmpegProcess } from '../lib/ffmpeg.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';

let videoDir;
vi.mock('../lib/paths.js', async (original) => ({
  ...await original(),
  PATHS: { ...(await original()).PATHS, get videos() { return videoDir; } },
}));
const ROWS = {
  'clip-left': { id: 'clip-left', filename: 'clip-left.mp4' },
  'clip-still': { id: 'clip-still', filename: 'clip-still.mp4' },
  'clip-unsynced': { id: 'clip-unsynced', filename: 'clip-unsynced.mp4' },
};
const getHistoryItem = vi.fn(async (id) => ROWS[id] ?? null);
vi.mock('../services/videoGen/history.js', async (importOriginal) => ({ ...await importOriginal(), getHistoryItem: (id) => getHistoryItem(id) }));

const { default: travelRoutes } = await import('./videoGenHistory.js');
const { __testing } = await import('../services/videoGen/clipTravel.js');
const ffmpeg = await findFfmpeg();

async function clip(name, x) {
  const made = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=960x180:rate=24:duration=3',
      '-vf', `crop=320:180:${x}:0`, '-pix_fmt', 'yuv420p', join(videoDir, `${name}.mp4`)],
  });
  expect(made.ok, made.reason).toBe(true);
}

beforeAll(async () => {
  videoDir = await mkdtemp(join(tmpdir(), 'portos-clip-travel-'));
  if (!ffmpeg) return;
  await clip('clip-left', "'600-t*80'");
  await clip('clip-still', '320');
});
afterAll(async () => { if (videoDir) await rm(videoDir, { recursive: true, force: true }); });
beforeEach(() => { __testing.reset(); getHistoryItem.mockClear(); });

function appFor() {
  const app = express();
  app.use(express.json());
  app.use('/api/video-gen', travelRoutes);
  app.use(errorMiddleware);
  return app;
}

const path = '/api/video-gen/history/travel';

describe('POST /api/video-gen/history/travel', () => {
  it('is an operator action, like every other write', () => {
    expect(isHostControlRoute('POST', path)).toBe(true);
  });

  it('answers null for a clip it cannot read', async () => {
    const res = await request(appFor()).post(path).send({ ids: ['clip-unsynced', 'not-a-clip'] });
    expect(res.status).toBe(200);
    expect(res.body.travel).toEqual({ 'clip-unsynced': null, 'not-a-clip': null });
  });

  it.skipIf(!ffmpeg)('measures each clip once and answers null for one it cannot read', async () => {
    const app = appFor();
    const first = await request(app).post(path).send({ ids: ['clip-left', 'clip-still', 'clip-unsynced', 'not-a-clip'] });
    expect(first.status).toBe(200);
    expect(first.body.travel['clip-left']).toMatchObject({ direction: 'left', flipAtSec: null });
    expect(first.body.travel['clip-still']).toMatchObject({ direction: 'still' });
    expect(first.body.travel['clip-unsynced']).toBeNull();
    expect(first.body.travel['not-a-clip']).toBeNull();

    const again = await request(app).post(path).send({ ids: ['clip-left'] });
    expect(again.body.travel['clip-left']).toEqual(first.body.travel['clip-left']);
    // The second answer came from the memo, without reading the history row again.
    expect(getHistoryItem.mock.calls.filter(([id]) => id === 'clip-left')).toHaveLength(1);
  });

  it('refuses an empty list, a path-like id and unknown fields', async () => {
    const app = appFor();
    expect((await request(app).post(path).send({ ids: [] })).status).toBe(400);
    expect((await request(app).post(path).send({ ids: ['../secrets'] })).status).toBe(400);
    expect((await request(app).post(path).send({ ids: ['clip-left'], extra: true })).status).toBe(400);
    expect((await request(app).post(`${path}?ids=clip-left`).send({ ids: ['clip-left'] })).status).toBe(400);
  });
});
