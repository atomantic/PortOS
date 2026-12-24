/**
 * Music Video shot-still route (#24614), through the real router, the real
 * file-backed project store and the real image-gen validation: only the media
 * queue's enqueue is doubled, and it still applies the queue's media-mode gate.
 * `POST /:id/scenes/:sceneId/frame` builds the still's body on the server (frame
 * prompt, reference files, cast inputs), validates it against the generate
 * schema and queues it, so the queued job is what a broken builder would change.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { buildFalImageRequest } from '../lib/falImageModels.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { musicVideoFrameGenSize } from '../lib/musicVideo/musicVideoAspect.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-scene-frame-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
const settings = vi.hoisted(() => ({ imageGen: { mode: 'codex', codex: { enabled: true, codexPath: '/bin/codex' }, fal: { enabled: true, apiKey: 'example' } } }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => settings) }));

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

const frame = (sceneId, body = {}) => request(app).post(`/api/music-video/${project.id}/scenes/${sceneId}/frame`).send(body);

describe('POST /:id/scenes/:sceneId/frame', () => {
  it('queues the shot still with its authored prompt, cast references and a music-video tag, and answers with the cast inputs', async () => {
    const res = await frame(shot.sceneId);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sceneId: shot.sceneId, ok: true, jobId: 'frame-job-1' });
    expect(res.body.castInputs.sheets).toEqual([{ id: 'mvr-cs-character', imageId: 'lead-sheet.png' }]);

    expect(queue.jobs).toHaveLength(1);
    const [job] = queue.jobs;
    expect(job.kind).toBe('image');
    expect(job.params.prompt).toContain('A rider crosses the harbor at dawn');
    expect(job.params.referenceImagePaths.map((file) => file.split(/[\\/]/).at(-1))).toEqual(['lead-sheet.png', 'pier-plate.png']);
    expect(job.params.musicVideo).toMatchObject({
      projectId: project.id,
      sceneId: shot.sceneId,
      compose: true,
      castInputs: { sheets: [{ id: 'mvr-cs-character', imageId: 'lead-sheet.png' }] },
    });
    expect(job.params.musicVideo.slot).toBeUndefined();
  });

  it('files an end-slot still under its own slot and refuses to run it before the end frame is described', async () => {
    const refused = await frame(shot.sceneId, { slot: 'end' });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('MUSIC_VIDEO_END_FRAME_UNPROMPTED');
    expect(queue.jobs).toEqual([]);

    await projects.updateScene(project.id, shot.sceneId, { endFramePrompt: 'The rider reaches the far pier' });
    const res = await frame(shot.sceneId, { slot: 'end' });
    expect(res.status).toBe(200);
    expect(queue.jobs[0].params.prompt).toContain('The rider reaches the far pier');
    expect(queue.jobs[0].params.musicVideo.slot).toBe('end');
  });

  // Uniquely catches takeNote:false being rejected by the frame body or dropped before the queued tag (#24704).
  it('carries takeNote:false to the queued tag and omits it otherwise', async () => {
    const off = await frame(shot.sceneId, { takeNote: false });
    expect(off.status).toBe(200);
    expect(queue.jobs.at(-1).params.musicVideo.takeNote).toBe(false);
    await frame(shot.sceneId);
    expect(queue.jobs.at(-1).params.musicVideo.takeNote).toBeUndefined();
  });

  it('answers 404 for an unknown shot and for an unknown project, and rejects a malformed body', async () => {
    const unknownShot = await frame('no-such-shot');
    expect(unknownShot.status).toBe(404);
    expect(unknownShot.body.code).toBe('NOT_FOUND');

    const unknownProject = await request(app).post('/api/music-video/no-such-project/scenes/whatever/frame').send({});
    expect(unknownProject.status).toBe(404);

    expect((await frame(shot.sceneId, { slot: 'middle' })).status).toBe(400);
    expect(queue.jobs).toEqual([]);
  });

  it('refuses a code-only project before anything is queued', async () => {
    const codeOnly = await projects.createProject({ name: 'Code Only Video', mediaMode: 'code-only' });
    const { scenes: [codeShot] } = await projects.addProjectScenes(codeOnly.id, [{ label: 'Harbor', prompt: 'A rider crosses the harbor', startSec: 0, endSec: 8 }]);
    const res = await request(app).post(`/api/music-video/${codeOnly.id}/scenes/${codeShot.sceneId}/frame`).send({});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('MUSIC_VIDEO_MEDIA_POLICY');
    expect(queue.jobs).toEqual([]);
  });

  describe('frame-price', () => {
    const price = (sceneIds) => request(app).post(`/api/music-video/${project.id}/scenes/frame-price`).send({ sceneIds });

    it('is what the paid model charges for frames of this size, and queues nothing', async () => {
      const { scenes: [second] } = await projects.addProjectScenes(project.id, [{ label: 'Pier', prompt: 'The pier at noon', startSec: 8, endSec: 12 }]);
      const sceneIds = [shot.sceneId, second.sceneId];
      await projects.updateProject(project.id, { imageMode: 'fal', imageModelId: 'fal-ai/nano-banana-2' });
      const { width, height } = musicVideoFrameGenSize(await projects.getProject(project.id));
      const { estimatedCostUsd } = buildFalImageRequest({ modelId: 'fal-ai/nano-banana-2', prompt: 'x', width, height });
      expect((await price(sceneIds)).body).toEqual({ service: 'fal.ai / Nano Banana 2', costUsd: estimatedCostUsd * 2, unpriced: 0 });

      // A model fal lists but publishes no price for here.
      await projects.updateProject(project.id, { imageMode: 'fal', imageModelId: 'fal-ai/example/text-to-image' });
      expect((await price(sceneIds)).body).toEqual({ service: 'fal.ai / fal-ai/example/text-to-image', costUsd: 0, unpriced: 2 });
      expect(queue.jobs).toEqual([]);
    });

    it('names no service when the frames cost no money', async () => {
      expect((await price([shot.sceneId])).body).toEqual({ service: null, costUsd: 0, unpriced: 0 });
    });
  });
});
