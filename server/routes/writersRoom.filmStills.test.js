import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm } from 'fs/promises';
import { makePathsProxy, lazyTempDataRoot } from '../lib/mockPathsDataRoot.js';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { composeShotPrompt, scriptShotPrompt } from '../lib/film/filmShotPrompt.js';
import { filmScript } from '../lib/film/filmScript.js';
import { listCharacters } from '../services/writersRoom/characters.js';
import { listPlaces } from '../services/writersRoom/places.js';
import { PATHS } from '../lib/fileUtils.js';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';

const CODEX = { imageGen: { mode: 'codex', codex: { enabled: true } } };
const state = vi.hoisted(() => ({ enqueue: vi.fn(), room: vi.fn(), jobs: [], settings: null, sheets: {} }));
// Both modules: the gallery resolver reads `paths.js`, the stores read `fileUtils.js`.
vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-stills-') }));
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-stills-') }));
vi.mock('../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
vi.mock('../services/settings.js', () => ({ getSettings: async () => state.settings }));
// Character sheets are rendered into the store by the sheet pipeline; the test names them directly.
vi.mock('../services/writersRoom/characters.js', async (original) => {
  const real = await original();
  return { ...real, listCharacters: async (workId) => (await real.listCharacters(workId)).map(character => ({ ...character, ...state.sheets[character.name] })) };
});
vi.mock('../services/mediaJobQueue/index.js', async (original) => ({
  ...await original(), enqueueJob: state.enqueue, assertMediaQueueRoom: state.room, listJobs: () => state.jobs,
}));

const { default: writersRoomRoutes } = await import('./writersRoom.js');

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

async function screenplay({ frame } = {}) {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: SCRIPT });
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
  let next = 0;
  state.enqueue.mockImplementation(async () => ({ jobId: `still-job-${++next}`, position: next }));
});

describe('Film stills batch', () => {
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
      workId, draftId: snapshot.draftVersionId, shotId, onlyWithoutTake: true,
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

  it('renders hand-picked shots, adding another take to a shot that already has a picture', async () => {
    const { workId, snapshot } = await screenplay();
    const res = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send({ ...snapshot, shotIds: ['A1', 'A4'] });
    expect(res.status).toBe(202);
    expect(state.enqueue.mock.calls.map(([job]) => job.params.filmShot)).toEqual([
      { workId, draftId: snapshot.draftVersionId, shotId: 'A1' },
      { workId, draftId: snapshot.draftVersionId, shotId: 'A4', onlyWithoutTake: true },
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
  });
});
