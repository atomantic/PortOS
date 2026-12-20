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
  // The queue's own contract: cancel the waiting jobs that pass the kind/match filter.
  cancelQueuedJobs: async ({ kind, match }) => {
    const waiting = state.jobs.filter(job => job.status === 'queued' && (!kind || job.kind === kind) && (!match || match(job)));
    waiting.forEach((job) => { job.status = 'canceled'; });
    return { canceled: waiting.length };
  },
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

const stillJob = (id, status, workId, snapshot, shotId, { params, onlyWithoutTake, ...over } = {}) => ({
  id, kind: 'image', owner: null, status, error: status === 'failed' ? 'provider said no' : undefined,
  queuedAt: '2026-12-01T09:00:00.000Z', ...(status === 'failed' || status === 'canceled' ? { completedAt: '2026-12-01T09:30:00.000Z' } : {}),
  ...over,
  params: { mode: 'codex', prompt: 'a lantern', filmShot: { workId, draftId: snapshot.draftVersionId, shotId, ...(onlyWithoutTake ? { onlyWithoutTake } : {}) }, ...params },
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
      { jobId: 'new-fail', shotId: 'A2', draftId: snapshot.draftVersionId, status: 'failed', error: 'x'.repeat(300) },
      { jobId: 'cancelled', shotId: 'B1', draftId: snapshot.draftVersionId, status: 'canceled', error: null },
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
});
