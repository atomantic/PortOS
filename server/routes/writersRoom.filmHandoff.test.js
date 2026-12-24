/**
 * Film "Start from previous shot" (#24998) through the public route, against a real ffmpeg: the frame filed
 * for a shot is the last frame the cut shows of the previous shot's default video take.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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
const { filmShotSourceWindow } = await import('../lib/film/retime/shotSourceWindow.js');
const { resolveFilmCut } = await import('../services/writersRoom/filmChapterCut.js');
const { buildFfmpegArgs } = await import('../services/videoTimeline/local.js');
const { saveHistory } = await import('../services/videoGen/history.js');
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

// The acceptance for retimed shots (#25485): the handoff still is the frame Prepare cut actually renders last.
describe.skipIf(!ffmpeg)('Film handoff frame of a retimed shot', () => {
  const RETIMED = ['INT. ROOM - DAY', '[[SHOT R1 2s]]', '[[TAKE long.mp4 | Clip]]', 'Running.', '[[SHOT R2 2s]]', 'Then.'].join('\n');
  const ffmpegOk = async (args, onStdout) => {
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', ...args], ...(onStdout ? { onStdout } : {}) });
    expect(made.ok, made.reason).toBe(true);
  };
  // Small grayscale copies of each frame, so encodes of one source frame compare as nearly equal.
  const grayFrames = async (path) => {
    const chunks = [];
    await ffmpegOk(['-i', path, '-vf', 'scale=160:90,format=gray', '-f', 'rawvideo', 'pipe:1'], (chunk) => chunks.push(chunk));
    const raw = Buffer.concat(chunks);
    return Array.from({ length: raw.length / 14400 }, (_, index) => raw.subarray(index * 14400, (index + 1) * 14400));
  };
  const nearest = (frame, frames) => {
    const distance = (other) => other.reduce((sum, value, index) => sum + Math.abs(value - frame[index]), 0);
    const scores = frames.map(distance);
    return scores.indexOf(Math.min(...scores));
  };

  const TAKES = { long: { fps: 24, seconds: 6 }, smooth: { fps: 30, seconds: 6 }, exact: { fps: 30, seconds: 2 } };
  const sources = {};
  beforeAll(async () => {
    await mkdir(PATHS.videos, { recursive: true });
    const history = [];
    for (const [id, { fps, seconds }] of Object.entries(TAKES)) {
      const path = join(PATHS.videos, `${id}.mp4`);
      await ffmpegOk(['-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=${fps}:duration=${seconds}`, '-pix_fmt', 'yuv420p', path]);
      sources[id] = await grayFrames(path);
      history.push({ id, filename: `${id}.mp4`, width: 320, height: 180, numFrames: fps * seconds, fps });
    }
    await saveHistory(history);
  });

  it.each([
    ['at 2x', 'long', { clipStartSec: 0.5, speedFps: 24 }, 107],
    ['reversed', 'long', { clipStartSec: 0.5, reverse: true }, 12],
    ['reversed at 2x', 'long', { clipStartSec: 0.5, speedFps: 24, reverse: true }, 12],
    ['of a 30 fps take', 'smooth', {}, 59],
    ['of a 30 fps take at 2x', 'smooth', { speedFps: 24 }, 119],
    ['of a 30 fps take that ends with the shot', 'exact', {}, 59],
  ])('matches the cut\'s last frame %s', async (_label, take, settings, expected) => {
    const { fps } = TAKES[take];
    const source = sources[take];
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: RETIMED.replace('long.mp4', `${take}.mp4`) });
    const current = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    await request(app).put(`/api/writers-room/works/${work.id}/versions/${current.activeDraftVersionId}/finishing`)
      .send({ baseRevision: null, shots: { R1: settings } });
    const draft = (await request(app).get(`/api/writers-room/works/${work.id}`)).body.drafts.find((item) => item.id === current.activeDraftVersionId);

    const { resolved } = await resolveFilmCut(work.id, {
      draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: draft.soundtrack?.revision ?? null,
      target: 'film', range: { startShotId: 'R1', endShotId: 'R1' },
    });
    const cut = join(PATHS.videos, 'cut.mp4');
    const { args } = buildFfmpegArgs({ ...resolved, canonW: 320, canonH: 180, fps }, cut, { pictureOnly: true });
    await ffmpegOk(args);

    const res = await handoff(work.id, 'R2');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [still] = await grayFrames(join(PATHS.images, res.body.filename));
    expect(nearest(still, source)).toBe(expected);
    const shown = await grayFrames(cut);
    expect(nearest(shown.at(-1), source)).toBe(expected);
    // The first frame beside the cut is the one the helper names too.
    const window = filmShotSourceWindow({ startSec: 0, endSec: 2 }, settings, { durationSec: TAKES[take].seconds, fps });
    expect(nearest(shown[0], source)).toBe(Math.round(window.firstFrameSec * fps));
  }, 120_000);
});
