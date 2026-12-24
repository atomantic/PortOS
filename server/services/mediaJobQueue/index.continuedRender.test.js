// mediaJobQueue suite: a hosted video render that its provider accepted goes on after a restart, through the real
// Higgsfield adapter with a stubbed API. Shared mocks and lifecycle live in ./index.test.fixture.js.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tempDataDir, mediaJobQueue, importFresh, persistedJobs, waitFor } from './index.test.fixture.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(),
  probeVideoGeometry: async () => ({ durationSec: 5, width: 1280, height: 720 }),
  optimizeForStreaming: async () => {},
  generateThumbnail: async (_path, id) => `${id}.jpg`,
}));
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
  api = { submits: 0, cancels: 0, status: never, clip: () => new Response('clip') };
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (url === CLIP) return api.clip();
    if (url.endsWith('/status')) return api.status();
    if (url.endsWith('/cancel')) { api.cancels += 1; return new Response(null, { status: 202 }); }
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
async function restart(snapshot = readFileSync(jobsFile())) {
  await importFresh();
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
    ['refuses the status read', () => new Response(null, { status: 401 }), () => {}],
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
    const failWithRefusedKey = async () => {
      const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'video', params: shot });
      await settles(jobId, 'failed');
      return jobId;
    };
    api.status = () => new Response(null, { status: 401 });
    const accepted = await failWithRefusedKey();
    api.refuseSubmit = true;
    const refused = await failWithRefusedKey();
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

  it('does not wait for a hold or a schedule that only delays new submits', async () => {
    const { jobId: id } = await mediaJobQueue.enqueueJob({ kind: 'video', params });
    await waitFor(() => saved(id)?.remoteRequest);
    const snapshot = JSON.parse(readFileSync(jobsFile(), 'utf8'));
    snapshot.jobs[0].params.schedule = { startAt: new Date(Date.now() + 3_600_000).toISOString() };
    snapshot.laneHolds = [{ id: '00000000-0000-4000-8000-0000000000b1', scope: 'lane', lane: 'cloud:video:higgsfield', kind: 'video', mode: 'higgsfield',
      classification: 'other', cause: 'Example outage', heldAt: new Date().toISOString() }];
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
  });
});
