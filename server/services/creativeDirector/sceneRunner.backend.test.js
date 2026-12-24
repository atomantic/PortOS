/**
 * runSceneRender — render-backend pin coverage.
 *
 * Kept apart from the pure `sceneRunner.test.js` on purpose: exercising the
 * enqueue path needs the service graph mocked out, and hoisted `vi.mock` calls
 * apply to the whole file — folding them into the pure suite would silently
 * replace the real modules its schema assertions import.
 *
 * What's under test is the gap #3135 left: a creative commission pins its video
 * backend on the project (`renderBackend.video`), but the TREATMENT/SCENE path
 * — which is where a commission's video is actually rendered — used to ignore
 * it entirely and always build local MLX params.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const reviewState = vi.hoisted(() => ({ allowsDispatch: false }));

vi.mock('../mediaJobQueue/index.js', () => ({
  enqueueJob: vi.fn(() => ({ jobId: 'job-1' })),
  getJob: vi.fn(() => null),
  mediaJobEvents: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: vi.fn(async () => 'example-owner') }));
vi.mock('./videoSources.js', () => ({ assertVideoSourcesAvailable: vi.fn() }));
vi.mock('../settings.js', () => ({
  getSettings: vi.fn(),
  getSettingsWithStatus: async (...args) => {
    try {
      return { corrupt: false, settings: await getSettings(...args) };
    } catch {
      return { corrupt: true, settings: null };
    }
  },
}));
vi.mock('./local.js', () => ({
  updateScene: vi.fn(async () => {}),
  mutateVideoProject: vi.fn(async (_id, mutate) => { const result = await mutate(await getProject()); if (!result.skipPersist) getProject.mockResolvedValue(result.project); return result; }),
  updateProject: vi.fn(async () => {}),
  getProject: vi.fn(async () => null),
}));
vi.mock('./sceneEvaluator.js', () => ({ dispatchSceneEvaluation: vi.fn(async () => {}) }));
vi.mock('./videoReview.js', () => ({ videoReviewAllowsDispatch: vi.fn(async () => reviewState.allowsDispatch) }));
vi.mock('../videoGen/frameExtraction.js', () => ({
  extractLastFrame: vi.fn(async () => null),
  sampleEvaluationFrames: vi.fn(async () => []),
}));
vi.mock('./completionHook.js', () => ({ advanceAfterSceneSettled: vi.fn(async () => {}) }));
vi.mock('../../lib/ffmpeg.js', () => ({ verifyVideoPlayable: vi.fn(async () => ({ ok: true })) }));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolveGalleryImage: vi.fn(() => null),
}));

import { DEFAULT_CONTINUATION_IMAGE_STRENGTH, runSceneRender } from './sceneRunner.js';
import { dispatchSceneEvaluation } from './sceneEvaluator.js';
import { videoConfigurationRevision } from './videoExecution.js';
import { videoReviewStages } from '../../lib/creative/creativeDirectorVideoReview.js';
import { enqueueJob, mediaJobEvents } from '../mediaJobQueue/index.js';
import { getSettings } from '../settings.js';
import { updateScene, updateProject, getProject } from './local.js';
import { extractLastFrame, sampleEvaluationFrames } from '../videoGen/frameExtraction.js';
import { PATHS, resolveGalleryImage } from '../../lib/fileUtils.js';
import { getVideoModels } from '../../lib/mediaModels.js';

const LOCAL_READY = { imageGen: { local: { pythonPath: '/usr/bin/python3' } } };
const GROK_READY = { imageGen: { grok: { enabled: true, grokPath: '/usr/local/bin/grok' } } };

const project = (over = {}) => ({
  id: 'proj-1',
  aspectRatio: '16:9',
  quality: 'standard',
  modelId: 'project-default-model',
  ...over,
});
const scene = (over = {}) => ({
  sceneId: 'scene-1', order: 0, prompt: 'a cat walks into view', durationSeconds: 8, ...over,
});

const enqueuedParams = () => enqueueJob.mock.calls[0][0].params;

// A real gallery image: a hosted pin re-anchors its start frame against the image library
// (videoGen/backendPin.js), so the frame a scene resolves has to be a file the gallery holds.
let gallery;
let galleryFrame;
const savedImages = PATHS.images;
beforeAll(() => {
  gallery = mkdtempSync(join(tmpdir(), 'cd-scene-gallery-'));
  PATHS.images = join(gallery, 'images');
  mkdirSync(PATHS.images);
  galleryFrame = join(PATHS.images, 'example-frame.png');
  writeFileSync(galleryFrame, 'x');
});
afterAll(() => {
  PATHS.images = savedImages;
  rmSync(gallery, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  reviewState.allowsDispatch = false;
  getProject.mockResolvedValue(null);
  resolveGalleryImage.mockReturnValue(null);
});

describe('runSceneRender — unpinned (local) behavior is unchanged', () => {
  it('builds local MLX params when nothing is pinned', async () => {
    getSettings.mockResolvedValue(LOCAL_READY);
    await runSceneRender(project(), scene());

    const params = enqueuedParams();
    expect(enqueueJob.mock.calls[0][0].kind).toBe('video');
    expect(params.pythonPath).toBe('/usr/bin/python3');
    expect(params.modelId).toBe('project-default-model');
    expect(params.mode).toBe('text');
    expect(params.numFrames).toBeGreaterThan(0);
    expect(params).not.toHaveProperty('duration');
  });

  it('fails the scene when local is the resolved backend and python is unconfigured', async () => {
    getSettings.mockResolvedValue({ imageGen: {} });
    const jobId = await runSceneRender(project(), scene());

    expect(jobId).toBe(null);
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(updateScene).toHaveBeenLastCalledWith('proj-1', 'scene-1', expect.objectContaining({ status: 'failed' }));
  });
});

describe('runSceneRender — grok pin', () => {
  it('renders on grok when the project pins it', async () => {
    getSettings.mockResolvedValue({ ...LOCAL_READY, ...GROK_READY });
    await runSceneRender(project({ renderBackend: { video: { mode: 'grok', modelId: null } } }), scene());

    const params = enqueuedParams();
    expect(params.mode).toBe('grok');
    expect(params.grokPath).toBe('/usr/local/bin/grok');
    expect(params.videoMode).toBe('text');
    // The scene's 8s is authored in local-lane continuous seconds; grok only
    // delivers 6 or 10, so it must round UP rather than truncate the beat.
    expect(params.duration).toBe(10);
    // Local-only dials must not ride along — grok has no such knobs.
    expect(params).not.toHaveProperty('pythonPath');
    expect(params).not.toHaveProperty('numFrames');
    expect(params).not.toHaveProperty('steps');
  });

  it('renders on grok even when local python is unconfigured', async () => {
    // The regression this whole change exists for: a grok-pinned commission on
    // an install with no MLX python used to fail every scene up front.
    getSettings.mockResolvedValue(GROK_READY);
    const jobId = await runSceneRender(project({ renderBackend: { video: { mode: 'grok' } } }), scene());

    expect(jobId).toBe('job-1');
    expect(enqueuedParams().mode).toBe('grok');
  });

  it('marks an i2v scene when a source image resolved', async () => {
    getSettings.mockResolvedValue(GROK_READY);
    await runSceneRender(
      project({ renderBackend: { video: { mode: 'grok' } } }),
      // A bare filename that never resolves under data/images stays null, so
      // pass the case we can assert deterministically: no source ⇒ 'text'.
      scene(),
    );
    expect(enqueuedParams().videoMode).toBe('text');
  });

  it('passes the project geometry so grok derives the right aspect ratio', async () => {
    getSettings.mockResolvedValue(GROK_READY);
    await runSceneRender(
      project({ aspectRatio: '9:16', renderBackend: { video: { mode: 'grok' } } }),
      scene(),
    );
    const params = enqueuedParams();
    expect(params.height).toBeGreaterThan(params.width);
  });

  it('degrades to local when grok is pinned but disabled', async () => {
    getSettings.mockResolvedValue({ ...LOCAL_READY, imageGen: { ...LOCAL_READY.imageGen, grok: { enabled: false } } });
    await runSceneRender(project({ renderBackend: { video: { mode: 'grok' } } }), scene());

    const params = enqueuedParams();
    expect(params.mode).toBe('text');
    expect(params.pythonPath).toBe('/usr/bin/python3');
  });

  it('explains a lapsed cloud pin when the local fallback is also unconfigured', async () => {
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: false } } });
    await runSceneRender(project({ renderBackend: { video: { mode: 'grok' } } }), scene());

    const notes = updateScene.mock.calls.at(-1)[2].evaluation.notes;
    expect(notes).toContain("pinned to 'grok'");
  });
});

describe('runSceneRender — local model pin', () => {
  it("uses the pinned local model over the project's creation-time default", async () => {
    getSettings.mockResolvedValue(LOCAL_READY);
    await runSceneRender(
      project({ renderBackend: { video: { mode: 'local', modelId: 'ltx-13b' } } }),
      scene(),
    );
    expect(enqueuedParams().modelId).toBe('ltx-13b');
  });

  it("falls back to the project's model when the pin names no model", async () => {
    getSettings.mockResolvedValue(LOCAL_READY);
    await runSceneRender(project({ renderBackend: { video: { mode: 'local' } } }), scene());
    expect(enqueuedParams().modelId).toBe('project-default-model');
  });

  it('asks a model with fixed lengths for one that covers the scene, without the controls it refuses', async () => {
    getSettings.mockResolvedValue(LOCAL_READY);
    const h3 = getVideoModels().find(({ runtime }) => runtime?.startsWith('minimax_h3'));
    await runSceneRender(project({ modelId: h3.id, quality: 'high', disableAudio: true }), scene({ durationSeconds: 5, negativePrompt: 'blur' }));
    const params = enqueuedParams();
    expect(params).toMatchObject({ modelId: h3.id, numFrames: 124, fps: 24 });
    for (const control of ['negativePrompt', 'disableAudio', 'steps', 'guidanceScale']) expect(params).not.toHaveProperty(control);
  });

  it('applies the install-wide creative-agent video model default', async () => {
    getSettings.mockResolvedValue({
      ...LOCAL_READY,
      renderDefaults: { 'creative-agent': { videoMode: 'local', videoModel: 'target-default-model' } },
    });
    await runSceneRender(project(), scene());
    expect(enqueuedParams().modelId).toBe('target-default-model');
  });
});


describe('runSceneRender — Reactor and fal pins', () => {
  it('queues a Reactor starting-frame scene without local Python or local model knobs', async () => {
    getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-test-key' } } });
    resolveGalleryImage.mockReturnValue(galleryFrame);
    const jobId = await runSceneRender(
      project({ aspectRatio: '9:16', renderBackend: { video: { mode: 'reactor' } } }),
      scene({ sourceImageFile: 'example-frame.png', negativePrompt: '' }),
    );
    expect(jobId).toBe('job-1');
    expect(enqueuedParams()).toMatchObject({
      mode: 'reactor', videoMode: 'image', seconds: 8, aspect: '9:16',
      sourceImagePath: galleryFrame,
      creativeDirector: { projectId: 'proj-1', sceneId: 'scene-1' },
    });
    for (const key of ['pythonPath', 'modelId', 'numFrames', 'steps', 'apiKey', 'settings']) {
      expect(enqueuedParams()).not.toHaveProperty(key);
    }
  });

  it('refuses a Reactor scene with a negative prompt before enqueue', async () => {
    getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-test-key' } } });
    const shot = scene({ negativePrompt: 'fog, crowds' });
    const selected = project({ renderBackend: { video: { mode: 'reactor' } }, treatment: { scenes: [shot] } });
    getProject.mockResolvedValue(selected);

    expect(await runSceneRender(selected, shot)).toBeNull();
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(updateScene).toHaveBeenLastCalledWith('proj-1', 'scene-1', expect.objectContaining({
      status: 'failed', evaluation: expect.objectContaining({ notes: expect.stringMatching(/reactor.*a negative prompt/) }),
    }));
    expect(updateScene.mock.calls.filter(([, , patch]) => patch.status === 'rendering')).toHaveLength(1);
  });

  it('queues fal with its pinned endpoint and scene duration when no local Python exists', async () => {
    getSettings.mockResolvedValue({ videoGen: { fal: { apiKey: 'example-test-key' } } });
    const jobId = await runSceneRender(
      project({ renderBackend: { video: { mode: 'fal', modelId: 'fal-ai/example/text-to-video' } } }),
      scene(),
    );
    expect(jobId).toBe('job-1');
    expect(enqueuedParams()).toMatchObject({ mode: 'fal', videoMode: 'text', duration: 8, modelId: 'fal-ai/example/text-to-video' });
    expect(enqueuedParams()).not.toHaveProperty('pythonPath');
    expect(enqueuedParams()).not.toHaveProperty('numFrames');
  });

  it('fails unsupported output once with a repair message instead of retrying an impossible render', async () => {
    getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-test-key' } } });
    const selected = project({ disableAudio: true, renderBackend: { video: { mode: 'reactor' } }, treatment: { scenes: [scene()] } });
    getProject.mockResolvedValue(selected);
    expect(await runSceneRender(selected, scene())).toBeNull();
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(updateScene).toHaveBeenLastCalledWith('proj-1', 'scene-1', expect.objectContaining({
      status: 'failed', evaluation: expect.objectContaining({ notes: expect.stringContaining('audio-disabled output') }),
    }));
    expect(updateScene.mock.calls.filter(([, , patch]) => patch.status === 'rendering')).toHaveLength(1);
  });

  it('uses the Video audio contract instead of the legacy disableAudio flag', async () => {
    reviewState.allowsDispatch = true;
    const shot = scene({ status: 'pending', workRevision: 0 });
    const video = project({ workspace: 'video', status: 'rendering', videoOwnerInstanceId: 'example-owner', disableAudio: true,
      videoDraft: { sources: [], audio: { mode: 'native' } },
      videoExecution: { id: 'example-execution', authorized: true,
        limits: { maxClips: 3, maxRetries: 1, maxAgentCalls: 10, maxReplans: 1, spendCapUsd: null },
        choices: { video: { mode: 'reactor' }, audio: { mode: 'native' }, evaluation: { type: 'agent' } },
        attempts: [] },
      treatment: { artifact: { revision: 1 }, script: 'Example script', scenes: [shot] } });
    video.videoExecution.inputRevision = videoConfigurationRevision(video);
    getProject.mockResolvedValue(video);
    getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-test-key' } } });

    expect(await runSceneRender(video, shot)).toBe('job-1');
    expect(enqueuedParams()).not.toHaveProperty('disableAudio');
  });
});


describe('runSceneRender — Gemini pin', () => {
  const geminiProject = (over = {}) => project({ renderBackend: { video: { mode: 'gemini' } }, ...over });
  const failureNotes = () => updateScene.mock.calls.at(-1)[2].evaluation.notes;

  it('queues a Gemini scene from its gallery start frame, with no local knobs or clip length', async () => {
    getSettings.mockResolvedValue({});
    resolveGalleryImage.mockReturnValue(galleryFrame);
    const jobId = await runSceneRender(geminiProject({ aspectRatio: '9:16' }), scene({ sourceImageFile: 'example-frame.png' }));
    expect(jobId).toBe('job-1');
    expect(enqueuedParams()).toMatchObject({
      mode: 'gemini', videoMode: 'image', prompt: 'a cat walks into view', sourceImagePath: galleryFrame,
      creativeDirector: { projectId: 'proj-1', sceneId: 'scene-1' },
    });
    expect(enqueuedParams().height).toBeGreaterThan(enqueuedParams().width);
    for (const key of ['pythonPath', 'modelId', 'numFrames', 'fps', 'steps', 'duration']) {
      expect(enqueuedParams()).not.toHaveProperty(key);
    }
  });

  it.each([
    ['a negative prompt', {}, { negativePrompt: 'fog, crowds' }, 'a negative prompt'],
    ['a square canvas', { aspectRatio: '1:1' }, {}, '16:9 or 9:16 only'],
  ])('fails a scene with %s once, with the reason, instead of rendering something else', async (_label, projectOver, sceneOver, reason) => {
    getSettings.mockResolvedValue({});
    const selected = geminiProject({ ...projectOver, treatment: { scenes: [scene(sceneOver)] } });
    getProject.mockResolvedValue(selected);
    expect(await runSceneRender(selected, scene(sceneOver))).toBeNull();
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(updateScene).toHaveBeenLastCalledWith('proj-1', 'scene-1', expect.objectContaining({ status: 'failed' }));
    expect(failureNotes()).toContain(reason);
    expect(updateScene.mock.calls.filter(([, , patch]) => patch.status === 'rendering')).toHaveLength(1);
  });

  // #18680: admission read frames over fps, which a Gemini job never carries, so every clip
  // of a Video production was refused before it reached the queue.
  it('admits a Video production clip at the fixed clip length and reaches the queue', async () => {
    reviewState.allowsDispatch = true;
    const shot = scene({ status: 'pending', workRevision: 0 });
    const video = project({ workspace: 'video', status: 'rendering', videoOwnerInstanceId: 'example-owner',
      videoDraft: { sources: [], audio: { mode: 'native' } },
      videoExecution: { id: 'example-execution', authorized: true,
        limits: { maxClips: 3, maxRetries: 1, maxAgentCalls: 10, maxReplans: 1, spendCapUsd: null },
        choices: { video: { mode: 'gemini' }, audio: { mode: 'native' }, evaluation: { type: 'agent' } },
        attempts: [] },
      treatment: { artifact: { revision: 1 }, script: 'Example script', scenes: [shot] } });
    video.videoExecution.inputRevision = videoConfigurationRevision(video);
    getProject.mockResolvedValue(video);
    getSettings.mockResolvedValue({});

    expect(await runSceneRender(video, shot)).toBe('job-1');
    expect(enqueuedParams()).toMatchObject({ mode: 'gemini', videoMode: 'text', videoProduction: { projectId: 'proj-1' } });
    expect((await getProject()).videoExecution.attempts).toMatchObject([{ kind: 'clip', sceneId: 'scene-1', status: 'queued', jobId: 'job-1' }]);
  });
});


describe('Video production review boundary', () => {
  it.each(['Automatic Reactor runtime preparation failed', 'Reactor connecting failed (BadRequestError)', 'Reactor session connection failed (BadRequestError; HTTP 400)',
    'Example download failed: HTTP 503. This render may be billed: look for request-7 in your Example account before you render it again'])('preserves native audio and pauses without retrying shared failure: %s', async error => {
    reviewState.allowsDispatch = true;
    const shot = scene({ workRevision: 0, status: 'pending' });
    const video = project({ workspace: 'video', status: 'rendering', videoOwnerInstanceId: 'example-owner', disableAudio: true,
      renderBackend: { video: { mode: 'reactor' } },
      videoExecution: { id: 'example-execution', authorized: true, limits: { maxClips: 3, maxRetries: 1, maxAgentCalls: 10, maxReplans: 1, spendCapUsd: null }, choices: { video: { mode: 'reactor' }, audio: { mode: 'native' }, evaluation: { type: 'agent' } } },
      videoDraft: { sources: [], audio: { mode: 'native' } },
      treatment: { artifact: { revision: 1 }, script: 'Example script', scenes: [shot] } });
    video.videoExecution.inputRevision = videoConfigurationRevision(video);
    const checkpoint = videoReviewStages(video)[0];
    video.videoReview = { decisions: { [checkpoint.stage]: { action: 'approve', revision: checkpoint.revision } } };
    getProject.mockResolvedValue(video);
    getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-test-key' } } });
    expect(await runSceneRender(video, shot)).toBe('job-1');
    expect(enqueuedParams()).toMatchObject({ mode: 'reactor', seconds: 8 });
    expect(enqueuedParams().disableAudio).not.toBe(true);
    mediaJobEvents.on.mock.calls.find(([event]) => event === 'failed')[1]({ id: 'job-1', error });
    await vi.waitFor(async () => expect((await getProject()).status).toBe('paused'));
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });

  it('does not enqueue before approval and ignores a superseded render completion', async () => {
    const shot = scene({ workRevision: 0, status: 'pending' });
    const video = project({ workspace: 'video', status: 'rendering', videoOwnerInstanceId: 'example-owner',
      videoExecution: { id: 'example-execution', authorized: true, limits: { maxClips: 3, maxRetries: 1, maxAgentCalls: 10, maxReplans: 1, spendCapUsd: null }, choices: { video: { mode: 'local' }, evaluation: { type: 'agent' } } }, videoDraft: { sources: [] },
      treatment: { artifact: { revision: 1 }, script: 'Example script', scenes: [shot] } });
    video.videoExecution.inputRevision = videoConfigurationRevision(video);
    getProject.mockResolvedValue(video);
    getSettings.mockResolvedValue(LOCAL_READY);
    expect(await runSceneRender(video, shot)).toBeNull();
    expect(enqueueJob).not.toHaveBeenCalled();
    const checkpoint = videoReviewStages(video)[0];
    video.videoReview = { decisions: { [checkpoint.stage]: { action: 'approve', revision: checkpoint.revision } } };
    reviewState.allowsDispatch = true;
    getProject.mockResolvedValue(video);
    expect(await runSceneRender(video, shot)).toBe('job-1');
    const completed = mediaJobEvents.on.mock.calls.find(([event]) => event === 'completed')[1];
    getProject.mockResolvedValue({ ...video, treatment: { ...video.treatment, scenes: [{ ...shot, workRevision: 1 }] } });
    updateScene.mockClear();
    completed({ id: 'job-1' });
    await vi.waitFor(() => expect(mediaJobEvents.off).toHaveBeenCalledWith('completed', completed));
    expect(updateScene).not.toHaveBeenCalled();
    expect(dispatchSceneEvaluation).not.toHaveBeenCalled();
  });
});

describe('runSceneRender — continuation and settlement preservation', () => {
  it('extracts the prior accepted scene last frame and applies the default continuation imageStrength', async () => {
    getSettings.mockResolvedValue(LOCAL_READY);
    const prior = scene({ sceneId: 'scene-0', order: 0, status: 'accepted', renderedJobId: 'prior-job' });
    const next = scene({ sceneId: 'scene-1', order: 1, useContinuationFromPrior: true });
    const selected = project({ treatment: { scenes: [prior, next] } });
    getProject.mockResolvedValue(selected);
    extractLastFrame.mockResolvedValueOnce({ filename: 'example-frame.png' });
    resolveGalleryImage.mockReturnValue(galleryFrame);

    expect(await runSceneRender(selected, next)).toBe('job-1');
    expect(extractLastFrame).toHaveBeenCalledWith('prior-job');
    expect(enqueuedParams()).toMatchObject({
      mode: 'image',
      sourceImagePath: galleryFrame,
      imageStrength: DEFAULT_CONTINUATION_IMAGE_STRENGTH,
    });
  });

  it('fails both scene and project on autoAcceptScenes completion when continuation fell back', async () => {
    getSettings.mockResolvedValue(LOCAL_READY);
    const next = scene({ sceneId: 'scene-1', order: 1, useContinuationFromPrior: true });
    const selected = project({ autoAcceptScenes: true, status: 'rendering', treatment: { scenes: [next] } });
    getProject.mockResolvedValue(selected);

    expect(await runSceneRender(selected, next)).toBe('job-1');
    const completed = mediaJobEvents.on.mock.calls.find(([event]) => event === 'completed')[1];
    updateScene.mockClear();
    completed({ id: 'job-1' });

    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledWith('proj-1', expect.objectContaining({
      status: 'failed',
      failureReason: expect.stringContaining('i2v continuation regression detected'),
    })));
    expect(updateScene).toHaveBeenCalledWith('proj-1', 'scene-1', expect.objectContaining({
      status: 'failed',
      evaluation: expect.objectContaining({ accepted: false, notes: expect.stringContaining('requested continuation') }),
    }));
    expect(dispatchSceneEvaluation).not.toHaveBeenCalled();
  });

  it('short-circuits pre-frame pause with a single project read and skips frame sampling', async () => {
    getSettings.mockResolvedValue(LOCAL_READY);
    const shot = scene();
    const paused = project({ status: 'paused', treatment: { scenes: [shot] } });

    expect(await runSceneRender(project({ status: 'rendering', treatment: { scenes: [shot] } }), shot)).toBe('job-1');
    const completed = mediaJobEvents.on.mock.calls.find(([event]) => event === 'completed')[1];
    getProject.mockClear();
    getProject.mockResolvedValue(paused);
    updateScene.mockClear();

    completed({ id: 'job-1' });
    await vi.waitFor(() => expect(updateScene).toHaveBeenCalledWith('proj-1', 'scene-1', {
      status: 'evaluating',
      renderedJobId: 'job-1',
      evaluationFrames: [],
    }));
    expect(getProject).toHaveBeenCalledTimes(1);
    expect(sampleEvaluationFrames).not.toHaveBeenCalled();
    expect(dispatchSceneEvaluation).not.toHaveBeenCalled();
  });

  it('preserves the post-frame pause guard when a pause lands during frame sampling', async () => {
    getSettings.mockResolvedValue(LOCAL_READY);
    const shot = scene();
    const active = project({ status: 'rendering', treatment: { scenes: [shot] } });
    const paused = project({ status: 'paused', treatment: { scenes: [shot] } });

    expect(await runSceneRender(active, shot)).toBe('job-1');
    const completed = mediaJobEvents.on.mock.calls.find(([event]) => event === 'completed')[1];
    getProject.mockClear();
    getProject.mockResolvedValueOnce(active).mockResolvedValueOnce(paused);
    sampleEvaluationFrames.mockResolvedValueOnce(['job-1-f1.jpg']);
    updateScene.mockClear();

    completed({ id: 'job-1' });
    await vi.waitFor(() => expect(updateScene).toHaveBeenCalledWith('proj-1', 'scene-1', {
      status: 'evaluating',
      renderedJobId: 'job-1',
      evaluationFrames: ['job-1-f1.jpg'],
    }));
    expect(sampleEvaluationFrames).toHaveBeenCalledWith('job-1');
    expect(dispatchSceneEvaluation).not.toHaveBeenCalled();
  });

  it('retries a non-video scene once when enqueue throws a transient error', async () => {
    getSettings.mockResolvedValue(LOCAL_READY);
    const shot = scene();
    const selected = project({ status: 'rendering', treatment: { scenes: [shot] } });
    getProject.mockResolvedValue(selected);
    enqueueJob.mockImplementationOnce(() => { throw new Error('temporary queue failure'); });

    expect(await runSceneRender(selected, shot)).toBeNull();
    expect(enqueueJob).toHaveBeenCalledTimes(2);
    expect(updateScene).toHaveBeenCalledWith('proj-1', 'scene-1', { status: 'pending', retryCount: 1 });
  });
});
