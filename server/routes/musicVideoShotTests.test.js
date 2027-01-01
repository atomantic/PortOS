/**
 * Music Video "Test this shot first" (#25125) through the real router and project store: only the media
 * queue's enqueue and the clip submit are doubled. A preview queues nothing, a submit queues only the named
 * shot, and the outcome is computed from what the director observed, never from a finished job.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-shot-tests-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({
  getSettings: vi.fn(async () => ({ imageGen: { mode: 'codex', codex: { enabled: true, codexPath: '/bin/codex' } } })),
}));
// The real clip submit checks this machine's video hardware, which differs between a Mac and CI.
vi.mock('../services/videoGen/submitJob.js', () => ({ submitVideoGenJob: vi.fn(async () => ({ jobId: 'clip-job-1' })) }));

const queue = vi.hoisted(() => ({ jobs: [] }));
vi.mock('../services/mediaJobQueue/index.js', async (importOriginal) => {
  const { assertMusicVideoJobPolicy } = await import('../services/mediaJobQueue/execution.js');
  return {
    ...await importOriginal(),
    enqueueJob: vi.fn(async (job) => {
      await assertMusicVideoJobPolicy(job.kind, job.params);
      queue.jobs.push(job);
      return { jobId: `frame-job-${queue.jobs.length}`, position: 0, status: 'queued' };
    }),
  };
});

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const { MEDIA_RUNTIME_MODULES, registerMediaRuntimeModules } = await import('../services/bootHookRegistry.js');

// The queue's media-mode gate reads the project through its runtime slot; every other slot stays empty.
registerMediaRuntimeModules(Object.fromEntries(MEDIA_RUNTIME_MODULES.map((name) => [name, async () => (name === 'musicVideoProjects' ? projects : {})])));

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

let project;
let shot;
beforeEach(async () => {
  queue.jobs.length = 0;
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  mkdirSync(join(ROOT(), 'images'), { recursive: true });
  for (const file of ['lead-sheet.png', 'pier-plate.png']) writeFileSync(join(ROOT(), 'images', file), 'png-bytes');
  project = await projects.createProject({ name: 'Example Video' });
  await projects.updateProject(project.id, {
    visualSpec: { references: [
      { id: 'mvr-cs-character', imageId: 'lead-sheet.png', role: 'character', label: 'Lead', condition: true },
      { id: 'plate', imageId: 'pier-plate.png', role: 'set', label: 'Pier', condition: true },
    ] },
  });
  ({ scenes: [shot] } = await projects.addProjectScenes(project.id, [{
    label: 'Harbor', prompt: 'A rider crosses the harbor at dawn', framePrompt: 'A rider crosses the harbor at dawn', startSec: 0, endSec: 8,
  }]));
});
afterAll(cleanupTempDataRoots);

const url = (path = '') => `/api/music-video/${project.id}/shot-tests${path}`;
const angleTest = (extra = {}) => ({ sceneId: shot.sceneId, condition: 'Seen from behind, the bag sits on the left shoulder.', ...extra });

describe('Music Video shot tests', () => {
  it('suggests the scene whose own words show the risk', async () => {
    await projects.updateScene(project.id, shot.sceneId, { framePrompt: 'She hands the bag over, her body behind his, then he reacts' });
    const res = await request(app).post(url('/suggest')).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.suggestion).toMatchObject({ shotId: shot.sceneId });
    expect(res.body.suggestion.reasons).toContain('a prop changing hands');
  });

  it('previews a layout test as one still with unknown price and queues nothing', async () => {
    const res = await request(app).post(url('/preview')).send(angleTest({ batchSceneIds: [shot.sceneId], productionModel: 'other-model' }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ route: 'still', count: 1, unpriced: 1, evidenceFor: 'rehearsal' });
    expect(res.body.fallback).toMatch(/inconclusive/);
    expect(queue.jobs).toEqual([]);
  });

  it('queues only the requested scene and reuses nothing until a result is recorded', async () => {
    const res = await request(app).post(url()).send(angleTest());
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0].params.musicVideo.sceneId).toBe(shot.sceneId);
    expect(res.body).toMatchObject({ sceneId: shot.sceneId, status: 'queued', outcome: null, jobId: 'frame-job-1' });
  });

  it('records inconclusive for a still that cannot show motion, and refusal separately', async () => {
    const test = (await request(app).post(url()).send(angleTest({ condition: 'The approach and the handoff are visible.', route: 'still' }))).body;
    writeFileSync(join(ROOT(), 'images', 'pose.png'), 'png-bytes');
    await request(app).post(`/api/music-video/${project.id}/scenes/${shot.sceneId}/takes`).send({ kind: 'image', assetId: 'pose.png' });
    const observations = test.spec.requirements.map((req) => ({ requirementId: req.id, result: 'met' }));
    const stranger = await request(app).post(url(`/${test.id}/record`)).send({ coverage: 'still', media: 'other.png', observations });
    expect(stranger.status).toBe(409);
    const recorded = await request(app).post(url(`/${test.id}/record`)).send({ coverage: 'still', media: 'pose.png', observations });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(200);
    expect(recorded.body.outcome).toBe('inconclusive');
    const refused = await request(app).post(url(`/${test.id}/record`)).send({ coverage: 'still', refused: true, observations: [] });
    expect(refused.body.outcome).toBe('refused');
  });

  it('keeps a recorded result current for unrelated edits and stale once the camera changes', async () => {
    const test = (await request(app).post(url()).send(angleTest())).body;
    writeFileSync(join(ROOT(), 'images', 'pose.png'), 'png-bytes');
    await request(app).post(`/api/music-video/${project.id}/scenes/${shot.sceneId}/takes`).send({ kind: 'image', assetId: 'pose.png' });
    const observations = test.spec.requirements.map((req) => ({ requirementId: req.id, result: 'met' }));
    expect((await request(app).post(url(`/${test.id}/record`)).send({ coverage: 'still', media: 'pose.png', observations })).body.outcome).toBe('pass');
    await projects.updateScene(project.id, shot.sceneId, { label: 'Renamed' });
    const reuse = await request(app).post(url('/preview')).send(angleTest());
    expect(reuse.body.reusable).toMatchObject({ source: 'test', outcome: 'pass' });
    const blocked = await request(app).post(url()).send(angleTest());
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('MUSIC_VIDEO_SHOT_TEST_CURRENT');
    await projects.updateScene(project.id, shot.sceneId, { framePrompt: 'A rider crosses the harbor, seen from a low angle' });
    const after = await request(app).get(url());
    expect(after.body.stale).toEqual([{ testId: test.id, sceneId: shot.sceneId }]);
  });

  it('judges a still test and a clip test on the same shot each against its own route', async () => {
    // A hosted backend, so building the clip request selects no local model.
    await projects.updateProject(project.id, { videoSettings: { backend: 'grok' } });
    const still = (await request(app).post(url()).send(angleTest())).body;
    writeFileSync(join(ROOT(), 'images', 'pose.png'), 'png-bytes');
    await request(app).post(`/api/music-video/${project.id}/scenes/${shot.sceneId}/takes`).send({ kind: 'image', assetId: 'pose.png' });
    const observations = still.spec.requirements.map((req) => ({ requirementId: req.id, result: 'met' }));
    const record = (id) => request(app).post(url(`/${id}/record`)).send({ coverage: 'still', media: 'pose.png', observations });
    expect((await record(still.id)).body.outcome).toBe('pass');

    const clip = await request(app).post(url()).send(angleTest({ route: 'clip' }));
    expect(clip.status, JSON.stringify(clip.body)).toBe(202);
    expect((await request(app).get(url())).body.stale).toEqual([]);
    expect((await record(clip.body.id)).status).toBe(200);
    expect((await request(app).get(url())).body.stale).toEqual([]);

    await projects.updateScene(project.id, shot.sceneId, { framePrompt: 'A rider crosses the harbor, seen from a low angle' });
    const after = await request(app).get(url());
    expect(after.body.stale.map((item) => item.testId)).toEqual([still.id, clip.body.id]);
  });
});
