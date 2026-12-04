import { describe, expect, it, vi } from 'vitest';
import { tempDataDir, mediaJobQueue, stubs, imageGenEvents, waitFor, remoteImageMediaParams } from './index.test.fixture.js';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeJob } from './sanitizeJob.js';
import { ServerError } from '../../lib/errorHandler.js';

vi.mock('../userActions.js', () => ({ recordUserAction: vi.fn() }));

const enqueue = (params = {}) => mediaJobQueue.enqueueJob({ kind: 'image', params: { prompt: 'fixture render', ...params } });
const finish = (jobId) => imageGenEvents.emit('completed', { generationId: jobId, filename: `${jobId}.png` });
const statusMsg = (jobId) => sanitizeJob(mediaJobQueue.getJob(jobId)).statusMsg;
const busy = () => new ServerError('Local accelerator is in use by image-to-3D generation example-model.', {
  status: 409, code: 'HEAVY_LOCAL_JOB_BUSY',
});

// The queue's own module graph, so a claim here is the claim it reads.
async function claimAccelerator(kind = 'image-to-3D generation') {
  const { claimHeavyLocalJob } = await import('../../lib/heavyJobClaim.js');
  const claim = await claimHeavyLocalJob({ kind, id: 'example-model', survivorCheck: async () => null });
  expect(claim.ok).toBe(true);
  return claim;
}

describe('media GPU lane and the machine-wide accelerator claim', () => {
  it('keeps a local image queued with a waiting status while another workload holds the claim, then starts it on release', async () => {
    const claim = await claimAccelerator();
    const { jobId } = await enqueue();
    const next = await enqueue();
    await waitFor(() => statusMsg(next.jobId) === 'Waiting for image-to-3D generation to finish');
    expect(statusMsg(jobId)).toBe('Waiting for image-to-3D generation to finish');
    expect(mediaJobQueue.getJob(jobId).status).toBe('queued');
    expect(stubs.generateImage).not.toHaveBeenCalled();

    await claim.release();
    await waitFor(() => stubs.generateImage.mock.calls.length === 1);
    expect(stubs.generateImage).toHaveBeenCalledWith(expect.objectContaining({ jobId }));
    // Behind a running job, the next one waits for its lane, not the claim.
    expect(statusMsg(next.jobId)).not.toBe('Waiting for image-to-3D generation to finish');
    finish(jobId);
    await waitFor(() => stubs.generateImage.mock.calls.length === 2);
    finish(next.jobId);
    await waitFor(() => mediaJobQueue.getJob(next.jobId).status === 'completed');
  });

  it('drops the accelerator reason once quiet hours, not the claim, keep the job waiting', async () => {
    const { HEAVY_LOCAL_JOB_CLAIM_PATH } = await import('../../lib/heavyJobClaim.js');
    const holdAs = (kind) => writeFileSync(HEAVY_LOCAL_JOB_CLAIM_PATH, JSON.stringify({
      kind, id: 'example/model', pid: process.ppid, startedAt: Date.now(), token: `example-${kind}`,
    }));
    holdAs('image-to-3D generation');
    const { jobId } = await enqueue();
    await waitFor(() => statusMsg(jobId) === 'Waiting for image-to-3D generation to finish');
    // Another workload takes over, then quiet hours begin while it still holds the claim.
    holdAs('local-model assessment');
    const { updateSettings } = await import('../settings.js');
    await updateSettings({ gpuQuietHours: { reservedUntil: new Date(Date.now() + 60_000).toISOString() } }, { skipUserAction: true });
    await waitFor(() => !/^Waiting for /.test(statusMsg(jobId) ?? ''));
    expect(mediaJobQueue.getJob(jobId).status).toBe('queued');
    expect(stubs.generateImage).not.toHaveBeenCalled();
    unlinkSync(HEAVY_LOCAL_JOB_CLAIM_PATH);
  });

  it('requeues a job whose kickoff lost the race to a claimant, at the front of its lane and with its uploads', async () => {
    mkdirSync(join(tempDataDir, 'uploads'), { recursive: true });
    const upload = join(tempDataDir, 'uploads', 'example-init.png');
    writeFileSync(upload, 'fixture');
    stubs.generateImage.mockRejectedValueOnce(busy());
    const first = await enqueue({ uploadedTempPath: upload });
    const second = await enqueue();

    await waitFor(() => stubs.generateImage.mock.calls.length === 1 && mediaJobQueue.getJob(first.jobId).status === 'queued');
    await waitFor(() => statusMsg(first.jobId) === 'Waiting for the local accelerator to free up');
    expect(mediaJobQueue.getJob(second.jobId).status).toBe('queued');
    expect(existsSync(upload)).toBe(true);

    // A local release ends the refusal backoff at once.
    await (await claimAccelerator()).release();
    await waitFor(() => stubs.generateImage.mock.calls.length === 2);
    expect(stubs.generateImage.mock.calls[1][0].jobId).toBe(first.jobId);
    finish(first.jobId);
    await waitFor(() => stubs.generateImage.mock.calls.length === 3);
    expect(stubs.generateImage.mock.calls[2][0].jobId).toBe(second.jobId);
    finish(second.jobId);
    await waitFor(() => mediaJobQueue.getJob(second.jobId).status === 'completed');
    expect(mediaJobQueue.listJobs().filter((job) => job.status === 'failed')).toEqual([]);
  });

  it('holds only the GPU lane for another process’s claim and rechecks it on a bounded timer', async () => {
    const { HEAVY_LOCAL_JOB_CLAIM_PATH } = await import('../../lib/heavyJobClaim.js');
    const { HEAVY_CLAIM_RECHECK_MS } = await import('./scheduler.js');
    // A live PID that is not this process, as a worktree server or CLI would be.
    writeFileSync(HEAVY_LOCAL_JOB_CLAIM_PATH, JSON.stringify({
      kind: 'local-model assessment', id: 'example/model', pid: process.ppid, startedAt: Date.now(), token: 'example-token',
    }));
    stubs.generateImageCodex.mockResolvedValue({});
    stubs.generateImageRemote.mockResolvedValue({});
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let local;
    try {
      local = await enqueue();
      const cloud = await enqueue({ mode: 'codex' });
      await enqueue({ remoteMedia: remoteImageMediaParams() });
      // setTimeout is faked here, so poll on immediates under a real-clock bound.
      const deadline = Date.now() + (process.env.CI ? 15_000 : 5_000);
      while (Date.now() < deadline && !(stubs.generateImageCodex.mock.calls.length && stubs.generateImageRemote.mock.calls.length
        && statusMsg(local.jobId) === 'Waiting for local-model assessment to finish')) await settle();
      expect(stubs.generateImageCodex).toHaveBeenCalledWith(expect.objectContaining({ jobId: cloud.jobId }));
      expect(stubs.generateImageRemote).toHaveBeenCalledTimes(1);
      expect(statusMsg(local.jobId)).toBe('Waiting for local-model assessment to finish');
      expect(stubs.generateImage).not.toHaveBeenCalled();

      unlinkSync(HEAVY_LOCAL_JOB_CLAIM_PATH);
      await vi.advanceTimersByTimeAsync(HEAVY_CLAIM_RECHECK_MS - 1);
      expect(stubs.generateImage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => stubs.generateImage.mock.calls.length === 1);
    expect(stubs.generateImage).toHaveBeenCalledWith(expect.objectContaining({ jobId: local.jobId }));
  });
});
