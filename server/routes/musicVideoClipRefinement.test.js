import express from '../lib/http/index.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
  jobs: [],
}));
vi.mock('../services/settings.js', () => ({ getSettings: stub.getSettings }));
vi.mock('../services/videoGen/history.js', () => ({ getHistoryItem: stub.getHistoryItem }));
vi.mock('../services/mediaJobQueue/index.js', () => ({ enqueueJob: stub.enqueueJob, listJobs: () => stub.jobs }));
// The real request builder composes the preview's sent prompt; only the ffprobe-backed source check is faked.
vi.mock('../services/videoGen/fal.js', async (original) => ({ ...await original(), verifyFalRefinementSource: stub.verifyFalRefinementSource }));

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
  stub.jobs = [];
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
      refinement: { sourceId: 'clip-id', sourceFilename: 'clip.mp4', intent: 'free' },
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

// #25120: the dry run and the submit share one plan, so what the preview shows is what the queue receives.
describe('preview and submit contract', () => {
  const preview = (body) => request(app).post(`${clipUrl}/preview`).send(body);
  const lighting = { change: 'Warm the existing light on the far wall', where: 'the far wall only, retaining the near face', when: '' };

  it('previews a free-form edit without uploading or queuing, then submits the same prompt and attachments', async () => {
    const body = { backend: 'gemini', prompt: 'Keep the framing. Repaint the bike.', referenceImages: ['a.png'] };
    const dry = await preview(body);
    expect(dry.status).toBe(200);
    expect(stub.enqueueJob).not.toHaveBeenCalled();
    expect(stub.verifyFalRefinementSource).not.toHaveBeenCalled();
    expect(dry.body).toMatchObject({
      dryRun: true, intent: 'free', prompt: body.prompt,
      source: { id: 'clip-id', filename: 'clip.mp4', sendsWholeFile: true, sentRange: { startSec: 0, endSec: 4 }, requestedRange: null },
      attachments: [{ kind: 'video', role: 'source', filename: 'clip.mp4' }, { kind: 'image', id: 'a.png', label: 'Shot start frame' }],
      cost: { estimateUsd: null, priced: false }, blockers: [],
    });
    // Gemini names the attached image ahead of the director's text, exactly as its render does.
    expect(dry.body.effectivePrompt).toContain(body.prompt);
    const sent = await request(app).post(clipUrl).send({ ...body, expectedSourceRevision: dry.body.source.revision });
    expect(sent.status).toBe(202);
    const { params } = stub.enqueueJob.mock.calls[0][0];
    expect(params.prompt).toBe(dry.body.prompt);
    expect(params.castReferences.map((ref) => ref.label)).toEqual(dry.body.attachments.slice(1).map((ref) => ref.label));
  });

  it('composes a lighting-only edit with the source alone by default and keeps the sound only on request', async () => {
    stub.verifyFalRefinementSource.mockResolvedValue({ durationSec: 5 });
    const body = { backend: 'fal-kling-o3', intent: 'lighting', lighting };
    const dry = await preview(body);
    expect(dry.status).toBe(200);
    expect(dry.body.attachments).toEqual([{ kind: 'video', role: 'source', name: '@Video1', filename: 'clip.mp4' }]);
    expect(dry.body.effectivePrompt).toBe(dry.body.prompt);
    expect(dry.body.prompt).toContain('Lighting-only edit of @Video1. Change only the light: Warm the existing light on the far wall.');
    expect(dry.body.prompt).toContain('Keep unchanged:');
    expect(dry.body.prompt).toContain('do not change the cast');
    expect(dry.body.lighting.preserve.map((item) => item.id)).toEqual(['identity', 'action', 'composition', 'timing', 'sound']);
    expect(dry.body.lighting.localAlternative).toMatch(/Film Look/);
    expect(dry.body).toMatchObject({ includeAudio: false, requestBody: { keep_audio: false }, cost: { estimateUsd: 0.84, priced: true } });
    const keep = await preview({ ...body, includeAudio: true });
    expect(keep.body).toMatchObject({ includeAudio: true, requestBody: { keep_audio: true } });
    expect((await request(app).post(clipUrl).send({ ...body, includeAudio: true })).status).toBe(202);
    expect(stub.enqueueJob.mock.calls[0][0].params).toMatchObject({
      prompt: dry.body.prompt, castReferences: [], generateAudio: true,
      refinement: { sourceId: 'clip-id', sourceFilename: 'clip.mp4', intent: 'lighting' },
      musicVideo: { projectId, sceneId, selectOnComplete: false },
    });
    stub.verifyFalRefinementSource.mockReset();
  });

  it('refuses the same over-limit, unsupported or mixed requests in preview and submit', async () => {
    const cases = [
      [{ backend: 'fal-kling-o3', prompt: 'x'.repeat(2501) }, 422, 'CLIP_REFINEMENT_PROMPT_LIMIT'],
      [{ backend: 'fal-kling-o3', prompt: 'Relight.', referenceImages: ['a.png', 'b.jpg', 'unrelated.png', 'c.png', 'd.png'] }, 422, 'CLIP_REFINEMENT_REFERENCE_LIMIT'],
      [{ backend: 'gemini', intent: 'lighting', lighting, includeAudio: true }, 422, 'CLIP_REFINEMENT_AUDIO_UNSUPPORTED'],
      [{ backend: 'gemini', intent: 'lighting', lighting, prompt: 'also this' }, 400, 'VALIDATION_ERROR'],
      [{ backend: 'local', prompt: 'Relight.' }, 400, 'VALIDATION_ERROR'],
    ];
    for (const [body, status, code] of cases) {
      for (const res of [await preview(body), await request(app).post(clipUrl).send(body)]) {
        expect([res.status, res.body.code]).toEqual([status, code]);
      }
    }
    stub.getSettings.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    expect((await preview({ backend: 'fal', prompt: 'Relight.' })).body.code).toBe('VIDEO_BACKEND_UNAVAILABLE');
    expect((await request(app).post(clipUrl).send({ backend: 'fal', prompt: 'Relight.' })).body.code).toBe('VIDEO_BACKEND_UNAVAILABLE');
    expect(stub.enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses a source that changed since the preview and a trim-only request unless the whole file is accepted', async () => {
    const body = { backend: 'gemini', prompt: 'Relight the room.' };
    const { revision } = (await preview(body)).body.source;
    await writeFile(join(PATHS.videos, 'clip.mp4'), 'a re-rendered fixture');
    const stale = await request(app).post(clipUrl).send({ ...body, expectedSourceRevision: revision });
    expect([stale.status, stale.body.code]).toEqual([409, 'CLIP_REFINEMENT_SOURCE_STALE']);

    const trim = { ...body, range: { startSec: 1, endSec: 2.5 } };
    const dry = await preview(trim);
    expect(dry.body.source).toMatchObject({ requestedRange: { startSec: 1, endSec: 2.5 }, sentRange: { startSec: 0, endSec: 4 } });
    expect(dry.body.blockers.map((item) => item.code)).toEqual(['CLIP_REFINEMENT_WHOLE_FILE']);
    const refused = await request(app).post(clipUrl).send(trim);
    expect([refused.status, refused.body.code]).toEqual([409, 'CLIP_REFINEMENT_WHOLE_FILE']);
    expect(stub.enqueueJob).not.toHaveBeenCalled();
    expect((await request(app).post(clipUrl).send({ ...trim, acceptWholeFile: true })).status).toBe(202);
  });

  it('refuses a duplicate of an edit already rendering and previews the allowance refusal', async () => {
    const body = { backend: 'gemini', prompt: 'Relight the room.' };
    stub.jobs = [{ kind: 'video', status: 'running', params: { prompt: body.prompt, modelId: 'gemini-omni-1.2-flash', refinement: { sourceId: 'clip-id' }, musicVideo: { projectId, sceneId } } }];
    const dup = await request(app).post(clipUrl).send(body);
    expect([dup.status, dup.body.code]).toEqual([409, 'CLIP_REFINEMENT_DUPLICATE']);
    await mutateProjectRecord(projectId, (current) => ({ project: { ...current, productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 } } }));
    try {
      expect((await preview(body)).body.code).toBe('MUSIC_VIDEO_NO_VIDEO_TOOL');
    } finally {
      await mutateProjectRecord(projectId, (current) => ({ project: { ...current, productionPolicy: undefined } }));
    }
    expect(stub.enqueueJob).not.toHaveBeenCalled();
    // The same words sent with another picture are another edit.
    stub.jobs[0].params.castReferences = [{ path: join(PATHS.images, 'other.png'), label: 'Other' }];
    expect((await request(app).post(clipUrl).send(body)).status).toBe(202);
  });
});
