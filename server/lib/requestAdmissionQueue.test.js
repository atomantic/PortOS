import { afterEach, expect, it, vi } from 'vitest';
import { createRequestAdmissionQueue } from './requestAdmissionQueue.js';

afterEach(() => vi.useRealTimers());

it('prefers interactive work without starving a long-waiting background request', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const starts = [];
  const gates = Object.fromEntries(['first', 'old', 'new', 'interactive'].map(id => [id, Promise.withResolvers()]));
  const queue = createRequestAdmissionQueue({ concurrency: 1, inspect: () => null, fairnessMs: 1000 });
  const enqueue = (id, interactive = false) => queue.run({ interactive }, () => {
    starts.push(id);
    return gates[id].promise;
  });
  const work = [enqueue('first'), enqueue('old')];
  await vi.advanceTimersByTimeAsync(2000);
  work.push(enqueue('new'), enqueue('interactive', true));
  gates.first.resolve();
  await Promise.resolve();
  expect(starts).toEqual(['first', 'old']);
  gates.old.resolve();
  await Promise.resolve();
  expect(starts).toEqual(['first', 'old', 'interactive']);
  gates.interactive.resolve();
  gates.new.resolve();
  await Promise.all(work);
  expect(starts).toEqual(['first', 'old', 'interactive', 'new']);
  expect(queue.counts()).toEqual({ active: 0, queued: 0 });
});

it('does not hold an unrelated scope when a provider delays one job', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const queue = createRequestAdmissionQueue({
    concurrency: 2,
    inspect: (meta, now) => meta.key === 'a' && now < 1000 ? { retryAt: 1000 } : null,
  });
  const slow = queue.run({ key: 'a' }, () => 'a');
  await expect(queue.run({ key: 'b' }, () => 'b')).resolves.toBe('b');
  expect(queue.counts()).toEqual({ active: 0, queued: 1 });
  await vi.advanceTimersByTimeAsync(1000);
  await expect(slow).resolves.toBe('a');
});
