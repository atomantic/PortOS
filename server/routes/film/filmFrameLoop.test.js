/** A shot's frame loop through the public route, against a real ffmpeg and synthetic stills. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { PATHS } from '../../lib/fileUtils.js';
import { findFfmpeg, probeVideoGeometry, runFfmpegProcess } from '../../lib/ffmpeg.js';

vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-loop-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-loop-') }));
vi.mock('../../services/instanceIdentity.js', () => ({ UNKNOWN_INSTANCE_ID: 'unknown', getInstanceId: async () => 'local-inst' }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-film-loop-'), { recursive: true, force: true }));

const ffmpeg = await findFfmpeg();
const api = '/api/writers-room/works';
const SCRIPT = [
  'INT. ROOM - DAY', '[[SHOT A1 2s]]', '[[TAKE red.png]]', '[[TAKE green.png]]', '[[TAKE blue.png | Still | rejected]]',
  '[[TAKE layout.png | 3D rehearsal 1 #rehearsal | rejected]]', '[[TAKE gone.png]]', 'Action.',
].join('\n');

describe.skipIf(!ffmpeg)('Film frame loop', () => {
  const run = async (args, onStdout) => {
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', ...args], onStdout });
    expect(made.ok, made.reason).toBe(true);
  };
  beforeAll(async () => {
    await mkdir(PATHS.videos, { recursive: true });
    await mkdir(PATHS.images, { recursive: true });
    // Different sizes: every still is fitted to the film's frame.
    for (const [color, size, name = color] of [['red', '320x180'], ['green', '200x300'], ['blue', '320x180'], ['green', '320x180', 'other']]) {
      await run(['-f', 'lavfi', '-i', `color=c=${color}:size=${size}`, '-frames:v', '1', join(PATHS.images, `${name}.png`)]);
    }
  });

  async function film() {
    const work = (await request(app).post(api).send({ title: 'Example Light', kind: 'screenplay' })).body;
    await request(app).put(`${api}/${work.id}/draft`).send({ body: SCRIPT });
    const saved = (await request(app).get(`${api}/${work.id}`)).body;
    const draft = saved.drafts.find((item) => item.id === saved.activeDraftVersionId);
    const input = { draftVersionId: draft.id, expectedContentHash: draft.contentHash, frames: ['red.png', 'green.png'], holdSec: 0.25 };
    return { workId: work.id, loop: (over = {}, shotId = 'A1') => request(app).post(`${api}/${work.id}/film/shots/${shotId}/frame-loop`).send({ ...input, ...over }) };
  }

  // The strongest channel of each frame of a clip, one letter per frame.
  async function colors(path, crop = '') {
    const chunks = [];
    await run(['-i', path, '-vf', `${crop}scale=1:1`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], (chunk) => chunks.push(chunk));
    const raw = Buffer.concat(chunks);
    return Array.from({ length: raw.length / 3 }, (_, index) => (raw[index * 3] > raw[index * 3 + 1] ? 'r' : 'g')).join('');
  }

  it('repeats the stills in order for the whole shot and files a silent clip as its last take', async () => {
    const { workId, loop } = await film();
    const res = await loop();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.seconds).toBe(2);
    const path = join(PATHS.videos, res.body.filename);
    expect(await colors(path)).toBe('rrrrrrgggggg'.repeat(4));
    expect(await probeVideoGeometry(path)).toMatchObject({ width: 1920, height: 1080, fps: 24 });
    const { activeDraftBody } = (await request(app).get(`${api}/${workId}`)).body;
    expect(activeDraftBody).toBe(res.body.work.activeDraftBody);
    expect(activeDraftBody).toMatch(new RegExp(`gone\\.png\\]\\]\\n\\[\\[TAKE ${res.body.filename} \\| Clip 1 · Loop\\]\\]`));
  });

  it('shows at least one full pass when the stills outlast the shot', async () => {
    const { loop } = await film();
    const res = await loop({ holdSec: 1.5 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.seconds).toBe(3);
  });

  it('takes a saved picture that is not a take of the shot, and keeps an overlapping one beneath the next', async () => {
    const { loop } = await film();
    const res = await loop({ frames: ['red.png', 'other.png'], overlapFrames: 6, layouts: [null, { x: 0, y: 0, scale: 0.5, rotation: 0, opacity: 1 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const path = join(PATHS.videos, res.body.filename);
    expect(await probeVideoGeometry(path)).toMatchObject({ width: 1920, height: 1080, fps: 24 });
    // The corner lies outside the half-size picture on top, so the red one beneath shows there throughout.
    expect(await colors(path, 'crop=100:100:0:0,')).toBe('r'.repeat(48));
    expect(await colors(path, 'crop=100:100:910:490,')).toBe('rrrrrrgggggg'.repeat(4));
  });

  it('refuses a rejected or missing still, one still alone and a stale script, and encodes nothing', async () => {
    const { loop } = await film();
    const before = (await readdir(PATHS.videos)).length;
    const code = async (over, shotId) => { const res = await loop(over, shotId); return [res.status, res.body.code]; };
    expect(await code({ frames: ['red.png', 'blue.png'] })).toEqual([400, 'FILM_LOOP_NOT_A_STILL']);
    // Nobody rejected a rehearsal, and clearing it would put it in the cut.
    expect((await loop({ frames: ['red.png', 'layout.png'] })).body.error).toBe('layout.png is a 3D rehearsal, not a still of the film.');
    expect((await loop({ layouts: [null, null, null] })).status).toBe(400);
    expect(await code({ frames: ['red.png', 'gone.png'] })).toEqual([409, 'FILM_LOOP_STILL_MISSING']);
    expect((await loop({ frames: ['red.png'] })).status).toBe(400);
    expect((await loop({ expectedContentHash: 'a'.repeat(64) })).status).toBe(409);
    expect(await code({}, 'Z9')).toEqual([404, 'FILM_LOOP_SHOT_NOT_FOUND']);
    expect(await readdir(PATHS.videos)).toHaveLength(before);
  });
});
