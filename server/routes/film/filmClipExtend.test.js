import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { PATHS } from '../../lib/fileUtils.js';

const state = vi.hoisted(() => ({ enqueue: vi.fn(), jobs: [], row: null }));
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-extend-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-extend-') }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
vi.mock('../../services/catalog/catalogDB.js', async (original) => ({
  ...await original(), listIngredientsForRef: async () => [], listMediaForIngredients: async () => new Map(),
}));
vi.mock('../../services/productionRules/store.js', () => ({
  loadProductionRules: async () => ({ rules: [{ id: 'r1', text: 'Nobody else appears.', appliesTo: 'both', tags: [], enabled: true }], projects: {}, dismissed: {} }),
}));
vi.mock('../../services/videoGen/history.js', async (original) => ({ ...await original(), getHistoryItem: async () => state.row }));
vi.mock('../../lib/ffmpeg.js', async (original) => ({ ...await original(), probeVideoGeometry: async () => ({ durationSec: 8, width: 1280, height: 720 }) }));
vi.mock('../../services/mediaJobQueue/index.js', async (original) => ({
  ...await original(), enqueueJob: state.enqueue, listJobs: ({ kind } = {}) => state.jobs.filter(job => !kind || job.kind === kind),
}));

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const { default: videoRoutes } = await import('../videoGenRender.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use('/api/video-gen', videoRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-film-extend-'), { recursive: true, force: true }));

const SCRIPT = [
  'INT. STAIRWELL - NIGHT',
  '[[SHOT A1 4s]]', '[[TAKE stairs.mp4 | Video Gen clip]]', '[[TAKE flop.mp4 | Video Gen clip | rejected]]', 'Footsteps below.',
].join('\n');

async function screenplay() {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: SCRIPT });
  const saved = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
  return { workId: work.id, filmShot: { workId: work.id, draftId: saved.activeDraftVersionId, shotId: 'A1' } };
}
const extend = (body) => request(app).post('/api/video-gen/history/stairs/extend').send(body);

beforeEach(async () => {
  state.jobs = [];
  state.row = { id: 'stairs', filename: 'stairs.mp4', modelId: 'fal:fal-ai/veo3.1/fast/image-to-video' };
  state.enqueue.mockReset().mockResolvedValue({ jobId: 'extend-job' });
  await mkdir(PATHS.videos, { recursive: true });
  await writeFile(join(PATHS.videos, 'stairs.mp4'), 'clip');
  await writeFile(join(PATHS.videos, 'flop.mp4'), 'clip');
});

describe('extending a Film clip take (#27771)', () => {
  it('previews the price and house rules, queues only the reviewed request, and keeps a failure apart from clip renders', async () => {
    const { workId, filmShot } = await screenplay();
    const input = { prompt: 'She climbs on', filmShot };
    const preview = await extend({ ...input, dryRun: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ estimatedCostUsd: 1.05, promptAdditions: [{ id: 'house-rules', label: 'House rules', text: 'Nobody else appears.' }] });
    expect(preview.body.body.prompt).toBe('She climbs on\n\nNobody else appears.');
    expect((await extend(input)).body.code).toBe('EXTEND_PREVIEW_REQUIRED');
    expect((await extend({ ...input, prompt: 'She runs', reviewedPlan: preview.body.reviewedPlan })).body.code).toBe('EXTEND_PREVIEW_CHANGED');
    expect(state.enqueue).not.toHaveBeenCalled();

    const queued = await extend({ ...input, reviewedPlan: preview.body.reviewedPlan });
    expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    const [{ params }] = state.enqueue.mock.calls[0];
    expect(params).toMatchObject({ extendedFrom: 'stairs', filmShot: { ...filmShot, expected: { extendedFrom: 'stairs.mp4' } }, musicVideoCostUsd: 1.05 });
    expect(params.musicVideo).toBeUndefined();

    // The failed job is listed as an extension, and Retry failed never re-sends it, even once its source take is rejected.
    state.jobs = [{ id: 'extend-job', kind: 'video', status: 'failed', queuedAt: '2026-01-01T00:00:00.000Z', params }];
    const clips = `/api/writers-room/works/${workId}/film/clips`;
    expect((await request(app).get(clips)).body.failed).toMatchObject([{ jobId: 'extend-job', shotId: 'A1', extension: true }]);
    await request(app).put(`/api/writers-room/works/${workId}/draft`).send({ body: SCRIPT.replace('Video Gen clip]]', 'Video Gen clip | rejected]]') });
    expect((await request(app).post(`${clips}/retry-failed`)).body).toMatchObject({ retried: 0, skipped: 0, failed: 0, changed: [] });
  });

  it('refuses a take that is rejected or not on the shot, another draft, and two owners', async () => {
    const { filmShot } = await screenplay();
    const input = { prompt: 'She climbs on', dryRun: true };
    expect((await extend({ ...input, filmShot: { ...filmShot, draftId: 'older' } })).body.code).toBe('EXTEND_DRAFT_CHANGED');
    for (const filename of ['flop.mp4', 'missing-from-shot.mp4']) {
      await writeFile(join(PATHS.videos, filename), 'clip');
      state.row = { ...state.row, filename };
      expect((await extend({ ...input, filmShot })).body.code).toBe('EXTEND_TAKE_MISMATCH');
    }
    const both = await extend({ ...input, filmShot, musicVideo: { projectId: 'p1', sceneId: 's1', takeId: 't1' } });
    expect(both.status).toBe(400);
    expect(state.enqueue).not.toHaveBeenCalled();
  });
});
