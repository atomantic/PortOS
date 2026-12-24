import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ project: null, jobs: [], settings: null, tracks: [] }));
vi.mock('./local.js', () => ({
  getProject: vi.fn(async () => structuredClone(state.project)),
  mutateVideoProject: vi.fn(async (_id, mutate) => {
    const output = await mutate(structuredClone(state.project));
    if (!output.skipPersist) state.project = output.project;
    return output;
  }),
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: vi.fn(async () => 'example-owner') }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => state.settings) }));
vi.mock('./videoSources.js', () => ({ assertVideoSourcesAvailable: vi.fn(async () => {}) }));
vi.mock('./agentBridge.js', () => ({ getStageAssignment: vi.fn(async () => ({ providerId: 'example-agent', provider: 'example-agent', model: 'example-model' })) }));
vi.mock('../agent/agentProviderResolution.js', () => ({ resolveAgentProviderAndModel: vi.fn(async () => ({ ok: true, provider: { id: 'example-agent' }, selectedModel: 'example-model' })) }));
vi.mock('./sceneEvaluator.js', () => ({ resolveVisionEvalTarget: vi.fn(async () => null) }));
vi.mock('../videoGen/reactor.js', () => ({ REACTOR_MODEL_ID: 'fast-h3' }));
vi.mock('../videoGen/modelSelection.js', () => ({ resolveVideoModelSelection: vi.fn() }));
vi.mock('../mediaJobQueue/index.js', () => ({ listJobs: vi.fn(() => state.jobs), getJob: vi.fn(id => state.jobs.find(job => job.id === id)),
  enqueueJob: vi.fn(async job => { const jobId = `example-audio-${state.jobs.length}`; state.jobs.push({ ...job, id: jobId, status: 'completed', result: { filename: 'example-bed.wav', durationSec: 10 } }); return { jobId }; }),
}));
vi.mock('../pipeline/musicGen.js', () => ({ ENGINES: { 'example-audio': { id: 'example-audio', models: [{ id: 'example-model' }], defaultModelId: 'example-model', minDurationSec: 1, maxDurationSec: 30 } }, isEngineHealthy: vi.fn(async () => true) }));
vi.mock('../pipeline/audioMux.js', () => ({ resolveMusicTrackPath: vi.fn(async filename => filename ? `/fake/music/${filename}` : null) }));
vi.mock('../tracks/index.js', () => ({ listTracks: async () => state.tracks, createTrack: async input => { const track = { id: 'example-track', ...input }; state.tracks.push(track); return track; } }));
vi.mock('../federatedMedia/defaultRouting.js', () => ({
  hasConfiguredMediaRoute: vi.fn(async () => false),
  enqueueUnattendedMediaJob: vi.fn(async job => {
    const id = `example-job-${state.jobs.length + 1}`;
    state.jobs.push({ ...job, id, status: 'queued' });
    return { jobId: id };
  }),
}));
vi.mock('./completionHook.js', () => ({ startCreativeDirectorProject: vi.fn(async () => {}) }));
const { startCreativeDirectorProject } = await import('./completionHook.js');
const { enqueueUnattendedMediaJob, hasConfiguredMediaRoute } = await import('../federatedMedia/defaultRouting.js');
const { resolveVideoModelSelection } = await import('../videoGen/modelSelection.js');
import { withAccountHint } from '../../lib/provider/remoteMediaJobPoll.js';
import { getVideoExecutionPreview, startVideoExecution, enqueueVideoProductionJob, pauseVideoExecution,
  reconcileVideoExecution, reserveVideoAttempt, settleVideoAttempt, assertVideoAttemptDispatch, videoConfigurationRevision } from './videoExecution.js';

beforeEach(() => {
  vi.clearAllMocks();
  state.jobs = [];
  state.tracks = [];
  state.settings = { videoGen: { reactor: { apiKey: 'example-key' } } };
  state.project = { id: 'example-video', workspace: 'video', videoOwnerInstanceId: 'example-owner',
    status: 'draft', userStory: 'An invented woodland journey.', videoDraft: { sources: [], audio: {} },
    renderBackend: { video: { mode: 'reactor' } }, aspectRatio: '16:9', targetDurationSeconds: 10,
    treatment: { scenes: [{ sceneId: 'opening', order: 0, status: 'pending', workRevision: 0 }] } };
  hasConfiguredMediaRoute.mockResolvedValue(false);
});
const startInput = async (limits = {}, extra = {}) => ({ configurationRevision: (await getVideoExecutionPreview('example-video')).configurationRevision, limits, ...extra });
const enqueue = () => enqueueVideoProductionJob(state.project, { params: { mode: 'reactor', prompt: 'Example landscape', seconds: 10 }, sceneId: 'opening', workRevision: state.project.treatment.scenes[0].workRevision });

it('previews cloud choices without local hardware or paid calls and makes Start idempotent', async () => {
  const preview = await getVideoExecutionPreview('example-video');
  expect(preview).toMatchObject({ canStart: true, choices: { video: { mode: 'reactor', modelDescription: 'fast-h3' }, costEstimateUsd: null } });
  expect(resolveVideoModelSelection).not.toHaveBeenCalled();
  expect(enqueueUnattendedMediaJob).not.toHaveBeenCalled();
  expect(startCreativeDirectorProject).not.toHaveBeenCalled();
  const input = await startInput({ maxClips: 2, maxRetries: 0 });
  await startVideoExecution('example-video', input);
  await startVideoExecution('example-video', input);
  expect(startCreativeDirectorProject).toHaveBeenCalledTimes(1);
  expect(state.project.videoExecution).toMatchObject({ authorized: true, limits: { maxClips: 2, maxRetries: 0 }, inputRevision: videoConfigurationRevision(state.project) });
});

it('does not expose a stale legacy audio blocker for a native Video draft', async () => {
  const blocker = 'The reactor video backend cannot honor audio-disabled output.';
  state.project.videoExecution = { blocker };
  expect((await getVideoExecutionPreview('example-video')).execution.blocker).toBeNull();

  state.project.videoDraft.audio = { mode: 'silent' };
  expect((await getVideoExecutionPreview('example-video')).execution.blocker).toBe(blocker);
});

it('refuses stale choices, unavailable pinned credentials and unenforceable dollar caps', async () => {
  const input = await startInput();
  state.project.userStory = 'A changed brief.';
  await expect(startVideoExecution('example-video', input)).rejects.toMatchObject({ code: 'VIDEO_START_STALE' });
  await expect(startVideoExecution('example-video', await startInput({ spendCapUsd: 5 }))).rejects.toMatchObject({ code: 'VIDEO_COST_UNKNOWN' });
  state.settings = {};
  vi.stubEnv('REACTOR_API_KEY', '');
  expect(await getVideoExecutionPreview('example-video')).toMatchObject({ canStart: false, choices: null });
  vi.unstubAllEnvs();
  expect(startCreativeDirectorProject).not.toHaveBeenCalled();
});

it('resumes a shot whose preflight failed before creating a submission receipt', async () => {
  state.project.status = 'paused';
  state.project.treatment.scenes[0].status = 'rendering';
  state.project.treatment.scenes[0].renderedJobId = null;
  await startVideoExecution('example-video', await startInput());
  expect(state.project.treatment.scenes[0].status).toBe('pending');
  expect(startCreativeDirectorProject).toHaveBeenCalledTimes(1);
  expect(await enqueue()).toMatchObject({ jobId: 'example-job-1' });
});

it('resumes failed shots without erasing retries, receipts or accepted work', async () => {
  await startVideoExecution('example-video', await startInput({ maxRetries: 0 }));
  const queued = await enqueue();
  state.jobs[0].status = 'failed';
  state.project.status = 'paused';
  Object.assign(state.project.treatment.scenes[0], { status: 'failed', retryCount: 1, renderedJobId: queued.jobId });
  state.project.treatment.scenes.push({ sceneId: 'accepted', status: 'accepted', renderedJobId: 'saved-clip' },
    { sceneId: 'legacy-failed', status: 'failed', retryCount: 1 });
  await startVideoExecution('example-video', await startInput({ maxRetries: 0 }));
  expect(state.project.treatment.scenes[0]).toMatchObject({ status: 'pending', retryCount: 1, renderedJobId: null });
  expect(state.project.treatment.scenes[1]).toMatchObject({ status: 'accepted', renderedJobId: 'saved-clip' });
  expect(state.project.treatment.scenes[2]).toMatchObject({ status: 'pending', retryCount: 1 });
  expect(await enqueue()).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/retry limit/);
  expect(state.project.videoExecution.attempts).toHaveLength(1);
});

it('reserves before enqueue, binds one queue ID, enforces retry bounds and pauses dispatch', async () => {
  await startVideoExecution('example-video', await startInput({ maxClips: 2, maxRetries: 0 }));
  const queued = await enqueue();
  expect(state.project.videoExecution.attempts[0]).toMatchObject({ id: queued.attemptId, jobId: queued.jobId, status: 'queued' });
  expect(await enqueue()).toBeNull();
  await assertVideoAttemptDispatch('example-video', queued.attemptId, { jobId: queued.jobId });
  await expect(assertVideoAttemptDispatch('example-video', queued.attemptId, { jobId: 'another-job' })).rejects.toMatchObject({ code: 'VIDEO_DISPATCH_BLOCKED' });
  await pauseVideoExecution('example-video', 'Paused');
  await expect(assertVideoAttemptDispatch('example-video', queued.attemptId, { jobId: queued.jobId })).rejects.toMatchObject({ code: 'VIDEO_DISPATCH_BLOCKED' });
  expect(await enqueue()).toBeNull();
  state.jobs[0].status = 'failed';
  state.jobs[0].error = 'Render failed';
  await startVideoExecution('example-video', await startInput({ maxClips: 2, maxRetries: 0 }));
  expect(await enqueue()).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/retry limit/);
  expect(enqueueUnattendedMediaJob).toHaveBeenCalledTimes(1);
});

it('asks before it renders a clip again that the provider may already have billed', async () => {
  await startVideoExecution('example-video', await startInput());
  const queued = await enqueue();
  await assertVideoAttemptDispatch('example-video', queued.attemptId, { jobId: queued.jobId });
  await pauseVideoExecution('example-video', 'Paused by the user.');
  Object.assign(state.jobs[0], { status: 'failed', error: withAccountHint('Example download failed: HTTP 503', { requestId: 'request-7' }, 'Example') });
  await expect(startVideoExecution('example-video', await startInput())).rejects.toMatchObject({ code: 'VIDEO_SUBMISSION_UNCERTAIN' });
  expect(await enqueue()).toBeNull();
  expect(enqueueUnattendedMediaJob).toHaveBeenCalledTimes(1);
});

it('parks new dispatch on Pause while retaining the in-flight clip for Resume', async () => {
  await startVideoExecution('example-video', await startInput());
  const queued = await enqueue();
  await assertVideoAttemptDispatch('example-video', queued.attemptId, { jobId: queued.jobId });
  state.project.treatment.scenes[0].status = 'rendering';
  await pauseVideoExecution('example-video', 'Paused by the user.');
  expect(await enqueue()).toBeNull();
  expect(state.project.treatment.scenes[0].workRevision).toBe(0);
  state.jobs[0].status = 'completed';
  await settleVideoAttempt('example-video', queued.attemptId, { status: 'completed' });
  await startVideoExecution('example-video', await startInput());
  expect(state.project.treatment.scenes[0]).toMatchObject({ status: 'evaluating', renderedJobId: queued.jobId, workRevision: 0 });
  expect(enqueueUnattendedMediaJob).toHaveBeenCalledTimes(1);
});

it('keeps uncertain submissions inert until the user explicitly acknowledges a possible duplicate charge', async () => {
  await startVideoExecution('example-video', await startInput());
  enqueueUnattendedMediaJob.mockRejectedValueOnce(new Error('connection lost after submit'));
  await expect(enqueue()).rejects.toMatchObject({ code: 'VIDEO_SUBMISSION_UNCERTAIN' });
  const attempt = state.project.videoExecution.attempts[0];
  expect(attempt.status).toBe('uncertain');
  expect(state.project.status).toBe('paused');
  await expect(startVideoExecution('example-video', await startInput())).rejects.toMatchObject({ code: 'VIDEO_SUBMISSION_UNCERTAIN' });
  expect(enqueueUnattendedMediaJob).toHaveBeenCalledTimes(1);
  await startVideoExecution('example-video', await startInput({}, { retryAttemptIds: [attempt.id] }));
  expect(state.project.videoExecution.attempts[0].status).toBe('failed');
  expect(startCreativeDirectorProject).toHaveBeenCalledTimes(2);
});

// #8326: a full queue created no job, so nothing could have been charged —
// treating it as uncertain would park the project behind a duplicate-charge
// acknowledgement for a submission that never happened.
it('treats a full media queue as a certain non-submission that a plain Resume retries', async () => {
  await startVideoExecution('example-video', await startInput());
  enqueueUnattendedMediaJob.mockRejectedValueOnce(Object.assign(new Error('The media queue is full'), { code: 'MEDIA_QUEUE_FULL', status: 429 }));
  await expect(enqueue()).rejects.toMatchObject({ code: 'MEDIA_QUEUE_FULL' });
  expect(state.project.videoExecution.attempts[0].status).toBe('failed');
  expect(state.project).toMatchObject({ status: 'paused', videoExecution: { blocker: 'The media queue is full' } });
  await startVideoExecution('example-video', await startInput());
  expect(startCreativeDirectorProject).toHaveBeenCalledTimes(2);
});

it('reconciles completed clips without a rerender and requires Resume after restart', async () => {
  await startVideoExecution('example-video', await startInput());
  const queued = await enqueue();
  state.project.treatment.scenes[0].status = 'rendering';
  state.jobs[0].status = 'completed';
  await reconcileVideoExecution('example-video', { restarting: true });
  expect(state.project).toMatchObject({ status: 'paused', videoExecution: { authorized: false }, treatment: { scenes: [{ status: 'evaluating', renderedJobId: queued.jobId }] } });
  expect(enqueueUnattendedMediaJob).toHaveBeenCalledTimes(1);
  expect(startCreativeDirectorProject).toHaveBeenCalledTimes(1);
});

it('bounds planner calls and refuses stale or replica dispatch', async () => {
  await startVideoExecution('example-video', await startInput({ maxReplans: 0 }));
  const first = await reserveVideoAttempt('example-video', { kind: 'plan', key: 'plan:project' });
  await settleVideoAttempt('example-video', first.id, { status: 'failed' });
  expect(await reserveVideoAttempt('example-video', { kind: 'plan', key: 'plan:project' })).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/replan limit/);
  state.project.videoReplica = true;
  await expect(startVideoExecution('example-video', await startInput())).rejects.toMatchObject({ code: 'VIDEO_START_BLOCKED' });
});


it('queues a 10-second shot that a local model rounds up to its next length', async () => {
  await startVideoExecution('example-video', await startInput());
  await expect(enqueueVideoProductionJob(state.project, { sceneId: 'opening', workRevision: 0,
    params: { mode: 'text', numFrames: 243, fps: 24, prompt: 'Example' } })).resolves.toMatchObject({ attemptId: expect.any(String) });
});

it('checks the duration the backend actually consumes and rejects batch expansion', async () => {
  await startVideoExecution('example-video', await startInput());
  await expect(enqueueVideoProductionJob(state.project, { sceneId: 'opening', workRevision: 0,
    params: { mode: 'fal', durationSeconds: 5, duration: 60, prompt: 'Example' } })).rejects.toMatchObject({ code: 'VIDEO_PLAN_CLIP_BOUNDS' });
  await expect(enqueueVideoProductionJob(state.project, { sceneId: 'opening', workRevision: 0,
    params: { mode: 'text', durationSeconds: 5, numFrames: 1440, fps: 24, prompt: 'Example' } })).rejects.toMatchObject({ code: 'VIDEO_PLAN_CLIP_BOUNDS' });
  // A clip within the queue bounds must still satisfy its pinned backend.
  await expect(enqueueVideoProductionJob({ ...state.project, renderBackend: { video: { mode: 'grok' } } }, {
    sceneId: 'opening', workRevision: 0, params: { mode: 'grok', duration: 5, prompt: 'Example' },
  })).rejects.toMatchObject({ code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED' });
  expect(state.project.videoExecution.attempts).toHaveLength(0);
  expect(enqueueUnattendedMediaJob).not.toHaveBeenCalled();
});

// #18680: a Gemini job carries no frames, fps or duration, so reading frames over fps refused
// every clip of the run as out of bounds. It always renders its fixed length.
it('admits a Gemini clip on its fixed clip length', async () => {
  state.project.renderBackend = { video: { mode: 'gemini' } };
  state.settings = {};
  await startVideoExecution('example-video', await startInput());
  const queued = await enqueueVideoProductionJob(state.project, { sceneId: 'opening', workRevision: 0,
    params: { mode: 'gemini', videoMode: 'text', prompt: 'Example landscape' } });
  expect(queued).toMatchObject({ jobId: 'example-job-1' });
  expect(enqueueUnattendedMediaJob).toHaveBeenCalledWith(expect.objectContaining({ kind: 'video', params: expect.objectContaining({ mode: 'gemini' }) }));
});

it.each([
  ['runway', null, 7.2, 'gen4.5', 8],
  ['higgsfield', null, 6.2, 'bytedance/seedance-2.5', 7],
  ['google', 'veo-3.0-fast-generate-001', 7, 'veo-3.0-fast-generate-001', 8],
  ['fal', null, 7, 'fal-ai/minimax/hailuo-02/standard/text-to-video', 10],
])('queues a %s clip at a catalog length that covers the saved shot', async (mode, modelId, duration, resolvedId, renderedSeconds) => {
  state.project.renderBackend = { video: { mode, modelId } };
  state.project.treatment.scenes[0].durationSeconds = duration;
  state.settings.videoGen[mode] = { apiKey: 'example-key' };
  await startVideoExecution('example-video', await startInput());

  const queued = await enqueueVideoProductionJob(state.project, { sceneId: 'opening', workRevision: 0,
    params: { mode, modelId, videoMode: 'text', duration, prompt: 'Example landscape' } });
  expect(queued).toMatchObject({ jobId: 'example-job-1' });
  expect(enqueueUnattendedMediaJob).toHaveBeenCalledWith(expect.objectContaining({
    params: expect.objectContaining({ mode, modelId: resolvedId, duration: renderedSeconds }),
  }));
});

it.each([
  ['google', null, 10, 10, '4, 6, 8'],
  ['runway', 'veo3.1', 10, 10, '4, 6, 8'],
  ['fal', 'fal-ai/veo3.1/fast/image-to-video', 10, 10, '4, 6, 8'],
  ['higgsfield', null, 8, 6, '4, 5, 6, 7, 8, 9, 10'],
])('refuses a %s render that would leave the saved shot short before reserving an attempt', async (mode, modelId, shotSeconds, duration, lengths) => {
  state.project.renderBackend = { video: { mode, modelId } };
  state.project.treatment.scenes[0].durationSeconds = shotSeconds;
  state.settings.videoGen[mode] = { apiKey: 'example-key' };
  await startVideoExecution('example-video', await startInput());

  await expect(enqueueVideoProductionJob(state.project, { sceneId: 'opening', workRevision: 0,
    params: { mode, modelId, duration, prompt: 'Example landscape' } })).rejects.toMatchObject({
    code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED', message: expect.stringContaining(`renders ${lengths} seconds`),
  });
  expect(state.project.videoExecution.attempts).toHaveLength(0);
  expect(enqueueUnattendedMediaJob).not.toHaveBeenCalled();
});

it('checks coverage against the saved plan step before reserving a hosted clip', async () => {
  state.project.renderBackend = { video: { mode: 'google' } };
  state.settings.videoGen.google = { apiKey: 'example-key' };
  state.project.plan = { steps: [{ stepId: 'opening', args: { params: { durationSeconds: 8 } } }] };
  await startVideoExecution('example-video', await startInput());

  await expect(enqueueVideoProductionJob(state.project, { stepId: 'opening',
    params: { mode: 'google', duration: 6, durationSeconds: 6, prompt: 'Example landscape' } }))
    .rejects.toMatchObject({ code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED' });
  expect(state.project.videoExecution.attempts).toHaveLength(0);
  expect(enqueueUnattendedMediaJob).not.toHaveBeenCalled();
});

it.each([
  ['gemini', {}, 'Gemini renders 16:9 or 9:16 video only, not 1:1'],
  ['google', { videoGen: { google: { apiKey: 'example-key' } } }, 'Google renders 16:9 or 9:16 video only, not 1:1'],
])('blocks Start for a %s production in a shape it does not render', async (mode, settings, sentence) => {
  state.project.renderBackend = { video: { mode } };
  state.settings = settings;
  expect(await getVideoExecutionPreview('example-video')).toMatchObject({ canStart: true, blockers: [], choices: { video: { mode } } });
  state.project.aspectRatio = '1:1';
  const preview = await getVideoExecutionPreview('example-video');
  expect(preview.canStart).toBe(false);
  expect(preview.blockers).toEqual([expect.stringContaining(sentence)]);
  await expect(startVideoExecution('example-video', { configurationRevision: preview.configurationRevision, limits: {} }))
    .rejects.toMatchObject({ code: 'VIDEO_START_BLOCKED' });
});

it('generates one explicitly selected soundtrack, retains its Track, and reuses it within audio job limits', async () => {
  const { prepareVideoSoundtrack } = await import('./videoAudio.js');
  const { enqueueJob } = await import('../mediaJobQueue/index.js');
  state.project.videoDraft.audio = { mode: 'generated', providerId: 'example-audio', model: 'example-model', prompt: 'A quiet invented melody.' };
  await startVideoExecution('example-video', await startInput({ maxAudioJobs: 1 }));
  const bed = await prepareVideoSoundtrack(state.project, async () => true);
  expect(bed).toMatchObject({ filename: 'example-bed.wav', trackId: 'example-track' });
  expect(enqueueJob).toHaveBeenCalledWith(expect.objectContaining({ kind: 'audio', owner: 'creative-director:example-video', params: expect.objectContaining({ engine: 'example-audio', modelId: 'example-model', durationSec: 10, videoProduction: expect.objectContaining({ projectId: 'example-video' }) }) }));
  expect(state.project.videoExecution.attempts.filter(attempt => attempt.kind === 'audio')).toHaveLength(1);
  await prepareVideoSoundtrack(state.project, async () => true);
  expect(enqueueJob).toHaveBeenCalledTimes(1);
  state.project.videoDraft.audio.prompt = 'A different melody.';
  state.project.status = 'paused';
  await startVideoExecution('example-video', await startInput({ maxAudioJobs: 1 }));
  expect(await prepareVideoSoundtrack(state.project, async () => true)).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/audio job limit/);
  expect(enqueueJob).toHaveBeenCalledTimes(1);
});

it.each([
  ['dispatch preflight', 'VIDEO_AUDIO_BLOCKED', 0],
  ['queue admission', 'MEDIA_QUEUE_FULL', 1],
  ['queue dispatch guard', 'VIDEO_DISPATCH_BLOCKED', 1],
])('resumes soundtrack generation after a refusal at %s within one audio job', async (_boundary, code, enqueueCalls) => {
  const { prepareVideoSoundtrack } = await import('./videoAudio.js');
  const { enqueueJob } = await import('../mediaJobQueue/index.js');
  const { isEngineHealthy } = await import('../pipeline/musicGen.js');
  state.project.videoDraft.audio = { mode: 'generated', providerId: 'example-audio', model: 'example-model', prompt: 'A quiet invented melody.' };
  const limits = { maxAudioJobs: 1, maxRetries: 0 };
  await startVideoExecution('example-video', await startInput(limits));

  if (enqueueCalls === 0) isEngineHealthy.mockResolvedValueOnce(false);
  else enqueueJob.mockRejectedValueOnce(Object.assign(new Error('Dispatch refused'), { code }));
  await expect(prepareVideoSoundtrack(state.project, async () => true)).rejects.toMatchObject({ code });
  expect(enqueueJob).toHaveBeenCalledTimes(enqueueCalls);
  expect(state.jobs).toHaveLength(0);
  expect(state.project.videoExecution.attempts).toEqual([
    expect.objectContaining({ kind: 'audio', status: 'failed', notSubmitted: true }),
  ]);

  await pauseVideoExecution('example-video', 'Soundtrack dispatch refused.');
  await startVideoExecution('example-video', await startInput(limits));
  await expect(prepareVideoSoundtrack(state.project, async () => true)).resolves.toMatchObject({ filename: 'example-bed.wav' });
  expect(state.jobs).toHaveLength(1);
  expect(state.project.videoExecution.attempts).toEqual([
    expect.objectContaining({ status: 'failed', notSubmitted: true }),
    expect.objectContaining({ status: 'queued', jobId: state.jobs[0].id }),
  ]);
});

const HAILUO_T2V = 'fal-ai/minimax/hailuo-02/standard/text-to-video';
const falProject = (modelId = HAILUO_T2V) => { state.project.renderBackend = { video: { mode: 'fal', modelId } }; state.settings = { videoGen: { fal: { apiKey: 'example-key' } } }; };
const enqueueFal = (params = {}, sceneId = 'opening') => enqueueVideoProductionJob(state.project, { sceneId, workRevision: 0,
  params: { mode: 'fal', videoMode: 'text', modelId: HAILUO_T2V, prompt: 'Example landscape', duration: 6, ...params } });

it('prices a curated fal pin so a dollar cap can start and bound the run', async () => {
  falProject();
  const preview = await getVideoExecutionPreview('example-video');
  expect(preview.canStart).toBe(true);
  expect(preview.choices.costEstimateUsd).toBeGreaterThan(0);
  const clip = preview.choices.costEstimateUsd;
  await startVideoExecution('example-video', await startInput({ spendCapUsd: clip * 1.5 }));
  expect(await enqueueFal()).toMatchObject({ jobId: 'example-job-1' });
  const [attempt] = state.project.videoExecution.attempts;
  expect(attempt.costUsd).toBeGreaterThan(0);
  // A second clip would push the reserved total past the cap: refused before enqueue.
  state.project.treatment.scenes.push({ sceneId: 'second', order: 1, status: 'pending', workRevision: 0 });
  expect(await enqueueFal({}, 'second')).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/exceed the dollar cap/);
  expect(enqueueUnattendedMediaJob).toHaveBeenCalledTimes(1);
});

it('still refuses a dollar cap for an uncurated fal model or an unpriced backend', async () => {
  falProject('fal-ai/example/uncurated');
  expect((await getVideoExecutionPreview('example-video')).choices.costEstimateUsd).toBeNull();
  await expect(startVideoExecution('example-video', await startInput({ spendCapUsd: 5 }))).rejects.toMatchObject({ code: 'VIDEO_COST_UNKNOWN' });
  // A clip whose model the catalog cannot price is refused at reservation.
  state.project.renderBackend = { video: { mode: 'fal', modelId: HAILUO_T2V } };
  await startVideoExecution('example-video', await startInput({ spendCapUsd: 5 }));
  expect(await enqueueFal({ modelId: 'fal-ai/example/uncurated' })).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/unknown cost/);
});

it('reports the highest-precedence blocker without later checks overwriting earlier ones', async () => {
  falProject();
  const clipCost = (await getVideoExecutionPreview('example-video')).choices.costEstimateUsd;

  // 1. Settings drift beats clip limit, retry limit, and dollar cap.
  await startVideoExecution('example-video', await startInput({ maxClips: 1, maxRetries: 0, spendCapUsd: clipCost }));
  const first = await reserveVideoAttempt('example-video', { kind: 'clip', key: 'scene:opening', sceneId: 'opening', workRevision: 0, costUsd: clipCost });
  await settleVideoAttempt('example-video', first.id, { status: 'failed' });
  state.project.userStory = 'A revised story after Start.';
  expect(await reserveVideoAttempt('example-video', { kind: 'clip', key: 'scene:opening', sceneId: 'opening', workRevision: 0, costUsd: clipCost })).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/Production settings changed/);

  // 2. Clip limit beats shot retry limit and dollar cap.
  await startVideoExecution('example-video', await startInput({ maxClips: 1, maxRetries: 0, spendCapUsd: clipCost }));
  expect(await reserveVideoAttempt('example-video', { kind: 'clip', key: 'scene:opening', sceneId: 'opening', workRevision: 0, costUsd: clipCost })).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/clip limit is exhausted/);

  // 3. Shot retry limit beats dollar cap when clip budget remains.
  await startVideoExecution('example-video', await startInput({ maxClips: 3, maxRetries: 0, spendCapUsd: clipCost }));
  expect(await reserveVideoAttempt('example-video', { kind: 'clip', key: 'scene:opening', sceneId: 'opening', workRevision: 0, costUsd: clipCost })).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/retry limit for this shot/);

  // 4. Audio job limit beats unknown-cost dollar cap.
  await startVideoExecution('example-video', await startInput({ maxClips: 3, maxRetries: 0, maxAudioJobs: 1, spendCapUsd: clipCost * 2 }));
  state.project.videoExecution.attempts.push({ id: 'prior-audio', kind: 'audio', key: 'audio:bed', status: 'failed' });
  expect(await reserveVideoAttempt('example-video', { kind: 'audio', key: 'audio:bed' })).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/audio job limit is exhausted/);

  // 5. Overall agent-call limit beats planner replan limit.
  await startVideoExecution('example-video', await startInput({ maxAgentCalls: 1, maxReplans: 0 }));
  const plan = await reserveVideoAttempt('example-video', { kind: 'plan', key: 'plan:project' });
  await settleVideoAttempt('example-video', plan.id, { status: 'failed' });
  expect(await reserveVideoAttempt('example-video', { kind: 'plan', key: 'plan:project' })).toBeNull();
  expect(state.project.videoExecution.blocker).toMatch(/agent-call limit is exhausted/);
});

it('rejects a standing video route once before local model lookup and blocks stale scene dispatch', async () => {
  state.project.renderBackend = { video: { mode: 'local' } };
  state.settings = { imageGen: { local: { pythonPath: '/fake/python' } } };
  hasConfiguredMediaRoute.mockResolvedValueOnce(true);
  const preview = await getVideoExecutionPreview('example-video');
  expect(preview.canStart).toBe(false);
  expect(preview.blockers).toEqual([expect.stringContaining('standing video route')]);
  expect(hasConfiguredMediaRoute).toHaveBeenCalledTimes(1);
  expect(resolveVideoModelSelection).not.toHaveBeenCalled();

  state.project.renderBackend = { video: { mode: 'reactor' } };
  state.settings = { videoGen: { reactor: { apiKey: 'example-key' } } };
  await startVideoExecution('example-video', await startInput());
  const queued = await enqueue();
  state.project.treatment.scenes[0].workRevision = 1;
  await expect(assertVideoAttemptDispatch('example-video', queued.attemptId, { jobId: queued.jobId }))
    .rejects.toMatchObject({ code: 'VIDEO_DISPATCH_BLOCKED' });
});
