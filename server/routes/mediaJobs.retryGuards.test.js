import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { naturalUniverseVisualProfile } from '../lib/universe/universeVisualProfile.js';

// Retry admission guards of server/services/mediaJobRetry/retryJob.js through the
// real router and the real retry builder: billing (Topaz), integrity (gallery
// upscale / clip inputs / photography direction) and parameter sanitization.
// Only the queue is stubbed so the archived job and enqueued params are observable.
const jobStore = new Map();
const enqueueJob = vi.fn(() => ({ jobId: 'new-job', position: 1, status: 'queued' }));
const removeArchivedJob = vi.fn((id) => jobStore.delete(id));
vi.mock('../services/mediaJobQueue/index.js', () => ({
  JOB_KINDS: ['video', 'image', 'video-upscale'],
  JOB_STATUSES: ['queued', 'running', 'completed', 'failed', 'canceled'],
  MEDIA_QUEUE_SHUTTING_DOWN: 'MEDIA_QUEUE_SHUTTING_DOWN',
  listJobs: () => Array.from(jobStore.values()),
  listQueueJobs: () => [],
  getJob: (id) => jobStore.get(id) || null,
  enqueueJob: (...args) => enqueueJob(...args),
  cancelJob: vi.fn(),
  cancelQueuedJobs: vi.fn(),
  runJobNow: vi.fn(),
  removeArchivedJob: (...args) => removeArchivedJob(...args),
  resumeVideoHold: vi.fn(),
  listVideoHolds: () => [],
}));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('../services/videoGen/prepareParams.js', () => ({
  validateVideoRetryParams: vi.fn(() => ({ runtime: 'ltx25' })),
}));

const mediaJobsRouter = (await import('./mediaJobs.js')).default;

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/media-jobs', mediaJobsRouter);
  app.use(errorMiddleware);
  return app;
};
const seedJob = (id, kind, params, status = 'failed') => {
  const job = { id, kind, owner: null, status, params };
  jobStore.set(id, job);
  return structuredClone(job);
};
const post = (id, path, params) => request(makeApp()).post(`/api/media-jobs/${id}${path}`).send(params ? { params } : {});
const enqueuedParams = () => enqueueJob.mock.calls.at(-1)[0].params;

describe('retry admission guards', () => {
  beforeEach(() => {
    jobStore.clear();
    vi.clearAllMocks();
  });

  // The rejection must leave the archive row and the queue untouched on both routes.
  async function expectRejected(id, original, params, status, code) {
    for (const path of ['/retry', '/retry/preview']) {
      const res = await post(id, path, params);
      expect(res.status, path).toBe(status);
      expect(res.body.code, path).toBe(code);
    }
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(removeArchivedJob).not.toHaveBeenCalled();
    expect(jobStore.get(id)).toEqual(original);
  }

  it('refuses a paid Topaz upscale retry until a fresh quote is requested', async () => {
    const original = seedJob('j-topaz', 'video-upscale', { mode: 'topaz', sourceVideoPath: '/gallery/clip.mp4' }, 'completed');
    await expectRejected('j-topaz', original, undefined, 409, 'TOPAZ_REQUOTE_REQUIRED');
  });

  it('refuses any override on a realesrgan gallery upscale but re-enqueues it untouched', async () => {
    const original = seedJob('j-esrgan', 'image', { mode: 'realesrgan', sourceImagePath: '/gallery/a.png' });
    await expectRejected('j-esrgan', original, { width: 512 }, 400, 'VALIDATION_ERROR');
    await expectRejected('j-esrgan', original, { prompt: 'other' }, 400, 'VALIDATION_ERROR');
    expect((await post('j-esrgan', '/retry')).status).toBe(200);
    expect(enqueuedParams()).toEqual({ ...original.params, retryOf: ['j-esrgan'] });
  });

  describe.each([
    ['extension', { direction: 'after', sourceFilename: 'source.mp4' }, 'CLIP_EXTENSION_RETRY_INPUT'],
    ['refinement', { sourceFilename: 'source.mp4', strength: 0.5 }, 'CLIP_REFINEMENT_RETRY_INPUT'],
  ])('%s clip', (field, value, code) => {
    const baseParams = () => ({ prompt: 'a kite', mode: 'ltx', width: 768, height: 512, seed: 7, [field]: value });

    it('refuses non-prompt input changes', async () => {
      const original = seedJob('j-clip', 'video', baseParams());
      await expectRejected('j-clip', original, { width: 1024 }, 400, code);
      await expectRejected('j-clip', original, { prompt: 'a kite', seed: 8 }, 400, code);
    });

    it('lets a prompt edit and an unchanged value through', async () => {
      seedJob('j-clip', 'video', baseParams());
      const res = await post('j-clip', '/retry', { prompt: 'a bird', width: 768 });
      expect(res.status).toBe(200);
      expect(enqueuedParams()).toMatchObject({ ...baseParams(), prompt: 'a bird' });
    });
  });

  it('rejects changed photography direction but keeps the saved source for a finishing-only change', async () => {
    const profile = naturalUniverseVisualProfile();
    const source = { filename: 'example-source.png' };
    const original = seedJob('j-profile', 'image', { mode: 'codex', prompt: 'Example', visualProfile: profile, visualProfileSource: source });
    const changed = { ...profile, generation: { ...profile.generation, lighting: 'Different light' } };
    await expectRejected('j-profile', original, { visualProfile: changed }, 409, 'VISUAL_PROFILE_GENERATION_CHANGED');
    const finishing = { ...profile, finishing: { ...profile.finishing, mode: 'save' } };
    expect((await post('j-profile', '/retry', { visualProfile: finishing })).status).toBe(200);
    expect(enqueuedParams()).toMatchObject({ visualProfile: finishing, visualProfileSource: source });
  });

  it('refuses a caller-supplied saved finish source', async () => {
    const original = seedJob('j-source', 'image', { mode: 'codex', prompt: 'Example' });
    await expectRejected('j-source', original, { visualProfileSource: { filename: 'x.png' } }, 400, 'VALIDATION_ERROR');
  });

  it('drops the effort key and the saved source on the clear sentinel instead of forwarding it', async () => {
    const source = { filename: 'example-source.png' };
    const original = seedJob('j-effort', 'image', { mode: 'codex', model: 'gpt-5.6-luna', prompt: 'Example', effort: 'high', visualProfileSource: source });
    const res = await post('j-effort', '/retry', { effort: 'default' });
    expect(res.status).toBe(200);
    const params = enqueuedParams();
    expect(params).not.toHaveProperty('effort');
    expect(params).not.toHaveProperty('visualProfileSource');
    expect(Object.values(params)).not.toContain('default');
    expect(params).toMatchObject({ model: 'gpt-5.6-luna', prompt: 'Example' });
    expect(original.params.effort).toBe('high');
  });

  it('keeps the saved source when the sentinel clears an effort that was never set', async () => {
    const source = { filename: 'example-source.png' };
    seedJob('j-no-effort', 'image', { mode: 'codex', prompt: 'Example', visualProfileSource: source });
    expect((await post('j-no-effort', '/retry', { effort: 'default' })).status).toBe(200);
    expect(enqueuedParams()).toMatchObject({ visualProfileSource: source });
    expect(enqueuedParams()).not.toHaveProperty('effort');
  });

  it('never inherits a one-off quiet-hours bypass from the archived job', async () => {
    seedJob('j-bypass', 'image', { mode: 'codex', prompt: 'Example', bypassGpuQuietHours: true });
    expect((await post('j-bypass', '/retry')).status).toBe(200);
    expect(enqueuedParams()).not.toHaveProperty('bypassGpuQuietHours');
    expect(enqueuedParams()).toMatchObject({ prompt: 'Example', mode: 'codex' });
    expect(removeArchivedJob).toHaveBeenCalledWith('j-bypass');
  });
});
