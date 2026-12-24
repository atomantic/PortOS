// mediaJobQueue suite (#16215 split): busy-provider requeue and lane hold (#24580).
// Shared mocks, stubs and per-test lifecycle live in ./index.test.fixture.js,
// which must stay the first import that can resolve a mocked module.
import { describe, it, expect } from 'vitest';
import { tempDataDir, stubs, mediaJobQueue, imageGenEvents, videoGenEvents, importFresh, waitFor, persistedJobs } from './index.test.fixture.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BUSY = 'Codex generation failed: Exit code 1\nERROR: stream error: resource_exhausted';
const status = (id) => mediaJobQueue.getJob(id)?.status;

// A CLI adapter stand-in: each call settles its job with the next scripted
// outcome after kickoff returns, as cliJobRunner does on child exit.
function scriptCli(stub, emitter, outcomes, mode) {
  stub.mockImplementation(async ({ jobId }) => {
    const next = outcomes.shift() ?? { completed: true };
    setTimeout(() => {
      if (next.completed) emitter.emit('completed', { generationId: jobId, mode, filename: `${jobId}.png`, path: `/data/images/${jobId}.png` });
      else emitter.emit('failed', { generationId: jobId, mode, ...next });
    }, 0);
    return { jobId };
  });
}

function recordFailures() {
  const failed = [];
  const onFailed = (job) => failed.push(job.id);
  mediaJobQueue.mediaJobEvents.on('failed', onFailed);
  return { failed, stop: () => mediaJobQueue.mediaJobEvents.off('failed', onFailed) };
}

describe('busy-provider requeue (#24580)', () => {
  it('requeues a Codex still that hit resource_exhausted and completes it on the retry', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([30, 30, 30, 30]);
    scriptCli(stubs.generateImageCodex, imageGenEvents, [{ error: BUSY }], 'codex');
    const { failed, stop } = recordFailures();
    try {
      const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'image', params: { mode: 'codex', prompt: 'a lighthouse' } });
      await waitFor(() => status(jobId) === 'completed');
      const job = mediaJobQueue.getJob(jobId);
      expect(job.transientAttempts).toBe(1);
      expect(job.error).toBeUndefined();
      expect(stubs.generateImageCodex).toHaveBeenCalledTimes(2);
      expect(failed).toEqual([]);
      expect(mediaJobQueue.listJobs({ kind: 'image' }).filter((j) => j.id === jobId)).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it('sends the reviewed picture of an edit again after the provider was busy', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([10]);
    const source = join(tempDataDir, 'images', 'reviewed.png');
    mkdirSync(join(tempDataDir, 'images'), { recursive: true });
    writeFileSync(source, 'reviewed bytes');
    const received = [];
    stubs.generateImageCodex.mockImplementation(async ({ jobId, referenceImagePaths }) => {
      received.push(readFileSync(referenceImagePaths[0], 'utf8'));
      const outcome = received.length === 1 ? ['failed', { error: BUSY }] : ['completed', { filename: `${jobId}.png` }];
      setTimeout(() => imageGenEvents.emit(outcome[0], { generationId: jobId, mode: 'codex', inputProcessSettled: true, ...outcome[1] }), 0);
      return { jobId };
    });
    const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'image', params: {
      mode: 'codex', prompt: 'edit', referenceImagePaths: [source],
      reviewedReferenceDigest: createHash('sha256').update('reviewed bytes').digest('hex'),
    } });
    writeFileSync(source, 'changed after the review');
    await waitFor(() => ['completed', 'failed'].includes(status(jobId)));
    expect(mediaJobQueue.getJob(jobId)).toMatchObject({ status: 'completed', transientAttempts: 1 });
    expect(received).toEqual(['reviewed bytes', 'reviewed bytes']);
  });

  it('holds the jobs behind it on that lane while it waits, but not other lanes', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([60_000]);
    scriptCli(stubs.generateImageCodex, imageGenEvents, [{ error: BUSY }], 'codex');
    const first = await mediaJobQueue.enqueueJob({ kind: 'image', params: { mode: 'codex', prompt: 'first' } });
    await waitFor(() => status(first.jobId) === 'queued' && mediaJobQueue.getJob(first.jobId).transientAttempts === 1);
    const behind = await mediaJobQueue.enqueueJob({ kind: 'image', params: { mode: 'codex', prompt: 'behind' } });
    const other = await mediaJobQueue.enqueueJob({ kind: 'image', params: { mode: 'grok', prompt: 'other lane' } });
    await waitFor(() => stubs.generateImageGrok.mock.calls.length === 1);
    expect(status(other.jobId)).toBe('running');
    expect(status(behind.jobId)).toBe('queued');
    expect(stubs.generateImageCodex).toHaveBeenCalledTimes(1);
    expect(mediaJobQueue.getJob(first.jobId).statusMsg).toMatch(/^Provider busy: retry 1 of 1 at /);
    // A cancel during the wait cancels the job, and the lane opens again.
    expect(await mediaJobQueue.cancelJob(first.jobId)).toMatchObject({ ok: true, status: 'canceled' });
    await waitFor(() => stubs.generateImageCodex.mock.calls.length === 2);
    expect(stubs.generateImageCodex.mock.calls[1][0].jobId).toBe(behind.jobId);
  });

  it('fails after the last retry with an error naming the attempts', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([10, 10, 10, 10]);
    scriptCli(stubs.generateImageCodex, imageGenEvents, Array.from({ length: 5 }, () => ({ error: BUSY })), 'codex');
    const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'image', params: { mode: 'codex', prompt: 'a lighthouse' } });
    await waitFor(() => status(jobId) === 'failed');
    expect(stubs.generateImageCodex).toHaveBeenCalledTimes(5);
    expect(mediaJobQueue.getJob(jobId)).toMatchObject({
      transientAttempts: 4, error: expect.stringMatching(/resource_exhausted \(provider still busy after 4 retries\)$/),
    });
  });

  it.each([
    ['a content refusal', 'Codex generation failed: Exit code 1\nThe request was refused by the safety system'],
    ['a missing file', 'Codex reported success but no generated image file was found'],
    ['a validation error', 'Prompt is required'],
  ])('fails %s at once, as before', async (_label, error) => {
    mediaJobQueue.setTransientRetryDelaysForTests([10, 10, 10, 10]);
    scriptCli(stubs.generateImageCodex, imageGenEvents, [{ error }], 'codex');
    const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'image', params: { mode: 'codex', prompt: 'a lighthouse' } });
    await waitFor(() => status(jobId) === 'failed');
    expect(stubs.generateImageCodex).toHaveBeenCalledOnce();
    expect(mediaJobQueue.getJob(jobId)).toMatchObject({ error });
    expect(mediaJobQueue.getJob(jobId).transientAttempts).toBeUndefined();
  });

  it('does not start a chained clip again by itself, since its first chunks can be finished', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([10]);
    scriptCli(stubs.generateChainedVideo, videoGenEvents, [{ error: BUSY, notRendered: true }], 'local');
    const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'video', params: { modelId: 'example-mlx', prompt: 'a harbour', chunks: 2 } });
    await waitFor(() => ['failed', 'completed'].includes(status(jobId)));
    expect(status(jobId)).toBe('failed');
    expect(stubs.generateChainedVideo).toHaveBeenCalledOnce();
  });

  it('requeues an unbilled fal 429 on submit, but never resends a 5xx with an unreadable submit response', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([10, 10, 10, 10]);
    scriptCli(stubs.generateImageFal, imageGenEvents, [
      { error: 'fal.ai rejected the request: HTTP 429', upstreamStatus: 429, notRendered: true },
    ], 'fal');
    const throttled = await mediaJobQueue.enqueueJob({ kind: 'image', params: { mode: 'fal', prompt: 'throttled' } });
    await waitFor(() => status(throttled.jobId) === 'completed');
    expect(mediaJobQueue.getJob(throttled.jobId).transientAttempts).toBe(1);

    stubs.generateImageFal.mockReset();
    scriptCli(stubs.generateImageFal, imageGenEvents, [{ error: 'fal.ai rejected the request: HTTP 502', upstreamStatus: 502 }], 'fal');
    const lost = await mediaJobQueue.enqueueJob({ kind: 'image', params: { mode: 'fal', prompt: 'unsettled' } });
    await waitFor(() => status(lost.jobId) === 'failed');
    expect(stubs.generateImageFal).toHaveBeenCalledOnce();
    expect(mediaJobQueue.getJob(lost.jobId).error).toBe('fal.ai rejected the request: HTTP 502');
    // The 5xx still holds the fal lane, as a 429 does.
    expect(mediaJobQueue.getRateLimitCooldown({ kind: 'image', params: { mode: 'fal' } })).toMatchObject({ active: true });
  });

  it('requeues a Grok clip whose CLI session timed out', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([10]);
    scriptCli(stubs.generateVideoGrok, videoGenEvents, [{ error: 'Grok video generation failed: Exit code 1\nsession open timed out' }], 'grok');
    const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'video', params: { mode: 'grok', prompt: 'a harbour at dusk' } });
    await waitFor(() => status(jobId) === 'completed');
    expect(stubs.generateVideoGrok).toHaveBeenCalledTimes(2);
    expect(mediaJobQueue.getJob(jobId).transientAttempts).toBe(1);
  });

  it.each([
    ['a chain with finished parts', { chainDurations: [6, 6] }, {}],
    ['a clip that arrived in part', {}, { results: [{ filename: 'part-1.mp4' }] }],
    ['a Creative Director attempt', { videoProduction: { projectId: 'cd-1', attemptId: 'a-1' } }, {}],
  ])('does not send %s again by itself after the provider was busy', async (_label, params, payload) => {
    mediaJobQueue.setTransientRetryDelaysForTests([10]);
    scriptCli(stubs.generateVideoGrok, videoGenEvents, [{ error: BUSY, ...payload }], 'grok');
    const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'video', params: { mode: 'grok', prompt: 'a harbour', ...params } });
    await waitFor(() => ['failed', 'completed'].includes(status(jobId)));
    expect(status(jobId)).toBe('failed');
    expect(stubs.generateVideoGrok).toHaveBeenCalledOnce();
  });

  it('restores a waiting job as queued with its attempt count after a restart', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([60_000]);
    scriptCli(stubs.generateImageCodex, imageGenEvents, [{ error: BUSY }], 'codex');
    const { jobId } = await mediaJobQueue.enqueueJob({ kind: 'image', params: { mode: 'codex', prompt: 'a lighthouse' } });
    await waitFor(() => persistedJobs().some((j) => j.id === jobId && j.status === 'queued' && j.transientAttempts === 1));
    const retryAt = persistedJobs().find((j) => j.id === jobId).transientRetryAt;
    expect(retryAt).toBeGreaterThan(Date.now());

    await importFresh();
    mediaJobQueue.setTransientRetryDelaysForTests([60_000]);
    await mediaJobQueue.initMediaJobQueue();
    expect(mediaJobQueue.getJob(jobId)).toMatchObject({ status: 'queued', transientAttempts: 1, transientRetryAt: retryAt });
    // Still held: the restored wait keeps the job from dispatching early.
    await mediaJobQueue.__drainForTests();
    expect(stubs.generateImageCodex).toHaveBeenCalledOnce();
    expect(status(jobId)).toBe('queued');
  });
});
