import { beforeEach, describe, expect, it, vi } from 'vitest';

const queue = vi.hoisted(() => ({ enqueueJob: vi.fn(), assertMediaQueueRoom: vi.fn() }));
vi.mock('./index.js', () => queue);

const { enqueueImageBatch, enqueueMediaBatch } = await import('./admission.js');
const queueFull = () => Object.assign(new Error('The media queue is full'), { status: 429, code: 'MEDIA_QUEUE_FULL', context: { retryable: true } });

beforeEach(() => {
  vi.resetAllMocks();
  let next = 0;
  queue.enqueueJob.mockImplementation(async () => ({ jobId: `job-${++next}` }));
});

describe('enqueueImageBatch', () => {
  it('queues every item in order as an image job of the owner', async () => {
    expect(await enqueueImageBatch([{ prompt: 'a' }, { prompt: 'b' }], { owner: 'decks', noun: 'card renders' }))
      .toEqual([{ jobId: 'job-1' }, { jobId: 'job-2' }]);
    expect(queue.assertMediaQueueRoom).toHaveBeenCalledExactlyOnceWith(2);
    expect(queue.enqueueJob.mock.calls.map(([job]) => job)).toEqual([
      { kind: 'image', params: { prompt: 'a' }, owner: 'decks' }, { kind: 'image', params: { prompt: 'b' }, owner: 'decks' },
    ]);
  });

  it('refuses a batch the queue cannot hold before it queues anything', async () => {
    queue.assertMediaQueueRoom.mockImplementation(() => { throw queueFull(); });
    const onPartial = vi.fn();
    await expect(enqueueImageBatch([{}, {}], { noun: 'renders', onPartial })).rejects.toMatchObject({ message: 'The media queue is full' });
    expect(queue.enqueueJob).not.toHaveBeenCalled();
    expect(onPartial).not.toHaveBeenCalled();
  });

  it('hands over the jobs that landed before it reports a partial batch', async () => {
    queue.enqueueJob.mockResolvedValueOnce({ jobId: 'job-1' }).mockRejectedValueOnce(queueFull());
    const onPartial = vi.fn();
    await expect(enqueueImageBatch([{}, {}, {}], { noun: 'renders', onPartial })).rejects.toMatchObject({
      status: 429, code: 'MEDIA_QUEUE_FULL', message: 'Queued 1 of 3 renders — The media queue is full',
      context: { retryable: true, admitted: 1, total: 3 },
    });
    expect(onPartial).toHaveBeenCalledExactlyOnceWith([{ jobId: 'job-1' }]);
    expect(queue.enqueueJob).toHaveBeenCalledTimes(2);
  });

  it('passes a first-item refusal through and skips the partial stamp', async () => {
    queue.enqueueJob.mockRejectedValueOnce(queueFull());
    const onPartial = vi.fn();
    await expect(enqueueImageBatch([{}, {}], { noun: 'renders', onPartial })).rejects.toMatchObject({ message: 'The media queue is full' });
    expect(onPartial).not.toHaveBeenCalled();
  });
});

describe('enqueueMediaBatch', () => {
  it('uses the surface\'s own submit and names the landed jobs on any failure', async () => {
    const enqueue = vi.fn().mockResolvedValueOnce({ jobId: 'clip-1' }).mockRejectedValueOnce(new Error('disk exploded'));
    await expect(enqueueMediaBatch(['x', 'y'], { noun: 'clips', enqueue, partialContext: (jobs) => ({ jobs }) })).rejects.toMatchObject({
      status: 503, message: 'Queued 1 of 2 clips — disk exploded', context: { jobs: [{ jobId: 'clip-1' }] },
    });
    expect(enqueue.mock.calls).toEqual([['x', 0], ['y', 1]]);
    expect(queue.enqueueJob).not.toHaveBeenCalled();
  });

  it('leaves an unrelated failure as it is when the surface asks for no context', async () => {
    const enqueue = vi.fn().mockResolvedValueOnce({ jobId: 'job-1' }).mockRejectedValueOnce(new Error('disk exploded'));
    await expect(enqueueMediaBatch(['x', 'y'], { noun: 'cues', enqueue })).rejects.toThrow(/^disk exploded$/);
  });
});
