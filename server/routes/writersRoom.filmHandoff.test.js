/**
 * Film "Start from previous shot" (#24998) through the public route, against a real ffmpeg: the frame filed
 * for a shot is the last picture the cut shows of the previous shot's default take.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
// Spied, not replaced: the mirror cases read the arguments ffmpeg was really run with.
vi.mock('../lib/ffmpeg.js', { spy: true });

const { default: writersRoomRoutes } = await import('./writersRoom.js');
const { filmScript } = await import('../lib/film/filmScript.js');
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

// The filters of the last ffmpeg run that wrote the gallery picture `filename`.
const filtersOf = (filename) => {
  const args = vi.mocked(runFfmpegProcess).mock.calls.map(([call]) => call.args)
    .findLast((list) => list.at(-1) === join(PATHS.images, filename));
  return args && (args.includes('-vf') ? args[args.indexOf('-vf') + 1] : '');
};

const handoff = (workId, shotId) => request(app).post(`/api/writers-room/works/${workId}/film/shots/${shotId}/handoff-frame`);

async function screenplay({ clipStartSec, shots = clipStartSec ? { A1: { clipStartSec } } : null } = {}) {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: SCRIPT });
  if (shots) {
    const current = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const saved = await request(app).put(`/api/writers-room/works/${work.id}/versions/${current.activeDraftVersionId}/finishing`)
      .send({ baseRevision: null, shots });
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

  it.each([
    ['only the previous shot', { A1: { mirror: true } }, 'handoff-walk-1958-flip.png', 'hflip'],
    ['only this shot', { A2: { mirror: true } }, 'handoff-walk-1958-flip.png', 'hflip'],
    ['both shots', { A1: { mirror: true }, A2: { mirror: true } }, 'handoff-walk-1958.png', ''],
    ['neither shot', null, 'handoff-walk-1958.png', ''],
  ])('flips the frame when exactly one shot is mirrored (%s)', async (_label, shots, filename, filters) => {
    await rm(join(PATHS.images, filename), { force: true });
    const res = await handoff(await screenplay({ shots }), 'A2');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.filename).toBe(filename);
    expect(filtersOf(filename)).toBe(filters);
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
    const lost = await handoff(workId, 'A3');
    expect(lost.status).toBe(409);
    expect(lost.body.error).toMatch(/two\.png is not in the gallery/);
    const rejected = await handoff(workId, 'A5');
    expect(rejected.status).toBe(409);
    expect(rejected.body.error).toMatch(/Shot A4 has no usable take/);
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

describe('Joining Film shots by their frames (#27770)', () => {
  // J1 has its two frames, J2 opens on a still, J3 on a clip from 1 s in, J4 has nothing and the credits follow.
  const JOINS = [
    'INT. ROOM - DAY',
    '[[SHOT J1 2s]]', '[[TAKE open.png | Still]]', '[[TAKE close.png | Still]]', 'One.',
    '[[SHOT J2 2s]]', '[[TAKE next.png | Still]]', 'Two.',
    '[[SHOT J3 2s]]', '[[TAKE walk.mp4 | Clip]]', '[[TAKE third.png | Still]]', 'Three.',
    '[[SHOT J4 2s]]', 'Four.',
  ].join('\n');

  beforeAll(async () => {
    await mkdir(PATHS.images, { recursive: true });
    for (const name of ['open', 'close', 'next', 'third']) await writeFile(join(PATHS.images, `${name}.png`), 'png');
  });

  const read = async (workId) => (await request(app).get(`/api/writers-room/works/${workId}`)).body;
  async function film(script = JOINS, shots = null) {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: script });
    if (shots) {
      const saved = await request(app).put(`/api/writers-room/works/${work.id}/versions/${(await read(work.id)).activeDraftVersionId}/finishing`)
        .send({ baseRevision: null, shots });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    }
    return work.id;
  }
  // What the page holds: the saved draft it read.
  async function seen(workId) {
    const work = await read(workId);
    const draft = work.drafts.find((item) => item.id === work.activeDraftVersionId);
    return { draftVersionId: draft.id, expectedContentHash: draft.contentHash, expectedFinishingRevision: draft.finishing?.revision ?? null };
  }
  const joinFrames = async (workId, shotId, action, extra = {}) => request(app)
    .post(`/api/writers-room/works/${workId}/film/shots/${shotId}/${action}`).send({ ...await seen(workId), ...extra });
  async function after(workId, shotId) {
    const work = await read(workId);
    const draft = work.drafts.find((item) => item.id === work.activeDraftVersionId);
    return {
      takes: filmScript(work.activeDraftBody).scenes.find((shot) => shot.sceneId === shotId).takes.map((take) => take.filename),
      finishing: draft.finishing?.shots?.[shotId] ?? null,
    };
  }

  it('starts from the still the cut plays, not a clip listed after it (#28478)', async () => {
    // J1 plays open.png; the clip after it is never on screen.
    const script = JOINS.replace('[[TAKE close.png | Still]]', '[[TAKE walk.mp4 | Clip]]');
    const res = await handoff(await film(script), 'J2');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ filename: 'open.png', fromShotId: 'J1' });
  });

  it.skipIf(!ffmpeg)('starts from a flipped copy of a mirrored previous still', async () => {
    const still = join(PATHS.images, 'behind.png');
    await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=1:duration=1', '-frames:v', '1', still] });
    const res = await handoff(await film(JOINS.replace('open.png', 'behind.png'), { J1: { mirror: true } }), 'J2');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.filename).toBe('handoff-behind-png-0-flip.png');
    expect(filtersOf(res.body.filename)).toBe('hflip');
  });

  it('files the next shot\'s still after the shot\'s takes and ends the clip on it, in one save', async () => {
    const workId = await film();
    const res = await joinFrames(workId, 'J1', 'end-from-next');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.filename).toBe('next.png');
    expect(res.body.work.activeDraftBody).toContain('[[TAKE next.png | From next shot]]');
    expect(await after(workId, 'J1')).toEqual({ takes: ['open.png', 'close.png', 'next.png'], finishing: { endFrame: 'next.png' } });
  });

  it.skipIf(!ffmpeg)('ends on a flipped copy of a mirrored next still, and leaves the still as it was', async () => {
    const still = join(PATHS.images, 'facing.png');
    await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=1:duration=1', '-frames:v', '1', still] });
    const original = await readFile(still);
    const workId = await film(JOINS.replace('next.png', 'facing.png'), { J2: { mirror: true } });
    const res = await joinFrames(workId, 'J1', 'end-from-next');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.filename).toBe('handoff-facing-png-0-flip.png');
    expect(filtersOf(res.body.filename)).toBe('hflip');
    expect(existsSync(join(PATHS.images, res.body.filename))).toBe(true);
    expect(await readFile(still)).toEqual(original);
    expect(await after(workId, 'J1')).toMatchObject({ finishing: { endFrame: res.body.filename } });
  });

  it.skipIf(!ffmpeg)('takes the first picture the cut shows of the next shot\'s clip', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=3', '-pix_fmt', 'yuv420p', join(PATHS.videos, 'walk.mp4')] });
    expect(made.ok).toBe(true);
    const workId = await film(JOINS, { J3: { clipStartSec: 0.5 } });
    const res = await joinFrames(workId, 'J2', 'end-from-next');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.filename).toBe('handoff-walk-500.png');
    expect(await after(workId, 'J2')).toEqual({ takes: ['next.png', 'handoff-walk-500.png'], finishing: { endFrame: 'handoff-walk-500.png' } });
  });

  it('refuses with a plain reason and saves nothing', async () => {
    const workId = await film(`${JOINS}\n[[SHOT J5 2s]]\n[[TAKE lost.png | Still]]\n[[SHOT J6 2s]]\n[[TAKE open.png | Still]]\nSix.`);
    const before = (await read(workId)).activeDraftBody;
    for (const [shotId, reason] of [['J3', /J4 has no usable take/], ['J4', /start frame first/], ['J6', /last shot/]]) {
      const res = await joinFrames(workId, shotId, 'end-from-next');
      expect([res.status, res.body.error]).toEqual([409, expect.stringMatching(reason)]);
    }
    const missing = await joinFrames(await film(JOINS.replace('next.png', 'lost.png')), 'J1', 'end-from-next');
    expect([missing.status, missing.body.error]).toEqual([409, expect.stringMatching(/lost\.png is not in the gallery/)]);
    expect((await read(workId)).activeDraftBody).toBe(before);
  });

  it('neither trades nor joins a 3D rehearsal, in words that are true for it (#28668)', async () => {
    const layout = '[[TAKE layout.png | 3D rehearsal 1 #rehearsal | rejected]]';
    const refusal = [409, 'A 3D layout cannot be traded or joined. Choose a still first.'];
    const answer = ({ status, body }) => [status, body.error];
    const traded = await film(JOINS.replace('[[TAKE close.png', `${layout}\n[[TAKE close.png`), { J1: { endFrame: 'close.png' } });
    expect(answer(await joinFrames(traded, 'J1', 'trade-frames', { startStill: 'layout.png' }))).toEqual(refusal);
    // The layout is all the shot has to start from.
    const only = await film(JOINS.replace('[[TAKE open.png | Still]]\n[[TAKE close.png | Still]]', layout));
    expect(answer(await joinFrames(only, 'J1', 'end-from-next'))).toEqual(refusal);
    expect(await after(only, 'J1')).toEqual({ takes: ['layout.png'], finishing: null });
    // The next shot opens on the picture that is a layout here.
    const shared = await film(JOINS.replace('[[TAKE close.png | Still]]', '[[TAKE next.png | 3D rehearsal 1 #rehearsal | rejected]]'));
    expect(answer(await joinFrames(shared, 'J1', 'end-from-next'))).toEqual(refusal);
  });

  it('refuses a picture seen before the shot settings changed', async () => {
    const workId = await film();
    const res = await joinFrames(workId, 'J1', 'end-from-next', { expectedFinishingRevision: 'stale' });
    expect([res.status, res.body.code]).toEqual([409, 'FINISHING_CONFLICT']);
    expect(await after(workId, 'J1')).toEqual({ takes: ['open.png', 'close.png'], finishing: null });
  });

  it('trades the start and end frames, and the cut keeps playing its clip', async () => {
    const script = JOINS.replace('[[TAKE open.png | Still]]', '[[TAKE walk.mp4 | Clip]]\n[[TAKE open.png | Still]]');
    const workId = await film(script, { J1: { endFrame: 'close.png', mirror: true } });
    const res = await joinFrames(workId, 'J1', 'trade-frames', { startStill: 'open.png' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await after(workId, 'J1')).toEqual({ takes: ['walk.mp4', 'close.png', 'open.png'], finishing: { endFrame: 'open.png', mirror: true } });
  });

  it('makes the old end frame the shot\'s picture when its still is what the cut shows', async () => {
    const workId = await film(JOINS, { J1: { endFrame: 'close.png' } });
    expect((await joinFrames(workId, 'J1', 'trade-frames', { startStill: 'open.png' })).status).toBe(200);
    expect(await after(workId, 'J1')).toEqual({ takes: ['close.png', 'open.png'], finishing: { endFrame: 'open.png' } });
    const none = await joinFrames(await film(), 'J1', 'trade-frames', { startStill: 'open.png' });
    expect([none.status, none.body.code]).toEqual([409, 'FILM_TRADE_NO_END_FRAME']);
  });
});
