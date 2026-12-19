import { afterEach, expect, it, vi } from 'vitest';
import { createGhReadBudget } from './ghReadBudget.js';

afterEach(() => vi.useRealTimers());
const fixture = () => createGhReadBudget({
  quotaFor: () => 0,
  quotaError: retryAt => Object.assign(new Error('Wait for GitHub quota'), { retryAt }),
});

it('reserves headroom for interactive reads, independently for each account and API bucket', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const reads = fixture();
  reads.observe('a', 'core', { remaining: 2, limit: 10, resetAt: 30_000 });
  const core = { key: 'a', budgetResource: 'core' };
  await expect(reads.run(core, () => 'first')).resolves.toBe('first');
  const background = vi.fn();
  await expect(reads.run(core, background)).rejects.toMatchObject({ retryAt: 30_000 });
  expect(background).not.toHaveBeenCalled();
  await expect(reads.run({ ...core, interactive: true }, () => 'person')).resolves.toBe('person');
  await expect(reads.run({ ...core, interactive: true }, vi.fn())).rejects.toMatchObject({ retryAt: 30_000 });
  await expect(reads.run({ ...core, key: 'b' }, () => 'other account')).resolves.toBe('other account');
  await expect(reads.run({ ...core, budgetResource: 'graphql' }, () => 'other API')).resolves.toBe('other API');
  await vi.advanceTimersByTimeAsync(29_000);
  await expect(reads.run(core, () => 'reset')).resolves.toBe('reset');
});

it('does not inflate a still-active window with an out-of-order response', async () => {
  const reads = fixture();
  const resetAt = Date.now() + 30_000;
  reads.observe('a', 'graphql', { remaining: 199, limit: 200, resetAt });
  reads.observe('a', 'graphql', { remaining: 0, limit: 200, resetAt: resetAt + 1000 });
  reads.observe('a', 'graphql', { remaining: 199, limit: 200, resetAt: resetAt + 1000 });
  reads.observe('a', 'graphql', { remaining: 199, limit: 200, resetAt });
  expect(reads.snapshot().budgets).toMatchObject([{ resource: 'graphql', remaining: 0 }]);
  await expect(reads.run({ key: 'a', budgetResource: 'graphql', interactive: true }, vi.fn()))
    .rejects.toMatchObject({ retryAt: resetAt + 1000 });
});

it('reduces concurrency after throttling and ramps it back up only after successes', async () => {
  const reads = fixture();
  reads.penalize('a');
  reads.penalize('a');
  const first = Promise.withResolvers();
  const other = Promise.withResolvers();
  const start = vi.fn(() => first.promise);
  const work = Array.from({ length: 4 }, () => reads.run({ key: 'a', budgetResource: 'core' }, start));
  const separate = reads.run({ key: 'b', budgetResource: 'core' }, () => other.promise);
  expect(start).toHaveBeenCalledTimes(1);
  expect(reads.snapshot()).toMatchObject({ active: 2, queued: 3 });
  first.resolve();
  other.resolve();
  await Promise.all([...work, separate]);
  for (let index = 0; index < 4; index++) reads.succeeded('a');
  const fresh = Promise.withResolvers();
  const pending = [reads.run({ key: 'a' }, () => fresh.promise), reads.run({ key: 'a' }, () => fresh.promise)];
  expect(reads.snapshot()).toMatchObject({ active: 2, queued: 0 });
  fresh.resolve();
  await Promise.all(pending);
});
