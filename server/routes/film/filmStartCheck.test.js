/**
 * Film start check (#27727) through the public routes, against a real ffmpeg and synthetic pictures: the first picture
 * the cut plays of each clip is compared with the shot's start still, and can be saved as that still.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { PATHS } from '../../lib/fileUtils.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp, REMOTE_ADDRESS } from '../../test/helpers/hostControlTestHarness.js';

const auth = vi.hoisted(() => ({ enabled: false }));
const ffmpegMocks = vi.hoisted(() => ({ findFfmpeg: null, probeVideoGeometry: null, runFfmpegProcess: null }));
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-start-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-start-') }));
vi.mock('../../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../../lib/ffmpeg.js', async (importOriginal) => {
  const original = await importOriginal();
  ffmpegMocks.findFfmpeg = vi.fn((...args) => original.findFfmpeg(...args));
  ffmpegMocks.probeVideoGeometry = vi.fn((...args) => original.probeVideoGeometry(...args));
  ffmpegMocks.runFfmpegProcess = vi.fn((...args) => original.runFfmpegProcess(...args));
  return {
    ...original,
    findFfmpeg: ffmpegMocks.findFfmpeg,
    probeVideoGeometry: ffmpegMocks.probeVideoGeometry,
    runFfmpegProcess: ffmpegMocks.runFfmpegProcess,
  };
});
vi.mock('../../services/instanceIdentity.js', () => ({ UNKNOWN_INSTANCE_ID: 'unknown', getInstanceId: async () => 'local-inst' }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const { findFfmpeg, runFfmpegProcess } = await import('../../lib/ffmpeg.js');

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const { filmScript, filmDefaultTake } = await import('../../lib/film/filmScript.js');
const { shotStartImage } = await import('../../lib/film/filmShotPrompt.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-film-start-'), { recursive: true, force: true }));

const ffmpeg = await findFfmpeg();
const api = '/api/writers-room/works';

describe.skipIf(!ffmpeg)('Film start check', () => {
  const run = async (args) => {
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', ...args] });
    expect(made.ok, made.reason).toBe(true);
  };
  const lavfi = (source) => ['-f', 'lavfi', '-i', source];

  beforeAll(async () => {
    await mkdir(PATHS.videos, { recursive: true });
    await mkdir(PATHS.images, { recursive: true });
    const video = (name) => join(PATHS.videos, name);
    const image = (name) => join(PATHS.images, name);
    await run([...lavfi('color=c=blue:size=320x180:rate=24:duration=2'), '-pix_fmt', 'yuv420p', video('blue.mp4')]);
    await run([...lavfi('testsrc2=size=320x180:rate=24:duration=2'), '-pix_fmt', 'yuv420p', video('busy.mp4')]);
    // One second of red, then one of green: the head moves with a trim and with reverse.
    await run([...lavfi('color=c=red:size=320x180:rate=24:duration=1'), ...lavfi('color=c=green:size=320x180:rate=24:duration=1'),
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-pix_fmt', 'yuv420p', video('turn.mp4')]);
    for (const color of ['red', 'green', 'blue']) await run([...lavfi(`color=c=${color}:size=320x180`), '-frames:v', '1', image(`${color}.png`)]);
    // A lossy copy of the busy clip's first frame, standing in for another encode of the same picture.
    await run(['-i', video('busy.mp4'), '-frames:v', '1', '-q:v', '6', image('busy.jpg')]);
    // The same composition with one prop repainted.
    await run(['-i', video('busy.mp4'), '-vf', 'drawbox=x=20:y=30:w=90:h=80:color=white:t=fill', '-frames:v', '1', image('prop.png')]);
    // Red on the left, blue on the right; the clip is its mirror image.
    await run([...lavfi('color=c=red:size=160x180'), ...lavfi('color=c=blue:size=160x180'), '-filter_complex', '[0:v][1:v]hstack', '-frames:v', '1', image('split.png')]);
    await run(['-loop', '1', '-i', image('split.png'), '-t', '2', '-r', '24', '-pix_fmt', 'yuv420p', video('split.mp4')]);
  });

  async function film(shots) {
    const work = (await request(app).post(api).send({ title: 'Example Light', kind: 'screenplay' })).body;
    const body = ['INT. ROOM - DAY', ...shots.flatMap(([id, ...takes]) => [`[[SHOT ${id} 2s]]`, ...takes.map((take) => `[[TAKE ${take}]]`), 'Action.'])].join('\n');
    await request(app).put(`${api}/${work.id}/draft`).send({ body });
    return work.id;
  }
  const load = async (id) => {
    const work = (await request(app).get(`${api}/${id}`)).body;
    return { work, draft: work.drafts.find((item) => item.id === work.activeDraftVersionId) };
  };
  const finish = async (id, shots) => {
    const { draft } = await load(id);
    const res = await request(app).put(`${api}/${id}/versions/${draft.id}/finishing`).send({ baseRevision: draft.finishing?.revision ?? null, shots });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const check = async (id) => {
    const res = await request(app).get(`${api}/${id}/film/start-check`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return Object.fromEntries(res.body.shots.map((row) => [row.shotId, row]));
  };
  const save = async (id, row, base) => {
    const draft = base ?? (await load(id)).draft;
    return request(app).post(`${api}/${id}/film/shots/${row.shotId}/start-frame`)
      .send({ draftVersionId: draft.id, expectedContentHash: draft.contentHash, signature: row.signature });
  };

  it('separates a swapped take, a missing photo and unreadable media from a matching encode', async () => {
    const id = await film([
      ['SWAP', 'blue.mp4', 'red.png'], ['NONE', 'blue.mp4'], ['GONE', 'blue.mp4', 'lost.png'], ['SAME', 'busy.mp4', 'busy.jpg'],
      ['PROP', 'busy.mp4', 'prop.png'], ['LOST', 'absent.mp4', 'red.png'], ['STILL', 'red.png', 'blue.mp4'],
    ]);
    const before = (await load(id)).work;
    const rows = await check(id);
    expect(Object.values(rows).map((row) => [row.shotId, row.number, row.status])).toEqual([
      ['SWAP', 1, 'different'], ['NONE', 2, 'missing'], ['GONE', 3, 'missing'], ['SAME', 4, 'match'],
      ['PROP', 5, 'different'], ['LOST', 6, 'unreadable'],
    ]);
    expect(rows.SWAP).toMatchObject({ still: 'red.png', clip: 'blue.mp4', atSec: 0 });
    expect(rows.SWAP.headPreview).toMatch(/^data:image\/jpeg;base64,/);
    expect(rows.SWAP.stillPreview).toMatch(/^data:image\/jpeg;base64,/);
    expect(rows.NONE.stillPreview).toBeNull();
    // Read-only.
    expect((await load(id)).work).toEqual(before);
  });

  it('reads the first picture through the head trim, reverse and mirror the cut uses', async () => {
    const id = await film([['TRIM', 'turn.mp4', 'green.png'], ['BACK', 'turn.mp4', 'green.png'], ['FLIP', 'split.mp4', 'split.png']]);
    const plain = await check(id);
    expect([plain.TRIM.status, plain.BACK.status, plain.FLIP.status]).toEqual(['different', 'different', 'match']);
    await finish(id, { TRIM: { clipStartSec: 1 }, BACK: { reverse: true }, FLIP: { mirror: true } });
    const retimed = await check(id);
    // The cut mirrors the still too, so a mirrored pair still matches.
    expect([retimed.TRIM.status, retimed.BACK.status, retimed.FLIP.status]).toEqual(['match', 'match', 'match']);
  });

  it('saves the clip head as the start still, keeping the clip first and every other take', async () => {
    const id = await film([['A1', 'blue.mp4', 'red.png', 'green.png']]);
    const row = (await check(id)).A1;
    const res = await save(id, row);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(existsSync(join(PATHS.images, res.body.filename))).toBe(true);
    const [shot] = filmScript(res.body.work.activeDraftBody).scenes;
    expect(shot.takes.map((take) => take.filename)).toEqual(['blue.mp4', res.body.filename, 'red.png', 'green.png']);
    expect(filmDefaultTake(shot).filename).toBe('blue.mp4');
    // What the next clip preview names.
    expect(shotStartImage(shot)).toBe(res.body.filename);
    expect((await check(id)).A1.status).toBe('match');
  });

  // The picture tools are told apart by file name, so each shot here has its own clip and still.
  const ownMedia = async (name) => {
    await copyFile(join(PATHS.videos, 'blue.mp4'), join(PATHS.videos, `${name}.mp4`));
    await copyFile(join(PATHS.images, 'red.png'), join(PATHS.images, `${name}.png`));
    return [`${name}.mp4`, `${name}.png`];
  };
  /** Runs one check and resolves its rows with the clips probed and the files a picture was read from. */
  const traced = async (id) => {
    ffmpegMocks.probeVideoGeometry.mockClear();
    ffmpegMocks.runFfmpegProcess.mockClear();
    const rows = await check(id);
    return {
      rows,
      probed: ffmpegMocks.probeVideoGeometry.mock.calls.map(([path]) => basename(path)).sort(),
      decoded: ffmpegMocks.runFfmpegProcess.mock.calls.map(([{ args }]) => basename(args[args.indexOf('-i') + 1])).sort(),
    };
  };

  it('compares a shot again only when its take, still, crop, clip start or a file changes', async () => {
    const id = await film([['A', ...await ownMedia('a')], ['B', ...await ownMedia('b')]]);
    const first = await traced(id);
    expect([first.probed, first.decoded]).toEqual([['a.mp4', 'b.mp4'], ['a.mp4', 'a.png', 'b.mp4', 'b.png']]);
    const again = await traced(id);
    expect([again.probed, again.decoded]).toEqual([[], []]);
    expect(again.rows).toEqual(first.rows);

    const onlyA = async (clip, still) => {
      const next = await traced(id);
      expect([next.probed, next.decoded]).toEqual([[clip], [clip, still].sort()]);
      return next.rows.A;
    };
    await finish(id, { A: { clipStartSec: 1 } });
    await onlyA('a.mp4', 'a.png');
    await finish(id, { A: { clipStartSec: 1, framing: { fit: 'crop', x: 20, y: 50 } } });
    await onlyA('a.mp4', 'a.png');
    await finish(id, { A: { clipStartSec: 1, framing: { fit: 'crop', x: 20, y: 50, zoom: 1.5 } } });
    await onlyA('a.mp4', 'a.png');
    // Where a moving crop goes does not change the first picture.
    await finish(id, { A: { clipStartSec: 1, framing: { fit: 'crop', x: 20, y: 50, zoom: 1.5, to: { x: 80, y: 50, zoom: 2 } } } });
    expect((await traced(id)).decoded).toEqual([]);
    // Replaced on disk under the same name.
    await copyFile(join(PATHS.images, 'blue.png'), join(PATHS.images, 'a.png'));
    expect((await onlyA('a.mp4', 'a.png')).status).toBe('match');
    await copyFile(join(PATHS.videos, 'turn.mp4'), join(PATHS.videos, 'a.mp4'));
    expect((await onlyA('a.mp4', 'a.png')).status).toBe('different');
    const swap = async (from, to) => {
      const { activeDraftBody } = (await load(id)).work;
      await request(app).put(`${api}/${id}/draft`).send({ body: activeDraftBody.replace(`[[TAKE ${from}]]`, `[[TAKE ${to}]]`) });
    };
    await swap('a.png', 'green.png');
    await onlyA('a.mp4', 'green.png');
    await swap('a.mp4', 'busy.mp4');
    await onlyA('busy.mp4', 'green.png');
  });

  it('keeps and reviews again without a new comparison', async () => {
    const id = await film([['A1', ...await ownMedia('keep')]]);
    const row = (await check(id)).A1;
    await finish(id, { A1: { keptStart: row.signature } });
    const kept = await traced(id);
    expect([kept.rows.A1.status, kept.probed, kept.decoded]).toEqual(['kept', [], []]);
    await finish(id, { A1: {} });
    const reviewed = await traced(id);
    expect([reviewed.rows.A1, reviewed.probed, reviewed.decoded]).toEqual([row, [], []]);
  });

  it('keeps an intentionally different start until the comparison changes, and refuses a stale save', async () => {
    const id = await film([['A1', 'turn.mp4', 'blue.png']]);
    const row = (await check(id)).A1;
    await finish(id, { A1: { keptStart: row.signature } });
    expect((await check(id)).A1.status).toBe('kept');

    const { draft } = await load(id);
    await finish(id, { A1: { keptStart: row.signature, clipStartSec: 1 } });
    const moved = (await check(id)).A1;
    expect(moved.status).toBe('different');
    expect(moved.signature).not.toBe(row.signature);
    const oldFraming = await save(id, row, draft);
    expect([oldFraming.status, oldFraming.body.code]).toEqual([409, 'FILM_START_STALE']);

    await request(app).put(`${api}/${id}/draft`).send({ body: (await load(id)).work.activeDraftBody.replace('Action.', 'New action.') });
    const oldDraft = await save(id, moved, draft);
    expect([oldDraft.status, oldDraft.body.code]).toEqual([409, 'FILM_START_STALE']);
    expect((await load(id)).work.activeDraftBody).not.toContain('handoff-');
  });
});

describe('Film start check host-control authorization', () => {
  const mounts = [['/api/writers-room', writersRoomRoutes]];
  let workId;

  beforeAll(async () => {
    const created = await request(app).post(api).send({ title: 'Example Gate', kind: 'screenplay' });
    workId = created.body.id;
    await request(app).put(`${api}/${workId}/draft`).send({ body: 'INT. ROOM - DAY\nAction.' });
  });

  beforeEach(() => {
    auth.enabled = false;
    ffmpegMocks.findFfmpeg.mockClear();
    ffmpegMocks.probeVideoGeometry.mockClear();
    ffmpegMocks.runFfmpegProcess.mockClear();
  });

  it('refuses remote unauthenticated and managed-app callers without invoking ffmpeg or ffprobe', async () => {
    const path = `${api}/${workId}/film/start-check`;
    await expectRemoteRefusal(mounts, ['get', path, undefined, ffmpegMocks.findFfmpeg]);
    expect(ffmpegMocks.probeVideoGeometry).not.toHaveBeenCalled();
    expect(ffmpegMocks.runFfmpegProcess).not.toHaveBeenCalled();

    const managed = await callRoute(
      await hostControlApp('127.0.0.1', mounts),
      ['get', path],
      { Authorization: 'Bearer mu1_example' },
    );
    expect([managed.status, managed.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(ffmpegMocks.findFfmpeg).not.toHaveBeenCalled();
    expect(ffmpegMocks.probeVideoGeometry).not.toHaveBeenCalled();
    expect(ffmpegMocks.runFfmpegProcess).not.toHaveBeenCalled();
  });

  it('allows local loopback operators, signed-in operator sessions, and delegated agent sessions', async () => {
    const path = `${api}/${workId}/film/start-check`;
    const prevImpl = ffmpegMocks.findFfmpeg.getMockImplementation();
    if (!ffmpeg) ffmpegMocks.findFfmpeg.mockResolvedValue('/fake/ffmpeg');
    try {
      await expectAuthorizedWorkflows({
        auth,
        mounts,
        workflows: [['get', path, undefined, ffmpegMocks.findFfmpeg, 200]],
      });

      const { createSession } = await import('../../services/auth.js');
      auth.enabled = true;
      const operator = await createSession();
      const before = ffmpegMocks.findFfmpeg.mock.calls.length;
      const response = await callRoute(
        await hostControlApp(REMOTE_ADDRESS, mounts),
        ['get', path],
        { Authorization: `Bearer ${operator.token}` },
      );
      expect(response.status).toBe(200);
      expect(response.body.shots).toEqual([]);
      expect(ffmpegMocks.findFfmpeg).toHaveBeenCalledTimes(before + 1);
    } finally {
      if (!ffmpeg && prevImpl) ffmpegMocks.findFfmpeg.mockImplementation(prevImpl);
    }
  });
});
