/**
 * A paid scene render is never sent twice without a click (#25880). The real
 * runner, verdict, advance loop, recovery, Stop and answers run against an
 * in-memory project and a fake media queue, so each test counts the submits.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { PATHS } from '../../lib/fileUtils.js';
import { registerLateBoundService } from '../../lib/lateBoundServices.js';

registerLateBoundService('agentManagement', async () => ({ getActiveAgents: () => [], killAgent: vi.fn() }));

const jobId = vi.hoisted(() => (n) => `${n}0000000-0000-4000-8000-000000000000`);
const world = vi.hoisted(() => ({ project: null, jobs: [], events: null, history: null, settings: null, updates: [] }));
const stitch = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('../mediaJobQueue/index.js', () => ({
  mediaJobEvents: { on: (...a) => world.events.on(...a), off: (...a) => world.events.off(...a) },
  listJobs: () => world.jobs,
  getJob: (id) => world.jobs.find((job) => job.id === id) ?? null,
  checkRemoteRequestAgain: async (id) => {
    Object.assign(world.jobs.find((job) => job.id === id), { status: 'running', error: undefined });
    return { jobId: id, status: 'queued' };
  },
  enqueueJob: async ({ kind, params, owner }) => world.enqueue({ kind, params, owner }),
  removeArchivedJob: () => true,
  cancelJob: vi.fn(async (id) => { world.jobs.find((job) => job.id === id).status = 'canceled'; }),
}));
vi.mock('../federatedMedia/defaultRouting.js', () => ({
  hasConfiguredMediaRoute: async () => false,
  enqueueUnattendedMediaJob: vi.fn(async ({ kind, params, owner }) => world.enqueue({ kind, params, owner })),
}));
vi.mock('./local.js', () => ({
  getProject: async () => structuredClone(world.project),
  listProjects: async () => [structuredClone(world.project)],
  updateProject: async (_id, patch) => { world.updates.push(patch); Object.assign(world.project, patch); },
  updateScene: async (_id, sceneId, patch) => { Object.assign(world.project.treatment.scenes.find((s) => s.sceneId === sceneId), patch); },
  updateRun: async () => {}, recordRun: async () => {}, updatePlanStep: async () => {},
}));
vi.mock('../settings.js', () => ({ getSettings: async () => world.settings }));
vi.mock('../provider/providers.js', () => ({ getProviderById: async () => null }));
vi.mock('../localLlm.js', () => ({ listVisionModels: async () => [] }));
vi.mock('../continuityAudit/renderInputs.js', async (importOriginal) => ({ ...await importOriginal(), continuityForRender: async () => null }));
vi.mock('../videoGen/history.js', () => ({ getHistoryItem: async (id) => (id === world.history?.id ? world.history : null) }));
vi.mock('../videoGen/frameExtraction.js', () => ({ extractLastFrame: async () => null, sampleEvaluationFrames: async () => [] }));
vi.mock('../mediaCollections.js', () => ({ addItem: vi.fn(async () => {}) }));
vi.mock('../cos/cosTaskStore.js', () => ({ updateTask: vi.fn(), addTask: vi.fn() }));
vi.mock('./agentBridge.js', () => ({ enqueueEvaluateTask: vi.fn(async () => {}), enqueueTreatmentTask: vi.fn(), enqueuePlanTask: vi.fn() }));
vi.mock('./stitchRunner.js', () => ({ runStitch: stitch }));

const { addItem } = await import('../mediaCollections.js');
const { enqueueEvaluateTask } = await import('./agentBridge.js');
const { advanceAfterSceneSettled } = await import('./completionHook.js');
const { applySceneVerdict } = await import('./sceneEvaluator.js');
const { answerHeldScene, holdRejectedClip } = await import('./sceneHolds.js');
const { recoverInFlightProjects } = await import('./recovery.js');
const { retryMediaJob } = await import('../mediaJobRetry/retryMediaJob.js');
const { stopProject } = await import('./stopProject.js');

const FAL_MODEL = 'fal-ai/minimax/hailuo-02/standard/text-to-video';
const scene = (order, over = {}) => ({ sceneId: `s${order + 1}`, order, prompt: 'a cat walks into view', durationSeconds: 6, status: 'pending', retryCount: 0, ...over });
const setup = (over = {}, ...scenes) => {
  world.project = {
    id: 'cd-1', status: 'rendering', aspectRatio: '16:9', quality: 'standard', modelId: 'local-model', runs: [],
    renderBackend: { video: { mode: 'fal', modelId: FAL_MODEL } }, treatment: { scenes: scenes.length ? scenes : [scene(0)] }, ...over,
  };
};
const sceneAt = (index) => world.project.treatment.scenes[index];
const submits = () => world.jobs.length;
const settle = (index, status, facts = {}) => {
  const job = world.jobs[index];
  Object.assign(job, { status, ...facts });
  world.events.emit(status, job);
};
const rejectClip = (index, verdict = {}) => applySceneVerdict(structuredClone(world.project), structuredClone(sceneAt(index)), { accepted: false, notes: 'No cat', ...verdict });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(world, {
    enqueue: (entry) => {
      const job = { id: jobId(world.jobs.length + 1), ...entry, status: 'running', queuedAt: new Date().toISOString() };
      world.jobs.push(job);
      return { jobId: job.id };
    },
    jobs: [], events: new EventEmitter(), history: null, updates: [],
    settings: { videoGen: { fal: { apiKey: 'example-test-key' } }, imageGen: { local: { pythonPath: '/usr/bin/python3' } } },
  });
});

describe('a failed render on a billed backend', () => {
  it('is submitted once when the answer is lost, and the paused project names the render', async () => {
    setup();
    await advanceAfterSceneSettled('cd-1');
    settle(0, 'failed', { error: 'fetch failed' });

    await vi.waitFor(() => expect(world.project.status).toBe('paused'));
    expect(submits()).toBe(1);
    expect(world.project.failureReason).toMatch(/Scene 1 may already be billed: render 10000000 on fal\.ai .*fetch failed/);
    expect(sceneAt(0)).toMatchObject({ status: 'failed', renderHold: { kind: 'uncertain', jobId: jobId(1), priceUsd: expect.any(Number) } });
  });

  it('is not sent again when the provider accepted it and then failed', async () => {
    setup();
    await advanceAfterSceneSettled('cd-1');
    settle(0, 'failed', { error: 'the model crashed', remoteSubmittedAt: '2026-01-01T00:00:00.000Z' });
    await vi.waitFor(() => expect(world.project.status).toBe('paused'));
    expect(submits()).toBe(1);
  });

  it.each([
    'Reactor video generation failed: Reactor did not connect in time, before any clip was submitted; check provider availability and network access, then retry',
    'Reactor video generation failed: Reactor rejected the clip',
  ])('is not called billed when Reactor never took the clip: %s', async (error) => {
    setup();
    await advanceAfterSceneSettled('cd-1');
    settle(0, 'failed', { error });
    await vi.waitFor(() => expect(world.project.status).toBe('paused'));
    expect(submits()).toBe(1);
    expect(sceneAt(0)).toMatchObject({ status: 'pending', renderHold: { kind: 'blocked', reason: expect.stringMatching(/was not rendered/) } });
  });

  it('is tried again within the limit when the provider refused the submit', async () => {
    setup();
    await advanceAfterSceneSettled('cd-1');
    for (let attempt = 0; attempt < 4; attempt += 1) {
      settle(attempt, 'failed', { error: 'HTTP 422 — bad field', submitRefused: true });
      if (attempt < 3) await vi.waitFor(() => expect(sceneAt(0).renderAttempt?.jobId).toBe(jobId(attempt + 2)));
    }
    await vi.waitFor(() => expect(world.project.status).toBe('failed'));
    expect(submits()).toBe(4);
    expect(sceneAt(0).renderHold).toBeFalsy();
  });

  it('pauses on a quota error, and Resume renders that scene', async () => {
    setup();
    await advanceAfterSceneSettled('cd-1');
    settle(0, 'failed', { error: 'insufficient credit', submitRefused: true });
    await vi.waitFor(() => expect(world.project.status).toBe('paused'));
    expect(submits()).toBe(1);

    world.project.status = 'rendering';
    await advanceAfterSceneSettled('cd-1');
    expect(submits()).toBe(2);
    expect(sceneAt(0).renderHold).toBeNull();
  });
});

describe('an accepted render that Retry in the Render Queue checks again', () => {
  const accepted = { error: 'Runway did not finish within 900s', remoteSubmittedAt: '2026-01-01T00:00:00.000Z', remoteRequest: { request: { requestId: 'req-1' }, meta: {} } };
  const holdThenRetry = async (project = {}) => {
    setup();
    await advanceAfterSceneSettled('cd-1');
    settle(0, 'failed', accepted);
    await vi.waitFor(() => expect(world.project.status).toBe('paused'));
    Object.assign(world.project, project);
    await retryMediaJob({ ...world.jobs[0] }, {});
    expect(sceneAt(0)).toMatchObject({ status: 'rendering', renderHold: null });
  };

  it('gives its clip to the scene, and the project goes on', async () => {
    await holdThenRetry();
    expect(world.project).toMatchObject({ status: 'rendering', failureReason: null });
    settle(0, 'completed');
    await vi.waitFor(() => expect(enqueueEvaluateTask).toHaveBeenCalledOnce());
    expect(sceneAt(0)).toMatchObject({ status: 'evaluating', renderedJobId: jobId(1) });
    expect(submits()).toBe(1);
  });

  it('holds the scene again with the new reason when the check fails too', async () => {
    await holdThenRetry();
    settle(0, 'failed', { ...accepted, error: 'status checks failed: HTTP 401' });
    await vi.waitFor(() => expect(world.project).toMatchObject({ status: 'paused', failureReason: expect.stringContaining('HTTP 401') }));
    expect(sceneAt(0)).toMatchObject({ status: 'failed', renderHold: { kind: 'uncertain', jobId: jobId(1), reason: expect.stringContaining('HTTP 401') } });
    expect(submits()).toBe(1);
  });

  it('gives the scene the new render when the provider no longer has the clip', async () => {
    setup();
    await advanceAfterSceneSettled('cd-1');
    settle(0, 'failed', { error: 'fal.ai no longer has this clip', remoteSubmittedAt: accepted.remoteSubmittedAt });
    await vi.waitFor(() => expect(world.project.status).toBe('paused'));
    await retryMediaJob({ ...world.jobs[0] }, {});
    expect(sceneAt(0)).toMatchObject({ status: 'rendering', renderHold: null });
    expect(submits()).toBe(2);

    // A restart keeps waiting for the new render.
    world.events.removeAllListeners();
    await recoverInFlightProjects();
    settle(1, 'completed');
    await vi.waitFor(() => expect(sceneAt(0)).toMatchObject({ status: 'evaluating', renderedJobId: jobId(2) }));
    expect(submits()).toBe(2);
  });

  it('keeps the clip for Resume in a project that the user paused', async () => {
    await holdThenRetry({ failureReason: null });
    settle(0, 'completed');
    await vi.waitFor(() => expect(sceneAt(0)).toMatchObject({ status: 'evaluating', renderedJobId: jobId(1) }));
    expect(world.project.status).toBe('paused');
    expect(enqueueEvaluateTask).not.toHaveBeenCalled();
  });
});

it('keeps the three automatic retries of a local render whose result is uncertain', async () => {
  setup({ renderBackend: null });
  await advanceAfterSceneSettled('cd-1');
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await vi.waitFor(() => expect(world.events.listenerCount('failed')).toBe(1));
    settle(attempt, 'failed', { error: 'render timed out' });
    if (attempt < 3) await vi.waitFor(() => expect(submits()).toBe(attempt + 2));
  }
  await vi.waitFor(() => expect(world.project.status).toBe('failed'));
  expect(submits()).toBe(4);
});

describe('a clip the picture check rejects', () => {
  const rendered = (over = {}) => scene(0, { status: 'evaluating', renderedJobId: 'clip-1', renderAttempt: { backend: 'fal', jobId: 'clip-1' }, ...over });

  it('is kept on a billed backend, with its price, while the other scenes go on', async () => {
    world.history = { id: 'clip-1', estimatedCostUsd: 0.27 };
    setup({}, rendered(), scene(1), scene(2, { status: 'accepted' }));
    await rejectClip(0, { refinedPrompt: 'a ginger cat walks into view' });

    expect(sceneAt(0)).toMatchObject({
      status: 'failed', renderedJobId: 'clip-1', prompt: 'a cat walks into view', evaluation: { notes: 'No cat' },
      renderHold: { kind: 'review', priceUsd: 0.27, nextPrompt: 'a ginger cat walks into view' },
    });
    expect(world.jobs.map((job) => job.owner)).toEqual(['cd:cd-1:s2']);

    sceneAt(1).status = 'accepted';
    await advanceAfterSceneSettled('cd-1');
    expect(stitch).not.toHaveBeenCalled();
    expect(world.project).toMatchObject({ status: 'paused', failureReason: expect.stringContaining('Scene 1 needs your eye') });
    expect(submits()).toBe(1);
  });

  it('is held when the evaluate agent reports the rejection', async () => {
    setup({}, rendered());
    expect(await holdRejectedClip(structuredClone(world.project), structuredClone(sceneAt(0)), { status: 'pending', prompt: 'refined' })).toBe(true);
    expect(sceneAt(0)).toMatchObject({ status: 'failed', renderHold: { kind: 'review', nextPrompt: 'refined' } });
  });

  it('is rendered again on a local backend, as before', async () => {
    setup({ renderBackend: null }, rendered());
    await rejectClip(0, { refinedPrompt: 'a ginger cat' });
    expect(submits()).toBe(1);
    expect(sceneAt(0)).toMatchObject({ status: 'rendering', retryCount: 1, prompt: 'a ginger cat' });
  });

  it('follows an explicit retry limit of the user', async () => {
    setup({ videoExecution: { limits: { maxRetries: 1 } } }, rendered());
    await rejectClip(0);
    expect(submits()).toBe(1);
    expect(sceneAt(0).retryCount).toBe(1);
  });
});

describe('Check again on a held scene', () => {
  const hold = async (facts) => {
    setup();
    await advanceAfterSceneSettled('cd-1');
    settle(0, 'failed', { error: 'status checks failed: HTTP 401', remoteSubmittedAt: '2026-01-01T00:00:00.000Z', ...facts });
    await vi.waitFor(() => expect(world.project.status).toBe('paused'));
  };

  it('fetches the paid clip for the scene without a second submit', async () => {
    await hold({ remoteRequest: { request: { requestId: 'req-1' }, meta: {} } });
    expect(await answerHeldScene('cd-1', 's1', 'check-again')).toMatchObject({ status: 'rendering', failureReason: null });
    settle(0, 'completed');
    await vi.waitFor(() => expect(sceneAt(0)).toMatchObject({ status: 'evaluating', renderedJobId: jobId(1), renderHold: null }));
    expect(submits()).toBe(1);
  });

  it('refuses and keeps the hold when the clip can no longer be fetched', async () => {
    await hold({});
    await expect(answerHeldScene('cd-1', 's1', 'check-again')).rejects.toMatchObject({ code: 'CLIP_NOT_COLLECTABLE' });
    expect(sceneAt(0).renderHold).toMatchObject({ jobId: jobId(1) });
    expect(world.project.status).toBe('paused');
    expect(submits()).toBe(1);
  });
});

describe('the answer to a held scene', () => {
  const held = (kind, over = {}) => scene(0, {
    status: 'failed', renderedJobId: kind === 'review' ? 'clip-1' : null,
    renderHold: { kind, reason: `Scene 1 waits (${kind}).`, jobId: 'clip-1', nextPrompt: 'a ginger cat' }, ...over,
  });
  const paused = { status: 'paused', failureReason: 'Scene 1 waits (review). Scene 1 waits (uncertain).', collectionId: 'col-1' };

  it('queues one render for a double click on Render again, with the revised prompt', async () => {
    setup(paused, held('uncertain'));
    const clicks = await Promise.allSettled([answerHeldScene('cd-1', 's1', 'render-again'), answerHeldScene('cd-1', 's1', 'render-again')]);
    expect(clicks.map((click) => click.status)).toEqual(['fulfilled', 'rejected']);
    await vi.waitFor(() => expect(submits()).toBe(1));
    await expect(answerHeldScene('cd-1', 's1', 'render-again')).rejects.toMatchObject({ code: 'SCENE_NOT_HELD' });
    expect(world.jobs[0].params.prompt).toContain('a ginger cat');
    expect(world.project).toMatchObject({ status: 'rendering', failureReason: null });
  });

  it('skips the scene and stitches the rest', async () => {
    setup(paused, held('uncertain'), scene(1, { status: 'accepted' }));
    await answerHeldScene('cd-1', 's1', 'skip');
    await vi.waitFor(() => expect(stitch).toHaveBeenCalledOnce());
    expect(submits()).toBe(0);
  });

  it('accepts the rejected clip, but only when there is one', async () => {
    setup(paused, held('review'));
    await answerHeldScene('cd-1', 's1', 'use-clip');
    expect(sceneAt(0)).toMatchObject({ status: 'accepted', renderHold: null });
    expect(addItem).toHaveBeenCalledWith('col-1', { kind: 'video', ref: 'clip-1' });

    setup(paused, held('uncertain'));
    await expect(answerHeldScene('cd-1', 's1', 'use-clip')).rejects.toMatchObject({ code: 'SCENE_HAS_NO_CLIP' });
  });

  it('stays paused on the scenes that still wait', async () => {
    setup(paused, held('review'), scene(1, { status: 'failed', renderHold: { kind: 'review', reason: 'Scene 2 waits.' } }));
    await answerHeldScene('cd-1', 's1', 'skip');
    expect(world.project).toMatchObject({ status: 'paused', failureReason: 'Scene 2 waits.' });
    expect(submits()).toBe(0);
  });

  it('leaves a project the user stopped alone when a scene is skipped', async () => {
    setup({ ...paused, failureReason: 'Stopped' }, held('review'), scene(1));
    await answerHeldScene('cd-1', 's1', 'skip');
    expect(world.project.status).toBe('paused');
    expect(submits()).toBe(0);
  });
});

it('does not render a scene that continues from a held one', async () => {
  setup({}, scene(0, { status: 'failed', renderHold: { kind: 'uncertain', reason: 'Scene 1 waits.' } }), scene(1, { useContinuationFromPrior: true }));
  await advanceAfterSceneSettled('cd-1');
  expect(submits()).toBe(0);
  expect(world.project).toMatchObject({ status: 'paused', failureReason: 'Scene 1 waits.' });
});

describe('after a restart', () => {
  // The old process queued job-1, then ended: its listeners are gone.
  const restartWith = async (facts, projectOver = {}) => {
    setup(projectOver);
    await advanceAfterSceneSettled('cd-1');
    world.events = new EventEmitter();
    Object.assign(world.jobs[0], { queuedAt: new Date(Date.now() - 1000).toISOString(), ...facts });
    await recoverInFlightProjects();
  };

  it('does not submit a render again that was interrupted', async () => {
    await restartWith({ status: 'failed', error: 'interrupted by restart' });
    expect(submits()).toBe(1);
    expect(world.project).toMatchObject({ status: 'paused', failureReason: expect.stringContaining('10000000') });
    expect(sceneAt(0).renderHold.kind).toBe('uncertain');
  });

  it('does not submit again when the queue no longer knows the render', async () => {
    setup();
    await advanceAfterSceneSettled('cd-1');
    world.jobs = [];
    await recoverInFlightProjects();
    expect(submits()).toBe(0);
    expect(world.project.status).toBe('paused');
  });

  it('listens to a render that is still queued instead of canceling and paying for another', async () => {
    await restartWith({ status: 'queued' });
    expect(world.jobs.map((job) => job.status)).toEqual(['queued']);
    settle(0, 'failed', { error: 'fetch failed' });
    await vi.waitFor(() => expect(world.project.status).toBe('paused'));
    expect(submits()).toBe(1);
  });

  it('sends a finished clip to the picture check', async () => {
    const saved = PATHS.videos;
    PATHS.videos = mkdtempSync(join(tmpdir(), 'cd-paid-clip-'));
    onTestFinished(() => { rmSync(PATHS.videos, { recursive: true, force: true }); PATHS.videos = saved; });
    writeFileSync(join(PATHS.videos, `${jobId(1)}.mp4`), 'clip');
    await restartWith({ status: 'completed' });
    expect(submits()).toBe(1);
    await vi.waitFor(() => expect(enqueueEvaluateTask).toHaveBeenCalledOnce());
    expect(sceneAt(0)).toMatchObject({ status: 'evaluating', renderedJobId: jobId(1) });
  });

  it('renders a local scene again, as before', async () => {
    await restartWith({ status: 'failed', error: 'interrupted by restart' }, { renderBackend: null });
    await vi.waitFor(() => expect(submits()).toBe(2));
  });
});

it('holds a paid render that Stop interrupted, so Resume cannot pay again', async () => {
  setup();
  await advanceAfterSceneSettled('cd-1');
  await stopProject('cd-1');
  expect(world.jobs[0].status).toBe('canceled');
  expect(sceneAt(0)).toMatchObject({ status: 'failed', renderHold: { kind: 'uncertain', jobId: jobId(1) } });
});
