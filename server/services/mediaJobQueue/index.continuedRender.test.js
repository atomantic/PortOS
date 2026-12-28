// mediaJobQueue suite: a hosted render that its provider accepted goes on after a restart, through the real Higgsfield
// and fal.ai upscale / object removal adapters with stubbed APIs. Shared mocks and lifecycle live in ./index.test.fixture.js.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { tempDataDir, mediaJobQueue, importFresh, persistedJobs, waitFor } from './index.test.fixture.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(),
  probeVideoGeometry: async () => ({ durationSec: 5, width: 1280, height: 720 }),
  probeVideoStreamInfo: async () => ({ width: 1280, height: 720, fps: 24, frameCount: 120 }),
  probeVideoDuration: async () => 5,
  stripMediaContainerMetadata: async (from, to) => (await import('node:fs/promises')).copyFile(from, to),
  optimizeForStreaming: async () => {},
  generateThumbnail: async (_path, id) => `${id}.jpg`,
}));
const ffmpegSteps = vi.hoisted(() => ({ renderMaskVideo: vi.fn(), finalizeEraseOutput: vi.fn(), finalizeUpscaleOutput: vi.fn() }));
vi.mock('../videoGen/eraseFfmpeg.js', () => ({
  extractSegmentVideo: vi.fn(), renderMaskVideo: ffmpegSteps.renderMaskVideo, finalizeEraseOutput: ffmpegSteps.finalizeEraseOutput,
}));
vi.mock('../videoGen/upscaleFfmpeg.js', () => ({ finalizeUpscaleOutput: ffmpegSteps.finalizeUpscaleOutput }));
// The fixture stubs the two fal.ai derived adapters; this suite runs the real ones.
vi.doUnmock('../videoGen/falUpscaleJob.js');
vi.doUnmock('../videoGen/falEraseJob.js');
vi.mock('../../lib/provider/remoteMediaJobPoll.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, pollRemoteJob: (options) => actual.pollRemoteJob({ ...options, pollIntervalMs: 5 }) };
});

const CLIP = 'https://cdn.example.com/clip.mp4';
const done = () => Response.json({ status: 'completed', video: { url: CLIP } });
const never = () => new Promise(() => {});
const jobsFile = () => join(tempDataDir, 'media-jobs.json');
const saved = (id) => persistedJobs().find((job) => job.id === id);

let api;
let outcomes;
const params = { mode: 'higgsfield', prompt: 'A dancer turns', musicVideo: { projectId: 'mv-1' } };

beforeEach(() => {
  vi.stubEnv('HIGGSFIELD_API_KEY', 'example-key');
  api = { submits: 0, cancels: 0, status: never, clip: () => new Response('clip'), cancel: () => new Response(null, { status: 202 }) };
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (url === CLIP) return api.clip();
    if (url.endsWith('/status')) return api.status();
    if (url.endsWith('/cancel')) { api.cancels += 1; return api.cancel(); }
    if (api.refuseSubmit) return new Response(null, { status: 401 });
    api.submits += 1;
    return Response.json({ request_id: 'hf-1' });
  }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Boot a new process on the snapshot the last one left behind. */
async function restart(snapshot = readFileSync(jobsFile()), { beforeBoot = () => {} } = {}) {
  await importFresh();
  await beforeBoot();
  writeFileSync(jobsFile(), snapshot);
  outcomes = [];
  for (const type of ['completed', 'failed', 'canceled', 'restartFailed']) {
    mediaJobQueue.mediaJobEvents.on(type, (job) => outcomes.push([type, job.id]));
  }
  await mediaJobQueue.initMediaJobQueue();
  mediaJobQueue.resumeMediaJobCompletions();
}

async function acceptThenRestart(status, { beforeBoot = () => {} } = {}) {
  const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
  await waitFor(() => saved(jobId)?.remoteRequest);
  // The id and the time that spend is counted from are one write.
  expect(saved(jobId)).toMatchObject({ status: 'running', remoteSubmittedAt: expect.any(String), remoteRequest: { request: { requestId: 'hf-1' } } });
  api.status = status;
  const snapshot = readFileSync(jobsFile());
  beforeBoot();
  await restart(snapshot);
  return jobId;
}
const REFUSED_KEY = () => new Response(null, { status: 401 });
/** A render that its provider accepted and whose status check was then refused. */
async function failedButAccepted(job = {}) {
  api.status = REFUSED_KEY;
  const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'video', params, ...job });
  await settles(jobId, 'failed');
  await waitFor(() => saved(jobId)?.status === 'failed');
  return jobId;
}
async function retry(id, body = {}) {
  const { retryMediaJob } = await import('../mediaJobRetry/retryMediaJob.js');
  await waitFor(() => saved(id)?.status === 'failed');
  return retryMediaJob(mediaJobQueue.getJob(id), body);
}
const settles = (id, status) => waitFor(() => mediaJobQueue.getJob(id)?.status === status);

describe('a hosted video render accepted before a restart', () => {
  it('ends in one finished clip, one request and one cost event', async () => {
    const id = await acceptThenRestart(done);
    await settles(id, 'completed');
    expect(api.submits).toBe(1);
    // Spend is recorded from these events.
    expect(outcomes).toEqual([['completed', id]]);
    expect(readFileSync(join(tempDataDir, 'videos', `${id}.mp4`), 'utf8')).toBe('clip');
    const { loadHistory } = await import('../videoGen/history.js');
    expect(await loadHistory()).toEqual([expect.objectContaining({ id, higgsfieldRequestId: 'hf-1', prompt: 'A dancer turns' })]);
    await waitFor(() => saved(id)?.status === 'completed');
    expect(saved(id)).not.toHaveProperty('remoteRequest');
  });

  it('is not collected twice when the clip was already saved', async () => {
    const id = await acceptThenRestart(done);
    const snapshot = JSON.stringify({ jobs: [{ ...mediaJobQueue.getJob(id), status: 'running' }] });
    await settles(id, 'completed');
    api.status = () => { throw new Error('the saved clip needs no status read'); };
    await restart(snapshot);
    await settles(id, 'completed');
    const { loadHistory } = await import('../videoGen/history.js');
    expect(await loadHistory()).toHaveLength(1);
    expect(mediaJobQueue.getJob(id).result).toMatchObject({ filename: `${id}.mp4` });
  });

  it('can be canceled, and the provider is told', async () => {
    const id = await acceptThenRestart(() => Response.json({ status: 'in_progress' }));
    await waitFor(() => mediaJobQueue.getJob(id)?.providerInvoked);
    await expect(mediaJobQueue.cancelJob(id)).resolves.toEqual({ ok: true, status: 'canceling' });
    await settles(id, 'canceled');
    expect(api).toMatchObject({ submits: 1, cancels: 1 });
    expect(outcomes).toEqual([['canceled', id]]);
  });

  it('still cancels when the restart came between the cancel and its result', async () => {
    const { jobId: id } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
    await waitFor(() => saved(id)?.remoteRequest);
    const snapshot = JSON.parse(readFileSync(jobsFile(), 'utf8'));
    snapshot.jobs[0].cancelRequested = true;
    api.status = done;
    await restart(JSON.stringify(snapshot));
    await settles(id, 'canceled');
    expect(api).toMatchObject({ submits: 1, cancels: 1 });
  });

  it('fails with a clear message when the provider no longer has the request, and Retry then renders anew', async () => {
    const id = await acceptThenRestart(() => new Response(null, { status: 404 }));
    await settles(id, 'failed');
    expect(mediaJobQueue.getJob(id).error).toMatch(/^Higgsfield no longer has this request: .*HTTP 404/);
    expect(mediaJobQueue.getJob(id).error).not.toContain('checks this render again');
    expect(await mediaJobQueue.checkRemoteRequestAgain(id)).toBeNull();
    expect(saved(id)).not.toHaveProperty('remoteRequest');
  });

  it('is given up at the second look for a file that the provider deleted, and Retry then renders anew', async () => {
    Object.assign(api, { status: done, clip: () => new Response(null, { status: 404 }) });
    const { jobId: id } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
    await settles(id, 'failed');
    expect(mediaJobQueue.getJob(id).error).toMatch(/HTTP 404.*does not pay for a new one$/);

    await expect(retry(id)).resolves.toMatchObject({ jobId: id });
    await settles(id, 'failed');
    expect(mediaJobQueue.getJob(id).error).toMatch(/^Higgsfield no longer has this clip: .*HTTP 404.*look for hf-1 in your Higgsfield account.*Retry renders it again at the normal price$/);
    expect(api.submits).toBe(1);
    const settled = readFileSync(jobsFile());
    const { jobId: next } = await retry(id);
    await settles(next, 'failed');
    expect(next).not.toBe(id);
    expect(api.submits).toBe(2);

    await restart(settled);
    await expect(mediaJobQueue.removeFailedCanceledJobs({ kind: 'video' })).resolves.toEqual({ deletedIds: [id], skipped: 0 });
  });

  it('is kept when a second look is refused its file', async () => {
    const id = await acceptThenRestart(done, { beforeBoot: () => { api.clip = () => new Response(null, { status: 403 }); } });
    await settles(id, 'failed');
    expect(mediaJobQueue.getJob(id).error).toMatch(/HTTP 403.*does not pay for a new one$/);
    expect(saved(id)).toHaveProperty('remoteRequest');
  });

  it.each([
    ['refuses the status read', REFUSED_KEY, () => {}],
    ['has no API key', done, () => vi.stubEnv('HIGGSFIELD_API_KEY', '')],
  ])('is kept when PortOS %s, and Retry collects it without paying again', async (_name, status, beforeBoot) => {
    const id = await acceptThenRestart(status, { beforeBoot });
    await settles(id, 'failed');
    expect(mediaJobQueue.getJob(id).error).toMatch(/look for hf-1 in your Higgsfield account.*does not pay for a new one$/);
    await expect(mediaJobQueue.removeFailedCanceledJobs({ kind: 'video' })).resolves.toMatchObject({ deletedIds: [], skipped: 1 });
    vi.stubEnv('HIGGSFIELD_API_KEY', 'example-key');
    api.status = done;
    await expect(retry(id)).resolves.toMatchObject({ jobId: id, retriedFrom: id });
    await settles(id, 'completed');
    expect(api).toMatchObject({ submits: 1, cancels: 0 });
  });

  it('is collected by the board\'s Retry failed before a newer failure of the same shot is paid for', async () => {
    const shot = { ...params, musicVideo: { projectId: 'mv-1', sceneId: 's1' } };
    const accepted = await failedButAccepted({ params: shot });
    api.refuseSubmit = true;
    const { jobId: refused } = await mediaJobQueue.enqueueJob({ kind: 'video', params: shot });
    await settles(refused, 'failed');
    api.refuseSubmit = false;
    api.status = never;
    const { retryFailedSceneJobs } = await import('../musicVideo/sceneJobBatch.js');
    await expect(retryFailedSceneJobs({ id: 'mv-1', scenes: [{ sceneId: 's1' }] })).resolves.toEqual({ retried: 1, skipped: 1, failed: 0 });
    await settles(accepted, 'running');
    expect(mediaJobQueue.getJob(refused).status).toBe('failed');
    api.status = done;
    await settles(accepted, 'completed');
    expect(api.submits).toBe(1);
  });

  it('does not wait for a hold, a schedule or a quota pause that only delays new submits', async () => {
    const { jobId: id } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
    await waitFor(() => saved(id)?.remoteRequest);
    const snapshot = JSON.parse(readFileSync(jobsFile(), 'utf8'));
    snapshot.jobs[0].params.schedule = { startAt: new Date(Date.now() + 3_600_000).toISOString() };
    snapshot.laneHolds = [{ id: '00000000-0000-4000-8000-0000000000b1', scope: 'lane', lane: 'cloud:video:higgsfield', kind: 'video', mode: 'higgsfield',
      classification: 'other', cause: 'Example outage', heldAt: new Date().toISOString() }];
    snapshot.quotaCooldowns = [['higgsfield', Date.now() + 3_600_000]];
    api.status = done;
    await restart(JSON.stringify(snapshot));
    await settles(id, 'completed');
    expect(api.submits).toBe(1);
  });

  it('goes on for a Creative Director video, whose jobs otherwise pause at a restart', async () => {
    const { jobId: id } = await mediaJobQueue.enqueueJob({ kind: 'video', params: { mode: 'higgsfield', prompt: 'A dancer turns', videoProduction: { projectId: 'cd-1', attemptId: 'a-1' } } });
    await waitFor(() => saved(id)?.remoteRequest);
    api.status = done;
    await restart();
    await settles(id, 'completed');
    const { settleVideoAttempt } = await import('../creativeDirector/videoExecution.js');
    await waitFor(() => settleVideoAttempt.mock.calls.length > 0);
    expect(settleVideoAttempt).toHaveBeenLastCalledWith('cd-1', 'a-1', { jobId: id, status: 'completed' });
    expect(api.submits).toBe(1);

    // Finished work is not paused by the next restart.
    await waitFor(() => saved(id)?.status === 'completed');
    await restart();
    expect(mediaJobQueue.getJob(id)).toMatchObject({ status: 'completed', result: { filename: `${id}.mp4` } });
  });

  it('is collected although its project no longer allows a new render', async () => {
    const { jobId: id } = await mediaJobQueue.enqueueJob({ kind: 'video', params: {
      ...params, musicVideo: { projectId: 'mv-1', sceneId: 's1' }, shotInstruction: { repair: true }, mindResearch: true,
      videoProduction: { projectId: 'cd-1', attemptId: 'a-1' },
    } });
    await waitFor(() => saved(id)?.remoteRequest);
    api.status = done;
    await restart(undefined, { beforeBoot: async () => {
      const checks = [
        (await import('../musicVideo/projects/projects.js')).getProject,
        (await import('../creativeDirector/videoExecution.js')).assertVideoAttemptDispatch,
        (await import('../musicVideo/revisionService.js')).assertPerformanceRepairDispatch,
        (await import('../musicVideo/production/productionReviewService.js')).assertMusicVideoSceneReview,
        (await import('../persistent/mindMediaDrafts.js')).assertMindMediaDispatch,
      ];
      for (const check of checks) check.mockRejectedValue(new Error('no new render is allowed'));
      onTestFinished(() => checks.forEach((check) => check.mockReset()));
    } });
    await settles(id, 'completed');
    expect(api.submits).toBe(1);
  });

  it('is kept longer than a day while it can still be collected', async () => {
    const id = await failedButAccepted();
    const snapshot = JSON.parse(readFileSync(jobsFile(), 'utf8'));
    snapshot.jobs[0].completedAt = new Date(Date.now() - 48 * 3_600_000).toISOString();
    // The start saves the queue, which drops old rows.
    await restart(JSON.stringify(snapshot));
    expect(saved(id)).toMatchObject({ status: 'failed', remoteRequest: { request: { requestId: 'hf-1' } } });
  });

  it('is not collected for an edited Retry, which asks for a new render', async () => {
    const id = await failedButAccepted();
    api.status = never;
    const { jobId: next } = await retry(id, { params: { prompt: 'A dancer bows' } });
    expect(next).not.toBe(id);
    await waitFor(() => api.submits === 2);
  });

  it('stays one row with its owner and its submit time while it is checked again', async () => {
    const id = await failedButAccepted({ owner: 'example-owner' });
    const { remoteSubmittedAt } = saved(id);
    api.status = never;
    await retry(id);
    await waitFor(() => saved(id)?.status === 'running');
    const row = { id, owner: 'example-owner', remoteSubmittedAt };
    expect(mediaJobQueue.listJobs()).toEqual([expect.objectContaining(row)]);
    expect(persistedJobs()).toEqual([expect.objectContaining(row)]);
  });

  it('has its cancel saved before the provider answers', async () => {
    const { jobId: id } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
    await waitFor(() => saved(id)?.remoteRequest);
    api.cancel = never;
    await expect(mediaJobQueue.cancelJob(id)).resolves.toEqual({ ok: true, status: 'canceling' });
    expect(saved(id)).toMatchObject({ status: 'running', cancelRequested: true });
  });

  it('keeps its saved request while it waits for its lane, so a restart then does not pay again', async () => {
    const id = await failedButAccepted();
    api.status = never;
    const { jobId: ahead } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
    await waitFor(() => saved(ahead)?.remoteRequest);
    await expect(mediaJobQueue.checkRemoteRequestAgain(id)).resolves.toMatchObject({ status: 'queued' });
    api.status = done;
    await restart();
    await settles(id, 'completed');
    expect(api.submits).toBe(2);
  });

  it('is canceled at the provider while it waits for its second check', async () => {
    const id = await failedButAccepted();
    const again = mediaJobQueue.checkRemoteRequestAgain(id);
    await expect(mediaJobQueue.cancelJob(id)).resolves.toEqual({ ok: true, status: 'canceling' });
    await again;
    await settles(id, 'canceled');
    expect(api).toMatchObject({ submits: 1, cancels: 1 });
  });

  it('is canceled at the provider when the restart comes while its cancel waits for the lane', async () => {
    const id = await failedButAccepted();
    api.status = never;
    const { jobId: ahead } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
    await waitFor(() => saved(ahead)?.remoteRequest);
    await mediaJobQueue.checkRemoteRequestAgain(id);
    await expect(mediaJobQueue.cancelJob(id)).resolves.toEqual({ ok: true, status: 'canceling' });
    expect(saved(id)).toMatchObject({ status: 'queued', cancelRequested: true });
    api.status = done;
    await restart();
    await settles(id, 'canceled');
    expect(api).toMatchObject({ submits: 2, cancels: 1 });
  });

  it('does not wait for the pause after a 429, which only delays new submits', async () => {
    const id = await failedButAccepted();
    mediaJobQueue.recordRateLimitCooldown({ kind: 'video', params }, 'HTTP 429 Too Many Requests');
    const { jobId: waiting } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
    api.status = done;
    await mediaJobQueue.checkRemoteRequestAgain(id);
    await settles(id, 'completed');
    expect(mediaJobQueue.getJob(waiting)).toMatchObject({ status: 'queued', statusMsg: expect.stringMatching(/^Rate-limited \(429\)/) });
    expect(api.submits).toBe(1);
  });

  it('leaves none of its uploaded pictures behind', async () => {
    mkdirSync(join(tempDataDir, 'uploads'), { recursive: true });
    const uploads = ['start.png', 'end.png'].map((name) => join(tempDataDir, 'uploads', name));
    const { jobId: id } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
    await waitFor(() => saved(id)?.remoteRequest);
    const snapshot = JSON.parse(readFileSync(jobsFile(), 'utf8'));
    Object.assign(snapshot.jobs[0].params, { uploadedTempPath: uploads[0], uploadedTempPaths: [uploads[1]] });
    for (const path of uploads) writeFileSync(path, 'picture');
    api.status = done;
    await restart(JSON.stringify(snapshot));
    await settles(id, 'completed');
    expect(uploads.filter((path) => existsSync(path))).toEqual([]);
  });
});

describe('a fal.ai upscale or object removal, accepted before a restart or refused at submit', () => {
  const SOURCE = { id: '11111111-2222-4333-8444-555555555555', filename: 'source.mp4', prompt: 'A street', width: 640, height: 360, fps: 24, numFrames: 120 };
  const MASK = 'painted-mask.png';
  const maskPath = () => join(tempDataDir, 'videos', '.erase-staging', MASK);
  const KINDS = {
    upscale: { kind: 'video-upscale', relation: 'upscaledFrom', params: { targetResolution: '1080p' } },
    erase: { kind: 'video-erase', relation: 'erasedFrom', params: { eraseMethod: 'fal-void', maskFilename: MASK, compositeMaskOnly: true } },
  };
  // A simulated crash abandons the first run, which then never removes its temp dir.
  const scratch = new Set();
  afterEach(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); scratch.clear(); });
  const history = async () => (await (await import('../videoGen/history.js')).loadHistory()).filter((row) => row.id !== SOURCE.id);

  beforeEach(async () => {
    vi.stubEnv('FAL_KEY', 'example-key');
    Object.values(ffmpegSteps).forEach((step) => step.mockReset());
    ffmpegSteps.renderMaskVideo.mockImplementation(async (_mask, out) => { scratch.add(dirname(out)); writeFileSync(out, 'mask'); return { ok: true }; });
    ffmpegSteps.finalizeEraseOutput.mockImplementation(async ({ outPath }) => { writeFileSync(outPath, 'composited'); return { ok: true }; });
    ffmpegSteps.finalizeUpscaleOutput.mockImplementation(async (_raw, out) => { writeFileSync(out, 'muxed'); return { ok: true }; });
    api.submit = () => Response.json({ request_id: 'req-1' });
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (url === CLIP) return api.clip();
      if (url.startsWith('https://rest.fal.ai/storage/upload/')) return Response.json({ upload_url: 'https://files.example.com/put', file_url: 'https://files.example.com/in.mp4' });
      if (url === 'https://files.example.com/put') return new Response();
      expect(options.headers.Authorization).toBe('Key example-key');
      if (url.endsWith('/status')) return api.status();
      if (url.endsWith('/cancel')) { api.cancels += 1; return api.cancel(); }
      if (url.endsWith('/requests/req-1')) return Response.json({ video: { url: CLIP } });
      api.submits += 1;
      return api.submit();
    }));
    mkdirSync(join(tempDataDir, 'videos', '.erase-staging'), { recursive: true });
    writeFileSync(join(tempDataDir, 'videos', SOURCE.filename), 'source');
    writeFileSync(maskPath(), 'painted');
    await (await import('../videoGen/history.js')).saveHistory([SOURCE]);
  });

  const falStatus = (status) => () => Response.json({ status });
  const enqueue = ({ kind, params: extra }) => mediaJobQueue.enqueueJob({ kind, params: { mode: 'fal', historyId: SOURCE.id, sourceFilename: SOURCE.filename, ...extra } });
  async function accept(spec) {
    const { jobId } = await enqueue(spec);
    await waitFor(() => saved(jobId)?.remoteRequest);
    return jobId;
  }

  it.each(Object.entries(KINDS))('collects the %s without a second submit', async (name, spec) => {
    const id = await accept(spec);
    expect(saved(id)).toMatchObject({ remoteSubmittedAt: expect.any(String), remoteRequest: { request: { requestId: 'req-1' }, meta: { outputId: expect.any(String) } } });
    const { outputId } = saved(id).remoteRequest.meta;
    api.status = falStatus('COMPLETED');
    await restart();
    await settles(id, 'completed');
    expect(api).toMatchObject({ submits: 1, cancels: 0 });
    expect(outcomes).toEqual([['completed', id]]);
    expect(await history()).toEqual([expect.objectContaining({ id: outputId, [spec.relation]: SOURCE.id, falRequestId: 'req-1' })]);
    if (name === 'erase') {
      // The painted mask composites over the original pixels, and is removed with the finished job.
      expect(ffmpegSteps.finalizeEraseOutput).toHaveBeenCalledWith(expect.objectContaining({
        sourcePath: join(tempDataDir, 'videos', SOURCE.filename), maskPngPath: maskPath(), compositeMaskOnly: true,
      }));
      expect(ffmpegSteps.renderMaskVideo).toHaveBeenCalledOnce();
      await waitFor(() => !existsSync(maskPath()));
    }
  });

  it.each(Object.entries(KINDS))('collects the finished %s on Retry after a failed download', async (name, spec) => {
    Object.assign(api, { status: falStatus('COMPLETED'), clip: () => new Response(null, { status: 403 }) });
    const { jobId: id } = await enqueue(spec);
    await settles(id, 'failed');
    expect(mediaJobQueue.getJob(id).error).toMatch(/HTTP 403.*look for req-1 in your fal\.ai account.*does not pay for a new one$/);
    await waitFor(() => saved(id)?.status === 'failed');
    expect(saved(id)).toHaveProperty('remoteRequest');
    expect(existsSync(maskPath())).toBe(true);

    api.clip = () => new Response('clip');
    await expect(retry(id)).resolves.toMatchObject({ jobId: id });
    await settles(id, 'completed');
    expect(api).toMatchObject({ submits: 1, cancels: 0 });
    expect(await history()).toHaveLength(1);
    if (name === 'erase') await waitFor(() => !existsSync(maskPath()));
  });

  const refuse = (status) => () => new Response(null, { status });

  it.each(Object.entries(KINDS))('sends a %s again after a 429 on its submit', async (name, spec) => {
    mediaJobQueue.setTransientRetryDelaysForTests([200]);
    api.status = falStatus('COMPLETED');
    api.submit = () => (api.submits === 1 ? refuse(429)() : Response.json({ request_id: 'req-1' }));
    const { jobId: id } = await enqueue(spec);
    await waitFor(() => mediaJobQueue.getJob(id)?.statusMsg?.startsWith('Provider busy: retry 1 of 1 at '));
    expect(mediaJobQueue.getJob(id).status).toBe('queued');
    expect(existsSync(maskPath())).toBe(true);
    await settles(id, 'completed');
    expect(api.submits).toBe(2);
    expect(await history()).toHaveLength(1);
    if (name === 'erase') await waitFor(() => !existsSync(maskPath()));
  });

  it('removes the mask after the last retry of a refused object removal', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([10]);
    api.submit = refuse(429);
    const { jobId: id } = await enqueue(KINDS.erase);
    await settles(id, 'failed');
    expect(mediaJobQueue.getJob(id).error).toMatch(/provider still busy after 1 retry/);
    expect(api.submits).toBe(2);
    await waitFor(() => !existsSync(maskPath()));
  });

  it('removes the mask of a refused object removal canceled while it waits', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([60_000]);
    api.submit = refuse(429);
    const { jobId: id } = await enqueue(KINDS.erase);
    await waitFor(() => mediaJobQueue.getJob(id)?.statusMsg?.startsWith('Provider busy'));
    expect(existsSync(maskPath())).toBe(true);
    await expect(mediaJobQueue.cancelJob(id)).resolves.toMatchObject({ ok: true, status: 'canceled' });
    await waitFor(() => !existsSync(maskPath()));
    expect(api.submits).toBe(1);
  });

  it.each([
    ['a 5xx', refuse(502)],
    ['a lost answer', () => Promise.reject(new Error('socket hang up'))],
  ])('does not send an object removal again after %s on its submit', async (_name, submit) => {
    mediaJobQueue.setTransientRetryDelaysForTests([10]);
    api.submit = submit;
    const { jobId: id } = await enqueue(KINDS.erase);
    await settles(id, 'failed');
    expect(api.submits).toBe(1);
    await waitFor(() => !existsSync(maskPath()));
  });

  it('keeps one history entry when the restart hits between the history and the queue writes', async () => {
    // Held until the snapshot is taken: a finished job drops `remoteRequest` before it can be read.
    let answer;
    const held = new Promise((resolve) => { answer = resolve; });
    api.status = () => held;
    const id = await accept(KINDS.upscale);
    const snapshot = readFileSync(jobsFile());
    answer(falStatus('COMPLETED')());
    await settles(id, 'completed');
    api.status = () => { throw new Error('a saved result needs no status read'); };
    await restart(snapshot);
    await settles(id, 'completed');
    expect(await history()).toHaveLength(1);
    expect(mediaJobQueue.getJob(id).result).toMatchObject({ upscaledFrom: SOURCE.id });
    expect(api.submits).toBe(1);
  });

  it('fails a job that fal.ai never accepted as interrupted, and Retry renders it', async () => {
    api.submit = never;
    const { jobId: id } = await enqueue(KINDS.upscale);
    await waitFor(() => api.submits === 1);
    api.submit = () => Response.json({ request_id: 'req-1' });
    api.status = falStatus('COMPLETED');
    await restart();
    expect(mediaJobQueue.getJob(id)).toMatchObject({ status: 'failed', error: 'interrupted by restart' });
    const { jobId: next } = await retry(id);
    expect(next).not.toBe(id);
    await settles(next, 'completed');
    expect(api.submits).toBe(2);
  });

  it.each(Object.entries(KINDS))('sends one cancel for a continued %s', async (name, spec) => {
    const id = await accept(spec);
    api.status = falStatus('IN_PROGRESS');
    await restart();
    await waitFor(() => mediaJobQueue.getJob(id)?.providerInvoked);
    await expect(mediaJobQueue.cancelJob(id)).resolves.toEqual({ ok: true, status: 'canceling' });
    await settles(id, 'canceled');
    expect(api).toMatchObject({ submits: 1, cancels: 1 });
    if (name === 'erase') await waitFor(() => !existsSync(maskPath()));
  });

  it('sends the saved cancel when the restart came between the cancel and its result', async () => {
    const id = await accept(KINDS.erase);
    const snapshot = JSON.parse(readFileSync(jobsFile(), 'utf8'));
    snapshot.jobs[0].cancelRequested = true;
    await restart(JSON.stringify(snapshot));
    await settles(id, 'canceled');
    expect(api).toMatchObject({ submits: 1, cancels: 1 });
    await waitFor(() => !existsSync(maskPath()));
  });

  it('keeps the request and the mask while there is no API key, and drops the mask with the deleted row', async () => {
    const id = await accept(KINDS.erase);
    vi.stubEnv('FAL_KEY', '');
    await restart();
    await settles(id, 'failed');
    expect(mediaJobQueue.getJob(id).error).toMatch(/look for req-1 in your fal\.ai account.*does not pay for a new one$/);
    await waitFor(() => saved(id)?.status === 'failed');
    expect(existsSync(maskPath())).toBe(true);
    expect(mediaJobQueue.removeArchivedJob(id)).toBe(true);
    await waitFor(() => !existsSync(maskPath()));
  });

  it('gives up a result that fal.ai deleted at the second look, with the mask', async () => {
    Object.assign(api, { status: falStatus('COMPLETED'), clip: () => new Response(null, { status: 404 }) });
    const { jobId: id } = await enqueue(KINDS.erase);
    await settles(id, 'failed');
    expect(existsSync(maskPath())).toBe(true);
    await expect(retry(id)).resolves.toMatchObject({ jobId: id });
    await settles(id, 'failed');
    expect(mediaJobQueue.getJob(id).error).toMatch(/^fal\.ai no longer has this clip: .*HTTP 404.*Submit it again to render it at the normal price$/);
    await waitFor(() => saved(id) && !saved(id).remoteRequest);
    await waitFor(() => !existsSync(maskPath()));
    expect(api.submits).toBe(1);
  });
});
