// mediaJobQueue suite: "Run next" moves one waiting job to the head of its lane
// without starting anything early. Shared mocks and per-test lifecycle live in
// ./index.test.fixture.js, which must stay the first import that can resolve a
// mocked module.
import { describe, expect, it, vi } from 'vitest';
import { mediaJobQueue, stubs, imageGenEvents, waitFor, persistedJobs } from './index.test.fixture.js';
import { request } from '../../lib/testHelper.js';
import { hostControlApp } from '../../test/helpers/hostControlTestHarness.js';

vi.mock('../userActions.js', () => ({ recordUserAction: vi.fn() }));

const enqueue = (params = {}) => mediaJobQueue.enqueueJob({ kind: 'image', params: { prompt: 'fixture render', ...params } });
const finish = (jobId) => imageGenEvents.emit('completed', { generationId: jobId, filename: `${jobId}.png` });
const startedIds = () => stubs.generateImage.mock.calls.map(([params]) => params.jobId);
const queuedOrder = () => persistedJobs().filter((job) => job.status === 'queued').map((job) => job.id);

async function api() {
  const { default: router } = await import('../../routes/mediaJobs.js');
  return request(await hostControlApp('127.0.0.1', [['/api/media-jobs', router]]));
}

async function fillGpuLane(count) {
  const ids = [];
  for (let i = 0; i < count; i += 1) ids.push((await enqueue()).jobId);
  await waitFor(() => stubs.generateImage.mock.calls.length === 1);
  return ids;
}

describe('sketch renders in the media queue', () => {
  const sketch = (id) => enqueue({ creativeSketch: { sketchId: id } });

  it('wait behind every other job of their lane, also one added later', async () => {
    const [running] = await fillGpuLane(1);
    const sketches = [(await sketch('s1')).jobId, (await sketch('s2')).jobId];
    const hosted = (await enqueue({ mode: 'codex' })).jobId;
    const first = await enqueue();
    const second = await enqueue();
    expect([first.position, second.position]).toEqual([2, 3]);
    expect(queuedOrder().filter((id) => id !== hosted)).toEqual([first.jobId, second.jobId, ...sketches]);
    expect(sketches.map((id) => mediaJobQueue.getJob(id).position)).toEqual([4, 5]);

    finish(running);
    await waitFor(() => stubs.generateImage.mock.calls.length === 2);
    expect(startedIds()[1]).toBe(first.jobId);
  });

  it('keep the place the user gave one with Run next', async () => {
    const http = await api();
    await fillGpuLane(2);
    const { jobId } = await sketch('s1');
    await http.post(`/api/media-jobs/${jobId}/run-next`).send({});
    await enqueue();
    expect(queuedOrder()[0]).toBe(jobId);
  });
});

describe('media queue run next', () => {
  it('starts the moved job when the running job ends and keeps the others in order', async () => {
    const http = await api();
    const changed = vi.fn();
    mediaJobQueue.mediaJobEvents.on('changed', changed);
    const ids = await fillGpuLane(5);

    const res = await http.post(`/api/media-jobs/${ids[4]}/run-next`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, moved: true, position: 2 });
    expect(changed).toHaveBeenCalled();
    expect(queuedOrder()).toEqual([ids[4], ids[1], ids[2], ids[3]]);
    expect(mediaJobQueue.getJob(ids[1]).position).toBe(3);

    finish(ids[0]);
    await waitFor(() => stubs.generateImage.mock.calls.length === 2);
    expect(startedIds().slice(0, 2)).toEqual([ids[0], ids[4]]);
    finish(ids[4]);
    await waitFor(() => stubs.generateImage.mock.calls.length === 3);
    expect(startedIds()[2]).toBe(ids[1]);
    mediaJobQueue.mediaJobEvents.off('changed', changed);
  });

  it('is a no-op for the job already at the front', async () => {
    const http = await api();
    const ids = await fillGpuLane(3);
    const res = await http.post(`/api/media-jobs/${ids[1]}/run-next`).send({});
    expect(res.body).toMatchObject({ ok: true, moved: false });
    expect(queuedOrder()).toEqual([ids[1], ids[2]]);
  });

  it('leaves a held lane held and puts the moved job first when the hold lifts', async () => {
    const http = await api();
    const { default: quietHours } = await import('../../routes/gpuQuietHours.js');
    const system = request(await hostControlApp('127.0.0.1', [['/api/system/gpu-quiet-hours', quietHours]]));
    const reservedUntil = new Date(Date.now() + 60_000).toISOString();
    expect((await system.post('/api/system/gpu-quiet-hours/reserve').send({ reservedUntil })).status).toBe(200);
    const ids = [(await enqueue()).jobId, (await enqueue()).jobId, (await enqueue()).jobId];

    expect((await http.post(`/api/media-jobs/${ids[2]}/run-next`).send({})).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(stubs.generateImage).not.toHaveBeenCalled();
    expect(ids.every((id) => mediaJobQueue.getJob(id).status === 'queued')).toBe(true);

    expect((await system.post('/api/system/gpu-quiet-hours/resume').send({})).status).toBe(200);
    await waitFor(() => stubs.generateImage.mock.calls.length === 1);
    expect(startedIds()[0]).toBe(ids[2]);
  });

  it('refuses ordered-sequence, running and unknown jobs with a reason', async () => {
    const http = await api();
    const running = (await enqueue()).jobId;
    await waitFor(() => stubs.generateImage.mock.calls.length === 1);
    await enqueue();
    const chained = (await enqueue({ continuityAudit: { previousAssetId: 'example-clip' } })).jobId;

    const sequence = await http.post(`/api/media-jobs/${chained}/run-next`).send({});
    expect(sequence.status).toBe(409);
    expect(sequence.body.code).toBe('JOB_IN_ORDERED_SEQUENCE');
    expect(sequence.body.error).toMatch(/previous shot/);
    expect((await http.post(`/api/media-jobs/${running}/run-next`).send({})).body.code).toBe('NOT_FOUND');
    expect((await http.post('/api/media-jobs/00000000-0000-4000-8000-000000000000/run-next').send({})).status).toBe(404);
    expect((await http.post(`/api/media-jobs/${chained}/run-next`).send({ extra: 1 })).status).toBe(400);
  });
});
