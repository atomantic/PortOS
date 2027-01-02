import { afterEach, describe, it, expect, vi } from 'vitest';
import { createSemaphore } from './asyncSemaphore.js';

describe('asyncSemaphore.js', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('createSemaphore', () => {
    it('caps peak concurrent operations at the configured limit using deferred gates', async () => {
      const limit = 3;
      const withPermit = createSemaphore(limit);
      let active = 0;
      let peak = 0;
      const gates = Array.from({ length: 10 }, () => Promise.withResolvers());
      const started = [];

      const tasks = gates.map((gate, index) => withPermit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        started.push(index);
        try {
          await gate.promise;
          return `item-${index}`;
        } finally {
          active -= 1;
        }
      }));

      // Only the first `limit` tasks may enter concurrently.
      await Promise.resolve();
      expect(active).toBe(limit);
      expect(started).toEqual([0, 1, 2]);

      // Release in waves so every queued caller runs under the cap.
      for (const gate of gates) {
        gate.resolve();
        await Promise.resolve();
        expect(active).toBeLessThanOrEqual(limit);
      }

      const results = await Promise.all(tasks);
      expect(results).toEqual(gates.map((_, i) => `item-${i}`));
      expect(peak).toBe(limit);
      expect(active).toBe(0);
    });

    it('releases permits on both async rejections and synchronous throws', async () => {
      const withPermit = createSemaphore(2);
      const gate = Promise.withResolvers();

      const held = withPermit(() => gate.promise);
      const asyncFail = withPermit(async () => {
        throw new Error('async boom');
      });
      const syncFail = withPermit(() => {
        throw new Error('sync boom');
      });
      const afterFailures = withPermit(async () => 'ok');

      await expect(asyncFail).rejects.toThrow('async boom');
      await expect(syncFail).rejects.toThrow('sync boom');
      // The second slot was freed after both failures, so `afterFailures` completes
      // even while `held` still occupies the first slot.
      await expect(afterFailures).resolves.toBe('ok');

      gate.resolve('done');
      await expect(held).resolves.toBe('done');
    });

    it('rejects non-positive or non-integer limits', () => {
      expect(() => createSemaphore(0)).toThrow(RangeError);
      expect(() => createSemaphore(-2)).toThrow(RangeError);
      expect(() => createSemaphore(1.5)).toThrow(RangeError);
      expect(() => createSemaphore(Number.NaN)).toThrow(RangeError);
      expect(() => createSemaphore('4')).toThrow(RangeError);
    });

    it('removes expired queued waiters on timeoutMs without consuming permits or invoking fn', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const withPermit = createSemaphore(1);
      const blockerGate = Promise.withResolvers();
      const blocker = withPermit(() => blockerGate.promise);

      const expiredFn = vi.fn(async () => 'never');
      const liveFn = vi.fn(async () => 'ran-live');

      let expiredErr = null;
      const expiredTask = withPermit(expiredFn, { timeoutMs: 500 }).catch((err) => {
        expiredErr = err;
      });
      const liveTask = withPermit(liveFn, { timeoutMs: 5_000 });

      await vi.advanceTimersByTimeAsync(501);
      await expiredTask;
      expect(expiredErr).toBeInstanceOf(DOMException);
      expect(expiredErr.name).toBe('TimeoutError');
      expect(expiredFn).not.toHaveBeenCalled();

      // Releasing the blocker hands the permit directly to the live waiter without leaking a permit.
      blockerGate.resolve('blocker-done');
      await expect(blocker).resolves.toBe('blocker-done');
      await expect(liveTask).resolves.toBe('ran-live');
      expect(liveFn).toHaveBeenCalledTimes(1);
      expect(expiredFn).not.toHaveBeenCalled();

      // Semaphore has full capacity again.
      await expect(withPermit(async () => 'after')).resolves.toBe('after');
    });

    it('supports AbortSignal for pre-aborted and queued waiters without consuming permits', async () => {
      const withPermit = createSemaphore(1);
      const preAborted = new AbortController();
      preAborted.abort(new Error('already cancelled'));
      const neverFn = vi.fn(async () => 'nope');

      await expect(withPermit(neverFn, { signal: preAborted.signal })).rejects.toThrow('already cancelled');
      await expect(withPermit(neverFn, { timeoutMs: 0 })).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(neverFn).not.toHaveBeenCalled();

      const gate = Promise.withResolvers();
      const held = withPermit(() => gate.promise);

      const queuedController = new AbortController();
      const queuedAbortedFn = vi.fn(async () => 'aborted');
      const queuedAborted = withPermit(queuedAbortedFn, { signal: queuedController.signal });
      const nextAfterAbort = withPermit(async () => 'survived');

      queuedController.abort(new Error('stop waiting'));
      await expect(queuedAborted).rejects.toThrow('stop waiting');
      expect(queuedAbortedFn).not.toHaveBeenCalled();

      gate.resolve('held-done');
      await expect(held).resolves.toBe('held-done');
      await expect(nextAfterAbort).resolves.toBe('survived');
      expect(queuedAbortedFn).not.toHaveBeenCalled();
    });
  });
});
