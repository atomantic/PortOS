/** A shot's 3D blocking saved as a layout still or a rehearsal clip, through the public route. The browser is a stand-in; the encoder is real. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { registerLateBoundService } from '../../lib/lateBoundServices.js';
import { findFfmpeg, probeVideoGeometry } from '../../lib/ffmpeg.js';
import { filmDefaultTake, filmScript } from '../../lib/film/filmScript.js';

vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-blocking-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-blocking-') }));
vi.mock('../../services/instanceIdentity.js', () => ({ UNKNOWN_INSTANCE_ID: 'unknown', getInstanceId: async () => 'local-inst' }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
const stub = vi.hoisted(() => ({ listIngredientsForRef: vi.fn(), renderPrevizFrames: vi.fn() }));
vi.mock('../../services/catalogDB/refs.js', async (importOriginal) => ({ ...await importOriginal(), listIngredientsForRef: stub.listIngredientsForRef }));

const { PATHS } = await import('../../lib/fileUtils.js');
const { default: writersRoomRoutes } = await import('../writersRoom.js');
const { readHistorySnapshot } = await import('../../services/videoGen/history.js');
const { listActiveRenders } = await import('../../services/renderActivity.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);
registerLateBoundService('greyboxRender', () => ({ renderPrevizFrames: stub.renderPrevizFrames }));

afterAll(() => rm(lazyTempDataRoot('portos-film-blocking-'), { recursive: true, force: true }));

const ffmpeg = await findFfmpeg({ requiredEncoder: 'libx264' });
const api = '/api/writers-room/works';
const SCRIPT = [
  'EXT. YARD - DAY', '[[SHOT walk 4s]]', 'MARA crosses the yard.', '[[SHOT wait 3s]]', '[[TAKE wait.png]]', 'She waits.', '[[SHOT long 20s]]', 'She sleeps.',
].join('\n');
const cast = [{ id: 'i-mara', name: 'Mara' }];
const shot = {
  set: { kind: 'builtin', id: 'floor' },
  blocking: [{ instanceId: 'i-mara', keys: [{ at: 0, position: [-2, 0, 0], facingDegrees: 90 }, { at: 1, position: [2, 0, 0], facingDegrees: 90 }] }],
};
const previz = { cast, shots: { walk: shot, long: shot } };
const files = async () => (await Promise.all([PATHS.images, PATHS.videos, PATHS.videoThumbnails, join(PATHS.data, 'greybox-renders')]
  .map((dir) => (existsSync(dir) ? readdir(dir) : [])))).flat().sort();

let drawn;
beforeEach(() => {
  vi.clearAllMocks();
  drawn = null;
  stub.listIngredientsForRef.mockResolvedValue([]);
  stub.renderPrevizFrames.mockReset().mockImplementation(async (frames, onFrame, { width, height }) => {
    drawn = { frames, width, height };
    const png = (await sharp({ create: { width, height, channels: 3, background: '#446688' } }).png().toBuffer()).toString('base64');
    for (const index of frames.keys()) await onFrame(png, index);
  });
});

async function film({ frame, blocked = previz, body = SCRIPT } = {}) {
  const work = (await request(app).post(api).send({ title: 'Example Yard', kind: 'screenplay' })).body;
  await request(app).put(`${api}/${work.id}/draft`).send({ body });
  const read = async () => (await request(app).get(`${api}/${work.id}`)).body;
  const draftOf = (data) => data.drafts.find((item) => item.id === data.activeDraftVersionId);
  const draft = draftOf(await read());
  const version = `${api}/${work.id}/versions/${draft.id}`;
  if (frame) {
    const framed = await request(app).put(`${version}/finishing`).send({ baseRevision: null, shots: {}, frame });
    expect(framed.status, JSON.stringify(framed.body)).toBe(200);
  }
  const placed = await request(app).put(`${version}/previz`).send({ baseRevision: null, baseContentHash: draft.contentHash, previz: blocked });
  expect(placed.status, JSON.stringify(placed.body)).toBe(200);
  const base = { draftVersionId: draft.id, expectedContentHash: draft.contentHash };
  const path = (shotId) => `${api}/${work.id}/film/shots/${shotId}/blocking-render`;
  return {
    id: work.id, draftId: draft.id, revision: placed.body.revision, read, path,
    start: (shotId, input) => request(app).post(path(shotId)).send({ ...base, ...input }),
    async render(shotId, input) {
      const started = await this.start(shotId, input);
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      return (await request(app).get(`${path(shotId)}/${started.body.jobId}/events`)).text;
    },
    shot: async (shotId) => filmScript((await read()).activeDraftBody).scenes.find((item) => item.sceneId === shotId),
  };
}

describe('Film blocking render', () => {
  it('saves the frame at the playhead as a layout still in the film\'s shape, out of the cut', async () => {
    const yard = await film({ frame: { aspect: '9:16', height: 1280 } });
    expect(await yard.render('walk', { what: 'still', at: 0.25, expectedPrevizRevision: yard.revision })).toContain('"type":"complete"');

    expect(drawn).toMatchObject({ width: 720, height: 1280 });
    expect(drawn.frames).toHaveLength(1);
    expect(drawn.frames[0].camera.aspect).toBe('9:16');
    expect(drawn.frames[0].actors[0].position[0]).toBeCloseTo(-1);

    const walk = await yard.shot('walk');
    expect(walk.takes).toEqual([expect.objectContaining({ name: '3D rehearsal 1', rehearsal: true, review: 'rejected', video: false })]);
    expect(filmDefaultTake(walk)).toBeNull();
    const [{ filename }] = walk.takes;
    expect(await sharp(join(PATHS.images, filename)).metadata()).toMatchObject({ format: 'png', width: 720, height: 1280 });
    // The record says which blocking the picture was made from.
    expect(JSON.parse(await readFile(join(PATHS.images, filename.replace('.png', '.metadata.json')), 'utf8'))).toMatchObject({
      source: 'film-blocking', filmBlocking: { workId: yard.id, draftId: yard.draftId, shotId: 'walk', previzRevision: yard.revision, atSec: 1 },
    });
  });

  it('draws the last frame for a playhead at the end of the shot', async () => {
    const yard = await film();
    await yard.render('walk', { what: 'still', at: 1 });
    expect(drawn.frames[0].cut.sceneId).toBe('walk');
    expect(drawn.frames[0].actors[0].position[0]).toBeCloseTo(2, 2);
  });

  it.skipIf(!ffmpeg)('saves a 4-second shot as a silent clip of 96 frames that a take can borrow its motion from', async () => {
    const yard = await film();
    const events = await yard.render('walk', { what: 'clip' });
    const walk = await yard.shot('walk');
    expect(walk.takes.map(({ name, video, review, rehearsal }) => ({ name, video, review, rehearsal }))).toEqual([
      { name: '3D rehearsal 1 · First frame', video: false, review: 'rejected', rehearsal: true },
      { name: '3D rehearsal 1', video: true, review: 'rejected', rehearsal: true },
    ]);
    const { filename } = walk.takes[1];
    expect(events).toContain(`"what":"clip","filename":"${filename}"`);

    // One frame of every 24th of a second, from the start of the shot and never into the next one.
    expect(drawn.frames).toHaveLength(96);
    expect(new Set(drawn.frames.map((frame) => frame.cut.sceneId))).toEqual(new Set(['walk']));
    expect(drawn.frames[48].actors[0].position[0]).toBeCloseTo(0);

    const path = join(PATHS.videos, filename);
    expect(await probeVideoGeometry(path)).toMatchObject({ width: 1920, height: 1080, fps: 24, numFrames: 96 });
    const row = (await readHistorySnapshot()).find((item) => item.filename === filename);
    expect(row).toMatchObject({ title: '3D rehearsal · walk', durationSec: 4, numFrames: 96, filmBlocking: { shotId: 'walk', previzRevision: yard.revision, durationSec: 4 } });
    expect(existsSync(join(PATHS.videoThumbnails, row.thumbnail))).toBe(true);

    const options = (await request(app).get(`${api}/${yard.id}/film/shots/walk/refine/reference?source=${filename}`)).body;
    expect(options.motionTakes).toEqual([expect.objectContaining({ filename, label: '3D rehearsal 1', blocked: null })]);
  }, 30_000);

  it('prepares the same cut with a rehearsal as without one', async () => {
    const yard = await film();
    const cut = async () => {
      const draft = (await yard.read()).drafts.find((item) => item.id === yard.draftId);
      const { status, body } = await request(app).post(`${api}/${yard.id}/film-chapter-cut`)
        .send({ target: 'film', draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: null });
      return { status, error: body.error };
    };
    const before = await cut();
    expect(before.error).toBe('Shot walk has no saved take.');
    await yard.render('walk', { what: 'still' });
    expect(await cut()).toEqual(before);
  });

  it('refuses a shot without blocking, one that is too long for a clip, and blocking or a script that changed, before a browser starts', async () => {
    const yard = await film();
    const unblocked = await yard.start('wait', { what: 'clip' });
    expect(unblocked.status).toBe(422);
    expect(unblocked.body.error).toBe('Shot wait has no 3D blocking yet. Block it first.');
    const long = await yard.start('long', { what: 'clip' });
    expect(long.status).toBe(422);
    expect(long.body.error).toMatch(/up to 12 s, and shot long is 20 s/);
    expect((await yard.start('walk', { what: 'still', expectedPrevizRevision: 'older' })).body.code).toBe('FILM_BLOCKING_CHANGED');
    expect((await yard.start('walk', { what: 'still', expectedContentHash: 'f'.repeat(64) })).status).toBe(409);
    expect((await yard.start('walk', { what: 'film' })).status).toBe(400);
    expect(stub.renderPrevizFrames).not.toHaveBeenCalled();
  });

  it('draws the film\'s linked Catalog place', async () => {
    const greybox = { version: 1, source: 'spec', parts: [{ id: 'deck', label: 'Deck', type: 'box', size: [8, 0.2, 8], position: [0, 0, 0], rotationDegrees: [0, 0, 0] }], zones: [], landmarks: [], anchors: [], shots: [] };
    stub.listIngredientsForRef.mockResolvedValue([{ ingredient: { id: 'cat-deck', type: 'place', name: 'Deck', payload: { greybox } }, role: 'place' }]);
    const yard = await film({ blocked: { cast, shots: { walk: { ...shot, set: { kind: 'catalog', ingredientId: 'cat-deck' } } } } });
    await yard.render('walk', { what: 'still' });
    expect(stub.listIngredientsForRef).toHaveBeenCalledWith('work', yard.id);
    expect(drawn.frames[0].greybox.parts.map((part) => part.id)).toEqual(['deck']);
  });

  it('runs one at a time as work an update waits for, and a cancel leaves no file, record or take', async () => {
    stub.renderPrevizFrames.mockImplementationOnce(async (_frames, onFrame, { signal }) => {
      await onFrame('AAAA', 0);
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    });
    const yard = await film();
    const [before, history, body] = [await files(), await readHistorySnapshot(), (await yard.read()).activeDraftBody];
    const { jobId } = (await yard.start('walk', { what: 'still' })).body;
    await vi.waitFor(() => expect(stub.renderPrevizFrames).toHaveBeenCalled());
    expect((await request(app).get(yard.path('walk'))).body).toEqual({ jobId });
    expect((await request(app).get(yard.path('wait'))).body).toEqual({ jobId: null });
    expect(listActiveRenders()).toEqual([expect.objectContaining({ kind: 'film-blocking', noun: '3D rehearsal', to: `/film/${yard.id}` })]);
    const second = await yard.start('walk', { what: 'clip' });
    expect(second.status).toBe(409);
    expect(second.body.error).toMatch(/Another 3D frame or rehearsal is rendering/);
    expect((await request(app).delete(`${yard.path('wait')}/${jobId}`)).status).toBe(404);

    expect((await request(app).delete(`${yard.path('walk')}/${jobId}`)).body.ok).toBe(true);
    expect((await request(app).get(`${yard.path('walk')}/${jobId}/events`)).text).toContain('"type":"canceled"');
    expect(listActiveRenders()).toEqual([]);
    expect(await files()).toEqual(before);
    expect(await readHistorySnapshot()).toEqual(history);
    expect((await yard.read()).activeDraftBody).toBe(body);
  });

  it('limits the time of the drawing, not the wait for the shared browser', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const limits = () => timers.mock.calls.filter(([, ms]) => ms === 300_000);
    const waiting = [];
    stub.renderPrevizFrames.mockImplementationOnce(async (_frames, _onFrame, { signal, onStart }) => {
      waiting.push(limits().length);
      onStart();
      const [[expire]] = limits();
      expire();
      signal.throwIfAborted();
    });
    const yard = await film();
    const before = await files();
    expect(await yard.render('walk', { what: 'still' })).toContain('The 3D render took too long and was stopped. Nothing was saved.');
    expect(waiting).toEqual([0]);
    expect(await files()).toEqual(before);
    timers.mockRestore();
  });

  it.skipIf(!ffmpeg)('leaves nothing behind when the shot is gone before the clip can be filed', async () => {
    const yard = await film();
    const [before, history] = [await files(), await readHistorySnapshot()];
    const draw = stub.renderPrevizFrames.getMockImplementation();
    stub.renderPrevizFrames.mockImplementationOnce(async (...args) => {
      await draw(...args);
      await request(app).put(`${api}/${yard.id}/draft`).send({ body: 'EXT. YARD - DAY\n[[SHOT other 2s]]\nRain.' });
    });
    expect(await yard.render('walk', { what: 'clip' })).toContain('Shot walk is no longer in the open version, so nothing was saved.');
    expect(await files()).toEqual(before);
    expect(await readHistorySnapshot()).toEqual(history);
  }, 30_000);
});
