import { describe, expect, it, vi } from 'vitest';
import { tempDataDir, importFresh, mediaJobQueue, stubs, imageGenEvents, waitFor, persistedJobs } from './index.test.fixture.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';

vi.mock('../userActions.js', () => ({ recordUserAction: vi.fn() }));

const enqueue = (params = {}) => mediaJobQueue.enqueueJob({ kind: 'image', params: { prompt: 'fixture render', ...params } });
const finish = (jobId) => imageGenEvents.emit('completed', { generationId: jobId, filename: `${jobId}.png` });

async function systemApi() {
  const app = express();
  app.use(express.json());
  app.use('/api/system/gpu-quiet-hours', (await import('../../routes/gpuQuietHours.js')).default);
  app.use(errorMiddleware);
  return request(app);
}

describe('media GPU reservation', () => {
  it('allows active work to finish, parks later GPU and inbound peer work, and resumes once via the operator API', async () => {
    const api = await systemApi();
    const live = await enqueue();
    await waitFor(() => stubs.generateImage.mock.calls.length === 1);
    const path = '/api/system/gpu-quiet-hours';
    const reservedUntil = new Date(Date.now() + 60_000).toISOString();
    const reserved = await api.post(`${path}/reserve`).send({ reservedUntil });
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

    const resumed = await api.post(`${path}/resume`).send({});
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

  it('validates recurring windows and keeps schedule writes independent of manual state', async () => {
    const api = await systemApi();
    const path = '/api/system/gpu-quiet-hours';
    const schedule = { enabled: true, start: '18:00', end: '22:00', daysOfWeek: [2] };
    const reservedUntil = new Date(Date.now() + 60_000).toISOString();
    const [saved, reserved] = await Promise.all([
      api.put(path).send({ schedule }),
      api.post(`${path}/reserve`).send({ reservedUntil }),
    ]);
    expect(saved.status).toBe(200);
    expect(reserved.status).toBe(200);
    expect((await api.get(path)).body).toMatchObject({ schedule, reservation: { until: reservedUntil, source: 'manual' } });
    expect((await api.put(path).send({ schedule: { ...schedule, end: '24:00' } })).status).toBe(400);
    expect((await api.put(path).send({ schedule: { ...schedule, extra: true } })).status).toBe(400);
    expect((await api.post(`${path}/resume`).send({ cutRunningJobs: true })).status).toBe(400);
  });
});
