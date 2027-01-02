import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { composeShotPrompt, scriptShotPrompt } from '../../lib/film/filmShotPrompt.js';
import { filmScript } from '../../lib/film/filmScript.js';
import { FILM_CAMERA_STARTERS, filmShotCamera } from '../../lib/film/camera/filmCameraSetups.js';
import { listCharacters } from '../../services/writersRoom/characters.js';
import { listPlaces } from '../../services/writersRoom/places.js';
import { PATHS } from '../../lib/fileUtils.js';
import { createProductionRule, deleteProductionRule, setProjectHouseRules } from '../../services/productionRules/store.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const CODEX = { imageGen: { mode: 'codex', codex: { enabled: true } } };
const state = vi.hoisted(() => ({ enqueue: vi.fn(), room: vi.fn(), jobs: [], settings: null, sheets: {}, linked: [], media: {}, review: vi.fn() }));
// Both modules: the gallery resolver reads `paths.js`, the stores read `fileUtils.js`.
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-stills-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-stills-') }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
// The Film Cast tab's links live in Postgres; a test names them directly.
vi.mock('../../services/catalog/catalogDB.js', async (original) => ({
  ...await original(), listIngredientsForRef: async () => state.linked, listRefsForIngredient: async () => [],
  listMediaForIngredients: async (ids) => new Map(ids.map((id) => [id, state.media[id] ?? []])),
  updateIngredientPayloadKeys: async (id, update) => {
    const { ingredient } = state.linked.find((row) => row.ingredient.id === id);
    Object.assign(ingredient.payload, update(ingredient.payload));
    return { ingredient };
  },
}));
vi.mock('../../services/catalog/catalogCanonProjection.js', () => ({ projectToCanon: vi.fn(async () => ({ written: 0 })) }));
vi.mock('../../services/promptRunner.js', async (original) => ({
  ...(await original()),
  runPromptThroughProvider: state.review,
  assertVisionRunUsedImages: () => {},
  resolveProviderAndModel: async ({ providerId, model }) => ({ provider: { id: providerId, type: 'api', enabled: true, imageReview: true }, selectedModel: model }),
}));
vi.mock('../../services/settings.js', () => ({ getSettings: async () => state.settings }));
// Character sheets are rendered into the store by the sheet pipeline; the test names them directly.
vi.mock('../../services/writersRoom/characters.js', async (original) => {
  const real = await original();
  return { ...real, listCharacters: async (workId) => (await real.listCharacters(workId)).map(character => ({ ...character, ...state.sheets[character.name] })) };
});
vi.mock('../../services/mediaJobQueue/index.js', async (original) => ({
  ...await original(), enqueueJob: state.enqueue, assertMediaQueueRoom: state.room, listJobs: () => state.jobs,
  // The queue's own contract: cancel the waiting jobs that pass the kind/match filter.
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

afterAll(() => rm(lazyTempDataRoot('portos-film-stills-'), { recursive: true, force: true }));

// Five timed shots; the first and third already have a picture.
const SCRIPT = [
  'INT. LIGHTHOUSE - NIGHT',
  '[[SHOT A1 4s | Wide on the lamp room]]', '[[TAKE lamp.png]]', 'The lamp turns.',
  '[[SHOT A2 3s | Close on the keeper]]', 'MARA', 'Who rang the bell?',
  '[[SHOT A3 2s]]', '[[TAKE stairs.mp4]]', 'Footsteps below.',
  '[[SHOT A4 5s]]', 'Rain on the glass.',
  'EXT. PIER - DAWN',
  '[[SHOT B1 6s | Boat in the fog]]', 'A hull slides past.',
].join('\n');

async function screenplay({ frame, script = SCRIPT, imageStyle } = {}) {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
  if (imageStyle) {
    const styled = await request(app).patch(`/api/writers-room/works/${work.id}`).send({ imageStyle });
    expect(styled.status, JSON.stringify(styled.body)).toBe(200);
  }
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: script });
  await request(app).post(`/api/writers-room/works/${work.id}/characters`).send({ name: 'Mara', physicalDescription: 'weathered keeper in an oilskin coat' });
  let saved = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
  if (frame) {
    const put = await request(app).put(`/api/writers-room/works/${work.id}/versions/${saved.activeDraftVersionId}/finishing`).send({ baseRevision: null, frame });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    saved = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
  }
  const draft = saved.drafts.find((item) => item.id === saved.activeDraftVersionId);
  return { workId: work.id, snapshot: { draftVersionId: draft.id, expectedContentHash: draft.contentHash } };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.jobs = [];
  state.settings = CODEX;
  state.sheets = {};
  state.linked = [];
  state.media = {};
  let next = 0;
  state.enqueue.mockImplementation(async () => ({ jobId: `still-job-${++next}`, position: next }));
});

const stillJob = (id, status, workId, snapshot, shotId, { params, onlyWithoutTake, ...over } = {}) => ({
  id, kind: 'image', owner: null, status, error: status === 'failed' ? 'provider said no' : undefined,
  queuedAt: '2026-12-01T09:00:00.000Z', ...(status === 'failed' || status === 'canceled' ? { completedAt: '2026-12-01T09:30:00.000Z' } : {}),
  ...over,
  params: { mode: 'codex', prompt: 'a lantern', filmShot: { workId, draftId: snapshot.draftVersionId, shotId, ...(onlyWithoutTake ? { onlyWithoutTake } : {}) }, ...params },
});

describe('Film stills batch', () => {
  it('queues and retries a replacement still for a shot with only a rejected take', async () => {
    const script = SCRIPT.replace('[[TAKE lamp.png]]', '[[TAKE lamp.png | Original | rejected]]');
    const negativePrompt = 'No neon reflections';
    const { workId, snapshot } = await screenplay({ script, imageStyle: { prompt: 'Grainy film', negativePrompt } });
    const base = `/api/writers-room/works/${workId}/film/stills`;
    const preview = await request(app).post(`${base}/preview`).send(snapshot);
    expect(preview.status).toBe(200);
    expect(preview.body.shots.map(({ shotId }) => shotId)).toEqual(['A1', 'A2', 'A4', 'B1']);
    expect(preview.body.shots[0]).toMatchObject({ hasTake: false, sentPrompt: expect.stringContaining(negativePrompt) });
    const queued = await request(app).post(base).send(snapshot);
    expect(queued.status).toBe(202);
    expect(state.enqueue.mock.calls[0][0].params).toMatchObject({
      negativePrompt, filmShot: { shotId: 'A1', onlyWithoutTake: true },
    });
    state.jobs = [stillJob('fail-A1', 'failed', workId, snapshot, 'A1', { onlyWithoutTake: true })];
    state.enqueue.mockClear();
    const retry = await request(app).post(`${base}/retry-failed`);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ retried: 1, skipped: 0 });
  });

  it('previews the shots without a picture, then queues one tagged still per shot and returns their ids', async () => {
    const { workId, snapshot } = await screenplay();

    const preview = await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send(snapshot);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(preview.body).toMatchObject({ mode: 'codex', count: 3, estimateUsd: null, draftId: snapshot.draftVersionId });
    expect(preview.body.shots.map((shot) => shot.shotId)).toEqual(['A2', 'A4', 'B1']);
    const keeper = preview.body.shots[0];
    expect(keeper).toMatchObject({ composed: true, hasTake: false });
    expect(keeper.prompt).toContain('Close on the keeper');
    // The speaker is matched to the work's character, as a labelled addition the panel shows as a chip.
    expect(keeper.promptAdditions).toContainEqual(expect.objectContaining({ id: 'scene-featuring', text: expect.stringContaining('weathered keeper') }));
    expect(keeper.sentPrompt).toContain(keeper.prompt);
    // A shot without direction falls back to its heading.
    expect(preview.body.shots[1].prompt).toContain('INT. LIGHTHOUSE - NIGHT');

    const queued = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send(snapshot);
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.jobs).toEqual([
      { jobId: 'still-job-1', shotId: 'A2' }, { jobId: 'still-job-2', shotId: 'A4' }, { jobId: 'still-job-3', shotId: 'B1' },
    ]);
    expect(state.room).toHaveBeenCalledWith(3);
    const params = state.enqueue.mock.calls.map(([job]) => job.params);
    expect(params.map((item) => item.filmShot)).toEqual(['A2', 'A4', 'B1'].map((shotId) => ({
      workId, draftId: snapshot.draftVersionId, shotId, onlyWithoutTake: true, expected: { promptHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    })));
    expect(params[0]).toMatchObject({ mode: 'codex', prompt: keeper.prompt });
  });

  it('renders each still at the film\'s frame format', async () => {
    const { workId, snapshot } = await screenplay({ frame: { aspect: '2.39:1', height: 1080 } });
    const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send({ ...snapshot, shotIds: ['A2', 'B1'] });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const params = state.enqueue.mock.calls.map(([job]) => job.params);
    expect(params).toHaveLength(2);
    for (const item of params) expect(item).toMatchObject({ width: 2582, height: 1080 });

    const portrait = await screenplay({ frame: { aspect: '9:16', height: 720 } });
    state.enqueue.mockClear();
    await request(app).post(`/api/writers-room/works/${portrait.workId}/film/stills`).send({ ...portrait.snapshot, shotIds: ['A2'] });
    expect(state.enqueue.mock.calls[0][0].params).toMatchObject({ width: 406, height: 720 });
  });

  it('can generate widescreen stills for a 4:3 cut', async () => {
    const { workId, snapshot } = await screenplay({ frame: { aspect: '4:3', height: 720, sourceAspect: '16:9', fit: 'crop' } });
    const queued = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send({ ...snapshot, shotIds: ['A2'] });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(state.enqueue.mock.calls[0][0].params).toMatchObject({ width: 1280, height: 720 });
  });

  it('sends the prompt the shot panel composes, including a place found only in the heading text', async () => {
    const { workId, snapshot } = await screenplay();
    // The slugline differs from the heading, so only the panel's text match finds this place.
    await request(app).post(`/api/writers-room/works/${workId}/places`).send({ name: 'Lighthouse', slugline: 'INT. OLD TOWER - DAY', description: 'a white tower on black rock' });
    await request(app).post(`/api/writers-room/works/${workId}/places`).send({ name: 'Pier', slugline: 'EXT. HARBOR PIER - DUSK', description: 'weathered planks over dark water' });
    const preview = (await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send(snapshot)).body;
    const [characters, places] = await Promise.all([listCharacters(workId), listPlaces(workId)]);
    const work = (await request(app).get(`/api/writers-room/works/${workId}`)).body;
    const scenes = new Map(filmScript(SCRIPT).scenes.map(shot => [shot.sceneId, shot]));
    expect(preview.shots.map(shot => shot.shotId)).toEqual(['A2', 'A4', 'B1']);
    for (const shot of preview.shots) {
      const scene = scenes.get(shot.shotId);
      const panel = composeShotPrompt({ title: work.title, shot: scene, text: scriptShotPrompt(scene), worldStyle: work.imageStyle?.prompt || '', characters, places });
      expect(shot.prompt).toBe(panel.prompt);
      expect(shot.promptAdditions).toEqual(expect.arrayContaining(panel.additions));
    }
    expect(preview.shots[0].prompt).toContain('a white tower on black rock');
    expect(preview.shots[2].prompt).toContain('weathered planks over dark water');
    // The default is the panel's: heading, direction, then action.
    expect(preview.shots[0].prompt).toContain('INT. LIGHTHOUSE - NIGHT\nClose on the keeper');
  });

  it('sends the house rules with each still, in the preview and in the queue, and leaves a silent rule out of a spoken shot (#25770)', async () => {
    const { workId, snapshot } = await screenplay();
    const base = `/api/writers-room/works/${workId}/film/stills`;
    const source = { by: 'owner', reason: null };
    const rules = [
      await createProductionRule({ text: 'Mouths stay closed.', appliesTo: 'both', tags: ['silent'], enabled: true, source }),
      await createProductionRule({ text: 'Only the people named here.', appliesTo: 'still', tags: [], enabled: true, source }),
    ];
    const ruled = (additions) => additions.find(({ id }) => id === 'house-rules')?.text;
    const previewed = async (body = snapshot) => (await request(app).post(`${base}/preview`).send(body)).body.shots;
    const shots = await previewed();
    expect(shots.map((shot) => [shot.shotId, ruled(shot.promptAdditions)])).toEqual([
      ['A2', 'Only the people named here.'], ['A4', 'Mouths stay closed.\nOnly the people named here.'], ['B1', 'Mouths stay closed.\nOnly the people named here.'],
    ]);
    expect(shots[1].sentPrompt).toContain('Mouths stay closed.\nOnly the people named here.');
    expect((await previewed({ ...snapshot, houseRules: false })).map((shot) => ruled(shot.promptAdditions))).toEqual([undefined, undefined, undefined]);

    expect((await request(app).post(base).send(snapshot)).status).toBe(202);
    const params = state.enqueue.mock.calls.map(([job]) => job.params);
    expect(params.map(({ prompt }) => prompt.endsWith('Only the people named here.'))).toEqual([true, true, true]);
    expect(params.map((item) => ruled(item.promptAdditions))).toEqual(shots.map((shot) => ruled(shot.promptAdditions)));

    await setProjectHouseRules(`film:${workId}`, true);
    expect((await previewed()).map((shot) => ruled(shot.promptAdditions))).toEqual([undefined, undefined, undefined]);
    await Promise.all(rules.map(({ id }) => deleteProductionRule(id)));
  });

  it('sends each shot\'s effective camera setup exactly as the shot panel composes it (#25113)', async () => {
    const { workId, snapshot } = await screenplay();
    const finishing = {
      cameras: { setups: [FILM_CAMERA_STARTERS[0], FILM_CAMERA_STARTERS[1]], defaultId: FILM_CAMERA_STARTERS[0].id },
      // Default A, observer B on A4, back to A on B1; A2 is mirrored with screen travel.
      shots: { A2: { screenTravel: 'right', mirror: true }, A4: { camera: { setupId: 'cam-observer', reason: 'show where the keeper stands' } } },
    };
    const put = await request(app).put(`/api/writers-room/works/${workId}/versions/${snapshot.draftVersionId}/finishing`).send({ baseRevision: null, ...finishing });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const preview = (await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send(snapshot)).body;
    const [characters, places] = await Promise.all([listCharacters(workId), listPlaces(workId)]);
    const scenes = new Map(filmScript(SCRIPT).scenes.map(shot => [shot.sceneId, shot]));
    for (const shot of preview.shots) {
      const scene = scenes.get(shot.shotId);
      const own = put.body.shots[shot.shotId];
      const panel = composeShotPrompt({
        title: 'Example Light', shot: scene, text: scriptShotPrompt(scene), worldStyle: '', characters, places,
        screenTravel: own?.screenTravel ?? null, mirrored: own?.mirror === true, camera: filmShotCamera(put.body, shot.shotId),
      });
      expect(shot.prompt).toBe(panel.prompt);
    }
    const [keeper, rain, boat] = preview.shots;
    expect(keeper.promptAdditions.map((addition) => addition.id)).toEqual(expect.arrayContaining(['camera-setup', 'camera-move', 'screen-travel']));
    expect(rain.prompt).toContain('seen from a bystander watching from the side');
    expect(boat.prompt).toContain("seen from the lead character's own eyes");
    // The return to A adds A's composition once, not the observer's too.
    expect(boat.prompt.match(/Camera: /g)).toHaveLength(1);
  });

  it('composes a shot from the Catalog cast linked in the Cast tab exactly as Takes & Prompt does, with its reference sheet', async () => {
    const { workId, snapshot } = await screenplay();
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'iris-sheet.png'), 'png');
    // Mara is also in the bible, so her linked record only fills what the bible leaves empty; Iris and the pier are Catalog-only.
    state.linked = [
      { role: 'character', ingredient: { id: 'cat-mara', type: 'character', name: 'Mara', payload: { physicalDescription: 'a catalog keeper nobody drew', referenceSheetImageRef: 'mara-catalog.png' } } },
      { role: 'character', ingredient: { id: 'cat-iris', type: 'character', name: 'Iris', payload: { physicalDescription: 'a tall ferrywoman', referenceSheetImageRef: 'iris-sheet.png' } } },
      { role: 'place', ingredient: { id: 'cat-pier', type: 'place', name: 'Pier', payload: { slugline: 'EXT. PIER - DAWN', description: 'wet planks under pale light' } } },
    ];
    const cast = (await request(app).get(`/api/writers-room/works/${workId}/cast`)).body;
    const work = (await request(app).get(`/api/writers-room/works/${workId}`)).body;
    const scene = filmScript(SCRIPT).scenes.find(shot => shot.sceneId === 'A2');
    const panel = composeShotPrompt({ title: work.title, shot: scene, text: scriptShotPrompt(scene), worldStyle: work.imageStyle?.prompt || '', characters: cast.characters, places: cast.places });
    const preview = (await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send({ ...snapshot, shotIds: ['A2', 'B1'] })).body;
    expect(preview.shots[0].prompt).toBe(panel.prompt);
    // The bible's prose wins; the Catalog's sheet pointer carries over.
    expect(preview.shots[0].prompt).toContain('weathered keeper');
    expect(preview.shots[0].prompt).not.toContain('a catalog keeper nobody drew');
    expect(panel.referenceFiles).toEqual(['mara-catalog.png']);
    expect(cast.characters.map(item => item.name)).toEqual(['Mara', 'Iris']);
    // A place linked only in the Cast tab reaches the batch.
    expect(preview.shots[1].prompt).toContain('wet planks under pale light');
  });

  it('reads Catalog-only characters when the bible is empty', async () => {
    const { workId, snapshot } = await screenplay();
    await request(app).delete(`/api/writers-room/works/${workId}/characters/${(await listCharacters(workId))[0].id}`);
    state.linked = [{ role: 'character', ingredient: { id: 'cat-mara', type: 'character', name: 'Mara', payload: { physicalDescription: 'a catalog keeper nobody drew' } } }];
    const preview = (await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send({ ...snapshot, shotIds: ['A2'] })).body;
    expect(preview.shots[0].prompt).toContain('a catalog keeper nobody drew');
  });

  it('attaches the speaker\'s character sheet as a reference where the renderer takes references, and lists it', async () => {
    const { workId, snapshot } = await screenplay();
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'mara-sheet.png'), 'png');
    state.sheets = { Mara: { referenceSheetImageRef: 'mara-sheet.png' } };

    const preview = (await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send(snapshot)).body;
    const keeper = preview.shots.find(shot => shot.shotId === 'A2');
    expect(keeper.referenceFiles).toEqual(['mara-sheet.png']);
    expect(keeper.skippedReferences).toEqual([]);
    expect(keeper.promptAdditions).toContainEqual(expect.objectContaining({ label: 'Reference sheet: Mara', referenceImages: ['mara-sheet.png'] }));
    expect(preview.shots.find(shot => shot.shotId === 'A4').promptAdditions.some(item => item.referenceImages)).toBe(false);

    await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send(snapshot);
    const sent = state.enqueue.mock.calls.map(([job]) => job.params);
    expect(sent[0].referenceImagePaths).toEqual([join(PATHS.images, 'mara-sheet.png')]);
    expect(sent[1].referenceImagePaths).toBeUndefined();
  });

  it('renders without the sheet, and says so, on a renderer that takes no references or when the file is gone', async () => {
    const { workId, snapshot } = await screenplay();
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'mara-sheet.png'), 'png');
    state.sheets = { Mara: { referenceSheetImageRef: 'mara-sheet.png' } };
    state.settings = { imageGen: { mode: 'google', google: { enabled: true } } };
    const textOnly = { ...snapshot, shotIds: ['A2'], mode: 'google', model: 'imagen-4.0-generate-001' };
    const preview = await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send(textOnly);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.shots[0].skippedReferences).toEqual([{ name: 'Mara', filename: 'mara-sheet.png', reason: 'unsupported' }]);
    await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send(textOnly);
    expect(state.enqueue.mock.calls[0][0].params.referenceImagePaths).toBeUndefined();

    state.settings = CODEX;
    state.sheets = { Mara: { referenceSheetImageRef: 'gone.png' } };
    const missing = await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send({ ...snapshot, shotIds: ['A2'] });
    expect(missing.status).toBe(200);
    expect(missing.body.shots[0].skippedReferences).toEqual([{ name: 'Mara', filename: 'gone.png', reason: 'missing' }]);
  });

  it('refuses a stale script with 409 and queues nothing', async () => {
    const { workId, snapshot } = await screenplay();
    const stale = { ...snapshot, expectedContentHash: 'f'.repeat(64) };
    for (const path of ['film/stills/preview', 'film/stills']) {
      const res = await request(app).post(`/api/writers-room/works/${workId}/${path}`).send(stale);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('FILM_STILLS_STALE');
    }
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a renderer that is off or takes no batch with its own code, and queues nothing', async () => {
    const { workId, snapshot } = await screenplay();
    const send = (mode) => request(app).post(`/api/writers-room/works/${workId}/film/stills`).send({ ...snapshot, mode });
    const off = await send('grok');
    expect([off.status, off.body.code]).toEqual([400, 'GROK_IMAGEGEN_DISABLED']);
    state.settings = { imageGen: { mode: 'external', external: { sdapiUrl: 'http://192.0.2.10:7860' } } };
    const external = await send(undefined);
    expect([external.status, external.body.code, external.body.error]).toEqual([400, 'FILM_STILLS_RENDERER', 'Choose a queueable image renderer for Film stills']);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['the queue fills', Object.assign(new Error('Media queue is full'), { status: 429, code: 'MEDIA_QUEUE_FULL' }), 429, 'Media queue is full'],
    ['a later still fails', new Error('disk exploded'), 503, 'disk exploded'],
  ])('reports the stills it queued when %s part-way', async (_when, error, status, reason) => {
    const { workId, snapshot } = await screenplay();
    state.enqueue.mockResolvedValueOnce({ jobId: 'first' }).mockRejectedValueOnce(error);
    const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send(snapshot);
    expect([res.status, res.body.error]).toEqual([status, `Queued 1 of 3 stills — ${reason}`]);
    expect(res.body.context.jobs).toEqual([{ jobId: 'first', shotId: 'A2' }]);
  });

  it('renders hand-picked shots, adding another take to a shot that already has a picture', async () => {
    const { workId, snapshot } = await screenplay();
    const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send({ ...snapshot, shotIds: ['A1', 'A4'] });
    expect(res.status).toBe(202);
    expect(state.enqueue.mock.calls.map(([job]) => job.params.filmShot)).toEqual([
      { workId, draftId: snapshot.draftVersionId, shotId: 'A1', expected: { promptHash: expect.any(String) } },
      { workId, draftId: snapshot.draftVersionId, shotId: 'A4', onlyWithoutTake: true, expected: { promptHash: expect.any(String) } },
    ]);
    const missing = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send({ ...snapshot, shotIds: ['Z9'] });
    expect(missing.status).toBe(409);
  });

  it('lists this work’s stills still in flight so a reloaded page shows them rendering', async () => {
    const { workId, snapshot } = await screenplay();
    const tag = (shotId, id = workId) => ({ workId: id, draftId: snapshot.draftVersionId, shotId });
    state.jobs = [
      { id: 'a', kind: 'image', status: 'running', params: { filmShot: tag('A2') } },
      { id: 'b', kind: 'image', status: 'queued', params: { filmShot: tag('A4') } },
      { id: 'c', kind: 'image', status: 'completed', params: { filmShot: tag('B1') } },
      { id: 'd', kind: 'image', status: 'queued', params: { filmShot: tag('A2', 'wr-other') } },
      { id: 'e', kind: 'image', status: 'queued', params: {} },
    ];
    const res = await request(app).get(`/api/writers-room/works/${workId}/film/stills`);
    expect(res.status).toBe(200);
    expect(res.body.jobs).toEqual([
      { jobId: 'a', shotId: 'A2', draftId: snapshot.draftVersionId, status: 'running' },
      { jobId: 'b', shotId: 'A4', draftId: snapshot.draftVersionId, status: 'queued' },
    ]);
    expect(res.body.failed).toEqual([]);
  });

  it('leaves a shot whose still is queued out of the without-a-picture batch and refuses it by name', async () => {
    const { workId, snapshot } = await screenplay();
    state.jobs = [stillJob('q', 'queued', workId, snapshot, 'A4'), stillJob('r', 'running', workId, snapshot, 'A1')];

    const preview = await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send(snapshot);
    expect(preview.body.shots.map((shot) => shot.shotId)).toEqual(['A2', 'B1']);
    expect(preview.body).toMatchObject({ count: 2, skipped: [] });

    const named = await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send({ ...snapshot, shotIds: ['A1', 'A2', 'A4'] });
    expect(named.body.shots.map((shot) => shot.shotId)).toEqual(['A2']);
    expect(named.body.skipped).toEqual([{ shotId: 'A1', reason: 'already rendering' }, { shotId: 'A4', reason: 'already rendering' }]);

    const queued = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send(snapshot);
    expect(queued.body.jobs.map((job) => job.shotId)).toEqual(['A2', 'B1']);
    expect(state.enqueue).toHaveBeenCalledTimes(2);

    state.enqueue.mockClear();
    const refused = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send({ ...snapshot, shotIds: ['A4'] });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('FILM_STILLS_EMPTY');
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('lists the newest failed or canceled still of each shot with a bounded error, not one a later still superseded', async () => {
    const { workId, snapshot } = await screenplay();
    state.jobs = [
      stillJob('old-fail', 'failed', workId, snapshot, 'A2', { error: 'older', completedAt: '2026-12-01T10:00:00.000Z' }),
      stillJob('new-fail', 'failed', workId, snapshot, 'A2', { error: 'x'.repeat(1000), completedAt: '2026-12-01T11:00:00.000Z' }),
      stillJob('was-fail', 'failed', workId, snapshot, 'A4', { completedAt: '2026-12-01T10:00:00.000Z' }),
      stillJob('retry', 'queued', workId, snapshot, 'A4', { queuedAt: '2026-12-01T10:30:00.000Z' }),
      stillJob('cancelled', 'canceled', workId, snapshot, 'B1', { completedAt: '2026-12-01T10:00:00.000Z' }),
      stillJob('other-work', 'failed', 'wr-other', snapshot, 'A2'),
    ];
    const res = await request(app).get(`/api/writers-room/works/${workId}/film/stills`);
    expect(res.body.jobs.map((job) => job.jobId)).toEqual(['retry']);
    expect(res.body.failed).toEqual([
      { jobId: 'new-fail', shotId: 'A2', draftId: snapshot.draftVersionId, status: 'failed', error: 'x'.repeat(300), retryCostUsd: 0 },
      { jobId: 'cancelled', shotId: 'B1', draftId: snapshot.draftVersionId, status: 'canceled', error: null, retryCostUsd: 0 },
    ]);
  });

  it('cancels only this work’s queued stills', async () => {
    const { workId, snapshot } = await screenplay();
    state.jobs = [
      stillJob('mine', 'queued', workId, snapshot, 'A2'), stillJob('mine-running', 'running', workId, snapshot, 'A4'),
      stillJob('theirs', 'queued', 'wr-other', snapshot, 'A2'), { id: 'untagged', kind: 'image', status: 'queued', params: {} },
    ];
    const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills/cancel-queued`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ canceled: 1 });
    expect(state.jobs.map((job) => job.status)).toEqual(['canceled', 'running', 'queued', 'queued']);
  });

  it('retries each failed still once, skipping a canceled one and a shot whose newer still is already rendering', async () => {
    const { workId, snapshot } = await screenplay();
    const tagged = (shotId, extra) => stillJob(`fail-${shotId}`, 'failed', workId, snapshot, shotId, { onlyWithoutTake: true, ...extra });
    state.jobs = [
      tagged('A2', { params: { seed: 7 } }), tagged('A4'), tagged('B1'),
      stillJob('cancelled-A3', 'canceled', workId, snapshot, 'A3'),
      stillJob('again-B1', 'running', workId, snapshot, 'B1', { queuedAt: '2026-12-02T10:00:00.000Z' }),
    ];
    const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills/retry-failed`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ retried: 2, skipped: 0, failed: 0 });
    expect(res.body.jobs.map((job) => [job.shotId, job.retriedFrom]).sort()).toEqual([['A2', 'fail-A2'], ['A4', 'fail-A4']]);
    expect(state.enqueue).toHaveBeenCalledTimes(2);
    const retried = state.enqueue.mock.calls.map(([job]) => job.params);
    expect(retried.find((params) => params.filmShot.shotId === 'A2')).toMatchObject({ seed: 7, filmShot: { workId, shotId: 'A2', onlyWithoutTake: true } });
  });

  it('skips a failed still whose shot gained a picture or left the script, and reports a refused retry without stranding the rest', async () => {
    const { workId, snapshot } = await screenplay();
    state.jobs = [
      // A3 holds a picture in the saved script now.
      stillJob('fail-A3', 'failed', workId, snapshot, 'A3'),
      stillJob('fail-Z9', 'failed', workId, snapshot, 'Z9'),
      stillJob('fail-A2', 'failed', workId, snapshot, 'A2'),
      stillJob('fail-A4', 'failed', workId, snapshot, 'A4'),
    ];
    state.enqueue.mockRejectedValueOnce(new Error('provider cap')).mockImplementation(async () => ({ jobId: 'retried-job', position: 1 }));
    const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills/retry-failed`);
    expect(res.body).toMatchObject({ retried: 1, skipped: 2, failed: 1, reason: 'provider cap' });
  });
  it('does not send a failed still again while a newer one of the same shot renders', async () => {
    const { workId, snapshot } = await screenplay();
    state.jobs = [
      stillJob('fail-A2', 'failed', workId, snapshot, 'A2', { queuedAt: '2026-01-01T10:00:00.000Z', completedAt: '2026-01-01T10:05:00.000Z' }),
      // Queued while the first one still ran, so its time is before that failure.
      stillJob('live-A2', 'running', workId, snapshot, 'A2', { queuedAt: '2026-01-01T10:02:00.000Z', completedAt: null }),
    ];
    const listed = (await request(app).get(`/api/writers-room/works/${workId}/film/stills`)).body;
    expect([listed.jobs.map((job) => job.jobId), listed.failed]).toEqual([['live-A2'], []]);
    const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills/retry-failed`);
    expect(res.body).toMatchObject({ retried: 0, failed: 0 });
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  describe('Retry failed after the shot changed (#24979)', () => {
    async function failedStill(workId, snapshot, shotId) {
      await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send({ ...snapshot, shotIds: [shotId] });
      const { filmShot } = state.enqueue.mock.calls.at(-1)[0].params;
      expect(filmShot.expected.promptHash).toMatch(/^[0-9a-f]{64}$/);
      state.enqueue.mockClear();
      return stillJob(`fail-${shotId}`, 'failed', workId, snapshot, shotId, { params: { filmShot } });
    }

    it('retries a failed still whose prompt is unchanged, and a legacy job that recorded no expectation', async () => {
      const { workId, snapshot } = await screenplay();
      state.jobs = [await failedStill(workId, snapshot, 'A2'), stillJob('legacy-A4', 'failed', workId, snapshot, 'A4')];
      const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills/retry-failed`);
      expect(res.body).toMatchObject({ retried: 2, skipped: 0, failed: 0, changed: [] });
    });

    it('skips a failed still whose prompt was edited since, names the shot and queues nothing for it', async () => {
      const { workId, snapshot } = await screenplay();
      state.jobs = [await failedStill(workId, snapshot, 'A2')];
      const edit = await request(app).put(`/api/writers-room/works/${workId}/versions/${snapshot.draftVersionId}/finishing`)
        .send({ baseRevision: null, shots: { A2: { prompt: 'A keeper rings the bell in a gale' } } });
      expect(edit.status, JSON.stringify(edit.body)).toBe(200);
      const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills/retry-failed`);
      expect(res.body).toMatchObject({ retried: 0, skipped: 1, failed: 0, changed: ['A2'] });
      expect(state.enqueue).not.toHaveBeenCalled();
    });

    it('never retries a failure from a draft outside the active lineage', async () => {
      const { workId, snapshot } = await screenplay();
      const other = stillJob('fail-A2', 'failed', workId, snapshot, 'A2');
      other.params.filmShot.draftId = 'draft-of-a-sibling-version';
      state.jobs = [other];
      const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills/retry-failed`);
      expect(res.body).toMatchObject({ retried: 0, skipped: 1, changed: [] });
      expect(state.enqueue).not.toHaveBeenCalled();
    });
  });
});

describe('Film stills and a cast member\'s guide-only photographic sheet (#27729)', () => {
  const sheet = (mediaKey, over = {}) => ({ mediaKey, kind: 'reference', role: 'sheet:photographic', library: { guide: true }, ...over });
  const cast = async (media, files = media.map((row) => row.mediaKey)) => {
    state.linked = [{ role: 'character', ingredient: { id: 'cat-mara', type: 'character', name: 'MARA', payload: {} } }];
    state.media = { 'cat-mara': media };
    await mkdir(PATHS.images, { recursive: true });
    await Promise.all(files.map((file) => writeFile(join(PATHS.images, file), 'png')));
    const film = await screenplay();
    const base = `/api/writers-room/works/${film.workId}`;
    const preview = async () => (await request(app).post(`${base}/film/stills/preview`).send({ ...film.snapshot, shotIds: ['A2', 'A4'] })).body.shots;
    return { ...film, base, preview };
  };

  it('names the one guide in the preview, sends it once, and leaves a shot without the character alone', async () => {
    const { base, snapshot, preview } = await cast([
      sheet('guide-one.png'),
      // None of these may stand in: unmarked, illustrated, another form, rated bad, or not a sheet.
      sheet('unmarked.png', { library: {} }), sheet('drawn.png', { role: 'sheet:standard' }),
      sheet('older.png', { role: 'sheet:photographic@form-old' }), sheet('bad.png', { library: { guide: true, review: { status: 'bad' } } }),
      sheet('pose.png', { role: null }),
    ]);
    const [keeper, rain] = await preview();
    expect(keeper.referenceFiles).toEqual(['guide-one.png']);
    expect(keeper.promptAdditions).toContainEqual(expect.objectContaining({ label: 'Reference sheet: Mara', referenceImages: ['guide-one.png'] }));
    expect(keeper.skippedReferences).toEqual([]);
    expect(rain.referenceFiles).toEqual([]);
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.linked[0].ingredient.payload).toEqual({});
    await request(app).post(`${base}/film/stills`).send({ ...snapshot, shotIds: ['A2'] });
    expect(state.enqueue.mock.calls[0][0].params.referenceImagePaths).toEqual([expect.stringContaining('guide-one.png')]);

    // Removing the guide mark removes the fallback.
    state.media['cat-mara'] = [sheet('guide-one.png', { library: { guide: false } })];
    expect((await preview())[0].referenceFiles).toEqual([]);
  });

  it('waits for a choice between several guides, then sends the chosen one', async () => {
    const { base, preview } = await cast([sheet('front.png'), sheet('face.png', { role: 'sheet:face' })]);
    const [waiting] = await preview();
    expect(waiting.referenceFiles).toEqual([]);
    expect(waiting.skippedReferences).toEqual([expect.objectContaining({ name: 'Mara', reason: 'ambiguous' })]);
    const stale = await request(app).put(`${base}/cast/guide-sheet`).send({ ingredientId: 'cat-mara', filename: 'other.png' });
    expect(stale.status).toBe(409);
    const chosen = await request(app).put(`${base}/cast/guide-sheet`).send({ ingredientId: 'cat-mara', filename: 'face.png' });
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    expect(state.linked[0].ingredient.payload).toEqual({ referenceSheets: { face: 'face.png' } });
    expect((await preview())[0].referenceFiles).toEqual(['face.png']);
  });

  it('reports a guide whose file is gone instead of sending it', async () => {
    const { preview } = await cast([sheet('gone.png')], []);
    const [keeper] = await preview();
    expect(keeper.skippedReferences).toEqual([expect.objectContaining({ filename: 'gone.png', reason: 'missing' })]);
    expect(keeper).not.toHaveProperty('referenceImageFiles');
    expect(keeper.promptAdditions.filter(({ label }) => label.startsWith('Reference sheet'))).toEqual([]);
  });
});

describe('A shot\'s own references and end frame', () => {
  const prop = { filename: 'lantern.png', name: 'Brass lantern', role: 'prop' };
  const setup = async (shots) => {
    await mkdir(PATHS.images, { recursive: true });
    await Promise.all(['mara-sheet.png', 'lantern.png', 'lamp.png'].map((file) => writeFile(join(PATHS.images, file), 'png')));
    state.sheets = { Mara: { referenceSheetImageRef: 'mara-sheet.png' } };
    const film = await screenplay();
    const base = `/api/writers-room/works/${film.workId}`;
    const save = async (next, baseRevision = null) => {
      const res = await request(app).put(`${base}/versions/${film.snapshot.draftVersionId}/finishing`).send({ baseRevision, shots: next });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.revision;
    };
    const revision = await save(shots);
    const stills = (path, input) => request(app).post(`${base}/film/stills${path}`).send({ ...film.snapshot, ...input });
    return { ...film, base, save, revision, stills };
  };

  it('sends the picks instead of the automatic sheets, sends none for an empty list, and goes back to automatic', async () => {
    const { stills, save, revision } = await setup({ A2: { frameReferences: [prop] } });
    const shot = async () => (await stills('/preview', { shotIds: ['A2'] })).body.shots[0];
    const picked = await shot();
    expect(picked.referenceFiles).toEqual(['lantern.png']);
    expect(picked.promptAdditions).toContainEqual(expect.objectContaining({ label: 'Reference: Brass lantern', referenceImages: ['lantern.png'] }));
    await stills('', { shotIds: ['A2'] });
    expect(state.enqueue.mock.calls[0][0].params.referenceImagePaths).toEqual([join(PATHS.images, 'lantern.png')]);

    const emptied = await save({ A2: { frameReferences: [] } }, revision);
    expect((await shot()).referenceFiles).toEqual([]);
    await save({ A2: { prompt: 'The keeper turns.' } }, emptied);
    expect((await shot()).referenceFiles).toEqual(['mara-sheet.png']);
  });

  it('describes a character picked for a shot whose text never names them', async () => {
    const { stills } = await setup({ A4: { frameReferences: [{ filename: 'mara-sheet.png', name: 'Mara', role: 'character' }] } });
    const [shot] = (await stills('/preview', { shotIds: ['A4'] })).body.shots;
    expect(shot.referenceFiles).toEqual(['mara-sheet.png']);
    expect(shot.sentPrompt).toContain('weathered keeper in an oilskin coat');
  });

  it('renders one end frame from its own prompt with the start frame first, and refuses one with no start or no prompt', async () => {
    const { stills } = await setup({ A1: { endFramePrompt: 'The lamp is dark.', frameReferences: [prop] }, A2: { endFramePrompt: 'She looks up.' } });
    const end = { frame: 'end', shotIds: ['A1'] };
    const preview = await stills('/preview', end);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const [shot] = preview.body.shots;
    expect(shot.sentPrompt).toContain('The lamp is dark.');
    const note = shot.promptAdditions.find(({ id }) => id === 'lead-picture');
    expect(note.text).toMatch(/^The first attached image is the start frame.*The other attached images/);
    expect(shot.sentPrompt).toContain(note.text);
    expect(preview.body.shots[0].referenceFiles).toEqual(['lamp.png', 'lantern.png']);
    expect((await stills('', end)).status).toBe(202);
    const { params } = state.enqueue.mock.calls[0][0];
    expect(params.prompt).toContain(note.text);
    expect(params.filmShot).toMatchObject({ shotId: 'A1', frame: 'end' });
    expect(params.filmShot).not.toHaveProperty('onlyWithoutTake');
    expect(params.referenceImagePaths).toEqual([join(PATHS.images, 'lamp.png'), join(PATHS.images, 'lantern.png')]);

    const refused = async (input) => { const res = await stills('', input); return [res.status, res.body.code]; };
    expect(await refused({ frame: 'end', shotIds: ['A2'] })).toEqual([422, 'FILM_END_FRAME_NO_START']);
    expect((await stills('', { frame: 'end', shotIds: ['A1', 'A2'] })).status).toBe(400);
    expect((await stills('', { frame: 'end' })).status).toBe(400);
    expect(state.enqueue).toHaveBeenCalledTimes(1);
  });

  it('refuses a still previewed before the shot settings changed, though the script did not', async () => {
    const { stills, save, revision } = await setup({ A2: { frameReferences: [prop] } });
    const input = { shotIds: ['A2'], expectedFinishingRevision: revision };
    expect((await stills('/preview', input)).status).toBe(200);
    const next = await save({ A2: { frameReferences: [] } }, revision);
    const stale = await stills('', input);
    expect([stale.status, stale.body.code]).toEqual([409, 'FILM_STILLS_STALE']);
    expect(state.enqueue).not.toHaveBeenCalled();
    expect((await stills('', { ...input, expectedFinishingRevision: next })).status).toBe(202);
  });

  it('retries a failed end frame until the shot ends on another one', async () => {
    const endFramePrompt = 'The lamp is dark.';
    const { workId, snapshot, base, stills, save, revision } = await setup({ A1: { endFramePrompt } });
    await stills('', { frame: 'end', shotIds: ['A1'] });
    const { params } = state.enqueue.mock.calls[0][0];
    const failed = () => { state.jobs = [stillJob('end-failed', 'failed', workId, snapshot, 'A1', { params: { filmShot: params.filmShot } })]; };
    failed();
    expect((await request(app).post(`${base}/film/stills/retry-failed`)).body).toMatchObject({ retried: 1, changed: [] });
    await save({ A1: { endFramePrompt, endFrame: 'lamp.png' } }, revision);
    failed();
    expect((await request(app).post(`${base}/film/stills/retry-failed`)).body).toMatchObject({ retried: 0, changed: ['A1'] });
  });

  it('refuses an end frame that has no prompt yet', async () => {
    const { stills } = await setup({ A1: { mirror: true } });
    const res = await stills('', { frame: 'end', shotIds: ['A1'] });
    expect([res.status, res.body.code]).toEqual([422, 'FILM_END_FRAME_UNPROMPTED']);
  });

  it('offers every approved picture of the linked cast, places and objects with the bible\'s own', async () => {
    const { base } = await setup({});
    await writeFile(join(PATHS.images, 'pier.png'), 'png');
    const picture = (mediaKey) => ({ kind: 'reference', role: null, mediaKey, metadata: {}, library: { guide: true } });
    state.linked = [['cat-lantern', 'object', 'Brass lantern'], ['cat-pier', 'place', 'Pier'], ['cat-note', 'concept', 'Mood']]
      .map(([id, type, name]) => ({ role: type, ingredient: { id, type, name, payload: {} } }));
    state.media = { 'cat-lantern': [picture('lantern.png'), picture('gone.png')], 'cat-pier': [picture('pier.png')], 'cat-note': [picture('lamp.png')] };
    const { references } = (await request(app).get(`${base}/cast`)).body;
    expect(references.map(({ filename, role }) => [filename, role])).toEqual([['mara-sheet.png', 'character'], ['pier.png', 'set'], ['lantern.png', 'prop']]);
    expect(references[2].name).toContain('Brass lantern');
  });
});

describe('Refining a Film still', () => {
  const setup = async () => {
    await mkdir(PATHS.images, { recursive: true });
    await Promise.all(['mara-sheet.png', 'lamp.png'].map((file) => writeFile(join(PATHS.images, file), 'png')));
    state.sheets = { Mara: { referenceSheetImageRef: 'mara-sheet.png' } };
    const script = SCRIPT.replace('[[TAKE lamp.png]]', '[[TAKE lamp.png]]\n[[TAKE gone.png]]\n[[TAKE spare.png | Spare | rejected]]');
    const film = await screenplay({ script, imageStyle: { prompt: 'Grainy film' } });
    const base = `/api/writers-room/works/${film.workId}`;
    const stills = (path, input) => request(app).post(`${base}/film/stills${path}`).send({ ...film.snapshot, shotIds: ['A1'], ...input });
    return { ...film, base, stills };
  };
  const refine = { source: 'lamp.png', instruction: 'Remove the hand.' };

  it('queues exactly the previewed edit of the still as one more take of the shot', async () => {
    const { stills } = await setup();
    const preview = await stills('/preview', { refine });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const [shot] = preview.body.shots;
    expect(shot.sentPrompt).toContain('Remove the hand.\nThe first attached image is the picture to edit.');
    expect(shot.sentPrompt).not.toContain('Grainy film');
    expect(shot.referenceFiles[0]).toBe('lamp.png');

    const queued = await stills('', { refine });
    expect(queued.status).toBe(202);
    expect(queued.body.jobs).toEqual([{ jobId: 'still-job-1', shotId: 'A1', addsTake: true }]);
    const { params } = state.enqueue.mock.calls[0][0];
    expect(shot.sentPrompt).toContain(params.prompt);
    expect(params.referenceImagePaths[0]).toBe(join(PATHS.images, 'lamp.png'));
    expect(params.filmShot).toMatchObject({ shotId: 'A1', refine });
    expect(params.filmShot).not.toHaveProperty('onlyWithoutTake');
  });

  it('sends only the still when the shot references are left out', async () => {
    const { stills } = await setup();
    const res = await stills('/preview', { refine: { ...refine, includeReferences: false } });
    expect(res.body.shots[0].referenceFiles).toEqual(['lamp.png']);
    expect(res.body.shots[0].sentPrompt).not.toContain('other attached images');
  });

  it.each([
    ['a rejected still', { refine: { ...refine, source: 'spare.png' } }, 422, 'FILM_REFINE_SOURCE'],
    ['a still gone from the gallery', { refine: { ...refine, source: 'gone.png' } }, 422, 'FILM_REFINE_SOURCE'],
    ['another shot\'s picture', { refine: { ...refine, source: 'mara-sheet.png' } }, 422, 'FILM_REFINE_SOURCE'],
    ['two shots', { refine, shotIds: ['A1', 'A2'] }, 400, 'VALIDATION_ERROR'],
    ['an end frame at once', { refine, frame: 'end' }, 400, 'VALIDATION_ERROR'],
  ])('refuses %s and queues nothing', async (_name, input, status, code) => {
    const { stills } = await setup();
    const res = await stills('', input);
    expect([res.status, res.body.code]).toEqual([status, code]);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a renderer that takes no input image instead of rendering without the source', async () => {
    const { stills } = await setup();
    state.settings = { imageGen: { mode: 'google', google: { enabled: true } } };
    const res = await stills('', { refine, mode: 'google', model: 'imagen-4.0-generate-001' });
    expect([res.status, res.body.code]).toEqual([422, 'FILM_REFINE_UNSUPPORTED']);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('offers a failed edit for retry and sends the same one again, until its source is rejected', async () => {
    const { workId, snapshot, base, stills } = await setup();
    await stills('', { refine });
    const { params } = state.enqueue.mock.calls[0][0];
    state.jobs = [stillJob('edit-failed', 'failed', workId, snapshot, 'A1', { params: { filmShot: params.filmShot } })];
    const listed = (await request(app).get(`${base}/film/stills`)).body;
    expect(listed.failed).toEqual([expect.objectContaining({ shotId: 'A1', addsTake: true })]);
    // The retried job says it adds a take too, so it is offered again if it fails.
    expect((await request(app).post(`${base}/film/stills/retry-failed`)).body)
      .toMatchObject({ retried: 1, changed: [], jobs: [{ shotId: 'A1', addsTake: true }] });

    // A page opened while the edit renders learns the same.
    const [failedJob] = state.jobs;
    state.jobs = [{ ...failedJob, status: 'running' }];
    expect((await request(app).get(`${base}/film/stills`)).body.jobs).toEqual([expect.objectContaining({ shotId: 'A1', addsTake: true })]);
    state.jobs = [failedJob];

    const body = (await request(app).get(base)).body.activeDraftBody;
    await request(app).put(`${base}/draft`).send({ body: body.replace('[[TAKE lamp.png]]', '[[TAKE lamp.png | Original | rejected]]') });
    expect((await request(app).post(`${base}/film/stills/retry-failed`)).body).toMatchObject({ retried: 0, changed: ['A1'] });
  });
});

describe('Checking a Film still against its references', () => {
  const setup = async () => {
    await mkdir(PATHS.images, { recursive: true });
    await Promise.all(['mara-sheet.png', 'lamp.png'].map((file) => writeFile(join(PATHS.images, file), 'png')));
    state.sheets = { Mara: { referenceSheetImageRef: 'mara-sheet.png' } };
    const script = SCRIPT.replace('The lamp turns.', 'Mara watches the lamp turn.');
    const film = await screenplay({ script });
    const check = (input) => request(app).post(`/api/writers-room/works/${film.workId}/film/stills/check`)
      .send({ ...film.snapshot, shotId: 'A1', source: 'lamp.png', ...input });
    return { ...film, check };
  };

  it('sends the still then the shot references to the chosen reviewer and names what it said and who said it', async () => {
    const { check } = await setup();
    state.review.mockResolvedValue({ runId: 'run-1', provider: { id: 'example-vision' }, model: 'vision-a', text: '{"checks":[{"id":"plate-prompt","status":"fail","note":"No keeper."}]}' });
    const res = await check({ reviewer: { providerId: 'example-vision', model: 'vision-a' } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const sent = state.review.mock.calls[0][0];
    expect(sent.screenshots).toEqual([join(PATHS.images, 'lamp.png'), join(PATHS.images, 'mara-sheet.png')]);
    expect(sent.prompt).toContain('Mara watches the lamp turn.');
    expect(sent).toMatchObject({ toolFree: true, allowFallback: false, model: 'vision-a' });
    expect(res.body).toMatchObject({ providerId: 'example-vision', model: 'vision-a', verdict: 'unverified', prompt: sent.prompt });
    // A requirement the reviewer did not answer is never reported as passed.
    expect(res.body.checks.map(({ status }) => status)).toEqual(['fail', 'unverified', 'unverified']);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('asks no model about a picture that is not a still of the shot', async () => {
    const { check } = await setup();
    const res = await check({ source: 'mara-sheet.png' });
    expect([res.status, res.body.code]).toEqual([422, 'FILM_STILL_CHECK']);
    expect(state.review).not.toHaveBeenCalled();
  });
});
