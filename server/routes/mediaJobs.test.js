import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { naturalUniverseVisualProfile } from '../lib/universe/universeVisualProfile.js';
import { request } from '../lib/testHelper.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { validateVideoRetryParams } from '../services/videoGen/prepareParams.js';

// The CLI probe is mocked: tests never depend on a local grok binary.
vi.mock('../services/imageGen/grokCatalog.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, detectGrokCatalog: vi.fn(async () => actual.GROK_CATALOGS.legacy) };
});
vi.mock('../services/settings.js', async importOriginal => ({
  ...await importOriginal(),
  getSettings: vi.fn(async () => ({ imageGen: { higgsfield: { enabled: true } } })),
}));
vi.mock('../lib/mediaModels.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    getImageModels: () => [
      ...actual.getImageModels(),
      { id: 'test-flux3', runner: 'flux3' },
      { id: 'test-minimax', runner: 'minimax-h3-image', steps: 6 },
      { id: 'test-moss', runner: 'moss-swift', steps: 50, guidance: 3 },
    ],
  };
});

// Stub the queue so we control which jobs exist for the retry endpoint without
// running the real worker. enqueueJob / cancelJob etc. are returned as vi.fn so
// we can assert the route calls them with the right args.
const jobStore = new Map();
const stubs = {
  enqueueJob: vi.fn(({ kind, params, owner }) => ({ jobId: 'new-job', position: 1, status: 'queued' })),
  cancelJob: vi.fn(async (id) => (jobStore.has(id) ? { ok: true, status: 'canceled' } : { ok: false, code: 'NOT_FOUND' })),
  cancelQueuedJobs: vi.fn(async () => ({ canceled: 0 })),
  runJobNow: vi.fn(() => ({ ok: false, code: 'NOT_FOUND' })),
  removeArchivedJob: vi.fn((id) => jobStore.delete(id)),
  removeFailedCanceledJobs: vi.fn(async () => ({ deletedIds: ['old-job'], skipped: 1 })),
  resumeVideoHold: vi.fn(),
  listVideoHolds: vi.fn(() => []),
  listQueueJobs: vi.fn(() => []),
  sanitizeJob: vi.fn(),
};
vi.mock('../services/mediaJobQueue/index.js', () => ({
  JOB_KINDS: ['video', 'image', 'daw-bounce'],
  JOB_STATUSES: ['queued', 'running', 'completed', 'failed', 'canceled'],
  MEDIA_QUEUE_SHUTTING_DOWN: 'MEDIA_QUEUE_SHUTTING_DOWN',
  listJobs: () => Array.from(jobStore.values()),
  listQueueJobs: (...args) => stubs.listQueueJobs(...args),
  getJob: (id) => jobStore.get(id) || null,
  enqueueJob: (...args) => stubs.enqueueJob(...args),
  cancelJob: (...args) => stubs.cancelJob(...args),
  cancelQueuedJobs: (...args) => stubs.cancelQueuedJobs(...args),
  runJobNow: (...args) => stubs.runJobNow(...args),
  removeArchivedJob: (...args) => stubs.removeArchivedJob(...args),
  removeFailedCanceledJobs: (...args) => stubs.removeFailedCanceledJobs(...args),
  resumeVideoHold: (...args) => stubs.resumeVideoHold(...args),
  listVideoHolds: (...args) => stubs.listVideoHolds(...args),
}));
vi.mock('../services/mediaJobQueue/sanitizeJob.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { sanitizeJobFor: (job, access) => {
    stubs.sanitizeJob(job);
    return actual.sanitizeJobFor(job, access);
  } };
});
vi.mock('../services/videoGen/prepareParams.js', () => ({
  validateVideoRetryParams: vi.fn(() => ({ runtime: 'ltx25' })),
}));

const promptMocks = vi.hoisted(() => ({
  analyze: vi.fn(), native: vi.fn(), saveExamination: vi.fn(),
  image: vi.fn(), video: vi.fn(), getVideo: vi.fn(), history: vi.fn(),
}));
vi.mock('../services/mediaPromptFromMedia.js', () => ({
  promptFromMedia: promptMocks.analyze,
  promptFromNativeVideo: promptMocks.native,
}));
vi.mock('../services/mediaPromptHistory.js', async original => ({
  ...await original(), saveMediaPromptExamination: promptMocks.saveExamination,
}));
vi.mock('../services/imageGen/localGallery.js', async original => ({
  ...await original(), updateImagePrompt: promptMocks.image,
}));
vi.mock('../services/videoGen/history.js', async original => ({
  ...await original(), getHistoryItem: promptMocks.getVideo, loadHistory: promptMocks.history,
}));
vi.mock('../services/videoGen/historyOps.js', async original => ({
  ...await original(), updateHistoryItemPrompt: promptMocks.video,
}));

const mediaJobsRouter = (await import('./mediaJobs.js')).default;

function makeApp(authContext) {
  const app = express();
  if (authContext) app.use((req, _res, next) => {
    req.portosAuthContext = authContext;
    next();
  });
  app.use(express.json());
  app.use('/api/media-jobs', mediaJobsRouter);
  app.use(errorMiddleware);
  return app;
}

describe('mediaJobs routes', () => {
  beforeEach(() => {
    jobStore.clear();
    vi.clearAllMocks();
  });

  it('keeps DAW bounce output and source errors private while allowing delegated sessions', async () => {
    const job = { id: 'daw-example', kind: 'daw-bounce', status: 'completed', result: { audioFilename: 'private.wav' },
      error: 'private source', params: { arrangement: { title: 'Private' } } };
    jobStore.set(job.id, job);
    const path = `/api/media-jobs/${job.id}`;
    const ordinary = await request(makeApp()).get(path);
    expect(ordinary.body).toMatchObject({ id: job.id, result: null, error: null, params: {} });
    const delegated = makeApp({ enabled: true, authenticated: true, method: 'session', sessionLabel: 'agent-example' });
    expect((await request(delegated).get(path)).body).toMatchObject({ result: job.result, params: {} });
  });

  it('leaves the prompt of a taste-based track out of every read for another device (#26473)', async () => {
    const taste = {
      id: 'track-taste', kind: 'audio', status: 'queued', position: 2,
      params: { prompt: 'Likes example-taste by Example Artist', engine: 'example',
        provenance: { kind: 'creative-commission-music-taste', commissionId: 'commission-example', runId: 'run-example' } },
    };
    const plain = { id: 'track-plain', kind: 'audio', status: 'queued', params: { prompt: 'a plain example tune' } };
    jobStore.set(taste.id, taste);
    jobStore.set(plain.id, plain);
    stubs.listQueueJobs.mockReturnValue([taste, plain]);
    const mount = ['/api/media-jobs', mediaJobsRouter];

    for (const path of ['', '/queue', `/${taste.id}`]) {
      const { device } = await expectHostDetailsHidden(mount, path, /example-taste|Example Artist/);
      const rows = [device].flat();
      expect(rows.find((job) => job.id === taste.id), path).toMatchObject({ status: 'queued', position: 2 });
      if (rows.length > 1) expect(rows.find((job) => job.id === plain.id).params.prompt).toBe('a plain example tune');
    }
    expect(taste.params.prompt).toContain('example-taste');
  });

  it('GET /queue sanitizes only the selected rows and preserves the full-list API', async () => {
    const jobs = Array.from({ length: 500 }, (_, i) => ({
      id: `job-${i}`, kind: 'image', status: 'failed',
      queuedAt: new Date(Date.now() - i * 1000).toISOString(), params: {},
    }));
    jobs.forEach((job) => jobStore.set(job.id, job));
    stubs.listQueueJobs.mockReturnValue(jobs.slice(0, 10));
    const app = makeApp();

    const queue = await request(app).get('/api/media-jobs/queue?kind=image&limit=10');
    expect(queue.status).toBe(200);
    expect(queue.body).toHaveLength(10);
    expect(stubs.listQueueJobs).toHaveBeenCalledWith({ kind: 'image', limit: 10 });
    expect(stubs.sanitizeJob).toHaveBeenCalledTimes(10);

    const full = await request(app).get('/api/media-jobs');
    expect(full.status).toBe(200);
    expect(full.body).toHaveLength(500);
    expect(stubs.sanitizeJob).toHaveBeenCalledTimes(510);
  });

  it('GET /:id exposes progress, status and ETA while sanitizing params', async () => {
    jobStore.set('j-progress', {
      id: 'j-progress',
      kind: 'video',
      owner: null,
      status: 'running',
      queuedAt: '2026-05-30T10:00:00.000Z',
      startedAt: '2026-05-30T10:00:01.000Z',
      position: 1,
      progress: 0.37,
      statusMsg: 'Rendering step 37/100',
      etaMs: 80_000,
      params: {
        prompt: 'visible prompt',
        pythonPath: '/private/python',
        uploadedTempPath: '/private/upload.png',
      },
    });

    const r = await request(makeApp()).get('/api/media-jobs/j-progress');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      id: 'j-progress',
      status: 'running',
      progress: 0.37,
      statusMsg: 'Rendering step 37/100',
      etaMs: 80_000,
      params: { prompt: 'visible prompt' },
    });
    expect(r.body.params.pythonPath).toBeUndefined();
    expect(r.body.params.uploadedTempPath).toBeUndefined();
  });

  it('GET /queue and the full list preserve video memory requests without exposing worker metadata', async () => {
    const jobs = ['resident', 'stream'].map((streamingMode) => ({
      id: `memory-${streamingMode}`, kind: 'video', status: 'failed',
      params: {
        prompt: 'an invented memory test', streamingMode,
        pythonPath: '/private/python', projectDir: '/private/project',
        apiKey: 'synthetic-secret', remotePeerReservation: true,
      },
    }));
    jobs.forEach((job) => jobStore.set(job.id, job));
    stubs.listQueueJobs.mockReturnValue(jobs);
    const app = makeApp();
    for (const path of ['/api/media-jobs/queue?kind=video', '/api/media-jobs']) {
      const response = await request(app).get(path);
      expect(response.status).toBe(200);
      expect(response.body.map((job) => job.params)).toEqual([
        { prompt: 'an invented memory test', streamingMode: 'resident' },
        { prompt: 'an invented memory test', streamingMode: 'stream' },
      ]);
    }
  });

  it('POST /prompt-from-media 400s when the image source has no filename', async () => {
    const r = await request(makeApp()).post('/api/media-jobs/prompt-from-media').send({
      sourceKind: 'image',
      targets: ['image'],
      providerId: 'openai',
    });
    expect(r.status).toBe(400);
  });

  it('POST /prompt-from-media 400s when a video source has neither videoId nor filename (#4188)', async () => {
    const r = await request(makeApp()).post('/api/media-jobs/prompt-from-media').send({
      sourceKind: 'video',
      targets: ['video'],
      providerId: 'openai',
    });
    expect(r.status).toBe(400);
  });

  it('POST /:id/retry 404s for unknown id', async () => {
    const r = await request(makeApp()).post('/api/media-jobs/nope/retry').send({});
    expect(r.status).toBe(404);
  });

  it('POST /:id/retry 409s when the job is still running/queued', async () => {
    jobStore.set('j-live', { id: 'j-live', kind: 'image', owner: null, status: 'running', params: {} });
    const r = await request(makeApp()).post('/api/media-jobs/j-live/retry').send({});
    expect(r.status).toBe(409);
    expect(r.body.code || r.body.error).toMatch(/JOB_NOT_TERMINAL|cancel it/);
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry refuses a fresh key while the peer outcome is uncertain', async () => {
    jobStore.set('j-uncertain-peer', { id: 'j-uncertain-peer', kind: 'video', owner: null, status: 'failed', params: {
      remotePeerReservation: true,
      remoteMedia: { wireVersion: 1, peerId: '00000000-0000-4000-8000-0000000004f1', request: { kind: 'video' } },
    } });
    const r = await request(makeApp()).post('/api/media-jobs/j-uncertain-peer/retry').send({});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('JOB_REMOTE_OUTCOME_UNCERTAIN');
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry re-enqueues a terminal text-only job (no temp-upload params)', async () => {
    jobStore.set('j-img', {
      id: 'j-img', kind: 'image', owner: 'cd-1', status: 'failed',
      params: { prompt: 'a cat', mode: 'codex' },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-img/retry').send({});
    expect(r.status).toBe(200);
    expect(r.body.jobId).toBe('new-job');
    expect(r.body.retriedFrom).toBe('j-img');
    expect(stubs.enqueueJob).toHaveBeenCalledWith({
      kind: 'image', owner: 'cd-1', params: { prompt: 'a cat', mode: 'codex', retryOf: ['j-img'] },
    });
    // The original failed row is dropped from the archive so the UI doesn't
    // keep a clickable Retry button next to a job whose work was already
    // inherited by the freshly-enqueued one.
    expect(stubs.removeArchivedJob).toHaveBeenCalledWith('j-img');
  });

  it('POST /:id/retry keeps the whole chain of replaced jobs, for a remote job too', async () => {
    jobStore.set('j-chain', {
      id: 'j-chain', kind: 'image', owner: null, status: 'failed', error: 'interrupted by restart',
      params: { prompt: '', modelId: null, remoteMedia: { peerId: 'example-peer' }, retryOf: ['j-first'] },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-chain/retry').send({});
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params.retryOf).toEqual(['j-first', 'j-chain']);
  });

  it('POST /:id/retry preserves prior chain receipts and seeds while respecting explicit setting overrides', async () => {
    const segment = { version: 1, preparedAt: '2026-10-26T00:00:00.000Z', seed: 7,
      childJobId: 'example-child', segmentIndex: 0, segmentCount: 2,
      parameters: { modelId: 'example-h3', width: 320, height: 192, numFrames: 25, fps: 24, steps: 9,
        sourceVideoPath: '/private/source.mp4' },
      diagnostics: { termination: { exitCode: null, signal: 'SIGTERM', reason: 'canceled', observedAt: '2026-10-26T00:01:00.000Z' } },
    };
    const original = { id: 'example-parent', kind: 'video', status: 'canceled', owner: null,
      params: { modelId: 'example-h3', chunks: 2, seed: 40, segmentSeeds: [7, null], segmentSeedBase: 40 },
      videoExecutions: [segment],
    };
    jobStore.set(original.id, original);
    const response = await request(makeApp()).post('/api/media-jobs/example-parent/retry').send({ params: { steps: 12, seed: 42 } });
    expect(response.status).toBe(200);
    const params = stubs.enqueueJob.mock.calls[0][0].params;
    expect(params).toMatchObject({ steps: 12, seed: 42, segmentSeeds: [7, null], segmentSeedBase: 40,
      segmentReplayReceipt: { parentJobId: original.id, segments: [{ seed: 7, parameters: { steps: 9 }, diagnostics: { termination: { reason: 'canceled' } } }] } });
    expect(JSON.stringify(params.segmentReplayReceipt)).not.toContain('/private');
    expect(stubs.removeArchivedJob).not.toHaveBeenCalled();
    expect(jobStore.get(original.id)).toMatchObject({ status: 'canceled', videoExecutions: [segment] });
    original.videoExecutions = [{ ...segment, segmentIndex: 9 }];
    const invalid = await request(makeApp()).post('/api/media-jobs/example-parent/retry').send({});
    expect(invalid.status).toBe(409);
    expect(invalid.body.code).toBe('VIDEO_SEGMENT_RECEIPT_INVALID');
    expect(stubs.enqueueJob).toHaveBeenCalledTimes(1);
    expect(stubs.removeArchivedJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry merges body.params overrides onto the original params', async () => {
    jobStore.set('j-edit', {
      id: 'j-edit', kind: 'image', owner: null, status: 'failed',
      params: {
        prompt: 'old prompt', negativePrompt: 'old neg',
        mode: 'codex', model: 'gpt-image-1', width: 512, height: 512, steps: 30,
        // a non-whitelisted internal field — must ride through unchanged
        codexPath: '/usr/local/bin/codex',
      },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-edit/retry')
      .send({ params: { prompt: 'new prompt', width: 1024, model: 'gpt-image-1' } });
    expect(r.status).toBe(200);
    // overridden fields take the new value; non-overridden fields inherit;
    // non-whitelisted internal fields are preserved untouched.
    expect(stubs.enqueueJob).toHaveBeenCalledWith({
      kind: 'image', owner: null,
      params: {
        prompt: 'new prompt', negativePrompt: 'old neg',
        mode: 'codex', model: 'gpt-image-1', width: 1024, height: 512, steps: 30,
        codexPath: '/usr/local/bin/codex', retryOf: ['j-edit'],
      },
    });
  });

  it('previews a styled image retry without changing the original job', async () => {
    const additions = [
      { id: 'style-1', label: 'Print style', text: 'woodcut' },
      { id: 'style-negatives', label: 'Style negatives', text: 'blur' },
    ];
    const params = { mode: 'external', prompt: 'woodcut. a fox', negativePrompt: 'noise, blur', promptAdditions: additions };
    const job = { id: 'styled', kind: 'image', status: 'failed', params };
    jobStore.set(job.id, job);
    const app = makeApp();
    const overrides = { params: { prompt: '  an owl  ', negativePrompt: '  glare  ' } };
    const preview = await request(app).post('/api/media-jobs/styled/retry/preview').send(overrides);
    expect(preview.status).toBe(200);
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
    expect(stubs.removeArchivedJob).not.toHaveBeenCalled();
    expect(jobStore.get(job.id)).toEqual(job);
    const list = await request(app).get('/api/media-jobs');
    expect(list.body[0].params).toMatchObject({ retryPrompt: 'a fox', retryNegativePrompt: 'noise' });

    const retry = await request(app).post('/api/media-jobs/styled/retry').send(overrides);
    expect(retry.status).toBe(200);
    const [queued] = stubs.enqueueJob.mock.lastCall;
    expect(queued.params).toMatchObject({
      prompt: 'woodcut.   an owl  ', negativePrompt: '  glare  , blur', promptAdditions: additions,
    });
    expect(preview.body).toMatchObject({
      sentPrompt: queued.params.prompt, sentNegativePrompt: queued.params.negativePrompt, promptAdditions: queued.params.promptAdditions,
    });
  });

  it('previews the Grok video wrapper and the same saved starting frame the retry passes to the worker', async () => {
    const { grokVideoSentPrompt } = await import('../services/videoGen/grok.js');
    const { GROK_CATALOGS } = await import('../services/imageGen/grokCatalog.js');
    const params = { mode: 'grok', prompt: 'a fox', duration: 6, sourceImagePath: '/example/start.png' };
    jobStore.set('shot', { id: 'shot', kind: 'video', status: 'failed', params });
    const app = makeApp();
    const overrides = { params: { prompt: '  look up  ', negativePrompt: 'blur' } };
    const preview = await request(app).post('/api/media-jobs/shot/retry/preview').send(overrides);
    expect(preview.status).toBe(200);
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
    expect(stubs.removeArchivedJob).not.toHaveBeenCalled();
    const retry = await request(app).post('/api/media-jobs/shot/retry').send(overrides);
    expect(retry.status).toBe(200);
    const [queued] = stubs.enqueueJob.mock.lastCall;
    expect(queued.params.prompt).toBe(overrides.params.prompt);
    expect(preview.body).toEqual({
      ...grokVideoSentPrompt({ ...queued.params, catalog: GROK_CATALOGS.legacy }).record,
      referenceImages: [{ filename: 'start.png', status: 'included', source: 'Start frame' }],
    });
    expect(preview.body.sentPrompt).toContain('look up');
    expect(preview.body.promptAdditions[0].label).toBe('Grok video tool instructions');

    jobStore.set('long', { id: 'long', kind: 'video', status: 'failed', params: { ...params, duration: 15, chainDurations: [15, 15] } });
    const long = await request(app).post('/api/media-jobs/long/retry/preview').send(overrides);
    expect(long.body.promptAdditions.map(({ label }) => label)).toEqual(['Grok video tool instructions', 'Continue from the previous clip']);
    expect(long.body.segmentPrompts).toHaveLength(2);
  });

  it('previews edited chain beats and inherits the main prompt for saved blank beats', async () => {
    const job = { id: 'chain', kind: 'video', status: 'failed', params: { prompt: 'Main', chunks: 2, chunkPrompts: [null, 'Old beat'] } };
    jobStore.set(job.id, job);
    const app = makeApp();
    const overrides = { params: { chunkPrompts: [null, '  New beat  '] } };
    const preview = await request(app).post('/api/media-jobs/chain/retry/preview').send(overrides);
    expect(preview.status).toBe(200);
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
    const retry = await request(app).post('/api/media-jobs/chain/retry').send(overrides);
    expect(retry.status).toBe(200);
    const [queued] = stubs.enqueueJob.mock.lastCall;
    expect(queued.params.chunkPrompts).toEqual(overrides.params.chunkPrompts);
    expect(preview.body.segmentPrompts).toEqual([queued.params.prompt, queued.params.chunkPrompts[1]]);
  });

  it.each(['/retry', '/retry/preview'])('refuses an oversized prompt with its original count on %s', async (route) => {
    jobStore.set('long', { id: 'long', kind: 'image', status: 'failed', params: { prompt: 'original' } });
    const result = await request(makeApp()).post(`/api/media-jobs/long${route}`)
      .send({ params: { prompt: ` ${'a'.repeat(8000)} ` } });
    expect(result.status).toBe(400);
    expect(result.body.error).toContain('8002/8000 characters');
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
    expect(stubs.removeArchivedJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry rejects an image size override past the compose limits', async () => {
    jobStore.set('j-big', {
      id: 'j-big', kind: 'image', owner: null, status: 'failed',
      params: { prompt: 'p', mode: 'local', modelId: 'm', width: 512, height: 512 },
    });
    const retry = (params) => request(makeApp()).post('/api/media-jobs/j-big/retry').send({ params });
    const tooWide = await retry({ width: 4096 });
    expect(tooWide.status).toBe(400);
    expect(tooWide.body.code).toBe('VALIDATION_ERROR');
    const tooManyPixels = await retry({ width: 3840, height: 3840 });
    expect(tooManyPixels.status).toBe(400);
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
    expect((await retry({ width: 750, height: 1050 })).status).toBe(200);
  });

  it('POST /:id/retry still retries an image job already past the pixel cap when only the prompt changes', async () => {
    jobStore.set('j-legacy-big', {
      id: 'j-legacy-big', kind: 'image', owner: null, status: 'failed',
      params: { prompt: 'p', mode: 'local', modelId: 'm', width: 4096, height: 4096 },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-legacy-big/retry').send({ params: { prompt: 'q' } });
    expect(r.status).toBe(200);
  });

  it('POST /:id/retry treats empty model/modelId override as "keep original" rather than clobbering with ""', async () => {
    jobStore.set('j-clear', {
      id: 'j-clear', kind: 'image', owner: null, status: 'failed',
      params: { prompt: 'cat', modelId: 'sdxl-base', steps: 30 },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-clear/retry')
      .send({ params: { modelId: '   ', steps: 40 } });
    expect(r.status).toBe(200);
    const call = stubs.enqueueJob.mock.calls[0][0];
    // modelId stays at the original — empty/whitespace override drops out.
    expect(call.params.modelId).toBe('sdxl-base');
    expect(call.params.steps).toBe(40);
  });

  it('POST /:id/retry hands a federated job back to enqueueJob with its marker intact', async () => {
    // The retry route deliberately does NOT special-case a federated job:
    // enqueueJob re-normalizes anything carrying a marker into the
    // downgrade-safe shape (#4683), so the override the user typed — which
    // never reached the peer anyway, the remote executor renders from
    // `remoteMedia.request` — cannot restore a locally-renderable job.
    const remoteMedia = {
      wireVersion: 1,
      peerId: '00000000-0000-4000-8000-0000000004f1',
      request: { kind: 'image', engine: 'local', modelId: 'dev', prompt: 'a lighthouse at dusk' },
    };
    jobStore.set('j-remote', {
      id: 'j-remote', kind: 'image', owner: null, status: 'failed',
      params: { prompt: '', modelId: null, pythonPath: null, width: 512, remoteMedia },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-remote/retry')
      .send({ params: { prompt: 'something else', modelId: 'sdxl-base' } });
    expect(r.status).toBe(200);
    const { params } = stubs.enqueueJob.mock.calls[0][0];
    expect(params.remoteMedia.request).toEqual(remoteMedia.request);
    expect(params.remoteMedia.peerId).toBe(remoteMedia.peerId);
    expect(params.width).toBe(512);
  });

  it('POST /:id/retry clears the marker run state so a CANCELED federated render can actually re-run', async () => {
    // `cancelRequested` describes the finished attempt. Inherited, it makes the
    // remote executor's preflight abort the retry on its first line — and rides
    // along again on every further retry, so the render could never be re-run.
    // `reconcile` is "recover the provider job for this Idempotency-Key"; the
    // retry gets a fresh queue id, which IS the key, so there is nothing to
    // recover and it must submit instead of skipping preflight.
    jobStore.set('j-canceled', {
      id: 'j-canceled', kind: 'image', owner: null, status: 'canceled',
      params: {
        prompt: '', modelId: null, pythonPath: null,
        remoteMedia: {
          wireVersion: 1,
          peerId: '00000000-0000-4000-8000-0000000004f1',
          cancelRequested: true,
          reconcile: true,
          request: { kind: 'image', engine: 'local', modelId: 'dev', prompt: 'a lighthouse at dusk' },
        },
      },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-canceled/retry').send({});
    expect(r.status).toBe(200);
    const { params } = stubs.enqueueJob.mock.calls[0][0];
    expect(params.remoteMedia.cancelRequested).toBe(false);
    expect(params.remoteMedia.reconcile).toBe(false);
    // Everything that identifies the render survives.
    expect(params.remoteMedia.peerId).toBe('00000000-0000-4000-8000-0000000004f1');
    expect(params.remoteMedia.request.prompt).toBe('a lighthouse at dusk');
  });

  it('POST /:id/retry survives a corrupt null marker instead of 500ing', async () => {
    // `isRemoteMediaJob` gates on presence, not truthiness — a hand-edited
    // media-jobs.json (or a peer-merged record) can hold `remoteMedia: null`
    // and still be classified as routed. The queue's remote module is where a
    // malformed marker fails closed; the retry route must not crash first.
    jobStore.set('j-null-marker', {
      id: 'j-null-marker', kind: 'image', owner: null, status: 'failed',
      params: { prompt: '', modelId: null, remoteMedia: null },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-null-marker/retry').send({});
    expect(r.status).toBe(200);
    const { params } = stubs.enqueueJob.mock.calls[0][0];
    expect(params.remoteMedia).toEqual({ cancelRequested: false, reconcile: false });
  });

  it('POST /:id/retry leaves a local job\'s params alone', async () => {
    // Bypass probe for the marker reset above: a training job carrying a stray
    // marker has no federated contract, so it must keep the local path.
    jobStore.set('j-training', {
      id: 'j-training', kind: 'training', owner: null, status: 'failed',
      params: { runId: 'run-1', runtime: 'mflux', remoteMedia: { wireVersion: 1, cancelRequested: true } },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-training/retry').send({});
    expect(r.status).toBe(200);
    const { params } = stubs.enqueueJob.mock.calls[0][0];
    expect(params.remoteMedia.cancelRequested).toBe(true);
  });

  it('POST /:id/retry accepts the editable video generation controls', async () => {
    jobStore.set('j-video-edit', {
      id: 'j-video-edit', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'old', modelId: 'video-model', width: 768, height: 512 },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-video-edit/retry')
      .send({ params: {
        prompt: 'new', negativePrompt: 'blur', modelId: 'other-model',
        width: 1024, height: 576, numFrames: 121, fps: 24, steps: 25,
        guidanceScale: 3, seed: 42, imageStrength: 0.5, tiling: 'spatial',
        disableAudio: true, textEncoderId: 'stock', chunks: 2,
        chunkPrompts: ['opening', 'climax'], contextFrames: 12,
      } });
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob).toHaveBeenCalledWith({
      kind: 'video', owner: null,
      params: {
        prompt: 'new', negativePrompt: 'blur', modelId: 'other-model',
        width: 1024, height: 576, numFrames: 121, fps: 24, steps: 25,
        guidanceScale: 3, seed: 42, imageStrength: 0.5, tiling: 'spatial',
        disableAudio: true, textEncoderId: 'stock', chunks: 2,
        chunkPrompts: ['opening', 'climax'], contextFrames: 12, retryOf: ['j-video-edit'],
        continuation: { requestedStrategy: 'auto', effectiveStrategy: 'window', contextFrames: 12,
          actualHistoryFrames: null, runtime: 'ltx25', capability: true, backendPin: null, unavailableReason: null },
      },
    });
  });

  it('POST /:id/retry preserves explicit continuation changes and the offered 73-frame window', async () => {
    const originalJob = {
      id: 'example-continuation-retry', kind: 'video', status: 'failed',
      params: { modelId: 'example-ltx', prompt: 'Example motion', chunks: 3, continuityStrategy: 'window', contextFrames: 22,
        continuation: { runtime: 'ltx25', requestedStrategy: 'window', effectiveStrategy: 'window', contextFrames: 22,
          actualHistoryFrames: 22, capability: true, hops: [{ startFrame: 0, endFrameExclusive: 22 }] } },
    };
    jobStore.set(originalJob.id, originalJob);
    validateVideoRetryParams.mockResolvedValueOnce({ runtime: 'minimax_h3' });
    const app = makeApp();
    const frame = await request(app).post('/api/media-jobs/example-continuation-retry/retry')
      .send({ params: { modelId: 'example-h3', continuityStrategy: 'frame', contextFrames: 0 } });
    expect(frame.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params).toMatchObject({ continuityStrategy: 'frame', contextFrames: 0 });
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params.continuation).toMatchObject({
      runtime: 'minimax_h3', requestedStrategy: 'frame', effectiveStrategy: 'frame', actualHistoryFrames: 0, capability: false,
    });
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params.continuation).not.toHaveProperty('hops');

    jobStore.set(originalJob.id, originalJob);
    validateVideoRetryParams.mockResolvedValueOnce({ runtime: 'ltx25' });
    const window = await request(app).post('/api/media-jobs/example-continuation-retry/retry')
      .send({ params: { continuityStrategy: 'window', contextFrames: 73 } });
    expect(window.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params).toMatchObject({ continuityStrategy: 'window', contextFrames: 73 });
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params.continuation).toMatchObject({
      runtime: 'ltx25', requestedStrategy: 'window', effectiveStrategy: 'window', contextFrames: 73, actualHistoryFrames: null,
    });

    jobStore.set(originalJob.id, originalJob);
    stubs.enqueueJob.mockClear();
    const invalid = await request(app).post('/api/media-jobs/example-continuation-retry/retry')
      .send({ params: { continuityStrategy: 'unverified' } });
    expect(invalid.status).toBe(400);
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });

  // #4875 — resolveVideoSampler ranks a speed profile ABOVE explicit
  // steps/guidanceScale, so without a clear path a retry that edits Steps on a
  // profiled job would run at the profile's schedule and silently ignore it.
  it('POST /:id/retry can drop a speed profile so an edited sampler takes effect', async () => {
    jobStore.set('j-video-profile', {
      id: 'j-video-profile', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'old', modelId: 'ltx25_mlx_q8', speedProfileId: 'fast', steps: 8 },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-video-profile/retry')
      .send({ params: { speedProfileId: null, steps: 20 } });
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params)
      .toEqual({ prompt: 'old', modelId: 'ltx25_mlx_q8', steps: 20, retryOf: ['j-video-profile'] });
  });

  it('POST /:id/retry can switch a speed profile, and inherits it when untouched', async () => {
    jobStore.set('j-video-keep', {
      id: 'j-video-keep', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'old', speedProfileId: 'fast' },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-video-keep/retry')
      .send({ params: { prompt: 'new' } });
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params.speedProfileId).toBe('fast');
  });

  it('reads and retries a historical video job with retired settings', async () => {
    const parameters = { modelId: 'ltx25_mlx_q8', width: 512, height: 512, numFrames: 121, fps: 24, steps: 20 };
    const historicalJob = {
      id: 'historical-video', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'old', modelId: 'ltx25_mlx_q8', draftDecode: 'draft' },
      videoExecution: { version: 1, preparedAt: '2026-10-26T00:00:00.000Z', seed: 7, parameters: { ...parameters, draftDecode: 'draft' } },
    };
    jobStore.set(historicalJob.id, historicalJob);
    const app = makeApp();

    const read = await request(app).get('/api/media-jobs/historical-video');
    expect(read.status).toBe(200);
    expect(read.body.params).toEqual({ prompt: 'old', modelId: 'ltx25_mlx_q8' });
    expect(read.body.videoExecution.parameters).toEqual(parameters);

    const retry = await request(app).post('/api/media-jobs/historical-video/retry')
      .send({ params: { prompt: 'new' } });
    expect(retry.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params).toMatchObject({ prompt: 'new', modelId: 'ltx25_mlx_q8' });
  });

  it('POST /:id/retry carries a changed memory request to enqueue and inherits unrelated params', async () => {
    jobStore.set('memory-retry', {
      id: 'memory-retry', kind: 'video', status: 'failed', owner: null,
      params: { prompt: 'an invented retry', mode: 'extend', streamingMode: 'resident', steps: 20, pythonPath: '/private/python' },
    });
    const response = await request(makeApp()).post('/api/media-jobs/memory-retry/retry')
      .send({ params: { streamingMode: 'stream' } });
    expect(response.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params).toEqual({
      prompt: 'an invented retry', mode: 'extend', streamingMode: 'stream', steps: 20, pythonPath: '/private/python', retryOf: ['memory-retry'],
    });
  });

  it('POST /:id/retry inherits an untouched memory request and clears it on Auto or null', async () => {
    for (const overrides of [{}, { streamingMode: null }, { streamingMode: 'auto' }]) {
      jobStore.set('memory-retry', {
        id: 'memory-retry', kind: 'video', status: 'failed', owner: null,
        params: { prompt: 'an invented retry', streamingMode: 'resident', steps: 20 },
      });
      const response = await request(makeApp()).post('/api/media-jobs/memory-retry/retry')
        .send({ params: overrides });
      expect(response.status).toBe(200);
      expect(stubs.enqueueJob.mock.calls.at(-1)[0].params).toEqual({
        prompt: 'an invented retry', steps: 20, retryOf: ['memory-retry'],
        ...(Object.hasOwn(overrides, 'streamingMode') ? {} : { streamingMode: 'resident' }),
      });
    }
  });

  it('POST /:id/retry refuses malformed memory overrides before enqueue', async () => {
    jobStore.set('memory-retry', {
      id: 'memory-retry', kind: 'video', status: 'failed',
      params: { prompt: 'an invented retry', streamingMode: 'resident' },
    });
    for (const streamingMode of ['unknown', '', false]) {
      const response = await request(makeApp()).post('/api/media-jobs/memory-retry/retry')
        .send({ params: { streamingMode } });
      expect(response.status).toBe(400);
    }
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry clears resettable numeric video controls with null', async () => {
    jobStore.set('j-video-clear', {
      id: 'j-video-clear', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'old', steps: 25, seed: 42, guidanceScale: 3, imageStrength: 0.5 },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-video-clear/retry')
      .send({ params: { steps: null, seed: null, guidanceScale: null, imageStrength: null } });
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params).toEqual({ prompt: 'old', retryOf: ['j-video-clear'] });
  });

  it('GET /:id surfaces the Codex reasoning effort a job used (allowlisted)', async () => {
    jobStore.set('j-eff', {
      id: 'j-eff', kind: 'image', owner: null, status: 'failed',
      params: { prompt: 'cat', mode: 'codex', model: 'gpt-5.6-luna', effort: 'high' },
    });
    const r = await request(makeApp()).get('/api/media-jobs/j-eff');
    expect(r.status).toBe(200);
    expect(r.body.params.effort).toBe('high');
  });

  it.each([
    ['test-flux3', { negativePrompt: 'blur' }, 'FLUX3_INPUT_UNSUPPORTED'],
    ['test-flux3', { width: 1040 }, 'FLUX3_INPUT_UNSUPPORTED'],
    ['test-minimax', { negativePrompt: 'blur' }, 'MINIMAX_H3_IMAGE_INPUT_UNSUPPORTED'],
    ['test-minimax', { steps: 8 }, 'MINIMAX_H3_IMAGE_INPUT_UNSUPPORTED'],
    ['test-moss', { height: 1040 }, 'MOSS_INPUT_UNSUPPORTED'],
  ])('preserves the archived %s attempt when retry inputs are invalid: %j', async (modelId, overrides, code) => {
    const params = { mode: 'local', modelId, width: 1024, height: 1024, prompt: 'A lighthouse' };
    const job = { id: 'invalid-retry', kind: 'image', status: 'failed', params };
    jobStore.set(job.id, job);
    for (const path of ['retry/preview', 'retry']) {
      const rejected = await request(makeApp()).post(`/api/media-jobs/${job.id}/${path}`).send({ params: overrides });
      expect([rejected.status, rejected.body.code]).toEqual([400, code]);
    }
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
    expect(stubs.removeArchivedJob).not.toHaveBeenCalled();
    expect(jobStore.get(job.id)).toEqual(job);
  });

  it.each([
    ['edited prompt', 'ideogram/v4.0', 'a fox', { prompt: 'x'.repeat(2049) }],
    ['model-only switch', 'higgsfield-ai/soul/v2/standard', 'x'.repeat(2049), { model: 'ideogram/v4.0' }],
    ['stored prompt', 'ideogram/v4.0', 'x'.repeat(2049), {}],
  ])('checks the complete Higgsfield request for an over-limit %s', async (_case, model, prompt, overrides) => {
    const params = { mode: 'higgsfield', model, prompt, width: 1024, height: 1024 };
    const job = { id: 'higgsfield-retry', kind: 'image', status: 'failed', params };
    jobStore.set(job.id, job);
    for (const path of ['retry/preview', 'retry']) {
      const rejected = await request(makeApp()).post(`/api/media-jobs/${job.id}/${path}`).send({ params: overrides });
      expect(rejected.status).toBe(400);
      expect(rejected.body.error).toMatch(/2048 characters \(sent text is 2049\)/);
    }
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
    expect(stubs.removeArchivedJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry preserves an explicit Codex effort on a plain retry', async () => {
    jobStore.set('j-eff-keep', {
      id: 'j-eff-keep', kind: 'image', owner: null, status: 'failed',
      params: { prompt: 'cat', mode: 'codex', model: 'gpt-5.6-luna', effort: 'high' },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-eff-keep/retry').send({});
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params.effort).toBe('high');
  });

  it('POST /:id/retry pins a new Codex effort when overridden', async () => {
    jobStore.set('j-eff-pin', {
      id: 'j-eff-pin', kind: 'image', owner: null, status: 'failed',
      params: { prompt: 'cat', mode: 'codex', effort: 'low' },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-eff-pin/retry')
      .send({ params: { effort: 'medium' } });
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params.effort).toBe('medium');
  });

  it('POST /:id/retry resets Codex effort to the default when the clear sentinel is sent', async () => {
    jobStore.set('j-eff-clear', {
      id: 'j-eff-clear', kind: 'image', owner: null, status: 'failed',
      params: { prompt: 'cat', mode: 'codex', model: 'gpt-5.6-luna', effort: 'high' },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-eff-clear/retry')
      .send({ params: { effort: 'default' } });
    expect(r.status).toBe(200);
    const call = stubs.enqueueJob.mock.calls[0][0];
    // The key is DROPPED (not set to the sentinel or to undefined) so codex.js's
    // CODEX_IMAGEGEN_DEFAULT_EFFORT fallback takes over.
    expect('effort' in call.params).toBe(false);
    // other params are untouched by the clear
    expect(call.params.model).toBe('gpt-5.6-luna');
  });

  it('POST /:id/retry rejects an invalid Codex effort override', async () => {
    jobStore.set('j-eff-bad', {
      id: 'j-eff-bad', kind: 'image', owner: null, status: 'failed',
      params: { prompt: 'cat', mode: 'codex' },
    });
    const r = await request(makeApp())
      .post('/api/media-jobs/j-eff-bad/retry')
      .send({ params: { effort: 'turbo' } });
    expect(r.status).toBe(400);
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry rejects override fields outside the whitelist', async () => {
    jobStore.set('j-bad', {
      id: 'j-bad', kind: 'image', owner: null, status: 'failed',
      params: { prompt: 'x', mode: 'codex' },
    });
    // pythonPath is not in the override schema; zod strips unknown keys, so
    // the enqueue should still happen but pythonPath must NOT have leaked
    // through.
    const r = await request(makeApp())
      .post('/api/media-jobs/j-bad/retry')
      .send({ params: { prompt: 'x', pythonPath: '/tmp/evil' } });
    expect(r.status).toBe(200);
    const call = stubs.enqueueJob.mock.calls[0][0];
    expect(call.params.pythonPath).toBeUndefined();
  });

  it('POST /:id/retry 409s with JOB_RETRY_TEMP_UPLOAD when the job referenced an uploadedTempPath', async () => {
    jobStore.set('j-up', {
      id: 'j-up', kind: 'video', owner: null, status: 'completed',
      params: { prompt: 'foo', uploadedTempPath: '/data/uploads/staged-1.png' },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-up/retry').send({});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('JOB_RETRY_TEMP_UPLOAD');
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry rejects retries that referenced uploadedTempPaths (array) or audioFilePath', async () => {
    jobStore.set('j-paths', {
      id: 'j-paths', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'x', uploadedTempPaths: ['/data/uploads/a.png'] },
    });
    jobStore.set('j-audio', {
      id: 'j-audio', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'x', audioFilePath: '/data/uploads/a.wav' },
    });
    const app = makeApp();
    const r1 = await request(app).post('/api/media-jobs/j-paths/retry').send({});
    const r2 = await request(app).post('/api/media-jobs/j-audio/retry').send({});
    expect(r1.status).toBe(409);
    expect(r1.body.code).toBe('JOB_RETRY_TEMP_UPLOAD');
    expect(r2.status).toBe(409);
    expect(r2.body.code).toBe('JOB_RETRY_TEMP_UPLOAD');
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry 409s for a masked video-erase job whose staged mask was cleaned up', async () => {
    jobStore.set('j-erase', {
      id: 'j-erase', kind: 'video-erase', owner: null, status: 'failed',
      params: { historyId: 'h1', eraseMethod: 'fal-bria', maskFilename: 'mask-1.png' },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-erase/retry').send({});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('JOB_RETRY_TEMP_UPLOAD');
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });

  it('POST /:id/retry allows retry when uploadedTempPaths is an empty array', async () => {
    jobStore.set('j-empty', {
      id: 'j-empty', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'x', uploadedTempPaths: [] },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-empty/retry').send({});
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob).toHaveBeenCalledOnce();
  });

  it('POST /:id/run-now starts a queued Codex job past the parallel limit', async () => {
    stubs.runJobNow.mockReturnValueOnce({ ok: true, status: 'running' });
    const r = await request(makeApp()).post('/api/media-jobs/j-codex/run-now').send({});
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('running');
    expect(stubs.runJobNow).toHaveBeenCalledWith('j-codex');
  });

  it('POST /:id/run-now 400s for non-Codex (GPU) jobs', async () => {
    stubs.runJobNow.mockReturnValueOnce({
      ok: false, code: 'NOT_CODEX',
      error: 'Only Codex image jobs can be run-now; GPU jobs serialize on the MLX runtime',
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-gpu/run-now').send({});
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('NOT_CODEX');
  });

  it('POST /:id/run-now 503s while server shutdown keeps the job queued (#8691)', async () => {
    stubs.runJobNow.mockReturnValueOnce({ ok: false, code: 'MEDIA_QUEUE_SHUTTING_DOWN', error: 'shutting down' });
    const r = await request(makeApp()).post('/api/media-jobs/j-codex/run-now').send({});
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('MEDIA_QUEUE_SHUTTING_DOWN');
  });

  it('POST /:id/run-now 404s for unknown / not-queued ids', async () => {
    // Default stub returns NOT_FOUND
    const r = await request(makeApp()).post('/api/media-jobs/nope/run-now').send({});
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('NOT_FOUND');
  });

  it('DELETE /failed-canceled requires an image, video or upscale kind and returns the prune result', async () => {
    const app = makeApp();
    const result = await request(app).delete('/api/media-jobs/failed-canceled?kind=image');
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ deletedIds: ['old-job'], skipped: 1 });
    expect(stubs.removeFailedCanceledJobs).toHaveBeenCalledWith({ kind: 'image' });
    const video = await request(app).delete('/api/media-jobs/failed-canceled?kind=video');
    expect(video.status).toBe(200);
    expect(stubs.removeFailedCanceledJobs).toHaveBeenCalledWith({ kind: 'video' });
    const upscale = await request(app).delete('/api/media-jobs/failed-canceled?kind=video-upscale');
    expect(upscale.status).toBe(200);
    expect(stubs.removeFailedCanceledJobs).toHaveBeenCalledWith({ kind: 'video-upscale' });
    const scoped = await request(app).delete('/api/media-jobs/failed-canceled?kind=video&projectId=proj-a');
    expect(scoped.status).toBe(200);
    expect(stubs.removeFailedCanceledJobs).toHaveBeenCalledWith({ kind: 'video', projectId: 'proj-a' });
    for (const query of ['', '?kind=training', '?kind=invalid']) {
      expect((await request(app).delete(`/api/media-jobs/failed-canceled${query}`)).status).toBe(400);
    }
    expect(stubs.removeFailedCanceledJobs).toHaveBeenCalledTimes(4);
  });

  it('DELETE /failed-canceled reports a queue storage failure', async () => {
    stubs.removeFailedCanceledJobs.mockRejectedValueOnce(new ServerError('Queue storage unavailable', {
      status: 503, code: 'MEDIA_QUEUE_PERSIST_FAILED',
    }));
    const response = await request(makeApp()).delete('/api/media-jobs/failed-canceled?kind=image');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: 'MEDIA_QUEUE_PERSIST_FAILED', error: 'Queue storage unavailable' });
  });

  it('DELETE /:id removes a terminal job from the archive', async () => {
    jobStore.set('j-old', { id: 'j-old', kind: 'image', owner: null, status: 'failed', params: {} });
    const r = await request(makeApp()).delete('/api/media-jobs/j-old');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(stubs.removeArchivedJob).toHaveBeenCalledWith('j-old');
  });

  it('DELETE /:id 409s for queued/running jobs', async () => {
    jobStore.set('j-live', { id: 'j-live', kind: 'image', owner: null, status: 'running', params: {} });
    const r = await request(makeApp()).delete('/api/media-jobs/j-live');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('JOB_NOT_TERMINAL');
    expect(stubs.removeArchivedJob).not.toHaveBeenCalled();
  });

  it('DELETE /:id refuses to remove the reservation for an uncertain peer outcome', async () => {
    jobStore.set('j-uncertain-peer', { id: 'j-uncertain-peer', kind: 'video', owner: null, status: 'failed', params: {
      remotePeerReservation: true,
      remoteMedia: { wireVersion: 1, peerId: '00000000-0000-4000-8000-0000000004f1', request: { kind: 'video' } },
    } });
    const r = await request(makeApp()).delete('/api/media-jobs/j-uncertain-peer');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('JOB_REMOTE_OUTCOME_UNCERTAIN');
    expect(stubs.removeArchivedJob).not.toHaveBeenCalled();
  });

  it('DELETE /:id 404s for unknown ids', async () => {
    const r = await request(makeApp()).delete('/api/media-jobs/nope');
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('NOT_FOUND');
  });
});

// The conditioning promise (#4874) rides a retry the same way the strength
// does. RETRY_OVERRIDE_SCHEMA STRIPS unknown keys, so a missing entry there
// would silently re-render an anchored clip under the original job's Inspire
// label instead of failing loudly — which is why this is asserted, not assumed.
describe('POST /:id/retry — i2v reference mode overrides (#4874)', () => {
  const seed = (i2vReferenceMode) => {
    jobStore.set('j-ref-mode', {
      id: 'j-ref-mode', kind: 'video', owner: null, status: 'failed',
      params: {
        prompt: 'a fox', modelId: 'ltx25_mlx_q8', mode: 'image',
        sourceImagePath: '/mock/uploads/frame.png',
        ...(i2vReferenceMode ? { i2vReferenceMode } : {}),
      },
    });
  };

  beforeEach(() => {
    jobStore.clear();
    vi.clearAllMocks();
  });

  it('carries an inspire override into the retried params', async () => {
    seed(null);
    const r = await request(makeApp()).post('/api/media-jobs/j-ref-mode/retry')
      .send({ params: { i2vReferenceMode: 'inspire' } });
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params.i2vReferenceMode).toBe('inspire');
  });

  it('drops the key entirely on a null clear rather than persisting a default', async () => {
    seed('inspire');
    const r = await request(makeApp()).post('/api/media-jobs/j-ref-mode/retry')
      .send({ params: { i2vReferenceMode: null } });
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params).not.toHaveProperty('i2vReferenceMode');
  });

  it('inherits the original promise when the retry overrides nothing', async () => {
    seed('inspire');
    const r = await request(makeApp()).post('/api/media-jobs/j-ref-mode/retry').send({});
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls[0][0].params.i2vReferenceMode).toBe('inspire');
  });

  // A grok job skips validateVideoRetryParams entirely (its `mode` is the
  // cloud-dispatch discriminator, not a semantic mode), so the gate has to be
  // stated on that branch too — otherwise the override merges through unchecked
  // and grok anchors the image regardless.
  it('rejects a loose reference on a grok retry, which skips the local validator', async () => {
    jobStore.set('j-ref-grok', {
      id: 'j-ref-grok', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'a fox', mode: 'grok', videoMode: 'image' },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-ref-grok/retry')
      .send({ params: { i2vReferenceMode: 'inspire' } });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('I2V_REFERENCE_MODE_UNSUPPORTED');
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });

  it('still retries a grok job that leaves the reference mode alone', async () => {
    jobStore.set('j-ref-grok-ok', {
      id: 'j-ref-grok-ok', kind: 'video', owner: null, status: 'failed',
      params: { prompt: 'a fox', mode: 'grok', videoMode: 'image' },
    });
    const r = await request(makeApp()).post('/api/media-jobs/j-ref-grok-ok/retry').send({});
    expect(r.status).toBe(200);
    expect(stubs.enqueueJob).toHaveBeenCalled();
  });

  it('rejects an unknown reference mode instead of stripping it', async () => {
    seed(null);
    const r = await request(makeApp()).post('/api/media-jobs/j-ref-mode/retry')
      .send({ params: { i2vReferenceMode: 'inspiration' } });
    expect(r.status).toBe(400);
    expect(stubs.enqueueJob).not.toHaveBeenCalled();
  });
});

it('projects local holds on the array list and validates explicit resume', async () => {
  const holdId = '00000000-0000-4000-8000-000000000001';
  jobStore.clear();
  jobStore.set('held-job', { id: 'held-job', kind: 'video', status: 'queued', params: {}, hold: {
    id: holdId, modelId: 'example-mlx', runtime: 'mlx_video', classification: 'runtimeerror',
    cause: 'shader failed', heldAt: '2026-09-05T00:00:00.000Z', heldJobCount: 1, workerOnly: 'private',
  } });
  const app = makeApp();
  const list = await request(app).get('/api/media-jobs');
  expect(Array.isArray(list.body)).toBe(true);
  expect(list.body[0]).toMatchObject({ status: 'queued', hold: { id: holdId, cause: 'shader failed', heldJobCount: 1 } });
  expect(list.body[0].hold.workerOnly).toBeUndefined();
  const detail = await request(app).get('/api/media-jobs/held-job');
  expect(detail.body.hold).toEqual(list.body[0].hold);
  jobStore.clear();
  stubs.listVideoHolds.mockReturnValue([{ ...list.body[0].hold, heldJobCount: 0 }]);
  const holds = await request(app).get('/api/media-jobs/holds');
  expect(holds.body).toEqual([{ ...list.body[0].hold, heldJobCount: 0 }]);
  stubs.resumeVideoHold.mockResolvedValue(true);
  expect((await request(app).post(`/api/media-jobs/holds/${holdId}/resume`).send({})).body).toEqual({ resumed: true });
  expect(stubs.resumeVideoHold).toHaveBeenLastCalledWith(holdId);
  expect((await request(app).post('/api/media-jobs/holds/invalid/resume').send({})).status).toBe(400);
  expect((await request(app).post(`/api/media-jobs/holds/${holdId}/resume`).send({ retry: true })).status).toBe(400);
  stubs.resumeVideoHold.mockResolvedValue(false);
  expect((await request(app).post(`/api/media-jobs/holds/${holdId}/resume`).send({})).status).toBe(404);
});


describe('image profile retry contracts', () => {
  beforeEach(() => { jobStore.clear(); vi.clearAllMocks(); });
  it('changes finishing on the saved source, rejects photography changes and invalidates it for effective generation changes', async () => {
    const profile = naturalUniverseVisualProfile();
    const source = { filename: 'example-source.png' };
    jobStore.set('profile-retry', { id: 'profile-retry', kind: 'image', status: 'failed', params: { mode: 'codex', effort: 'high', prompt: 'Example', visualProfile: profile, visualProfileSource: source } });
    const original = jobStore.get('profile-retry');
    const app = makeApp();
    const finishing = { ...profile, finishing: { ...profile.finishing, mode: 'save' } };
    const result = await request(app).post('/api/media-jobs/profile-retry/retry').send({ params: { visualProfile: finishing } });
    expect(result.status).toBe(200);
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params).toMatchObject({ visualProfile: finishing, visualProfileSource: source });
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params.visualProfileRevision).toMatch(/^[a-f0-9]{64}$/);
    jobStore.set('profile-retry', original);
    const changed = { ...profile, generation: { ...profile.generation, lighting: 'Different light' } };
    expect((await request(app).post('/api/media-jobs/profile-retry/retry').send({ params: { visualProfile: changed } })).status).toBe(409);
    expect((await request(app).post('/api/media-jobs/profile-retry/retry').send({ params: { visualProfileSource: source } })).status).toBe(400);
    expect((await request(app).post('/api/media-jobs/profile-retry/retry').send({ params: { effort: 'default' } })).status).toBe(200);
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params).not.toHaveProperty('visualProfileSource');
    expect(stubs.enqueueJob.mock.calls.at(-1)[0].params).not.toHaveProperty('effort');
  });
});

describe('media prompt examination source persistence', () => {
  const result = { imagePrompt: 'Snowy peak', videoPrompt: 'Clouds pass overhead' };
  const requestImage = { sourceKind: 'image', filename: 'asset.png', providerId: 'vision', targets: ['image', 'video'] };
  const requestVideo = { sourceKind: 'video', videoId: 'video-1', providerId: 'vision', targets: ['video'] };
  beforeEach(() => {
    vi.resetAllMocks();
    promptMocks.analyze.mockResolvedValue(result);
    promptMocks.native.mockResolvedValue(result);
    promptMocks.saveExamination.mockResolvedValue({ id: 'exam-1' });
    promptMocks.image.mockResolvedValue({ filename: 'asset.png', prompt: result.imagePrompt });
    promptMocks.video.mockResolvedValue({ id: 'video-1', prompt: result.videoPrompt });
    promptMocks.getVideo.mockResolvedValue({ id: 'video-1', filename: 'clip.mp4' });
    promptMocks.history.mockResolvedValue([{ id: 'video-1', filename: 'clip.mp4' }]);
  });
  it('saves the matching image prompt via the atomic missing-only writer and returns its exact source', async () => {
    const r = await request(makeApp()).post('/api/media-jobs/prompt-from-media').send(requestImage);
    expect(r.status).toBe(200);
    expect(promptMocks.image).toHaveBeenCalledExactlyOnceWith('asset.png', 'Snowy peak', { onlyIfMissing: true });
    expect(promptMocks.video).not.toHaveBeenCalled();
    expect(r.body.assetPromptSaved).toEqual({ kind: 'image', filename: 'asset.png', prompt: 'Snowy peak' });
    expect(r.body.examinationId).toBe('exam-1');
  });
  it('respects an existing or concurrently edited prompt and does not substitute the wrong target', async () => {
    promptMocks.image.mockResolvedValue(null);
    const r = await request(makeApp()).post('/api/media-jobs/prompt-from-media').send(requestImage);
    expect(r.body.assetPromptSaved).toBeNull();
    await request(makeApp()).post('/api/media-jobs/prompt-from-media').send({ ...requestImage, targets: ['video'] });
    expect(promptMocks.image).toHaveBeenCalledTimes(1);
    expect(promptMocks.video).not.toHaveBeenCalled();
  });
  it('captures the canonical video filename and saves the video prompt, including native-video analysis', async () => {
    const regular = await request(makeApp()).post('/api/media-jobs/prompt-from-media').send(requestVideo);
    expect(regular.status).toBe(200);
    expect(promptMocks.video).toHaveBeenCalledWith('video-1', result.videoPrompt, { onlyIfMissing: true, expectedFilename: 'clip.mp4' });
    expect(regular.body.assetPromptSaved).toEqual({ kind: 'video', id: 'video-1', filename: 'clip.mp4', prompt: result.videoPrompt });
    expect(promptMocks.saveExamination).toHaveBeenCalledWith({ sourceKind: 'video', filename: 'clip.mp4', videoId: 'video-1' }, result);
    const native = await request(makeApp()).post('/api/media-jobs/prompt-from-media/native-video').send({
      sourceKind: 'video', filename: 'clip.mp4', targets: ['video'], cloudMediaConsent: true,
    });
    expect(native.status).toBe(200);
    expect(native.body.assetPromptSaved).toEqual(regular.body.assetPromptSaved);
    expect(promptMocks.video).toHaveBeenCalledTimes(2);
    expect(promptMocks.image).not.toHaveBeenCalled();
  });
  it('never writes upload-only media and preserves examination history on an asset edit failure', async () => {
    const uploaded = await request(makeApp()).post('/api/media-jobs/prompt-from-media').send({ ...requestImage, sourceKind: 'upload' });
    expect(uploaded.body.assetPromptSaved).toBeNull();
    expect(promptMocks.image).not.toHaveBeenCalled();
    promptMocks.image.mockRejectedValue(new Error('disk unavailable'));
    const failed = await request(makeApp()).post('/api/media-jobs/prompt-from-media').send(requestImage);
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ examinationId: 'exam-1', imagePrompt: result.imagePrompt, assetPromptSaved: null, assetPromptSaveError: expect.any(String) });
  });
});
