/**
 * Music Video render spend (#16506), through the real media job events, spend hook, file-backed
 * project store and router. Each case is a render the take-only total used to miss: a priced
 * Higgsfield shot-card clip, a generic-route fal clip and image that never became a take, a lane
 * with no price, and a manual true-up. Importing a counted render as a take carries its cost to the
 * shot without counting it twice.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { projectSpend } from '../lib/musicVideo/musicVideoSpend.js';
import { currentRun } from '../lib/musicVideo/musicVideoSummary.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';
import { buildHiggsfieldVideoRequest } from '../lib/higgsfieldVideoModels.js';

const ROOT = () => lazyTempDataRoot('mv-spend-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const { mediaJobEvents } = await import('../services/mediaJobQueue/index.js');
const { initMusicVideoRenderSpendHook, __testing: hook } = await import('../services/musicVideoRenderSpendHook.js');
const { musicVideoEvents } = await import('../services/musicVideo/events.js');
const credits = await import('../services/runwayCreative/credits.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);
initMusicVideoRenderSpendHook();

let project;
let scene;
let history;
const seedClip = (id, estimatedCostUsd, modelId) => {
  history.push({ id, filename: `${id}.mp4`, modelId, estimatedCostUsd });
  writeFileSync(join(ROOT(), 'video-history.json'), JSON.stringify(history));
};
const seedImage = (filename, metadata) => {
  mkdirSync(join(ROOT(), 'images'), { recursive: true });
  writeFileSync(join(ROOT(), 'images', filename), 'png-bytes');
  writeFileSync(join(ROOT(), 'images', filename.replace('.png', '.metadata.json')), JSON.stringify(metadata));
};
const complete = async (job) => {
  mediaJobEvents.emit('completed', { status: 'completed', completedAt: '2026-11-16T00:00:00.000Z', ...job });
  await hook.drain();
};
const spend = async () => {
  const response = await request(app).get(`/api/music-video/${project.id}`);
  expect(response.status).toBe(200);
  return { renderSpend: response.body.renderSpend, spend: projectSpend(response.body, currentRun(response.body)) };
};
const laneRow = (body, lane) => body.spend.lanes.find((row) => row.lane === lane);

beforeEach(async () => {
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  rmSync(join(ROOT(), 'music-video-render-spend.json'), { force: true });
  rmSync(join(ROOT(), 'images'), { recursive: true, force: true });
  history = [];
  writeFileSync(join(ROOT(), 'video-history.json'), '[]');
  project = await projects.createProject({ name: 'Example Video' });
  ({ scenes: [scene] } = await projects.addProjectScenes(project.id, [{ prompt: 'a lighthouse at dusk' }]));
});
afterAll(cleanupTempDataRoots);

describe('music video render spend', () => {
  it("adds a Higgsfield shot-card clip at the catalog's list price and pushes the new summary", async () => {
    const planned = buildHiggsfieldVideoRequest({ modelId: 'bytedance/seedance-2.5', prompt: 'waves', seconds: 5, resolution: '720p', imageUrl: 'pending:image' });
    expect(planned.estimatedCostUsd).toBe(1.3235);
    seedClip('job-hf', planned.estimatedCostUsd, `higgsfield:${planned.endpointId}`);
    const pushed = [];
    const onSpend = (event) => pushed.push(event);
    musicVideoEvents.on('render-spend', onSpend);
    await complete({ id: 'job-hf', kind: 'video', params: { mode: 'higgsfield', musicVideo: { projectId: project.id, sceneId: scene.sceneId } } });
    musicVideoEvents.off('render-spend', onSpend);

    const body = await spend();
    expect(body.spend.spentUsd).toBe(1.3235);
    expect(laneRow(body, 'higgsfield')).toMatchObject({ usd: 1.3235, count: 1, unpriced: 0 });
    expect(pushed).toEqual([{ projectId: project.id, renderSpend: body.renderSpend }]);
  });

  it('counts generic-route renders that never became a take, and prices an import once', async () => {
    seedClip('job-fal', 0.45, 'fal:fal-ai/minimax/hailuo-02/standard/image-to-video');
    seedImage('frame-1.png', { modelId: 'fal-ai/flux-pro', estimatedCostUsd: 0.05 });
    await complete({ id: 'job-fal', kind: 'video', params: { mode: 'fal', musicVideoProjectId: project.id } });
    await complete({ id: 'job-img', kind: 'image', result: { filename: 'frame-1.png' }, params: { mode: 'fal', musicVideoProjectId: project.id } });
    // A local render costs nothing and another project's render is not this one's.
    await complete({ id: 'job-local', kind: 'video', params: { mode: 'local', musicVideoProjectId: project.id } });
    await complete({ id: 'job-other', kind: 'video', params: { mode: 'fal', musicVideoProjectId: 'mv-other' } });

    const before = await spend();
    expect(before.spend.spentUsd).toBe(0.5);
    expect(laneRow(before, 'fal')).toMatchObject({ usd: 0.5, count: 2, unpriced: 0 });

    const imported = await request(app).post(`/api/music-video/${project.id}/scenes/${scene.sceneId}/takes`).send({ kind: 'video', assetId: 'job-fal' });
    expect(imported.status).toBe(201);
    expect(imported.body.take).toMatchObject({
      jobId: 'job-fal', costUsd: 0.45, spendKind: 'manual', costModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
    });
    expect((await spend()).spend.spentUsd).toBe(0.5);
  });

  it.each(['video-upscale', 'video-erase'])('charges a %s at the price of the clip it made, not at the estimate it was queued with', async (kind) => {
    seedClip('clip-made', 0.28, 'fal:example/model');
    await complete({
      id: 'job-derived', kind, result: { generationId: 'job-derived', id: 'clip-made' },
      params: { mode: 'fal', musicVideo: { projectId: project.id, sceneId: scene.sceneId }, musicVideoCostUsd: 0.5 },
    });
    expect((await spend()).spend.spentUsd).toBe(0.28);

    const imported = await request(app).post(`/api/music-video/${project.id}/scenes/${scene.sceneId}/takes`).send({ kind: 'video', assetId: 'clip-made' });
    expect(imported.body.take).toMatchObject({ jobId: 'job-derived', costUsd: 0.28, costModelId: 'example/model' });
    expect((await spend()).spend.spentUsd).toBe(0.28);
  });

  it('counts the Runway Creative credits of a clip once it is a take, beside the USD lanes (#25420)', async () => {
    seedClip('upload-rc', undefined, 'runway-creative:gen-4.5');
    await credits.recordRunwayCreativeSubmission({ taskId: 'task-used-1', kind: 'video', model: 'gen-4.5', credits: 40, status: 'submitted' });
    await credits.linkRunwayCreativeAssets('task-used-1', ['upload-rc', 'upload-rc.mp4']);
    // Refunded and never-used generations belong to no project.
    await credits.recordRunwayCreativeSubmission({ taskId: 'task-other-1', kind: 'video', model: 'gen-4.5', credits: 90, status: 'submitted' });
    expect((await spend()).spend.runwayCredits).toBeUndefined();

    const pushed = [];
    const onSpend = (event) => pushed.push(event.renderSpend.runwayCredits);
    musicVideoEvents.on('render-spend', onSpend);
    const added = await request(app).post(`/api/music-video/${project.id}/scenes/${scene.sceneId}/takes`).send({ kind: 'video', assetId: 'upload-rc' });
    expect(added.status).toBe(201);
    await vi.waitFor(() => expect(pushed).toEqual([expect.objectContaining({ used: 40, count: 1 })]));
    musicVideoEvents.off('render-spend', onSpend);

    const body = await spend();
    expect(body.spend.runwayCredits).toMatchObject({ used: 40, count: 1, unquoted: 0 });
    expect(body.spend.spentUsd).toBe(0);
  });

  it('shows a count of unpriced renders for a lane with no price instead of adding $0 silently', async () => {
    seedImage('sheet-1.png', { modelId: 'soul-2', estimatedCostUsd: null });
    await complete({ id: 'job-sheet', kind: 'image', result: { filename: 'sheet-1.png' }, params: { mode: 'higgsfield', musicVideo: { projectId: project.id } } });
    const body = await spend();
    expect(body.spend).toMatchObject({ spentUsd: 0, unpriced: 1 });
    expect(laneRow(body, 'higgsfield')).toMatchObject({ usd: 0, count: 1, unpriced: 1 });
  });

  describe('billed renders that failed or were canceled after submit (#24697)', () => {
    const SUBMITTED = '2026-11-16T00:00:00.000Z';
    const terminal = async (status, job) => {
      mediaJobEvents.emit(status, { status, completedAt: SUBMITTED, kind: 'video', ...job });
      await hook.drain();
    };
    const tag = (mode, extra = {}) => ({ mode, musicVideo: { projectId: project.id }, musicVideoCostUsd: 1.05, ...extra });

    it('records a Higgsfield job that failed after submit once, at its stored estimate, apart from completed spend', async () => {
      await terminal('failed', { id: 'job-hf', remoteSubmittedAt: SUBMITTED, params: tag('higgsfield') });
      await terminal('failed', { id: 'job-hf', remoteSubmittedAt: SUBMITTED, params: tag('higgsfield') });
      const body = await spend();
      expect(body.renderSpend.failedBilled).toEqual({ count: 1, usd: 1.05, unpriced: 0 });
      expect(body.spend).toMatchObject({ spentUsd: 0, failedBilled: { count: 1, usd: 1.05 } });
      expect(laneRow(body, 'higgsfield')).toMatchObject({ usd: 0, count: 0, failedCount: 1, failedUsd: 1.05 });
    });

    it('records nothing for a failure before submit, a requeued attempt or an unflagged lane', async () => {
      await terminal('failed', { id: 'job-before', params: tag('higgsfield') });
      await terminal('failed', { id: 'job-fal', remoteSubmittedAt: SUBMITTED, params: tag('fal') });
      await terminal('canceled', { id: 'job-queued', params: tag('google') });
      expect((await spend()).renderSpend.failedBilled).toEqual({ count: 0, usd: 0, unpriced: 0 });
    });

    it('records a render a restart interrupted after submit once, and none it interrupted before or on a lane that refunds failures (#25729)', async () => {
      const interrupted = (id, mode, remoteSubmittedAt) => terminal('restartFailed', { id, status: 'failed', error: 'interrupted by restart', remoteSubmittedAt, params: tag(mode) });
      await interrupted('job-hf', 'higgsfield', SUBMITTED);
      await interrupted('job-hf', 'higgsfield', SUBMITTED);
      await interrupted('job-vivix', 'vivix', SUBMITTED);
      await interrupted('job-before', 'google');
      await interrupted('job-fal', 'fal', SUBMITTED);
      expect((await spend()).renderSpend.failedBilled).toEqual({ count: 2, usd: 2.1, unpriced: 0 });
    });

    it('counts a paid image once when its local finish fails and a retry finishes it', async () => {
      const source = { generationId: 'job-still', filename: 'job-still.png' };
      seedImage('job-still.png', { modelId: 'imagen-4.0-generate-001', estimatedCostUsd: 0.04 });
      seedImage('job-still-finished.png', { modelId: 'imagen-4.0-generate-001', estimatedCostUsd: 0.04 });
      const params = { ...tag('google', { musicVideoCostUsd: undefined }), visualProfileSource: source };
      await terminal('failed', { id: 'job-still', kind: 'image', remoteSubmittedAt: SUBMITTED, result: source, params });
      expect((await spend()).spend).toMatchObject({ spentUsd: 0, failedBilled: { count: 1, usd: 0.04 } });

      await complete({ id: 'job-finish-retry', kind: 'image', result: { ...source, filename: 'job-still-finished.png' }, params });
      expect((await spend()).spend).toMatchObject({ spentUsd: 0.04, failedBilled: { count: 0, usd: 0 } });
    });

    it('records a canceled Veo job after submit with outcome canceled', async () => {
      await terminal('canceled', { id: 'job-veo', remoteSubmittedAt: SUBMITTED, params: tag('google') });
      const entries = await (await import('../services/musicVideo/render/renderSpendStore.js')).listRenderSpend(project.id);
      expect(entries).toEqual([expect.objectContaining({ id: 'render:job-veo', outcome: 'canceled', usd: 1.05, lane: 'google' })]);
    });
  });

  it('keeps a take priced before the ledger existed in the total', async () => {
    seedClip('old-clip', 1.2, 'fal:fal-ai/example');
    await projects.appendSceneTakes(project.id, scene.sceneId, [{ kind: 'video', assetId: 'old-clip', source: 'generated', jobId: 'old-job', costUsd: 1.2, spendKind: 'manual' }]);
    const body = await spend();
    expect(body.spend).toMatchObject({ spentUsd: 1.2, manual: 1.2 });
    expect(laneRow(body, 'earlier')).toMatchObject({ usd: 1.2 });
  });

  it('stores, shows and removes a manual true-up, through the API', async () => {
    seedClip('job-fal', 3.95, 'fal:fal-ai/example');
    await complete({ id: 'job-fal', kind: 'video', params: { mode: 'fal', musicVideoProjectId: project.id } });

    const added = await request(app).post(`/api/music-video/${project.id}/spend/adjustments`).send({ lane: 'fal', actualUsd: 39, note: 'fal dashboard' });
    expect(added.status).toBe(201);
    expect(added.body.adjustment).toMatchObject({ lane: 'fal', usd: 35.05, statedUsd: 39, note: 'fal dashboard' });
    expect(added.body.spend.spentUsd).toBe(39);
    expect(laneRow(added.body, 'fal')).toMatchObject({ usd: 3.95, adjustmentUsd: 35.05, totalUsd: 39 });

    const shown = await spend();
    expect(shown.renderSpend.adjustments).toEqual([expect.objectContaining({ id: added.body.adjustment.id, usd: 35.05 })]);

    const removed = await request(app).delete(`/api/music-video/${project.id}/spend/adjustments/${encodeURIComponent(added.body.adjustment.id)}`);
    expect(removed.status).toBe(200);
    expect(removed.body.spend.spentUsd).toBe(3.95);
    // A recorded render is not an adjustment and cannot be deleted as one.
    expect((await request(app).delete(`/api/music-video/${project.id}/spend/adjustments/render:job-fal`)).status).toBe(404);
  });

  it('refuses an adjustment naming both or neither amount', async () => {
    const both = await request(app).post(`/api/music-video/${project.id}/spend/adjustments`).send({ lane: 'fal', actualUsd: 5, usd: 1 });
    const neither = await request(app).post(`/api/music-video/${project.id}/spend/adjustments`).send({ lane: 'fal' });
    expect([both.status, neither.status]).toEqual([400, 400]);
  });
});
