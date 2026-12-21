/**
 * Film "Start from previous shot" (#24998) through the public route, against a real ffmpeg: the frame filed
 * for a shot is the last frame the cut shows of the previous shot's default video take.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { makePathsProxy, lazyTempDataRoot } from '../lib/mockPathsDataRoot.js';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { PATHS } from '../lib/fileUtils.js';
import { findFfmpeg, runFfmpegProcess, probeVideoStreamInfo } from '../lib/ffmpeg.js';

vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-handoff-') }));
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-handoff-') }));
vi.mock('../services/instanceIdentity.js', () => ({ UNKNOWN_INSTANCE_ID: 'unknown', getInstanceId: async () => 'local-inst' }));
vi.mock('../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const { default: writersRoomRoutes } = await import('./writersRoom.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-film-handoff-'), { recursive: true, force: true }));

const ffmpeg = await findFfmpeg();
// A1 plays 2 s of a 3 s clip, A2 plays a clip that is rejected, A3 has only a still, A4 follows it.
const SCRIPT = [
  'INT. LIGHTHOUSE - NIGHT',
  '[[SHOT A1 2s | Wide on the lamp room]]', '[[TAKE walk.mp4 | Clip]]', 'The lamp turns.',
  '[[SHOT A2 2s]]', '[[TAKE two.png | Still]]', 'MARA', 'Who rang the bell?',
  '[[SHOT A3 2s]]', '[[TAKE three.png | Still]]', 'Rain.',
  '[[SHOT A4 2s]]', '[[TAKE old.mp4 | Clip | rejected]]', 'Gulls.',
  '[[SHOT A5 2s]]', 'The end.',
].join('\n');

const handoff = (workId, shotId) => request(app).post(`/api/writers-room/works/${workId}/film/shots/${shotId}/handoff-frame`);

async function screenplay({ clipStartSec } = {}) {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: SCRIPT });
  if (clipStartSec) {
    const current = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const saved = await request(app).put(`/api/writers-room/works/${work.id}/versions/${current.activeDraftVersionId}/finishing`)
      .send({ baseRevision: null, shots: { A1: { clipStartSec } } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  }
  return work.id;
}

describe.skipIf(!ffmpeg)('Film handoff frame', () => {
  beforeAll(async () => {
    await mkdir(PATHS.videos, { recursive: true });
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=3', '-pix_fmt', 'yuv420p', join(PATHS.videos, 'walk.mp4')] });
    expect(made.ok).toBe(true);
  });

  it('files the frame the cut last shows of the previous shot\'s clip, and tags where it came from', async () => {
    const workId = await screenplay();
    const res = await handoff(workId, 'A2');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // 2 s of the clip, one 24 fps frame back.
    expect(res.body).toEqual({ filename: 'handoff-walk-1958.png', atSec: 1.958, fromShotId: 'A1' });
    const png = join(PATHS.images, res.body.filename);
    expect((await probeVideoStreamInfo(png)).width).toBe(320);
    const sidecar = JSON.parse(await readFile(join(PATHS.images, 'handoff-walk-1958.metadata.json'), 'utf8'));
    expect(sidecar).toMatchObject({ originInstanceId: 'local-inst', handoffFrom: { clip: 'walk.mp4', atSec: 1.958 } });
    // The same handoff is extracted once.
    expect((await handoff(workId, 'A2')).body.filename).toBe(res.body.filename);
  });

  it('starts at the previous shot\'s clip offset and stays inside a clip shorter than offset plus length', async () => {
    const offset = await screenplay({ clipStartSec: 0.5 });
    expect((await handoff(offset, 'A2')).body.atSec).toBe(2.458);
    const past = await screenplay({ clipStartSec: 2.5 });
    // 2.5 + 2 runs past the 3 s clip, so the clip's own last frame.
    const res = await handoff(past, 'A2');
    expect(res.body.atSec).toBe(2.958);
    expect(existsSync(join(PATHS.images, res.body.filename))).toBe(true);
  });

  it('refuses with a plain reason when there is nothing to start from', async () => {
    const workId = await screenplay();
    const first = await handoff(workId, 'A1');
    expect(first.status).toBe(409);
    expect(first.body.error).toMatch(/first shot/);
    const stillOnly = await handoff(workId, 'A3');
    expect(stillOnly.status).toBe(409);
    expect(stillOnly.body.error).toMatch(/Shot A2 has no video take/);
    const rejected = await handoff(workId, 'A5');
    expect(rejected.status).toBe(409);
    expect(rejected.body.error).toMatch(/Shot A4 has no video take/);
    expect((await handoff(workId, 'Z9')).status).toBe(404);
  });
});
