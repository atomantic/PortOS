import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { captureTakeDependencies } from '../lib/musicVideo/musicVideoDependencies.js';
import { FAL_LIPSYNC_VIDEO_MODEL, FAL_MUSIC_VIDEO_DEFAULT_MODEL, buildFalVideoRequest } from '../lib/falVideoModels.js';
import { buildRunwayVideoRequest } from '../lib/runwayVideoModels.js';

// The Music Video board's project-scoped render list and bulk actions (#24583)
// through the real router, the real sceneJobs/sceneJobBatch services and the
// real retry builder. Only the media queue and the project store are stubbed.
const store = vi.hoisted(() => ({ jobs: new Map(), project: null }));
const enqueueJob = vi.hoisted(() => vi.fn());
const submitVideoGenJob = vi.hoisted(() => vi.fn(async () => ({ jobId: 'new-clip', status: 'queued' })));
vi.mock('../services/videoGen/submitJob.js', () => ({ submitVideoGenJob }));
vi.mock('../services/mediaJobQueue/index.js', async (original) => ({
  ...await original(),
  listJobs: () => [...store.jobs.values()],
  holdForJob: (job) => (job.status === 'queued' ? job.hold : undefined),
  transientRetryHoldUntil: (job) => (job.status === 'queued' && Number.isFinite(job.transientRetryAt) ? job.transientRetryAt : 0),
  getJob: (id) => store.jobs.get(id) || null,
  enqueueJob: (...args) => enqueueJob(...args),
  checkRemoteRequestAgain: async (id) => {
    if (!store.jobs.get(id)?.remoteRequest) return null;
    store.jobs.get(id).status = 'queued';
    return { jobId: id, position: 1, status: 'queued' };
  },
  removeArchivedJob: (id) => store.jobs.delete(id),
  // The queue's own contract: cancel the waiting jobs that pass the kind/match filter.
  cancelQueuedJobs: async ({ kind, match } = {}) => {
    const waiting = [...store.jobs.values()].filter((job) => job.status === 'queued' && (!kind || job.kind === kind) && (!match || match(job)));
    waiting.forEach((job) => { job.status = 'canceled'; });
    return { canceled: waiting.length };
  },
}));
vi.mock('../services/musicVideo/projects/projects.js', async (original) => ({
  ...await original(),
  getProject: async (id) => (id === store.project?.id ? store.project : null),
}));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const { default: router } = await import('./musicVideo/render.js');
const { default: scenesRouter } = await import('./musicVideoScenes.js');
const { default: mediaJobsRouter } = await import('./mediaJobs.js');
const app = express();
app.use(express.json());
app.use('/api/music-video', router);
app.use('/api/music-video', scenesRouter);
app.use('/api/media-jobs', mediaJobsRouter);
app.use(errorMiddleware);

const tag = (over = {}) => ({ musicVideo: { projectId: 'p1', sceneId: 's1', ...over } });
const seed = (id, over = {}) => {
  const { musicVideo, ...rest } = over;
  const job = {
    id, kind: 'image', owner: null, status: 'failed', error: 'provider said no', queuedAt: '2026-12-01T10:00:00.000Z', completedAt: '2026-12-01T10:05:00.000Z',
    ...rest, params: { mode: 'codex', prompt: 'a lantern', ...(musicVideo === null ? {} : tag(musicVideo)), ...rest.params },
  };
  store.jobs.set(id, job);
  return job;
};

beforeEach(() => {
  store.jobs.clear();
  store.project = { id: 'p1', scenes: [{ sceneId: 's1', takes: [] }, { sceneId: 's2', takes: [] }] };
  enqueueJob.mockReset();
  submitVideoGenJob.mockClear();
  enqueueJob.mockImplementation(async () => ({ jobId: 'new-job', position: 1, status: 'queued' }));
});

describe('GET /scene-jobs?include=failed', () => {
  it('lists this project\'s failed and canceled renders after the live ones, and nothing without the flag', async () => {
    seed('live', { status: 'running' });
    seed('fail-start', { error: 'provider said no' });
    seed('fail-end', { musicVideo: { sceneId: 's2', slot: 'end' }, completedAt: '2026-12-01T10:10:00.000Z' });
    seed('gone', { status: 'canceled', error: 'Canceled before start', kind: 'video', musicVideo: { sceneId: 's2' } });
    seed('other-project', { musicVideo: { projectId: 'p2' } });
    seed('done', { status: 'completed' });

    const plain = await request(app).get('/api/music-video/p1/scene-jobs');
    expect(plain.body.failed).toBeUndefined();
    expect(plain.body.jobs.map((j) => j.jobId)).toEqual(['live']);

    const res = await request(app).get('/api/music-video/p1/scene-jobs?include=failed');
    expect(res.status).toBe(200);
    expect(res.body.jobs.map((j) => j.jobId)).toEqual(['live']);
    expect(res.body.failed).toEqual([
      { jobId: 'fail-end', lane: 'image', sceneId: 's2', slot: 'end', status: 'failed', error: 'provider said no', at: '2026-12-01T10:10:00.000Z', retryCostUsd: 0 },
      { jobId: 'fail-start', lane: 'image', sceneId: 's1', slot: 'start', status: 'failed', error: 'provider said no', at: '2026-12-01T10:05:00.000Z', retryCostUsd: 0 },
      { jobId: 'gone', lane: 'video', sceneId: 's2', slot: 'clip', status: 'canceled', error: 'Canceled before start', at: '2026-12-01T10:05:00.000Z', retryCostUsd: 0 },
    ]);
  });

  it('reports a held render and a parked busy-provider retry on the live rows (#24705)', async () => {
    seed('held', { status: 'queued', hold: { id: 'hold-1', cause: 'Provider tool unavailable', heldJobCount: 1 } });
    seed('parked', { status: 'queued', musicVideo: { sceneId: 's2' }, transientRetryAt: Date.parse('2026-12-01T14:05:00.000Z') });
    const res = await request(app).get('/api/music-video/p1/scene-jobs');
    expect(res.body.jobs).toEqual([
      { jobId: 'held', lane: 'image', sceneId: 's1', status: 'queued', held: { holdId: 'hold-1', cause: 'Provider tool unavailable' } },
      { jobId: 'parked', lane: 'image', sceneId: 's2', status: 'queued', waitingUntil: '2026-12-01T14:05:00.000Z' },
    ]);
  });

  it('rejects an unknown include value', async () => {
    expect((await request(app).get('/api/music-video/p1/scene-jobs?include=everything')).status).toBe(400);
  });
});

describe('a failure that is no longer the state of its shot', () => {
  beforeEach(() => {
    store.project.scenes[1].takes = [{ takeId: 't1', kind: 'image', createdAt: '2026-12-01T10:30:00.000Z' }];
    seed('older', {});
    seed('newest', { completedAt: '2026-12-01T10:20:00.000Z' });
    seed('has-newer-take', { musicVideo: { sceneId: 's2' } });
    seed('removed-shot', { musicVideo: { sceneId: 'gone' } });
  });

  it('is not listed as a failed shot', async () => {
    const { failed } = (await request(app).get('/api/music-video/p1/scene-jobs?include=failed')).body;
    expect(failed.map((job) => job.jobId)).toEqual(['newest']);
  });

  it('is not rendered again after the user canceled its newer render', async () => {
    Object.assign(store.jobs.get('newest'), { status: 'canceled' });
    const res = await request(app).post('/api/music-video/p1/scene-jobs/retry-failed');
    expect(res.body).toMatchObject({ retried: 0, failed: 0 });
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

describe('a paid clip that never arrived (#26730)', () => {
  const REQUEST = { remoteRequest: { request: { requestId: 'req-1' }, meta: {} } };
  const paid = (id, sceneId, params = {}, over = {}) => seed(id, { kind: 'video', ...REQUEST, musicVideo: { sceneId },
    params: { mode: 'fal', musicVideoAuthoredPrompt: 'a lantern', musicVideoSpanSec: 4, ...params }, ...over });
  const clip = (sceneId, body) => request(app).post(`/api/music-video/p1/scenes/${sceneId}/clip`).send(body);
  const BATCH = { collect: 'first', mode: 'image', backend: 'fal', prompt: 'a lantern', sourceImageFile: 'f.png' };
  beforeEach(() => {
    const shot = (sceneId, over = {}) => ({ sceneId, prompt: 'a lantern', startSec: 0, endSec: 4, takes: [], ...over });
    store.project = { id: 'p1', scenes: [shot('s1'), shot('s2', { prompt: 'a storm' }), shot('s3', { endSec: 9 }),
      shot('s4', { takes: [{ takeId: 't1', kind: 'video', createdAt: '2026-12-01T10:30:00.000Z' }] })] };
  });

  it('is marked in the failed list only while it is the clip its shot asks for', async () => {
    paid('same', 's1', {}, { completedAt: '2026-12-01T10:06:00.000Z' });
    paid('older', 's1');
    paid('other-text', 's2');
    paid('other-length', 's3');
    paid('newer-take', 's4');
    const { failed } = (await request(app).get('/api/music-video/p1/scene-jobs?include=failed')).body;
    expect(failed.filter((job) => job.collectable).map((job) => job.jobId)).toEqual(['same']);
  });

  it('is fetched by a batch without a paid request, and a changed shot gets one', async () => {
    paid('same', 's1');
    paid('other-text', 's2');
    expect((await clip('s1', BATCH)).body).toMatchObject({ jobId: 'same', status: 'queued' });
    expect(submitVideoGenJob).not.toHaveBeenCalled();
    expect((await clip('s2', BATCH)).body).toMatchObject({ jobId: 'new-clip' });
    expect(submitVideoGenJob).toHaveBeenCalledOnce();
  });

  it('is not fetched as the clip of its shot when it is an extension or a refined copy', async () => {
    paid('extension', 's1', { musicVideoExtend: true });
    paid('refined', 's1', { refinement: { sourceId: 'clip-1' } });
    expect((await clip('s1', { collect: 'only' })).body.code).toBe('CLIP_NOT_COLLECTABLE');
    expect((await clip('s1', BATCH)).body).toMatchObject({ jobId: 'new-clip' });
  });

  it('is never paid for by a request that only fetches', async () => {
    const res = await clip('s1', { collect: 'only' });
    expect([res.status, res.body.code]).toEqual([409, 'CLIP_NOT_COLLECTABLE']);
    const id = '10000000-0000-4000-8000-000000000000';
    seed(id, { kind: 'video', params: { mode: 'fal' } });
    const retry = await request(app).post(`/api/media-jobs/${id}/retry`).send({ collectOnly: true });
    expect([retry.status, retry.body.code]).toEqual([409, 'CLIP_NOT_COLLECTABLE']);
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(submitVideoGenJob).not.toHaveBeenCalled();
  });
});

describe('what Retry failed costs (#26763)', () => {
  const HAILUO = 'fal-ai/minimax/hailuo-02/standard/image-to-video';
  const H3 = 'minimax/h3-max/image-to-video';
  const clip = (id, sceneId, params = {}, over = {}) => seed(id, { kind: 'video', musicVideo: { sceneId }, params: { mode: 'fal', modelId: HAILUO, duration: 6, ...params }, ...over });
  const costs = async () => Object.fromEntries((await request(app).get('/api/music-video/p1/scene-jobs?include=failed')).body.failed.map((row) => [row.jobId, row.retryCostUsd]));
  beforeEach(() => {
    store.project.scenes = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'].map((sceneId) => ({ sceneId, startSec: 0, endSec: 4, takes: [] }));
  });

  it('is the list price, null without one, and nothing for a local, subscription or collected render', async () => {
    clip('priced', 's1');
    clip('runway', 's2', { mode: 'runway', modelId: 'gen4_turbo', duration: 5 });
    clip('unpriced', 's3', { modelId: 'fal-ai/provider-model' });
    clip('local', 's4', { mode: 'image', modelId: 'ltx23_unified' });
    clip('grok', 's5', { mode: 'grok' });
    clip('accepted', 's6', {}, { remoteRequest: { request: { requestId: 'req-1' }, meta: {} } });
    seed('still', { params: { mode: 'fal' } });
    expect(await costs()).toEqual({ priced: 0.27, runway: 0.25, unpriced: null, local: 0, grok: 0, accepted: 0, still: null });
  });

  it('follows the resolution, and has no price for an edit that also bills the source clip', async () => {
    clip('low', 's1', { modelId: H3, duration: 5, resolution: '480P' });
    clip('high', 's2', { modelId: H3, duration: 5, resolution: '1080P' });
    clip('edit', 's3', { refinement: { sourceId: 'clip-1' } });
    const { low, high, edit } = await costs();
    expect(high).toBeGreaterThan(low);
    expect(edit).toBeNull();
  });

  it('is the price of the request the render sends, and unknown when fal bills an input apart', async () => {
    const hears = (durationSec) => ({ audioFilePath: '/example/song.wav', shotInstruction: { audioWindow: { startSec: 0, durationSec } } });
    const start = { sourceImagePath: '/example/start.png' };
    clip('lipSync', 's1', { modelId: FAL_LIPSYNC_VIDEO_MODEL, duration: 6, ...start, ...hears(12) });
    clip('hearsSong', 's2', { modelId: FAL_MUSIC_VIDEO_DEFAULT_MODEL, duration: undefined, ...hears(9) });
    clip('references', 's3', { modelId: FAL_MUSIC_VIDEO_DEFAULT_MODEL, referenceImagePaths: ['/example/singer.png'] });
    clip('extension', 's4', { extension: { sourceId: 'clip-1', direction: 'after' } });
    clip('runwayReference', 's5', { mode: 'runway', modelId: 'hailuo3', duration: 10, ...start, referenceImagePaths: ['/example/singer.png'] });
    clip('runwayEndFrame', 's7', { mode: 'runway', modelId: 'hailuo3', duration: 10, ...start, lastImagePath: '/example/end.png' });
    clip('runwayDefault', 's6', { mode: 'runway', modelId: undefined, duration: 5, ...start });

    const prompt = 'a lantern';
    const imageUri = 'https://example.com/start.png';
    expect(await costs()).toEqual({
      lipSync: buildFalVideoRequest({ modelId: FAL_LIPSYNC_VIDEO_MODEL, imageUrl: imageUri, audioUrl: 'https://example.com/song.wav', audioSec: 12 }).estimatedCostUsd,
      hearsSong: buildFalVideoRequest({ modelId: FAL_MUSIC_VIDEO_DEFAULT_MODEL, prompt, seconds: 9, referenceAudioUrls: ['https://example.com/song.wav'] }).estimatedCostUsd,
      references: null,
      extension: null,
      runwayReference: buildRunwayVideoRequest({ modelId: 'hailuo3', prompt, seconds: 10, imageUri, referenceImageUris: ['https://example.com/singer.png'] }).estimatedCostUsd,
      runwayEndFrame: buildRunwayVideoRequest({ modelId: 'hailuo3', prompt, seconds: 10, imageUri, endImageUri: 'https://example.com/end.png' }).estimatedCostUsd,
      runwayDefault: buildRunwayVideoRequest({ prompt, seconds: 5, imageUri }).estimatedCostUsd,
    });
  });

  it('is counted once for each slot, and not for a slot that the retry leaves alone', async () => {
    clip('older', 's1', {}, { completedAt: '2026-12-01T10:01:00.000Z' });
    clip('newest', 's1');
    clip('waits', 's2');
    clip('again', 's2', {}, { status: 'queued', error: undefined });
    clip('retimed', 's3', { shotInstruction: { songInterval: { startSec: 0, endSec: 9 } } });
    clip('canceled', 's4', {}, { status: 'canceled' });
    // An accepted render of a slot is collected before its newer failure is paid for.
    clip('accepted', 's5', {}, { completedAt: '2026-12-01T10:01:00.000Z', remoteRequest: { request: { requestId: 'req-1' }, meta: {} } });
    clip('refused', 's5');
    expect(await costs()).toEqual({ newest: 0.27, waits: 0, retimed: 0, canceled: 0, refused: 0 });
  });
});

describe('POST /scene-jobs/cancel-queued', () => {
  it('cancels this project\'s queued renders and leaves other projects\' and running ones alone', async () => {
    seed('mine-queued', { status: 'queued' });
    seed('mine-clip', { status: 'queued', kind: 'video' });
    seed('mine-running', { status: 'running' });
    seed('theirs-queued', { status: 'queued', musicVideo: { projectId: 'p2' } });
    seed('untagged-queued', { status: 'queued', musicVideo: null });

    const res = await request(app).post('/api/music-video/p1/scene-jobs/cancel-queued');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ canceled: 2 });
    expect(store.jobs.get('mine-queued').status).toBe('canceled');
    expect(store.jobs.get('mine-clip').status).toBe('canceled');
    expect(store.jobs.get('mine-running').status).toBe('running');
    expect(store.jobs.get('theirs-queued').status).toBe('queued');
    expect(store.jobs.get('untagged-queued').status).toBe('queued');
  });

  it('404s an unknown project', async () => {
    expect((await request(app).post('/api/music-video/nope/scene-jobs/cancel-queued')).status).toBe(404);
  });
});

describe('POST /scene-jobs/retry-failed', () => {
  it('re-queues each failed render with identical params and skips a shot that has a newer take', async () => {
    seed('retry-me', { params: { seed: 7 } });
    seed('has-newer-take', { musicVideo: { sceneId: 's2' } });
    seed('canceled-one', { status: 'canceled' });
    seed('other-project', { musicVideo: { projectId: 'p2' } });
    store.project.scenes[1].takes = [{ takeId: 't1', kind: 'image', createdAt: '2026-12-01T10:30:00.000Z' }];
    const original = structuredClone(store.jobs.get('retry-me').params);

    const res = await request(app).post('/api/music-video/p1/scene-jobs/retry-failed');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ retried: 1, skipped: 1, failed: 0 });
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    const queued = enqueueJob.mock.calls[0][0];
    expect(queued.kind).toBe('image');
    expect(queued.params).toMatchObject({ mode: 'codex', prompt: 'a lantern', seed: 7, musicVideo: original.musicVideo });
    // The retried row leaves the archive; the skipped and canceled rows stay.
    expect([...store.jobs.keys()].sort()).toEqual(['canceled-one', 'has-newer-take', 'other-project']);
  });

  it('a take older than the failure does not count as newer', async () => {
    seed('retry-me');
    store.project.scenes[0].takes = [{ takeId: 't0', kind: 'image', createdAt: '2026-12-01T09:00:00.000Z' }];
    const res = await request(app).post('/api/music-video/p1/scene-jobs/retry-failed');
    expect(res.body).toEqual({ retried: 1, skipped: 0, failed: 0 });
  });

  it('a take for the other slot is not a newer take', async () => {
    seed('end-frame', { musicVideo: { slot: 'end' } });
    store.project.scenes[0].takes = [{ takeId: 't1', kind: 'image', createdAt: '2026-12-01T10:30:00.000Z' }];
    expect((await request(app).post('/api/music-video/p1/scene-jobs/retry-failed')).body).toEqual({ retried: 1, skipped: 0, failed: 0 });
  });

  it('retries only the newest of two failed renders for one shot slot and drops the older archived row', async () => {
    seed('older', { completedAt: '2026-12-01T10:05:00.000Z' });
    seed('newer', { completedAt: '2026-12-01T10:20:00.000Z' });
    const res = await request(app).post('/api/music-video/p1/scene-jobs/retry-failed');
    expect(res.body).toEqual({ retried: 1, skipped: 1, failed: 0 });
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    expect([...store.jobs.keys()]).toEqual([]);
  });

  it('skips a slot that is already queued or running but still retries the shot\'s other slot', async () => {
    seed('fail-start', { musicVideo: { slot: 'start' } });
    seed('fail-end', { musicVideo: { slot: 'end' } });
    seed('queued-start', { status: 'queued', error: undefined, musicVideo: { slot: 'start' } });
    const res = await request(app).post('/api/music-video/p1/scene-jobs/retry-failed');
    expect(res.body).toEqual({ retried: 1, skipped: 1, failed: 0 });
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    expect(enqueueJob.mock.calls[0][0].params.musicVideo.slot).toBe('end');
    expect([...store.jobs.keys()].sort()).toEqual(['fail-start', 'queued-start']);
  });

  it('skips a clip failure when a running sequence clip covers its shot', async () => {
    seed('fail-clip', { kind: 'video' });
    seed('running-seq', {
      kind: 'video', status: 'running', error: undefined,
      musicVideo: { sceneId: undefined, sequence: { spans: [{ sceneId: 's2' }, { sceneId: 's1' }] } },
    });
    const res = await request(app).post('/api/music-video/p1/scene-jobs/retry-failed');
    expect(res.body).toEqual({ retried: 0, skipped: 1, failed: 0 });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('retries failures on two different shots', async () => {
    seed('a');
    seed('b', { musicVideo: { sceneId: 's2' } });
    const res = await request(app).post('/api/music-video/p1/scene-jobs/retry-failed');
    expect(res.body).toEqual({ retried: 2, skipped: 0, failed: 0 });
  });

  it('counts a refused retry and keeps going', async () => {
    seed('a');
    seed('b', { musicVideo: { sceneId: 's2' } });
    enqueueJob.mockRejectedValueOnce(new Error('queue refused'));
    const res = await request(app).post('/api/music-video/p1/scene-jobs/retry-failed');
    expect(res.body).toEqual({ retried: 1, skipped: 0, failed: 1, reason: 'queue refused' });
  });
});

describe('retrying a Music Video render re-checks its shot (#24694)', () => {
  const clip = (over = {}, params = {}) => seed('clip', {
    kind: 'video',
    musicVideo: { expectedShot: 'cutaway', ...over },
    params: { mode: 'fal', videoMode: 'text', modelId: 'fal-ai/provider-model', aspectRatio: '16:9', width: 1280, height: 720, duration: 5,
      shotInstruction: { version: 1, songInterval: { startSec: 0, endSec: 4 } }, ...params },
  });
  const retryFailed = () => request(app).post('/api/music-video/p1/scene-jobs/retry-failed');
  const retryOne = (id) => request(app).post(`/api/media-jobs/${id}/retry`);
  beforeEach(() => {
    Object.assign(store.project.scenes[0], { startSec: 0, endSec: 4 });
  });

  it('queues a clip whose shot is unchanged', async () => {
    clip();
    expect((await retryFailed()).body).toEqual({ retried: 1, skipped: 0, failed: 0 });
  });

  it('refuses a clip after the shot was re-timed, and names the refusal', async () => {
    clip();
    store.project.scenes[0].endSec = 6;
    const res = await retryFailed();
    expect(res.body).toEqual({ retried: 0, skipped: 0, failed: 1, reason: 'This shot changed since the render failed. Render it again from its card.' });
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(store.jobs.has('clip')).toBe(true);
  });

  it('refuses a clip whose storyboard still was swapped or whose shot was removed', async () => {
    clip({ storyboardStill: 'old.png' });
    store.project.scenes[0].referenceImageId = 'new.png';
    expect((await retryFailed()).body.failed).toBe(1);
    store.jobs.clear();
    clip({ sceneId: 'gone' });
    expect((await retryFailed()).body.skipped).toBe(1);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses a clip after its start frame was replaced or its shot became a lip-sync shot', async () => {
    const [scene] = store.project.scenes;
    scene.referenceImageId = 'old.png';
    clip({}, { musicVideoDependencies: captureTakeDependencies(scene, 'old.png') });
    scene.referenceImageId = 'new.png';
    expect((await retryFailed()).body.failed).toBe(1);
    scene.referenceImageId = 'old.png';
    scene.shotMode = 'performance';
    expect((await retryFailed()).body.failed).toBe(1);
    expect(enqueueJob).not.toHaveBeenCalled();
    delete scene.shotMode;
    expect((await retryFailed()).body).toEqual({ retried: 1, skipped: 0, failed: 0 });
  });

  it('refuses a clip when the project no longer allows generated video', async () => {
    clip();
    store.project.mediaMode = 'code-only';
    const res = await retryFailed();
    expect(res.body.failed).toBe(1);
    expect(res.body.reason).toMatch(/video/i);
  });

  it('refuses a production-run clip once the run ended', async () => {
    clip({ productionRunId: 'run-1' });
    store.project.productionRuns = [{ id: 'run-1', status: 'stopped' }];
    expect((await retryFailed()).body.failed).toBe(1);
    store.project.productionRuns[0].status = 'running';
    expect((await retryFailed()).body).toEqual({ retried: 1, skipped: 0, failed: 0 });
  });

  it('answers a single retry with 409 MUSIC_VIDEO_RETRY_STALE and MUSIC_VIDEO_NO_VIDEO_TOOL', async () => {
    clip();
    store.project.scenes[0].endSec = 6;
    const stale = await retryOne('clip');
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('MUSIC_VIDEO_RETRY_STALE');
    store.project.scenes[0].endSec = 4;
    store.project.mediaMode = 'code-only';
    const noTool = await retryOne('clip');
    expect(noTool.status).toBe(409);
    expect(noTool.body.code).toBe('MUSIC_VIDEO_NO_VIDEO_TOOL');
  });

  it('leaves a retry with no Music Video tag untouched', async () => {
    seed('plain', { musicVideo: null });
    store.project = null;
    const res = await retryOne('plain');
    expect(res.status).toBe(200);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });
});
