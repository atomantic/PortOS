/**
 * Film spend (#24999), through the real media job events, spend hook and Writers Room router:
 * a priced still or clip tagged `filmShot` adds to that film's total, a billed failure is counted
 * apart, another film's and an unmetered lane's renders are not, and the open page is told.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('film-spend-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const { default: writersRoomRoutes } = await import('./writersRoom.js');
const { mediaJobEvents } = await import('../services/mediaJobQueue/index.js');
const { initMusicVideoRenderSpendHook, __testing: hook } = await import('../services/musicVideoRenderSpendHook.js');
const { writersRoomEvents } = await import('../services/writersRoomEvents.js');
const credits = await import('../services/runwayCreative/credits.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);
initMusicVideoRenderSpendHook();

const tag = (workId) => ({ workId, draftId: 'draft-1', shotId: 'S1' });
const seedImage = (filename, metadata) => {
  mkdirSync(join(ROOT(), 'images'), { recursive: true });
  writeFileSync(join(ROOT(), 'images', filename), 'png-bytes');
  writeFileSync(join(ROOT(), 'images', filename.replace('.png', '.metadata.json')), JSON.stringify(metadata));
};
const complete = async (job) => {
  mediaJobEvents.emit(job.status === 'failed' ? 'failed' : 'completed', { status: 'completed', completedAt: '2026-12-01T00:00:00.000Z', ...job });
  await hook.drain();
};
const filmSpend = async (workId) => (await request(app).get(`/api/writers-room/works/${workId}/film/spend`)).body;

beforeEach(() => {
  rmSync(join(ROOT(), 'music-video-render-spend.json'), { force: true });
  rmSync(join(ROOT(), 'images'), { recursive: true, force: true });
  writeFileSync(join(ROOT(), 'video-history.json'), JSON.stringify([{ id: 'clip-1', filename: 'clip-1.mp4', modelId: 'fal:x', estimatedCostUsd: 0.45 }]));
});
afterAll(cleanupTempDataRoots);

describe('film render spend', () => {
  it('totals a film\'s priced stills and clips, counts unpriced ones, and announces the change', async () => {
    seedImage('still-1.png', { modelId: 'fal-ai/flux-pro', estimatedCostUsd: 0.05 });
    seedImage('still-2.png', { modelId: 'soul-2', estimatedCostUsd: null });
    const events = [];
    const onChange = (event) => events.push(event);
    writersRoomEvents.on('work-changed', onChange);
    await complete({ id: 'clip-1', kind: 'video', params: { mode: 'fal', filmShot: tag('wr-a') } });
    await complete({ id: 'job-still', kind: 'image', result: { filename: 'still-1.png' }, params: { mode: 'fal', filmShot: tag('wr-a') } });
    await complete({ id: 'job-sheet', kind: 'image', result: { filename: 'still-2.png' }, params: { mode: 'higgsfield', filmShot: tag('wr-a') } });
    writersRoomEvents.off('work-changed', onChange);
    // A local render is free and another film's render is not this film's.
    await complete({ id: 'job-local', kind: 'video', params: { mode: 'local', filmShot: tag('wr-a') } });
    await complete({ id: 'job-other', kind: 'video', params: { mode: 'fal', filmShot: tag('wr-b') } });

    const body = await filmSpend('wr-a');
    expect(body.lanes.find((row) => row.lane === 'fal')).toMatchObject({ usd: 0.5, count: 2, unpriced: 0 });
    expect(body.lanes.find((row) => row.lane === 'higgsfield')).toMatchObject({ count: 1, unpriced: 1 });
    expect(body.unpriced).toBe(1);
    expect(body.since).toBe('2026-12-01T00:00:00.000Z');
    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ workId: 'wr-a', draftId: 'draft-1', part: 'spend' });
    expect((await filmSpend('wr-c'))).toMatchObject({ lanes: [], unpriced: 0, since: null });
  });

  it('counts a film\'s Runway Creative credits: its own submissions and the clips its shots use (#25420)', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Film', kind: 'screenplay' })).body;
    const saved = await request(app).put(`/api/writers-room/works/${work.id}/draft`)
      .send({ body: 'EXT. PIER - DAY\n\n[[SHOT pier 4s]]\nRain.\n[[TAKE upload-rc.mp4]]\n' });
    expect(saved.status).toBe(200);
    const submission = (taskId, extra) => credits.recordRunwayCreativeSubmission({ taskId, kind: 'video', model: 'gen-4.5', status: 'submitted', ...extra });
    await submission('task-owned-1', { credits: 25, owner: `film:${work.id}` });
    await submission('task-used-2', { credits: 40 });
    await credits.linkRunwayCreativeAssets('task-used-2', ['upload-rc', 'upload-rc.mp4']);
    await submission('task-other-2', { credits: 90 });

    expect((await filmSpend(work.id)).runwayCredits).toMatchObject({ used: 65, count: 2 });
    await credits.settleRunwayCreativeTask('task-owned-1', 'failed');
    expect((await filmSpend(work.id)).runwayCredits).toMatchObject({ used: 40, count: 1, refunded: 1 });
  });

  it('counts a billed failure apart from the total, as Music Video does', async () => {
    await complete({
      id: 'job-bad', kind: 'video', status: 'failed', remoteSubmittedAt: '2026-12-01T00:00:00.000Z',
      params: { mode: 'google', filmShot: tag('wr-a') },
    });
    const body = await filmSpend('wr-a');
    expect(body.failedBilled).toMatchObject({ count: 1, unpriced: 1 });
  });
});
