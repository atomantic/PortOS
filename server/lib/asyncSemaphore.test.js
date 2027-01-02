import { describe, it, expect } from 'vitest';
import { createSemaphore } from './asyncSemaphore.js';

describe('asyncSemaphore.js', () => {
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
  });
});
