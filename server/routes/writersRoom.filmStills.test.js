import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm } from 'fs/promises';
import { makePathsProxy, lazyTempDataRoot } from '../lib/mockPathsDataRoot.js';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

const state = vi.hoisted(() => ({ enqueue: vi.fn(), room: vi.fn(), jobs: [] }));
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-stills-') }));
vi.mock('../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
vi.mock('../services/settings.js', () => ({ getSettings: async () => ({ imageGen: { mode: 'codex', codex: { enabled: true } } }) }));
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

async function screenplay() {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: SCRIPT });
  await request(app).post(`/api/writers-room/works/${work.id}/characters`).send({ name: 'Mara', physicalDescription: 'weathered keeper in an oilskin coat' });
  const saved = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
  const draft = saved.drafts.find((item) => item.id === saved.activeDraftVersionId);
  return { workId: work.id, snapshot: { draftVersionId: draft.id, expectedContentHash: draft.contentHash } };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.jobs = [];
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
