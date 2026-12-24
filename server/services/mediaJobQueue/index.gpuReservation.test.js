import { describe, expect, it, vi } from 'vitest';
import { tempDataDir, importFresh, mediaJobQueue, stubs, imageGenEvents, waitFor, persistedJobs } from './index.test.fixture.js';
import { writeFileSync } from 'node:fs';
import { sanitizeJob } from './sanitizeJob.js';
import { join } from 'node:path';
import { request } from '../../lib/testHelper.js';
import { hostControlApp, REMOTE_ADDRESS } from '../../test/helpers/hostControlTestHarness.js';

vi.mock('../userActions.js', () => ({ recordUserAction: vi.fn() }));

const enqueue = (params = {}) => mediaJobQueue.enqueueJob({ kind: 'image', params: { prompt: 'fixture render', ...params } });
const finish = (jobId) => imageGenEvents.emit('completed', { generationId: jobId, filename: `${jobId}.png` });

const quietHoursPath = '/api/system/gpu-quiet-hours';

async function systemApi(address = '127.0.0.1') {
  const { default: router } = await import('../../routes/gpuQuietHours.js');
  return request(await hostControlApp(address, [[quietHoursPath, router]]));
}

describe('media GPU reservation', () => {
  it('keeps a retried Codex film-finish on the GPU lane: parked by the reservation, projected as gpu, refused by run-now', async () => {
    const api = await systemApi();
    const { isCloudImageJob } = await import('./limits.js');
    stubs.generateImageCodex.mockImplementation(async () => ({}));
    stubs.finishVisualProfile.mockRejectedValueOnce(new Error('Browser unavailable'));
    const { jobId } = await enqueue({ mode: 'codex', visualProfile: { version: 1 } });
    await waitFor(() => stubs.generateImageCodex.mock.calls.length === 1);
    imageGenEvents.emit('completed', { generationId: jobId, filename: 'example-source.png' });
    await waitFor(() => mediaJobQueue.getJob(jobId).status === 'failed');
    const reservedUntil = new Date(Date.now() + 60_000).toISOString();
    expect((await api.post(`${quietHoursPath}/reserve`).send({ reservedUntil })).status).toBe(200);

    const retry = await enqueue(mediaJobQueue.getJob(jobId).params);
    const queued = mediaJobQueue.getJob(retry.jobId);
    expect(queued.status).toBe('queued');
    expect(sanitizeJob(queued).executionLane).toBe('gpu');
    expect(isCloudImageJob(queued)).toBe(false);
    expect(mediaJobQueue.runJobNow(retry.jobId)).toMatchObject({ ok: false, code: 'NOT_CODEX' });
    expect(mediaJobQueue.getJob(retry.jobId).status).toBe('queued');

    const plain = await enqueue({ mode: 'codex' });
    expect(sanitizeJob(mediaJobQueue.getJob(plain.jobId)).executionLane).toBe('cloud');
    expect(isCloudImageJob(mediaJobQueue.getJob(plain.jobId))).toBe(true);
  });

  it('allows active work to finish, parks later GPU and inbound peer work, and resumes once via the operator API', async () => {
    const api = await systemApi();
    const live = await enqueue();
    await waitFor(() => stubs.generateImage.mock.calls.length === 1);
    const reservedUntil = new Date(Date.now() + 60_000).toISOString();
    const reserved = await api.post(`${quietHoursPath}/reserve`).send({ reservedUntil });
    expect(reserved.status).toBe(200);
    expect(reserved.body.reservation).toMatchObject({ reserved: true, source: 'manual', until: reservedUntil });
    const pending = await enqueue();
    const incoming = await enqueue({ federatedMedia: { callerInstanceId: 'example-peer', wireVersion: 1 } });
    finish(live.jobId);
    await waitFor(() => mediaJobQueue.getJob(live.jobId).status === 'completed');

    expect(mediaJobQueue.getJob(pending.jobId).status).toBe('queued');
    expect(mediaJobQueue.getJob(incoming.jobId).status).toBe('queued');
    expect(stubs.generateImage).toHaveBeenCalledTimes(1);
    expect(stubs.cancelImage).not.toHaveBeenCalled();
    expect(stubs.generateImageCodex).not.toHaveBeenCalled();
    expect(stubs.generateImageRemote).not.toHaveBeenCalled();

    const resumed = await api.post(`${quietHoursPath}/resume`).send({});
    expect(resumed.status).toBe(200);
    expect(resumed.body.reservation.reserved).toBe(false);
    await waitFor(() => stubs.generateImage.mock.calls.length === 2);
    finish(pending.jobId);
    await waitFor(() => stubs.generateImage.mock.calls.length === 3);
    finish(incoming.jobId);
    await waitFor(() => mediaJobQueue.getJob(incoming.jobId).status === 'completed');
    expect(stubs.generateImage.mock.calls.map(([params]) => params.jobId)).toEqual([live.jobId, pending.jobId, incoming.jobId]);
  });

  it('loads the reservation on restart and wakes one queued render at expiry without another request', async () => {
    const now = Date.parse('2026-09-20T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      vi.setSystemTime(now);
      const path = join(tempDataDir, 'settings.json');
      writeFileSync(path, JSON.stringify({ gpuQuietHours: { reservedUntil: new Date(now + 60_000).toISOString() } }));
      const pending = await enqueue();
      await importFresh();
      await mediaJobQueue.initMediaJobQueue();
      expect(mediaJobQueue.getJob(pending.jobId).status).toBe('queued');
      expect(stubs.generateImage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(stubs.generateImage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => stubs.generateImage.mock.calls.length === 1);
  });

  it('keeps an exception with one queued job while a reserved lane stays serialized', async () => {
    const { updateSettings } = await import('../settings.js');
    await updateSettings({ gpuQuietHours: { reservedUntil: new Date(Date.now() + 60_000).toISOString() } }, { skipUserAction: true });
    const first = await enqueue();
    const exception = await enqueue();
    await expect(mediaJobQueue.bypassGpuQuietHours(exception.jobId)).resolves.toEqual({ bypassed: true });
    await waitFor(() => stubs.generateImage.mock.calls.length === 1);
    expect(stubs.generateImage).toHaveBeenCalledWith(expect.objectContaining({ jobId: exception.jobId }));
    expect(persistedJobs().find((job) => job.id === exception.jobId).params.bypassGpuQuietHours).toBe(true);
    expect(mediaJobQueue.getJob(first.jobId).status).toBe('queued');
  });

  it('refuses a quiet-hours run-now bypass for a queued cloud job', async () => {
    const { updateSettings } = await import('../settings.js');
    await updateSettings({ gpuQuietHours: { reservedUntil: new Date(Date.now() + 60_000).toISOString() } }, { skipUserAction: true });
    stubs.generateImageCodex.mockImplementation(() => new Promise(() => {}));
    await enqueue({ mode: 'codex', prompt: 'cloud running' });
    const queued = await enqueue({ mode: 'codex', prompt: 'cloud queued' });
    expect(mediaJobQueue.getJob(queued.jobId).status).toBe('queued');
    await expect(mediaJobQueue.bypassGpuQuietHours(queued.jobId))
      .rejects.toMatchObject({ code: 'GPU_RESERVATION_BYPASS_UNAVAILABLE', status: 409 });
    expect(persistedJobs().find((job) => job.id === queued.jobId).params.bypassGpuQuietHours).toBeUndefined();
  });

  it('refuses a quiet-hours run-now bypass for an unknown job', async () => {
    const { updateSettings } = await import('../settings.js');
    await updateSettings({ gpuQuietHours: { reservedUntil: new Date(Date.now() + 60_000).toISOString() } }, { skipUserAction: true });
    await expect(mediaJobQueue.bypassGpuQuietHours('11111111-1111-4111-8111-111111111111'))
      .rejects.toMatchObject({ code: 'GPU_RESERVATION_BYPASS_UNAVAILABLE', status: 409 });
  });

  it('refuses a quiet-hours run-now bypass when no reservation is active', async () => {
    stubs.generateImage.mockImplementation(() => new Promise(() => {}));
    await enqueue({ prompt: 'gpu running' });
    const queued = await enqueue({ prompt: 'gpu queued' });
    expect(mediaJobQueue.getJob(queued.jobId).status).toBe('queued');
    await expect(mediaJobQueue.bypassGpuQuietHours(queued.jobId))
      .rejects.toMatchObject({ code: 'GPU_RESERVATION_BYPASS_UNAVAILABLE', status: 409 });
    expect(stubs.generateImage).toHaveBeenCalledTimes(1);
  });

  it('refuses GPU reservation management from a remote caller on a password-free host', async () => {
    const remote = await systemApi(REMOTE_ADDRESS);
    expect((await remote.get(quietHoursPath)).body.code).toBe('HOST_CONTROL_FORBIDDEN');
    const reservedUntil = new Date(Date.now() + 60_000).toISOString();
    expect((await remote.post(`${quietHoursPath}/reserve`).send({ reservedUntil })).body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect((await (await systemApi()).get(quietHoursPath)).body.reservation.reserved).toBe(false);
  });

  it('validates recurring windows and keeps schedule writes independent of manual state', async () => {
    const api = await systemApi();
    const schedule = { enabled: true, start: '18:00', end: '22:00', daysOfWeek: [2] };
    const reservedUntil = new Date(Date.now() + 60_000).toISOString();
    const [saved, reserved] = await Promise.all([
      api.put(quietHoursPath).send({ schedule }),
      api.post(`${quietHoursPath}/reserve`).send({ reservedUntil }),
    ]);
    expect(saved.status).toBe(200);
    expect(reserved.status).toBe(200);
    expect((await api.get(quietHoursPath)).body).toMatchObject({ schedule, reservation: { until: reservedUntil, source: 'manual' } });
    expect((await api.put(quietHoursPath).send({ schedule: { ...schedule, end: '24:00' } })).status).toBe(400);
    expect((await api.put(quietHoursPath).send({ schedule: { ...schedule, extra: true } })).status).toBe(400);
    expect((await api.post(`${quietHoursPath}/resume`).send({ cutRunningJobs: true })).status).toBe(400);
  });
});
