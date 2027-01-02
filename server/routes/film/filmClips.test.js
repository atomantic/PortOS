import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { PATHS } from '../../lib/fileUtils.js';
import { composeShotPrompt, scriptShotPrompt, shotMotionText } from '../../lib/film/filmShotPrompt.js';
import { filmShotCamera } from '../../lib/film/camera/filmCameraSetups.js';
import { STYLE_PRESETS } from '../../lib/writersRoomStylePresets.js';
import { filmScript } from '../../lib/film/filmScript.js';

const state = vi.hoisted(() => ({ submit: vi.fn(), preview: vi.fn(), room: vi.fn(), jobs: [], settings: {}, linked: [] }));
// Both modules: the gallery resolver reads `paths.js`, the stores read `fileUtils.js`.
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-clips-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-clips-') }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
// The Film Cast tab's links live in Postgres; a test names them directly.
vi.mock('../../services/catalog/catalogDB.js', async (original) => ({
  ...await original(), listIngredientsForRef: async () => state.linked, listRefsForIngredient: async () => [],
  listMediaForIngredients: async () => new Map(),
}));
vi.mock('../../services/settings.js', () => ({ getSettings: async () => state.settings }));
vi.mock('../../services/videoGen/submitJob.js', () => ({ submitVideoGenJob: state.submit }));
vi.mock('../../services/videoGen/promptPreview.js', () => ({ previewVideoPrompt: state.preview }));
// The install's local catalog depends on the host platform; the batch only needs a model that starts from a still.
vi.mock('../../lib/mediaModels.js', async (original) => ({
  ...await original(), getVideoModels: () => [{ id: 'ltx23_unified', name: 'Example local model', supportedModes: ['text', 'image'] }],
}));
vi.mock('../../services/mediaJobQueue/index.js', async (original) => ({
  ...await original(), assertMediaQueueRoom: state.room, enqueueJob: async () => ({ jobId: 'retry-job' }),
  getJob: id => state.jobs.find(job => job.id === id),
  checkRemoteRequestAgain: async (jobId) => ({ jobId }), listJobs: ({ kind } = {}) => state.jobs.filter(job => !kind || job.kind === kind),
  cancelQueuedJobs: async ({ kind, match }) => {
    const waiting = state.jobs.filter(job => job.status === 'queued' && (!kind || job.kind === kind) && (!match || match(job)));
    waiting.forEach((job) => { job.status = 'canceled'; });
    return { canceled: waiting.length };
  },
}));

const { default: writersRoomRoutes } = await import('../writersRoom.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-film-clips-'), { recursive: true, force: true }));

const LOCAL = 'ltx23_unified';
// Six timed shots: A1 and A2 are approved stills waiting for a clip, A3 already has a clip, A4's still is
// rejected, A5 has a clip rendering and B1 has an approved still the gallery lost.
const SCRIPT = [
  'INT. LIGHTHOUSE - NIGHT',
  '[[SHOT A1 4s | Wide on the lamp room]]', '[[TAKE lamp.png | Image Gen still | approved]]', 'The lamp turns.',
  '[[SHOT A2 3s | Close on the keeper]]', '[[TAKE keeper.png | Image Gen still | approved]]', 'MARA', 'Who rang the bell?',
  '[[SHOT A3 2s]]', '[[TAKE stairs.png | Image Gen still | approved]]', '[[TAKE stairs.mp4 | Video Gen clip]]', 'Footsteps below.',
  '[[SHOT A4 5s]]', '[[TAKE rain.png | Image Gen still | rejected]]', 'Rain on the glass.',
  '[[SHOT A5 6s | Boat in the fog]]', '[[TAKE boat.png | Image Gen still | approved]]', 'A hull slides past.',
  'EXT. PIER - DAWN',
  '[[SHOT B1 4s]]', '[[TAKE gone.png | Image Gen still | approved]]', 'Gulls.',
].join('\n');

async function screenplay({ script = SCRIPT, frame } = {}) {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: script });
  if (frame) {
    const current = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const saved = await request(app).put(`/api/writers-room/works/${work.id}/versions/${current.activeDraftVersionId}/finishing`).send({ baseRevision: null, frame });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  }
  const saved = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
  const draft = saved.drafts.find((item) => item.id === saved.activeDraftVersionId);
  return { workId: work.id, snapshot: { draftVersionId: draft.id, expectedContentHash: draft.contentHash, lane: 'local', model: LOCAL } };
}

const url = (workId, path = '') => `/api/writers-room/works/${workId}/film/clips${path}`;

beforeEach(async () => {
  vi.clearAllMocks();
  state.jobs = [];
  state.settings = {};
  state.linked = [];
  await mkdir(PATHS.images, { recursive: true });
  for (const file of ['lamp', 'keeper', 'stairs', 'rain', 'boat']) await writeFile(join(PATHS.images, `${file}.png`), 'png');
  let next = 0;
  state.submit.mockImplementation(async () => ({ jobId: `clip-job-${++next}` }));
  state.preview.mockImplementation(async (body) => ({ backend: body.backend, sentPrompt: body.prompt, sentNegativePrompt: null }));
});

const videoJob = (id, status, workId, snapshot, shotId, over = {}) => ({
  id, kind: 'video', status, error: status === 'failed' ? 'provider said no' : undefined, queuedAt: '2026-12-01T09:00:00.000Z',
  ...(status === 'failed' || status === 'canceled' ? { completedAt: '2026-12-01T09:30:00.000Z' } : {}),
  params: { mode: 'local', prompt: 'a lantern', filmShot: { workId, draftId: snapshot.draftVersionId, shotId } }, ...over,
});

describe('Film clips batch', () => {
  it('plans a clip for each approved still without a clip and lists every other shot with its reason', async () => {
    const { workId, snapshot } = await screenplay();
    state.jobs = [videoJob('rendering', 'running', workId, snapshot, 'A5')];

    const preview = await request(app).post(url(workId, '/preview')).send(snapshot);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ lane: 'local', model: LOCAL, count: 2, estimateUsd: 0, unpriced: 0, maxBatch: 40 });
    expect(preview.body.shots.map((shot) => [shot.shotId, shot.still])).toEqual([['A1', 'lamp.png'], ['A2', 'keeper.png']]);
    expect(preview.body.skipped).toEqual([
      { shotId: 'A3', reason: 'already has a clip' },
      { shotId: 'A4', reason: 'its still is rejected' },
      { shotId: 'A5', reason: 'a clip is already rendering' },
      { shotId: 'B1', reason: 'its still is not in the gallery' },
    ]);
    expect(preview.body.shots[0].prompt).toContain('Wide on the lamp room');
    expect(preview.body.shots[0]).not.toHaveProperty('body');
    expect(preview.body.shots[0].sentPrompt).toBe(preview.body.shots[0].prompt);
    expect(state.submit).not.toHaveBeenCalled();
  });

  it('composes a clip from the Catalog cast linked in the Cast tab, the same prompt the shot panel shows', async () => {
    const { workId, snapshot } = await screenplay();
    state.linked = [{ role: 'character', ingredient: { id: 'cat-mara', type: 'character', name: 'Mara', payload: { physicalDescription: 'a keeper from the catalog' } } }];
    const cast = (await request(app).get(`/api/writers-room/works/${workId}/cast`)).body;
    expect(cast.characters).toHaveLength(1);
    const work = (await request(app).get(`/api/writers-room/works/${workId}`)).body;
    const scene = filmScript(SCRIPT).scenes.find(shot => shot.sceneId === 'A2');
    const panel = composeShotPrompt({ title: work.title, shot: scene, text: scriptShotPrompt(scene), worldStyle: work.imageStyle?.prompt || '', characters: cast.characters, places: cast.places });
    const preview = (await request(app).post(url(workId, '/preview')).send(snapshot)).body;
    expect(preview.shots.find(shot => shot.shotId === 'A2').prompt).toBe(panel.prompt);
    expect(panel.prompt).toContain('a keeper from the catalog');
  });

  it('queues each clip with its still, the filmShot tag, the film frame size and a length covering the shot', async () => {
    const { workId, snapshot } = await screenplay({ frame: { aspect: '9:16', height: 720 } });
    const queued = await request(app).post(url(workId)).send(snapshot);
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.jobs).toEqual([{ jobId: 'clip-job-1', shotId: 'A1' }, { jobId: 'clip-job-2', shotId: 'A2' }, { jobId: 'clip-job-3', shotId: 'A5' }]);
    expect(state.room).toHaveBeenCalledWith(3);
    const bodies = state.submit.mock.calls.map(([body]) => body);
    expect(bodies[0]).toMatchObject({
      backend: 'local', modelId: LOCAL, mode: 'image', sourceImageFile: 'lamp.png', width: 406, height: 720, fps: 24,
      filmShot: { workId, draftId: snapshot.draftVersionId, shotId: 'A1' },
    });
    expect(bodies[0].prompt).toContain('Wide on the lamp room');
    // 4 s at 24 fps needs 97 frames; 3 s needs 73; 6 s needs 145.
    expect(bodies.map((body) => body.numFrames)).toEqual([97, 73, 145]);
    expect(bodies[1]).toMatchObject({ sourceImageFile: 'keeper.png', filmShot: { shotId: 'A2' } });
  });

  it('keeps clip generation wide when the output is a full-height portrait crop', async () => {
    const { workId, snapshot } = await screenplay({ frame: { aspect: '9:16', height: 1920, sourceAspect: '16:9', fit: 'crop' } });
    const queued = await request(app).post(url(workId)).send({ ...snapshot, shotIds: ['A1'] });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(state.submit.mock.calls[0][0]).toMatchObject({ sourceImageFile: 'lamp.png', width: 1920, height: 1080 });
  });

  it('quotes the same capped request size and provider length that it submits for a short cut', async () => {
    const { workId, snapshot } = await screenplay({
      script: SCRIPT.replace('A1 4s', 'A1 1.25s'), frame: { aspect: '4:3', height: 2160, sourceAspect: '16:9', fit: 'crop' },
    });
    state.settings = { imageGen: { grok: { enabled: true } } };
    const input = { ...snapshot, lane: 'grok', model: undefined, shotIds: ['A1'], startStill: 'lamp.png' };
    const preview = await request(app).post(url(workId, '/preview')).send(input);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const quoted = preview.body.shots[0];
    expect(quoted).toMatchObject({ still: 'lamp.png', seconds: 1.25, clipSec: 6, width: 2048, height: 1152 });
    expect(state.submit).not.toHaveBeenCalled();
    const queued = await request(app).post(url(workId)).send({ ...input, acceptUnpriced: true });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(state.submit.mock.calls[0][0]).toMatchObject({
      sourceImageFile: quoted.still, width: quoted.width, height: quoted.height, grokDuration: quoted.clipSec,
    });
  });

  it('previews and queues a single clip-only motion override without changing the saved shot', async () => {
    const { workId, snapshot } = await screenplay();
    const input = { ...snapshot, shotIds: ['A1'], startStill: 'lamp.png', motionOverride: 'The lamp slowly tilts.' };
    const preview = await request(app).post(url(workId, '/preview')).send(input);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.shots[0].prompt).toContain(input.motionOverride);
    expect(state.submit).not.toHaveBeenCalled();
    expect((await request(app).post(url(workId, '/preview')).send({ ...input, shotIds: ['A1', 'A2'] })).status).toBe(400);
    expect((await request(app).post(url(workId, '/preview')).send({ ...input, motionOverride: ' ' })).status).toBe(400);
    const queued = await request(app).post(url(workId)).send(input);
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(state.submit.mock.calls[0][0]).toMatchObject({
      prompt: preview.body.shots[0].prompt, filmShot: { motionOverride: input.motionOverride, pinnedStill: true },
    });
    const original = await request(app).post(url(workId, '/preview')).send({ ...snapshot, shotIds: ['A1'], startStill: 'lamp.png' });
    expect(original.body.shots[0].prompt).not.toContain(input.motionOverride);
  });

  it('recovers the exact prior Grok motion and sent prompt, or refuses an unlinked take and missing source', async () => {
    const { workId, snapshot } = await screenplay({ script: SCRIPT.replace('The lamp turns.', '[[TAKE custom.mp4 | Generated]]\nThe lamp turns.') });
    state.settings = { imageGen: { grok: { enabled: true } } };
    const input = { ...snapshot, model: undefined, lane: 'grok', shotIds: ['A1'], startStill: 'lamp.png', motionOverride: 'The lamp turns slowly.', houseRules: false, acceptUnpriced: true };
    expect((await request(app).post(url(workId)).send(input)).status).toBe(202);
    const tag = state.submit.mock.calls[0][0].filmShot;
    // A previous installation kept only the custom motion on its archived job tag.
    const { clipRecipe, ...oldTag } = tag;
    state.jobs = [videoJob('custom', 'completed', workId, snapshot, 'A1', {
      params: { filmShot: oldTag, mode: 'grok', duration: clipRecipe.clipSec, width: clipRecipe.width, height: clipRecipe.height },
      result: { filename: 'custom.mp4' },
    })];
    await writeFile(join(PATHS.data, 'video-history.json'), JSON.stringify([{ id: 'custom', filename: 'custom.mp4', modelId: 'grok', sourceImageFile: 'lamp.png', prompt: input.motionOverride, sentPrompt: 'The lamp turns slowly. Camera stays still.' }]));
    const endpoint = shotId => `/api/writers-room/works/${workId}/film/shots/${shotId}/clip-provenance?source=custom.mp4`;
    const before = state.submit.mock.calls.length;
    const read = await request(app).get(endpoint('A1'));
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({ model: 'grok', custom: true, motion: input.motionOverride, sentPrompt: 'The lamp turns slowly. Camera stays still.', retry: { lane: 'grok', startStill: 'lamp.png', motion: input.motionOverride, houseRules: false } });
    expect((await request(app).get(endpoint('A2'))).status).toBe(404);
    expect(state.submit).toHaveBeenCalledTimes(before);
    await rm(join(PATHS.images, 'lamp.png'));
    const missing = await request(app).get(endpoint('A1'));
    expect(missing.body).toMatchObject({ motion: input.motionOverride, retry: null, retryBlocked: expect.stringMatching(/gallery/) });
  });

  it('reads durable render provenance after its queue job has aged out and labels unavailable legacy motion honestly', async () => {
    const { workId, snapshot } = await screenplay({ script: SCRIPT.replace('The lamp turns.', '[[TAKE durable.mp4 | Generated]]\n[[TAKE legacy.mp4 | Old]]\nThe lamp turns.') });
    const input = { ...snapshot, shotIds: ['A1'], startStill: 'lamp.png', motionOverride: 'A slow tilt.' };
    expect((await request(app).post(url(workId)).send(input)).status).toBe(202);
    const tag = state.submit.mock.calls[0][0].filmShot;
    await writeFile(join(PATHS.data, 'video-history.json'), JSON.stringify([
      { id: 'durable', filename: 'durable.mp4', modelId: LOCAL, filmClipProvenance: { workId, shotId: 'A1', draftId: snapshot.draftVersionId, historyId: 'durable', filename: 'durable.mp4', recipe: tag.clipRecipe, custom: true, prompt: 'A slow tilt.', sentPrompt: 'A slow tilt. Hold.' } },
      { id: 'legacy', filename: 'legacy.mp4', modelId: LOCAL, prompt: 'Old composed text.' },
    ]));
    const endpoint = source => `/api/writers-room/works/${workId}/film/shots/A1/clip-provenance?source=${source}`;
    expect((await request(app).get(endpoint('durable.mp4'))).body).toMatchObject({ motion: 'A slow tilt.', sentPrompt: 'A slow tilt. Hold.', retry: { lane: 'local', model: LOCAL, startStill: 'lamp.png' } });
    expect((await request(app).get(endpoint('legacy.mp4'))).body).toMatchObject({ motion: null, prompt: 'Old composed text.', retry: null });
  });

  it('prefers the exact canonical history id and refuses ambiguous filenames and conflicting Film origins', async () => {
    const { workId, snapshot } = await screenplay({ script: SCRIPT.replace('The lamp turns.', '[[TAKE canonical.mp4 | Canonical]]\n[[TAKE ambiguous.mp4 | Ambiguous]]\n[[TAKE foreign.mp4 | Foreign]]\n[[TAKE mismatch.mp4 | Mismatch]]\nThe lamp turns.') });
    const foreign = { workId: 'other-work', draftId: snapshot.draftVersionId, shotId: 'A1', historyId: 'foreign', filename: 'foreign.mp4', prompt: 'Unrelated secret' };
    // Rendered for another shot of this film, then listed on A1 (a split, or Use in shot).
    const sibling = { ...foreign, workId, shotId: 'A2', historyId: 'canonical', filename: 'canonical.mp4', prompt: 'Correct original', sentPrompt: 'Correct original, sent' };
    await writeFile(join(PATHS.data, 'video-history.json'), JSON.stringify([
      { id: 'wrong', filename: 'canonical.mp4', modelId: 'grok', prompt: 'Wrong duplicate' },
      { id: 'canonical', filename: 'canonical.mp4', modelId: 'grok', prompt: 'Correct original', filmClipProvenance: sibling },
      { id: 'alias1', filename: 'ambiguous.mp4', modelId: 'grok', prompt: 'Wrong one' },
      { id: 'alias2', filename: 'ambiguous.mp4', modelId: 'grok', prompt: 'Wrong two' },
      { id: 'foreign', filename: 'foreign.mp4', modelId: 'grok', prompt: 'Wrong origin', filmClipProvenance: foreign },
      { id: 'mismatch', filename: 'other.mp4', modelId: 'grok', prompt: 'Wrong file' },
      { id: 'mismatch-alias', filename: 'mismatch.mp4', modelId: 'grok', prompt: 'Wrong fallback' },
    ]));
    const endpoint = source => `/api/writers-room/works/${workId}/film/shots/A1/clip-provenance?source=${source}`;
    expect((await request(app).get(endpoint('canonical.mp4'))).body).toMatchObject({ model: 'grok', prompt: 'Correct original', sentPrompt: 'Correct original, sent' });
    for (const file of ['ambiguous.mp4', 'foreign.mp4', 'mismatch.mp4']) {
      expect((await request(app).get(endpoint(file))).body).toMatchObject({ model: null, prompt: null, sentPrompt: null, retry: null });
    }
    state.jobs = [videoJob('canonical', 'completed', 'other-work', snapshot, 'A1',{ result: { filename: 'canonical.mp4' } })];
    expect((await request(app).get(endpoint('canonical.mp4'))).body).toMatchObject({ model: null, prompt: null, sentPrompt: null, retry: null });
  });

  it('counts a still that is not approved only when asked, and honors the shot range and the batch cap', async () => {
    const script = ['INT. ROOM - DAY', ...Array.from({ length: 43 }, (_, index) => `[[SHOT S${index + 1} 2s]]\n[[TAKE s${index + 1}.png | still | ${index === 0 ? 'rejected' : 'approved'}]]\nAction ${index + 1}.`)].join('\n');
    const { workId, snapshot } = await screenplay({ script });
    await Promise.all(Array.from({ length: 43 }, (_, index) => writeFile(join(PATHS.images, `s${index + 1}.png`), 'png')));

    const capped = (await request(app).post(url(workId, '/preview')).send(snapshot)).body;
    expect(capped.count).toBe(40);
    expect(capped.shots[0].shotId).toBe('S2');
    expect(capped.skipped.map((item) => item.shotId)).toEqual(['S1', 'S42', 'S43']);
    expect(capped.skipped[0].reason).toBe('its still is rejected');
    expect(capped.skipped.at(-1).reason).toContain('40-clip batch limit');

    const ranged = (await request(app).post(url(workId, '/preview')).send({ ...snapshot, fromShot: 'S3', toShot: 'S5' })).body;
    expect(ranged.shots.map((shot) => shot.shotId)).toEqual(['S3', 'S4', 'S5']);
    expect(ranged.skipped).toEqual([]);

    const plain = await screenplay({ script: ['INT. ROOM - DAY', '[[SHOT P1 2s]]', '[[TAKE p1.png | still]]', 'Hello.'].join('\n') });
    await writeFile(join(PATHS.images, 'p1.png'), 'png');
    const strict = (await request(app).post(url(plain.workId, '/preview')).send(plain.snapshot)).body;
    expect(strict).toMatchObject({ count: 0, skipped: [{ shotId: 'P1', reason: 'its still is not approved' }] });
    const loose = (await request(app).post(url(plain.workId, '/preview')).send({ ...plain.snapshot, onlyApproved: false })).body;
    expect(loose.shots.map((shot) => shot.shotId)).toEqual(['P1']);
  });

  it('refuses a To shot that comes before the From shot on the preview and the queue, queueing nothing', async () => {
    const { workId, snapshot } = await screenplay();
    const inverted = { ...snapshot, fromShot: 'A5', toShot: 'A1' };
    for (const path of ['/preview', '']) {
      const res = await request(app).post(url(workId, path)).send(inverted);
      expect([res.status, res.body.code], JSON.stringify(res.body)).toEqual([422, 'FILM_CLIPS_RANGE']);
    }
    expect(state.submit).not.toHaveBeenCalled();
  });

  it('sends the selected alternate still to Gemini for one shot with an existing clip, with consent and the wide source', async () => {
    const script = SCRIPT.replace('[[TAKE stairs.mp4', '[[TAKE keeper.png | alternate]]\n[[TAKE stairs.mp4');
    const { workId, snapshot } = await screenplay({ script, frame: { aspect: '4:3', height: 720, sourceAspect: '16:9', fit: 'crop' } });
    const input = { ...snapshot, shotIds: ['A3'], lane: 'gemini', model: undefined, startStill: 'keeper.png', onlyApproved: false };
    const preview = await request(app).post(url(workId, '/preview')).send(input);
    expect(preview.body).toMatchObject({
      lane: 'gemini', estimateUsd: null, unpriced: 1, shots: [{ shotId: 'A3', hasClip: true, still: 'keeper.png', width: 1280, height: 720, clipSec: 10 }],
    });
    const planned = state.preview.mock.calls[0][0];
    expect(planned).toMatchObject({
      backend: 'gemini', mode: 'image', width: 1280, height: 720, sourceImageFile: 'keeper.png',
      filmShot: { shotId: 'A3', pinnedStill: true, expected: { still: 'keeper.png' } },
    });
    expect((await request(app).post(url(workId)).send(input)).body.code).toBe('FILM_CLIPS_PRICE_UNKNOWN');
    expect(state.submit).not.toHaveBeenCalled();
    const queued = await request(app).post(url(workId)).send({ ...input, acceptUnpriced: true });
    expect(queued.status).toBe(202);
    expect(state.submit).toHaveBeenCalledExactlyOnceWith(planned, {});
    const failed = videoJob('accepted', 'failed', workId, snapshot, 'A3', { remoteRequest: { request: { requestId: 'example' }, meta: {} } });
    failed.params.filmShot = planned.filmShot;
    state.jobs = [failed];
    expect((await request(app).get(url(workId))).body.failed).toMatchObject([{ jobId: 'accepted', collectable: true }]);
  });

  it('never substitutes a different frame when one named shot or its start frame is invalid', async () => {
    const script = SCRIPT.replace('[[TAKE stairs.mp4', '[[TAKE rain.png | not this | rejected]]\n[[TAKE boat.png | alternate]]\n[[TAKE stairs.mp4');
    const { workId, snapshot } = await screenplay({ script });
    const input = { ...snapshot, shotIds: ['A3'], startStill: 'lamp.png' };
    for (const path of ['/preview', '']) {
      for (const changes of [{ shotIds: undefined }, { shotIds: ['A3', 'A1'] }, { fromShot: 'A3' }, { startStill: '../lamp.png' }, { startStill: 'stairs.mp4' }]) {
        expect((await request(app).post(url(workId, path)).send({ ...input, ...changes })).status).toBe(400);
      }
    }
    for (const startStill of ['lamp.png', 'rain.png', 'boat.png']) {
      const picked = { ...input, startStill };
      expect((await request(app).post(url(workId, '/preview')).send(picked)).body).toMatchObject({ count: 0, skipped: [{ shotId: 'A3' }] });
      expect((await request(app).post(url(workId)).send(picked)).body.code).toBe('FILM_CLIPS_EMPTY');
    }
    expect(state.submit).not.toHaveBeenCalled();
  });

  it('starts from a 3D layout only when the director picks it, and never counts it as a rejected still', async () => {
    const script = SCRIPT.replace('[[TAKE rain.png | Image Gen still | rejected]]', '[[TAKE rain.png | 3D rehearsal 1 #rehearsal | rejected]]');
    const { workId, snapshot } = await screenplay({ script });
    const plan = async (extra) => (await request(app).post(url(workId, '/preview')).send({ ...snapshot, shotIds: ['A4'], onlyApproved: false, ...extra })).body;
    expect(await plan()).toMatchObject({ count: 0, skipped: [{ shotId: 'A4', reason: 'no still yet' }] });
    expect(await plan({ startStill: 'rain.png' })).toMatchObject({ count: 1, skipped: [] });
  });

  it('skips shots beyond the Gemini composer length or canvas', async () => {
    const { workId, snapshot } = await screenplay({ script: SCRIPT.replace('A1 4s', 'A1 12s'), frame: { aspect: '4:3', height: 720 } });
    const preview = await request(app).post(url(workId, '/preview')).send({ ...snapshot, lane: 'gemini', model: undefined, shotIds: ['A1', 'A2'] });
    expect(preview.body).toMatchObject({ count: 0, skipped: [
      { shotId: 'A1', reason: expect.stringContaining('longer than one Gemini') },
      { shotId: 'A2', reason: expect.stringContaining('16:9 or 9:16') },
    ] });
  });

  it('prices a hosted lane per clip and requires the tick for a lane with no price', async () => {
    const { workId, snapshot } = await screenplay();
    state.settings = { videoGen: { fal: { apiKey: 'example-key' } }, imageGen: { grok: { enabled: true } } };

    const fal = (await request(app).post(url(workId, '/preview')).send({ ...snapshot, lane: 'fal', model: 'fal-ai/minimax/hailuo-02/standard/image-to-video' })).body;
    expect(fal.count).toBe(3);
    expect(fal.unpriced).toBe(0);
    expect(fal.estimateUsd).toBeGreaterThan(0);
    expect(fal.shots[0]).toMatchObject({ costUsd: expect.any(Number), clipSec: 6 });

    const grok = { ...snapshot, lane: 'grok', model: undefined };
    const unpriced = (await request(app).post(url(workId, '/preview')).send(grok)).body;
    expect(unpriced).toMatchObject({ count: 3, unpriced: 3, estimateUsd: null });
    const refused = await request(app).post(url(workId)).send(grok);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('FILM_CLIPS_PRICE_UNKNOWN');
    expect(state.submit).not.toHaveBeenCalled();
    const accepted = await request(app).post(url(workId)).send({ ...grok, acceptUnpriced: true });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    expect(state.submit.mock.calls[0][0]).toMatchObject({ backend: 'grok', grokDuration: 6, sourceImageFile: 'lamp.png' });
  });

  it('leaves out a shot the chosen model cannot cover, naming why', async () => {
    state.settings = { videoGen: { fal: { apiKey: 'example-key' } } };
    // Hailuo-02 renders 6 or 10 s, so a 40 s shot has no covering length.
    const long = await screenplay({ script: ['INT. ROOM - DAY', '[[SHOT L1 40s]]', '[[TAKE l1.png | still | approved]]', 'Long take.'].join('\n') });
    await writeFile(join(PATHS.images, 'l1.png'), 'png');
    const res = (await request(app).post(url(long.workId, '/preview')).send({ ...long.snapshot, lane: 'fal', model: 'fal-ai/minimax/hailuo-02/standard/image-to-video' })).body;
    expect(res.count).toBe(0);
    expect(res.skipped[0]).toMatchObject({ shotId: 'L1', reason: expect.stringContaining('longer than one fal.ai clip') });
  });

  it('requires a chosen lane and a usable model, and refuses a stale script, queueing nothing', async () => {
    const { workId, snapshot } = await screenplay();
    const { lane: _lane, ...noLane } = snapshot;
    for (const path of ['/preview', '']) {
      expect((await request(app).post(url(workId, path)).send(noLane)).status).toBe(400);
      expect((await request(app).post(url(workId, path)).send({ ...snapshot, model: 'not-a-model' })).status).toBe(422);
      expect((await request(app).post(url(workId, path)).send({ ...snapshot, model: undefined })).status).toBe(400);
      const stale = await request(app).post(url(workId, path)).send({ ...snapshot, expectedContentHash: 'f'.repeat(64) });
      expect([stale.status, stale.body.code]).toEqual([409, 'FILM_STILLS_STALE']);
      const hosted = await request(app).post(url(workId, path)).send({ ...snapshot, lane: 'fal', model: null });
      expect([hosted.status, hosted.body.code]).toEqual([409, 'FILM_CLIPS_LANE']);
    }
    expect(state.submit).not.toHaveBeenCalled();
  });

  it('refuses a batch with nothing to queue and keeps a clip already rendering from queueing twice', async () => {
    const { workId, snapshot } = await screenplay();
    state.jobs = ['A1', 'A2', 'A5'].map((shotId, index) => videoJob(`job-${shotId}`, index ? 'running' : 'queued', workId, snapshot, shotId));
    const res = await request(app).post(url(workId)).send(snapshot);
    expect([res.status, res.body.code]).toEqual([409, 'FILM_CLIPS_EMPTY']);
    expect(state.submit).not.toHaveBeenCalled();
  });

  it('reports the clips it queued when the queue refuses part of the batch', async () => {
    const { workId, snapshot } = await screenplay();
    state.submit.mockResolvedValueOnce({ jobId: 'first' }).mockRejectedValueOnce(Object.assign(new Error('media queue is full'), { status: 503 }));
    const res = await request(app).post(url(workId)).send(snapshot);
    expect(res.status).toBe(503);
    expect(res.body.error).toContain('Queued 1 of 3 clips');
    expect(res.body.context.jobs).toEqual([{ jobId: 'first', shotId: 'A1' }]);
  });

  it('lists in-flight and failed clips of this work, cancels only its queued clips and retries a failed one', async () => {
    const { workId, snapshot } = await screenplay();
    state.jobs = [
      videoJob('run', 'running', workId, snapshot, 'A1'), videoJob('wait', 'queued', workId, snapshot, 'A2'),
      videoJob('fail', 'failed', workId, snapshot, 'A5', { error: 'x'.repeat(1000) }),
      videoJob('theirs', 'queued', 'wr-other', snapshot, 'A1'), { id: 'still', kind: 'image', status: 'queued', params: { filmShot: { workId, shotId: 'A1' } } },
    ];
    const list = (await request(app).get(url(workId))).body;
    expect(list.jobs.map((job) => job.jobId)).toEqual(['run', 'wait']);
    expect(list.failed).toEqual([{ jobId: 'fail', shotId: 'A5', draftId: snapshot.draftVersionId, status: 'failed', error: 'x'.repeat(300), retryCostUsd: 0 }]);

    const canceled = await request(app).post(url(workId, '/cancel-queued'));
    expect(canceled.body).toEqual({ canceled: 1 });
    expect(state.jobs.map((job) => job.status)).toEqual(['running', 'canceled', 'failed', 'queued', 'queued']);
  });

  it('hands back the recipe of a failed or canceled clip with its own motion text, and of nothing else (#28320)', async () => {
    const { workId, snapshot } = await screenplay();
    const motionOverride = '  The lamp slowly tilts.\n';
    await request(app).post(url(workId)).send({ ...snapshot, shotIds: ['A1'], startStill: 'lamp.png', motionOverride, houseRules: false });
    const { filmShot } = state.submit.mock.calls[0][0];
    const ended = (id, status, shotId, tag, kind = 'video') => videoJob(id, status, workId, snapshot, shotId, { kind, params: { filmShot: { ...filmShot, shotId, ...tag } } });
    state.jobs = [
      ended('own', 'failed', 'A1'), ended('stopped', 'canceled', 'A2'),
      ended('saved-motion', 'failed', 'A5', { motionOverride: undefined }), ended('still', 'failed', 'A1', {}, 'image'),
    ];

    const clips = (await request(app).get(url(workId))).body.failed;
    const recipe = { lane: 'local', model: LOCAL, startStill: 'lamp.png', motion: motionOverride, houseRules: false };
    expect(clips.map(({ jobId, recipe: sent }) => [jobId, sent])).toEqual([['own', recipe], ['stopped', recipe], ['saved-motion', undefined]]);
    const stills = (await request(app).get(`/api/writers-room/works/${workId}/film/stills`)).body.failed;
    expect(stills.map(({ jobId, recipe: sent }) => [jobId, sent])).toEqual([['still', undefined]]);
  });

  it('leaves the queued clips of another version of the film alone when it cancels, as the board does not show them', async () => {
    const { workId, snapshot } = await screenplay();
    const other = videoJob('other-version', 'queued', workId, { draftVersionId: 'draft-of-a-sibling-version' }, 'A1');
    state.jobs = [videoJob('wait', 'queued', workId, snapshot, 'A2'), other];
    expect((await request(app).post(url(workId, '/cancel-queued'))).body).toEqual({ canceled: 1 });
    expect(other.status).toBe('queued');
  });

  it('skips retrying a failed clip for a shot that has a clip take now', async () => {
    const { workId, snapshot } = await screenplay();
    state.jobs = [videoJob('fail', 'failed', workId, snapshot, 'A3')];
    const res = await request(app).post(url(workId, '/retry-failed'));
    expect(res.body).toMatchObject({ retried: 0, skipped: 1, failed: 0 });
  });

  it('retries a failed clip for a shot whose only clip take is rejected, since it has no usable clip', async () => {
    const script = [
      'INT. DOCK - DAY', '[[SHOT D1 3s]]', '[[TAKE dock.png | Image Gen still | approved]]',
      '[[TAKE dock.mp4 | Video Gen clip | rejected]]', 'Waves.',
    ].join('\n');
    const { workId, snapshot } = await screenplay({ script });
    state.jobs = [videoJob('fail', 'failed', workId, snapshot, 'D1', { params: { ...videoJob('x', 'failed', workId, snapshot, 'D1').params, modelId: LOCAL } })];
    const res = await request(app).post(url(workId, '/retry-failed'));
    expect(res.body).toMatchObject({ retried: 1, skipped: 0, failed: 0 });
    expect(res.body.jobs).toEqual([{ jobId: 'retry-job', shotId: 'D1', retriedFrom: 'fail' }]);
  });

  it('collects an accepted clip instead of paying for a newer failure of the same shot, unless the shot changed since', async () => {
    const { workId, snapshot } = await screenplay();
    const accepted = videoJob('accepted', 'failed', workId, snapshot, 'A1', { completedAt: '2026-12-01T09:10:00.000Z', remoteRequest: { request: { requestId: 'req-1' }, meta: {} } });
    const newer = videoJob('newer', 'failed', workId, snapshot, 'A1');
    newer.params.modelId = LOCAL;
    state.jobs = [newer, accepted];
    const retry = async () => (await request(app).post(url(workId, '/retry-failed'))).body;
    expect(await retry()).toMatchObject({ retried: 1, skipped: 1, failed: 0, jobs: [{ jobId: 'accepted', retriedFrom: 'accepted' }] });

    accepted.params.filmShot.expected = { seconds: 9 };
    expect(await retry()).toMatchObject({ retried: 1, skipped: 0, jobs: [{ jobId: 'retry-job', retriedFrom: 'newer' }] });
  });

  it('collects the paid clip of an unchanged shot, prices only the others and pays again for a changed shot (#26730)', async () => {
    const { workId, snapshot } = await screenplay();
    state.settings = { videoGen: { fal: { apiKey: 'example-key' } } };
    const input = { ...snapshot, lane: 'fal', model: 'fal-ai/minimax/hailuo-02/standard/image-to-video' };
    const full = (await request(app).post(url(workId, '/preview')).send(input)).body;
    await request(app).post(url(workId)).send(input);
    const tagOf = (shotId) => state.submit.mock.calls.find(([body]) => body.filmShot.shotId === shotId)[0].filmShot;
    const accepted = (id, shotId, expected = {}) => videoJob(id, 'failed', workId, snapshot, shotId, {
      remoteRequest: { request: { requestId: id }, meta: {} },
      params: { mode: 'fal', prompt: 'a lantern', filmShot: { ...tagOf(shotId), expected: { ...tagOf(shotId).expected, ...expected } } },
    });
    state.jobs = [accepted('paid', 'A1'), accepted('old-length', 'A2', { seconds: 9 }),
      // A later render of the shot that the user canceled does not hide the paid one.
      videoJob('canceled', 'canceled', workId, snapshot, 'A1')];
    state.submit.mockClear();

    const list = (await request(app).get(url(workId))).body.failed;
    expect(list.map(({ jobId, status, collectable }) => [jobId, status, collectable]).sort()).toEqual([['old-length', 'failed', undefined], ['paid', 'failed', true]]);
    const preview = (await request(app).post(url(workId, '/preview')).send(input)).body;
    expect(preview.collect).toEqual([{ shotId: 'A1', heading: 'INT. LIGHTHOUSE - NIGHT', direction: 'Wide on the lamp room' }]);
    expect(preview.shots.map((shot) => shot.shotId)).toEqual(['A2', 'A5']);
    expect(preview.estimateUsd).toBeCloseTo(full.estimateUsd - full.shots[0].costUsd);

    const queued = (await request(app).post(url(workId)).send(input)).body;
    expect(queued).toMatchObject({ collected: 1, jobs: [{ jobId: 'paid', shotId: 'A1' }, { shotId: 'A2' }, { shotId: 'A5' }] });
    expect(state.submit.mock.calls.map(([body]) => body.filmShot.shotId)).toEqual(['A2', 'A5']);

    // The button of a single shot asks for a new clip.
    const single = (await request(app).post(url(workId, '/preview')).send({ ...input, shotIds: ['A1'] })).body;
    expect(single).toMatchObject({ count: 1, collect: [] });
  });

  it('says what a retry of each failed clip costs (#26763)', async () => {
    const { workId, snapshot } = await screenplay();
    const model = 'fal-ai/minimax/hailuo-02/standard/image-to-video';
    const failed = (id, shotId, { params, tag, ...over } = {}) => videoJob(id, 'failed', workId, snapshot, shotId, {
      params: { mode: 'fal', modelId: model, duration: 6, prompt: 'a lantern', filmShot: { workId, draftId: snapshot.draftVersionId, shotId, ...tag }, ...params }, ...over,
    });
    state.jobs = [
      failed('older', 'A1', { completedAt: '2026-12-01T09:10:00.000Z' }), failed('priced', 'A1'),
      failed('unpriced', 'A2', { params: { modelId: 'fal-ai/provider-model' } }),
      failed('changed', 'A5', { tag: { expected: { seconds: 9 } } }),
      failed('collected', 'B1', { remoteRequest: { request: { requestId: 'req-1' }, meta: {} } }),
      failed('local', 'A4', { params: { mode: 'local', modelId: LOCAL } }),
    ];
    const list = (await request(app).get(url(workId))).body.failed;
    expect(Object.fromEntries(list.map((row) => [row.jobId, row.retryCostUsd]))).toEqual({ priced: 0.27, unpriced: null, changed: 0, collected: 0, local: 0 });
  });

  it('collects a paid clip only for a shot of this version with nothing newer rendering, and charges nothing for a canceled one', async () => {
    const { workId, snapshot } = await screenplay();
    const clip = (id, status, shotId, { draftId = snapshot.draftVersionId, ...over } = {}) => videoJob(id, status, workId, snapshot, shotId, {
      params: { mode: 'fal', modelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', duration: 6, prompt: 'a lantern', filmShot: { workId, draftId, shotId } }, ...over,
    });
    const paid = (id, shotId, over) => clip(id, 'failed', shotId, { completedAt: '2026-12-01T09:10:00.000Z', remoteRequest: { request: { requestId: id }, meta: {} }, ...over });
    state.jobs = [
      paid('paid', 'A1'), clip('replacement', 'canceled', 'A1'),
      paid('rendering-again', 'A2'), clip('running', 'running', 'A2'),
      clip('canceled', 'canceled', 'A5'),
      paid('sibling', 'B1', { draftId: 'draft-of-a-sibling-version' }),
      paid('removed-shot', 'Z9'),
    ];
    const { failed } = (await request(app).get(url(workId))).body;
    expect(failed.map((row) => [row.jobId, row.collectable ?? false, row.retryCostUsd]).sort()).toEqual([
      ['canceled', false, 0], ['paid', true, 0], ['removed-shot', false, 0], ['sibling', false, 0],
    ]);
    const retry = await request(app).post(url(workId, '/retry-failed'));
    expect(retry.body).toMatchObject({ retried: 1, failed: 0, jobs: [{ shotId: 'A1', retriedFrom: 'paid' }] });
  });

  describe('Retry failed after the shot changed (#24979)', () => {
    const expectedJob = (id, workId, snapshot, shotId, expected, draftId = snapshot.draftVersionId) => {
      const job = videoJob(id, 'failed', workId, snapshot, shotId);
      job.params.modelId = LOCAL;
      job.params.filmShot = { workId, draftId, shotId, ...(expected ? { expected } : {}) };
      return job;
    };

    it('queues the planned length and start still, and retries only the failures that still match', async () => {
      const { workId, snapshot } = await screenplay();
      const queued = await request(app).post(url(workId)).send(snapshot);
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
      const tagged = state.submit.mock.calls.map(([body]) => body.filmShot);
      expect(tagged.find(tag => tag.shotId === 'A1').expected).toEqual({ seconds: 4, still: 'lamp.png', promptHash: expect.stringMatching(/^[0-9a-f]{64}$/) });

      state.jobs = [
        expectedJob('same', workId, snapshot, 'A1', { seconds: 4, still: 'lamp.png' }),
        expectedJob('retimed', workId, snapshot, 'A2', { seconds: 5, still: 'keeper.png' }),
        expectedJob('restilled', workId, snapshot, 'A5', { seconds: 6, still: 'old.png' }),
        expectedJob('legacy', workId, snapshot, 'B1'),
        expectedJob('sibling', workId, snapshot, 'A4', { seconds: 5, still: 'rain.png' }, 'draft-of-a-sibling-version'),
      ];
      const res = await request(app).post(url(workId, '/retry-failed'));
      expect(res.body).toMatchObject({ retried: 2, skipped: 3, failed: 0 });
      expect(res.body.changed.sort()).toEqual(['A2', 'A5']);
      expect(res.body.jobs.map(job => job.retriedFrom).sort()).toEqual(['legacy', 'same']);
    });
  });
  describe('Motion from still (#25114)', () => {
    const PIER = ['EXT. PIER - DAY', '[[SHOT A1 4s | Close-up from ankle height]]', '[[TAKE lamp.png | Image Gen still | approved]]', 'A wheel turns.'].join('\n');
    const CINEMATIC = STYLE_PRESETS.find((preset) => preset.id === 'cinematic').prompt;
    const SETUP = { id: 'cam-axle', name: 'Axle', viewpoint: 'beside the cart wheel', height: 'ground', shotSize: 'close', lens: 'wide-angle', support: 'handheld', motion: { move: 'slow-dolly-in' } };

    async function pier(shot = {}) {
      const made = await screenplay({ script: PIER });
      await request(app).patch(`/api/writers-room/works/${made.workId}`).send({ title: 'Example', imageStyle: { presetId: 'cinematic', prompt: CINEMATIC } });
      const finishing = { cameras: { setups: [SETUP], defaultId: SETUP.id }, shots: { A1: { screenTravel: 'right', ...shot } } };
      const put = await request(app).put(`/api/writers-room/works/${made.workId}/versions/${made.snapshot.draftVersionId}/finishing`).send({ baseRevision: null, ...finishing });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      return { ...made, finishing: put.body };
    }

    // The shot panel's own composition (the editor handoff), from the same saved finishing.
    function panel(finishing, { clip }) {
      const scene = filmScript(PIER).scenes[0];
      const own = finishing.shots.A1;
      return composeShotPrompt({
        title: 'Example', shot: scene, text: scriptShotPrompt(scene), worldStyle: CINEMATIC, screenTravel: own?.screenTravel ?? null,
        mirrored: own?.mirror === true, camera: filmShotCamera(finishing, 'A1'), motion: clip ? shotMotionText(scene, own) : null,
      });
    }

    const once = (text, part) => text.split(part).length - 1;

    it('keeps the full visual prompt for a clip until Motion from still is on (legacy path)', async () => {
      const { workId, snapshot, finishing } = await pier();
      const preview = (await request(app).post(url(workId, '/preview')).send(snapshot)).body;
      expect(preview.shots[0].prompt).toBe(panel(finishing, { clip: false }).prompt);
      expect(preview.shots[0]).toMatchObject({ motion: false, still: 'lamp.png' });
      expect(preview.shots[0].prompt).toContain('film still');
    });

    it('sends the motion text with the start still, action and camera once each, while the still keeps its full style', async () => {
      const { workId, snapshot, finishing } = await pier({ motionMode: true });
      const preview = (await request(app).post(url(workId, '/preview')).send(snapshot)).body;
      const [shot] = preview.shots;
      expect(shot.prompt).toBe(panel(finishing, { clip: true }).prompt);
      expect(shot).toMatchObject({ motion: true, still: 'lamp.png' });
      expect(shot.prompt.startsWith('A wheel turns. Hold the final frame for one beat.')).toBe(true);
      for (const repeated of ['film still', '2.39:1', 'Example', 'EXT. PIER', 'wide-angle lens', 'seen from']) expect(shot.prompt).not.toContain(repeated);
      expect(once(shot.prompt, 'A wheel turns')).toBe(1);
      expect(once(shot.prompt, 'Camera movement: ')).toBe(1);
      expect(once(shot.prompt, 'handheld')).toBe(1);
      expect(shot.promptAdditions.map((addition) => addition.id)).toEqual(['camera-setup', 'camera-move', 'screen-travel']);
      // The still is composed from the same saved shot with its full style, composition and viewpoint.
      const still = panel(finishing, { clip: false }).prompt;
      for (const kept of ['film still', '2.39:1', 'seen from beside the cart wheel']) expect(still).toContain(kept);

      const queued = await request(app).post(url(workId)).send(snapshot);
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
      expect(state.submit.mock.calls[0][0]).toMatchObject({ mode: 'image', sourceImageFile: 'lamp.png', prompt: shot.prompt });
    });

    it('sends an authored motion text as written, including an explicit change in lighting', async () => {
      const motionPrompt = 'The wheel coasts to a stop as the light dims to dusk. Hold for one beat.';
      const { workId, snapshot } = await pier({ motionMode: true, motionPrompt });
      const [shot] = (await request(app).post(url(workId, '/preview')).send(snapshot)).body.shots;
      expect(shot.prompt.startsWith(motionPrompt)).toBe(true);
      expect(shot.prompt).not.toContain('A wheel turns');
    });

    it('retains camera and travel additions and retries the exact one-render override', async () => {
      const { workId, snapshot, finishing } = await pier({ motionMode: true, motionPrompt: 'The wheel stops.' });
      const input = { ...snapshot, shotIds: ['A1'], startStill: 'lamp.png', motionOverride: 'The wheel turns slowly.' };
      const [normal] = (await request(app).post(url(workId, '/preview')).send(snapshot)).body.shots;
      const [custom] = (await request(app).post(url(workId, '/preview')).send(input)).body.shots;
      expect(custom.prompt).toBe(normal.prompt.replace('The wheel stops.', input.motionOverride));
      expect(custom.promptAdditions).toEqual(normal.promptAdditions);
      expect((await request(app).post(url(workId)).send(input)).status).toBe(202);
      const submitted = state.submit.mock.calls[0][0];
      state.jobs = [videoJob('custom-failed', 'failed', workId, snapshot, 'A1', { params: { ...submitted, mode: 'local', modelId: LOCAL } })];
      expect((await request(app).post(url(workId, '/retry-failed'))).body).toMatchObject({ retried: 1, changed: [] });
      const saved = (await request(app).get(`/api/writers-room/works/${workId}`)).body;
      expect(saved.drafts.find(draft => draft.id === snapshot.draftVersionId).finishing).toEqual(finishing);
    });

    it('skips retrying a failed clip whose motion text changed and retries one that still matches', async () => {
      const { workId, snapshot, finishing } = await pier({ motionMode: true, motionPrompt: 'The wheel stops.' });
      await request(app).post(url(workId)).send(snapshot);
      const queuedTag = state.submit.mock.calls[0][0].filmShot;
      const failed = (id) => ({ ...videoJob(id, 'failed', workId, snapshot, 'A1'), params: { mode: 'local', modelId: LOCAL, prompt: 'x', filmShot: queuedTag } });
      state.jobs = [failed('same')];
      expect((await request(app).post(url(workId, '/retry-failed'))).body).toMatchObject({ retried: 1, changed: [] });

      const edit = { shots: { A1: { ...finishing.shots.A1, motionPrompt: 'The wheel spins faster.' } }, cameras: finishing.cameras, baseRevision: finishing.revision };
      expect((await request(app).put(`/api/writers-room/works/${workId}/versions/${snapshot.draftVersionId}/finishing`).send(edit)).status).toBe(200);
      state.jobs = [failed('edited')];
      expect((await request(app).post(url(workId, '/retry-failed'))).body).toMatchObject({ retried: 0, changed: ['A1'] });
    });
  });

  describe('explicit shotIds single-shot rendering', () => {
    it('allows generating another clip take for a named shot that already has a clip while respecting in-flight and missing-still guards', async () => {
      const { workId, snapshot } = await screenplay();
      state.jobs = [videoJob('rendering', 'running', workId, snapshot, 'A5')];

      const preview = await request(app).post(url(workId, '/preview')).send({ ...snapshot, shotIds: ['A3'] });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body.count).toBe(1);
      expect(preview.body.skipped).toEqual([]);
      expect(preview.body.shots[0]).toMatchObject({ shotId: 'A3', still: 'stairs.png', hasClip: true });

      const queued = await request(app).post(url(workId)).send({ ...snapshot, shotIds: ['A3'] });
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
      expect(queued.body.jobs).toEqual([{ jobId: 'clip-job-1', shotId: 'A3' }]);

      const blocked = await request(app).post(url(workId)).send({ ...snapshot, shotIds: ['A5'] });
      expect([blocked.status, blocked.body.code]).toEqual([409, 'FILM_CLIPS_EMPTY']);
      expect(blocked.body.error).toContain('A5: a clip is already rendering');
    });
  });
});

describe('Film clips for retimed shots (#25485)', () => {
  const script = ['INT. ROOM - DAY', ...[['F1', 4], ['F2', 8], ['H1', 4], ['X1', 5]].flatMap(([id, sec]) => [`[[SHOT ${id} ${sec}s]]`, `[[TAKE ${id}.png | still | approved]]`, 'Action.'])].join('\n');

  async function retimed() {
    const made = await screenplay({ script });
    await Promise.all(['F1', 'F2', 'H1', 'X1'].map((id) => writeFile(join(PATHS.images, `${id}.png`), 'png')));
    const put = await request(app).put(`/api/writers-room/works/${made.workId}/versions/${made.snapshot.draftVersionId}/finishing`)
      .send({ baseRevision: null, shots: { F1: { speedFps: 24 }, H1: { speedFps: -12 }, X1: { speedFps: 24, reverse: true } } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    state.settings = { videoGen: { google: { apiKey: 'example-key' } } };
    return { ...made, input: { ...made.snapshot, lane: 'google', model: undefined }, finishingRevision: put.body.revision };
  }

  it('requests and prices the take seconds the shot plays, in preview and queue', async () => {
    const { workId, input } = await retimed();
    const preview = (await request(app).post(url(workId, '/preview')).send(input)).body;
    const [fast, plain, slow] = preview.shots;
    expect(preview.shots.map((shot) => [shot.shotId, shot.seconds])).toEqual([['F1', 8], ['F2', 8], ['H1', 2]]);
    expect(fast).toMatchObject({ clipSec: 8, costUsd: plain.costUsd, lengthReason: 'this shot plays at 2x' });
    expect(plain).not.toHaveProperty('lengthReason');
    // Half speed needs 2 s, and the lane never renders less than its shortest clip.
    expect(slow).toMatchObject({ clipSec: 4, lengthReason: 'it is the renderer\'s shortest length for the 2 s this shot needs at 0.5x' });
    expect(preview.skipped).toEqual([{ shotId: 'X1', reason: expect.stringContaining('longer than one Google Veo clip can cover (10 s)') }]);

    const queued = await request(app).post(url(workId)).send(input);
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.jobs.map((job) => job.shotId)).toEqual(['F1', 'F2', 'H1']);
    const [first] = state.submit.mock.calls.map(([body]) => body);
    expect(first).toMatchObject({ sourceImageFile: 'F1.png', filmShot: { expected: { seconds: 8 } } });
    expect(first).toMatchObject({ googleDuration: state.submit.mock.calls[1][0].googleDuration });
  });

  it('refuses a queue whose previewed finishing has since changed, so no unseen length is billed', async () => {
    const { workId, input, finishingRevision } = await retimed();
    for (const path of ['/preview', '']) {
      const res = await request(app).post(url(workId, path)).send({ ...input, expectedFinishingRevision: null });
      expect([res.status, res.body.code]).toEqual([409, 'FILM_STILLS_STALE']);
    }
    expect(state.submit).not.toHaveBeenCalled();
    expect((await request(app).post(url(workId)).send({ ...input, expectedFinishingRevision: finishingRevision })).status).toBe(202);
  });

  it('retries a failed clip only while the shot still needs the length it was queued for', async () => {
    const { workId, snapshot } = await retimed();
    const job = videoJob('fail', 'failed', workId, snapshot, 'F1');
    job.params = { ...job.params, modelId: LOCAL, filmShot: { ...job.params.filmShot, expected: { seconds: 4, still: 'F1.png' } } };
    state.jobs = [job];
    expect((await request(app).post(url(workId, '/retry-failed'))).body).toMatchObject({ retried: 0, changed: ['F1'] });
    job.params.filmShot.expected.seconds = 8;
    expect((await request(app).post(url(workId, '/retry-failed'))).body).toMatchObject({ retried: 1, changed: [] });
  });
});

describe('A clip\'s own references and end frame', () => {
  const references = [{ filename: 'stairs.png', name: 'Mara', role: 'character' }, { filename: 'missing.png', name: 'Lost', role: 'prop' }];
  async function directed(entry, lane) {
    const script = SCRIPT.replace('[[TAKE lamp.png | Image Gen still | approved]]', '[[TAKE lamp.png | Image Gen still | approved]]\n[[TAKE rain.png | End]]');
    const film = await screenplay({ script });
    const put = await request(app).put(`/api/writers-room/works/${film.workId}/versions/${film.snapshot.draftVersionId}/finishing`)
      .send({ baseRevision: null, shots: { A1: entry } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    state.settings = { imageGen: { grok: { enabled: true } }, videoGen: { google: { apiKey: 'example-key' } } };
    const send = (path) => request(app).post(url(film.workId, path)).send({ ...film.snapshot, model: undefined, ...lane, shotIds: ['A1'], acceptUnpriced: true });
    const preview = await send('/preview');
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const queued = await send('');
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    return { shot: preview.body.shots[0], sent: state.submit.mock.calls[0][0] };
  }

  it('sends the picked references with a chip each and names one whose file is gone', async () => {
    const { shot, sent } = await directed({ clipReferences: references }, { lane: 'grok' });
    expect(sent.referenceImageFiles).toEqual(['stairs.png']);
    expect(sent.promptAdditions).toContainEqual(expect.objectContaining({ label: 'Reference: Mara', text: expect.stringContaining('stairs.png') }));
    expect(shot.skippedReferences).toEqual([expect.objectContaining({ filename: 'missing.png', reason: 'missing' })]);
  });

  it('says a picture kept outside the gallery goes with frames only', async () => {
    await mkdir(PATHS.imageRefs, { recursive: true });
    await writeFile(join(PATHS.imageRefs, 'stored.png'), 'png');
    const { shot, sent } = await directed({ clipReferences: [{ filename: 'stored.png', name: 'Stored' }] }, { lane: 'grok' });
    expect(shot.skippedReferences).toEqual([expect.objectContaining({ filename: 'stored.png', reason: 'stills-only' })]);
    expect(sent).not.toHaveProperty('referenceImageFiles');
  });

  it('renders toward the end frame on a model that takes one, and leaves references behind where both cannot go', async () => {
    const { shot, sent } = await directed({ endFrame: 'rain.png', clipReferences: references.slice(0, 1) }, { lane: 'google', model: 'veo-3.1-generate-001' });
    expect(sent).toMatchObject({ sourceImageFile: 'lamp.png', lastImageFile: 'rain.png' });
    expect(shot.endFrameSkipped).toBeNull();
    expect(shot.skippedReferences).toEqual([expect.objectContaining({ filename: 'stairs.png', reason: 'unsupported' })]);
    expect(sent).not.toHaveProperty('referenceImageFiles');
  });

  it('renders without the end frame, and says why, on a lane that takes none', async () => {
    const { shot, sent } = await directed({ endFrame: 'rain.png' }, { lane: 'grok' });
    expect(sent).not.toHaveProperty('lastImageFile');
    expect(shot.endFrameSkipped).toEqual(expect.any(String));
  });

  it('sends nothing extra for a shot with no picks', async () => {
    const { shot, sent } = await directed({ mirror: true }, { lane: 'grok' });
    expect(sent).not.toHaveProperty('referenceImageFiles');
    expect(sent).not.toHaveProperty('lastImageFile');
    expect(shot.skippedReferences).toEqual([]);
  });

  it('leads a Grok clip with the references and sends the start frame for layout only, and does not retry it once that changes', async () => {
    const { shot, sent } = await directed({ clipReferences: references.slice(0, 1), startFrameLayout: true }, { lane: 'grok' });
    expect(sent).toMatchObject({ sourceImageFile: 'lamp.png', referenceImageFiles: ['stairs.png'], grokOpening: 'layout' });
    expect(sent.promptAdditions).toContainEqual(expect.objectContaining({ label: 'Start frame for layout only' }));
    expect(shot).toMatchObject({ layoutSkipped: null, startFrameGuides: true });

    const { workId, draftId } = sent.filmShot;
    const snapshot = { draftVersionId: draftId };
    const job = videoJob('fail', 'failed', workId, snapshot, 'A1');
    job.params = { ...job.params, modelId: LOCAL, filmShot: sent.filmShot };
    state.jobs = [job];
    expect((await request(app).post(url(workId, '/retry-failed'))).body).toMatchObject({ retried: 1, changed: [] });
    const work = (await request(app).get(`/api/writers-room/works/${workId}`)).body;
    const changed = await request(app).put(`/api/writers-room/works/${workId}/versions/${draftId}/finishing`)
      .send({ baseRevision: work.drafts.find((d) => d.id === draftId).finishing.revision, shots: { A1: { clipReferences: references.slice(0, 1) } } });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect((await request(app).post(url(workId, '/retry-failed'))).body).toMatchObject({ retried: 0, changed: ['A1'] });
  });

  it('ignores layout only on another lane, or with no reference to lead, and says so', async () => {
    const veo = await directed({ clipReferences: references.slice(0, 1), startFrameLayout: true }, { lane: 'google', model: 'veo-3.1-generate-001' });
    expect(veo.sent).not.toHaveProperty('grokOpening');
    expect(veo.shot.layoutSkipped).toMatch(/Only Grok/);
    state.submit.mockClear();
    const bare = await directed({ startFrameLayout: true }, { lane: 'grok' });
    expect(bare.sent).not.toHaveProperty('grokOpening');
    expect(bare.shot.layoutSkipped).toMatch(/needs a clip reference/);
  });
});
