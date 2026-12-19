import { describe, expect, it, vi } from 'vitest';
import { retryWithBackoff } from './retryWithBackoff.js';

describe('retryWithBackoff', () => {
  it('returns immediately when fn succeeds on the first attempt', async () => {
    const fn = vi.fn(async () => 'ok');
    const sleep = vi.fn();
    await expect(retryWithBackoff(fn, { attempts: 3, sleep })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries with capped exponential backoff until fn succeeds', async () => {
    let count = 0;
    const delays = [];
    const fn = vi.fn(async (attempt) => {
      count += 1;
      if (attempt < 3) throw new Error(`fail-${attempt}`);
      return `ok-${count}`;
    });
    const sleep = vi.fn(async (ms) => { delays.push(ms); });

    await expect(
      retryWithBackoff(fn, { attempts: 4, baseMs: 100, maxMs: 250, sleep }),
    ).resolves.toBe('ok-4');

    expect(fn).toHaveBeenCalledTimes(4);
    expect(delays).toEqual([100, 200, 250]);
  });

  it('stops immediately when retryIf returns false', async () => {
    const err = new Error('fatal');
    const fn = vi.fn(async () => { throw err; });
    const sleep = vi.fn();

    await expect(
      retryWithBackoff(fn, { attempts: 5, retryIf: () => false, sleep }),
    ).rejects.toBe(err);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('aborts when signal is already aborted or aborts during sleep', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    const fn = vi.fn(async () => 'never');

    await expect(
      retryWithBackoff(fn, { attempts: 3, signal: controller.signal }),
    ).rejects.toThrow('stopped');
    expect(fn).not.toHaveBeenCalled();

    const controller2 = new AbortController();
    const fn2 = vi.fn(async () => {
      setTimeout(() => controller2.abort(new Error('canceled-in-sleep')), 10);
      throw new Error('transient');
    });

    await expect(
      retryWithBackoff(fn2, { attempts: 3, baseMs: 5_000, signal: controller2.signal }),
    ).rejects.toThrow('canceled-in-sleep');
    expect(fn2).toHaveBeenCalledTimes(1);
  });
});
