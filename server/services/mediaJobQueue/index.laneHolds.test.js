// mediaJobQueue suite: a hosted provider's lane holds after three identical
// failures, as a local video cohort does. Shared mocks and per-test lifecycle
// live in ./index.test.fixture.js, which must stay the first import that can
// resolve a mocked module.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stubs, mediaJobQueue, imageGenEvents, importFresh, flush, tempDataDir } from './index.test.fixture.js';
import { readFileSync } from 'fs';
import { join } from 'path';

const TOOL_MISSING = 'Grok did not produce an image: image_edit tool is not available in this CLI';

describe('hosted provider lane holds', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mediaJobQueue.setCodexParallelLimit(1);
    // The provider call returns at once; each job stays running until its terminal event.
    stubs.generateImageGrok.mockResolvedValue({});
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  const tick = async () => {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(150);
    await flush();
  };
  const submit = async (mode = 'grok') => (await mediaJobQueue.enqueueJob({
    kind: 'image', owner: 'example-owner', params: { mode, prompt: 'invented picture' },
  })).jobId;
  const submitMany = async (count, mode) => {
    const ids = [];
    for (let i = 0; i < count; i += 1) ids.push(await submit(mode));
    return ids;
  };
  const failNext = async (id, error) => {
    await tick();
    expect(mediaJobQueue.getJob(id).status).toBe('running');
    imageGenEvents.emit('failed', { generationId: id, error, inputProcessSettled: true });
    await flush();
  };
  const persisted = () => JSON.parse(readFileSync(join(tempDataDir, 'media-jobs.json'), 'utf8'));

  it('holds the lane after three identical failures while other providers keep running', async () => {
    const ids = await submitMany(5, 'grok');
    for (const [i, id] of ids.slice(0, 3).entries()) {
      // Ids and counters differ per run; the scrubbed signature does not.
      await failNext(id, `${TOOL_MISSING} (request ${1000 + i})`);
    }
    await tick();
    expect(stubs.generateImageGrok).toHaveBeenCalledTimes(3);
    const retained = ids.slice(3).map((id) => mediaJobQueue.getJob(id));
    expect(retained.every((job) => job.status === 'queued' && job.hold?.heldJobCount === 2)).toBe(true);
    expect(retained[0].hold).toMatchObject({ scope: 'lane', kind: 'image', mode: 'grok', classification: 'tool-unavailable' });

    const codex = await submit('codex');
    await tick();
    expect(mediaJobQueue.getJob(codex).status).toBe('running');
    expect(stubs.generateImageGrok).toHaveBeenCalledTimes(3);

    const holds = mediaJobQueue.listVideoHolds();
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ lane: 'cloud:image:grok', heldJobCount: 2 });
    expect(persisted().laneHolds).toHaveLength(1);
    expect(persisted().videoHolds).toEqual([]);
    expect(persisted().laneHolds[0]).not.toHaveProperty('signature');

    expect(await mediaJobQueue.resumeVideoHold(holds[0].id)).toBe(true);
    await tick();
    expect(stubs.generateImageGrok).toHaveBeenCalledTimes(4);
    expect(mediaJobQueue.getJob(ids[3]).status).toBe('running');
    expect(mediaJobQueue.getJob(ids[3]).hold).toBeUndefined();
    expect(await mediaJobQueue.resumeVideoHold(holds[0].id)).toBe(false);
    expect(persisted().laneHolds).toEqual([]);
  });

  it('does not hold on three different errors', async () => {
    const ids = await submitMany(4, 'grok');
    await failNext(ids[0], 'Please run login: not logged in');
    await failNext(ids[1], TOOL_MISSING);
    await failNext(ids[2], 'Grok CLI output format may have changed');
    await tick();
    expect(mediaJobQueue.listVideoHolds()).toEqual([]);
    expect(mediaJobQueue.getJob(ids[3]).status).toBe('running');
  });

  it('resets the streak on a success', async () => {
    const ids = await submitMany(5, 'grok');
    await failNext(ids[0], TOOL_MISSING);
    await failNext(ids[1], TOOL_MISSING);
    await tick();
    imageGenEvents.emit('completed', { generationId: ids[2], filename: `${ids[2]}.png` });
    await flush();
    await failNext(ids[3], TOOL_MISSING);
    await tick();
    expect(mediaJobQueue.listVideoHolds()).toEqual([]);
    expect(mediaJobQueue.getJob(ids[4]).status).toBe('running');
  });

  // A busy or unavailable provider is the requeue path's (transientRetry.js):
  // the job goes back to the lane with a backoff instead of failing, so it never
  // reaches the three-identical-failures streak.
  it('requeues a provider outage instead of counting it toward a hold', async () => {
    const [id] = await submitMany(1, 'grok');
    await failNext(id, 'HTTP 503 service unavailable');
    await tick();
    expect(mediaJobQueue.getJob(id).status).toBe('queued');
    expect(mediaJobQueue.listVideoHolds()).toEqual([]);
  });

  it.each([
    ['a timeout', 'image generation timed out'],
    ['a content refusal', 'safety filter triggered'],
  ])('never counts %s toward a hold', async (_label, error) => {
    const ids = await submitMany(4, 'grok');
    for (const id of ids.slice(0, 3)) await failNext(id, error);
    await tick();
    expect(mediaJobQueue.listVideoHolds()).toEqual([]);
  });

  // A busy provider is requeued by the transient-retry path (#24580), so one job
  // fails repeatedly and is never counted toward the hold, even once its retries run out.
  it('never counts a provider outage toward a hold', async () => {
    mediaJobQueue.setTransientRetryDelaysForTests([10, 10, 10, 10]);
    const [id] = await submitMany(1, 'grok');
    for (let attempt = 0; attempt < 5; attempt += 1) await failNext(id, 'HTTP 503 service unavailable');
    await tick();
    expect(mediaJobQueue.getJob(id).status).toBe('failed');
    expect(mediaJobQueue.listVideoHolds()).toEqual([]);
  });

  it('a transient failure between identical failures does not interrupt the streak', async () => {
    const ids = await submitMany(5, 'grok');
    await failNext(ids[0], TOOL_MISSING);
    await failNext(ids[1], 'connection reset by peer');
    await failNext(ids[2], TOOL_MISSING);
    await failNext(ids[3], TOOL_MISSING);
    await tick();
    expect(mediaJobQueue.listVideoHolds()).toHaveLength(1);
    expect(mediaJobQueue.getJob(ids[4]).hold).toMatchObject({ scope: 'lane' });
  });

  it('keeps the hold across a restart', async () => {
    const ids = await submitMany(4, 'grok');
    for (const id of ids.slice(0, 3)) await failNext(id, TOOL_MISSING);
    await tick();
    const [{ id: holdId }] = mediaJobQueue.listVideoHolds();

    vi.clearAllTimers();
    await mediaJobQueue.__resetForTests();
    await importFresh();
    await mediaJobQueue.initMediaJobQueue();
    await tick();
    expect(stubs.generateImageGrok).toHaveBeenCalledTimes(3);
    expect(mediaJobQueue.getJob(ids[3])).toMatchObject({ status: 'queued', hold: { id: holdId, heldJobCount: 1 } });
    expect(await mediaJobQueue.resumeVideoHold(holdId)).toBe(true);
    await tick();
    expect(mediaJobQueue.getJob(ids[3]).status).toBe('running');
  });
});
