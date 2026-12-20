import express from '../lib/http/index.js';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-clip-refinement-'),
}));
const stub = vi.hoisted(() => ({
  enqueueJob: vi.fn(async () => ({ jobId: 'test-job' })),
  getSettings: vi.fn(async () => ({ videoGen: { fal: { apiKey: 'test-key' } } })),
  getHistoryItem: vi.fn(async (id) => ({ id, filename: id === 'clip-id' ? 'clip.mp4' : 'other.mp4', durationSec: 4 })),
  verifyFalRefinementSource: vi.fn(),
}));
vi.mock('../services/settings.js', () => ({ getSettings: stub.getSettings }));
vi.mock('../services/videoGen/history.js', () => ({ getHistoryItem: stub.getHistoryItem }));
vi.mock('../services/mediaJobQueue/index.js', () => ({ enqueueJob: stub.enqueueJob }));
vi.mock('../services/videoGen/fal.js', () => ({ verifyFalRefinementSource: stub.verifyFalRefinementSource }));

const { PATHS } = await import('../lib/paths.js');
const { default: routes } = await import('./musicVideoScenes.js');
const { createProject, getStoredProjectRecord, mutateProjectRecord } = await import('../services/musicVideo/projects/projects.js');
const app = express();
app.use(express.json());
app.use('/api/music-video', routes);
app.use(errorMiddleware);

let projectId;
let clipUrl;
let sceneId;
beforeAll(async () => {
  for (const [dir, files] of [[PATHS.images, ['a.png', 'b.jpg', 'unrelated.png']], [PATHS.videos, ['clip.mp4', 'other.mp4']]]) {
    await mkdir(dir, { recursive: true });
    await Promise.all(files.map((file) => writeFile(join(dir, file), 'test fixture')));
  }
  ({ id: projectId } = await createProject({ name: 'Example music video' }));
  const scenes = `/api/music-video/${projectId}/scenes`;
  const response = await request(app).post(scenes).send({ label: 'Example shot', startSec: 0, endSec: 4 });
  expect(response.status).toBe(201);
  ({ sceneId } = response.body);
  expect((await request(app).patch(`${scenes}/${sceneId}`).send({
    referenceImageId: 'a.png', endImageId: 'b.jpg', videoHistoryId: 'clip-id',
  })).status).toBe(200);
  clipUrl = `${scenes}/${sceneId}/clips/clip-id/refine`;
});
beforeEach(() => {
  vi.clearAllMocks();
});
afterAll(cleanupTempDataRoots);

it('lists just the saved shot media and engine limits without queuing a render', async () => {
  const res = await request(app).get(clipUrl);
  expect(res.status).toBe(200);
  expect(res.body.source).toEqual({ id: 'clip-id', filename: 'clip.mp4', duration: 4 });
  expect(res.body.references.map((ref) => ref.id)).toEqual(['a.png', 'b.jpg']);
  expect(res.body.references.every((ref) => !ref.path)).toBe(true);
  expect(res.body.models).toMatchObject([
    { id: 'gemini', enabled: true, limit: 5 },
    { id: 'fal-kling-o3', enabled: true, limit: 4, maxPromptChars: 2500 },
    { id: 'fal', enabled: true, limit: 30 },
  ]);
  expect(stub.enqueueJob).not.toHaveBeenCalled();
});

it('queues the chosen source and only explicitly selected image files in order; no shot mutation', async () => {
  const before = await getStoredProjectRecord(projectId);
  const prompt = '  Keep the framing.\nRepaint the bike.  ';
  const res = await request(app).post(clipUrl).send({ backend: 'gemini', prompt, referenceImages: ['b.jpg', 'a.png'] });
  expect(res.status).toBe(202);
  expect(stub.enqueueJob).toHaveBeenCalledExactlyOnceWith({
    kind: 'video',
    params: {
      mode: 'gemini', modelId: 'gemini-omni-1.2-flash', prompt, sourceVideoPath: join(PATHS.videos, 'clip.mp4'),
      refinement: { sourceId: 'clip-id', sourceFilename: 'clip.mp4' },
      castReferences: [{ path: join(PATHS.images, 'b.jpg'), label: 'Shot end frame' }, { path: join(PATHS.images, 'a.png'), label: 'Shot start frame' }],
      musicVideo: { projectId, sceneId, selectOnComplete: false },
    },
  });
  expect(await getStoredProjectRecord(projectId)).toEqual(before);
});

it('refuses unrelated source clips, arbitrary files, duplicate picks and unsupported backends', async () => {
  const action = { backend: 'gemini', prompt: 'Change the bike.' };
  expect((await request(app).post(clipUrl.replace('clip-id', 'unrelated')).send(action)).status).toBe(404);
  expect((await request(app).post(clipUrl).send({ ...action, referenceImages: ['unrelated.png'] })).status).toBe(409);
  expect((await request(app).post(clipUrl).send({ ...action, referenceImages: ['../a.png'] })).status).toBe(400);
  expect((await request(app).post(clipUrl).send({ ...action, referenceImages: ['a.png', 'a.png'] })).status).toBe(400);
  expect((await request(app).post(clipUrl).send({ ...action, backend: 'local' })).status).toBe(400);
  expect(stub.enqueueJob).not.toHaveBeenCalled();
});

it('uses the Seedance editing lane with no implicit start frame or references', async () => {
  const res = await request(app).post(clipUrl).send({ backend: 'fal', prompt: 'Change the bike in @Video1.' });
  expect(res.status).toBe(202);
  expect(stub.verifyFalRefinementSource).toHaveBeenCalledWith(join(PATHS.videos, 'clip.mp4'), {
    sourceFilename: 'clip.mp4',
    modelId: 'bytedance/seedance-2.5/reference-to-video',
  });
  expect(stub.enqueueJob.mock.calls[0][0].params).toMatchObject({
    mode: 'fal', modelId: 'bytedance/seedance-2.5/reference-to-video', castReferences: [],
  });
});

it('queues Kling O3 Pro dedicated video-to-video edit on the fal lane with its limits', async () => {
  const res = await request(app).post(clipUrl).send({
    backend: 'fal-kling-o3',
    prompt: 'Edit @Video1 so she looks straight at the lens.',
    referenceImages: ['a.png'],
  });
  expect(res.status).toBe(202);
  expect(stub.verifyFalRefinementSource).toHaveBeenCalledWith(join(PATHS.videos, 'clip.mp4'), {
    sourceFilename: 'clip.mp4',
    modelId: 'fal-ai/kling-video/o3/pro/video-to-video/edit',
  });
  expect(stub.enqueueJob.mock.calls[0][0].params).toMatchObject({
    mode: 'fal',
    modelId: 'fal-ai/kling-video/o3/pro/video-to-video/edit',
    castReferences: [{ path: join(PATHS.images, 'a.png'), label: 'Shot start frame' }],
  });
});

it('refuses to refine on a project whose generated-video allowance rules footage out, as the Board does', async () => {
  const action = { backend: 'gemini', prompt: 'Change the bike.' };
  const setPolicy = (productionPolicy) => mutateProjectRecord(projectId, (current) => ({
    project: { ...current, productionPolicy },
  }));
  try {
    await setPolicy({ strategy: 'code-first', maxGeneratedVideoPercent: 0 });
    const refused = await request(app).post(clipUrl).send(action);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('MUSIC_VIDEO_NO_VIDEO_TOOL');
    expect(refused.body.error).toContain('allows no generated video');
    expect(stub.enqueueJob).not.toHaveBeenCalled();

    await setPolicy({ strategy: 'code-first', maxGeneratedVideoPercent: 30 });
    expect((await request(app).post(clipUrl).send(action)).status).toBe(202);
  } finally {
    await setPolicy(undefined);
  }
  expect((await request(app).post(clipUrl).send(action)).status).toBe(202);
});
