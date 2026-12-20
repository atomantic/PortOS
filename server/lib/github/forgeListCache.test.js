import { describe, it, expect, vi } from 'vitest';
import { createForgeListCache } from './forgeListCache.js';

const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

describe('createForgeListCache', () => {
  it('serves a fresh entry without loading again and reloads after the TTL', async () => {
    let clock = 0;
    const cache = createForgeListCache({ ttlMs: 100, now: () => clock });
    const load = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second');
    expect(await cache.get('a', load)).toBe('first');
    clock = 99;
    expect(await cache.get('a', load)).toBe('first');
    clock = 100;
    expect(await cache.get('a', load)).toBe('second');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('shares one load between concurrent misses', async () => {
    const cache = createForgeListCache();
    const gate = deferred();
    const load = vi.fn(() => gate.promise);
    const calls = Promise.all([cache.get('a', load), cache.get('a', load), cache.get('a', load)]);
    gate.resolve('value');
    expect(await calls).toEqual(['value', 'value', 'value']);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('refresh bypasses a fresh entry and stores its answer', async () => {
    const cache = createForgeListCache();
    const load = vi.fn().mockResolvedValueOnce('old').mockResolvedValueOnce('new');
    await cache.get('a', load);
    expect(await cache.get('a', load, { refresh: true })).toBe('new');
    expect(await cache.get('a', load)).toBe('new');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not store a result shouldCache rejects', async () => {
    const cache = createForgeListCache({ shouldCache: value => !value.transient });
    const load = vi.fn().mockResolvedValueOnce({ transient: true }).mockResolvedValueOnce({ transient: false });
    await cache.get('a', load);
    expect(await cache.get('a', load)).toEqual({ transient: false });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('invalidate drops an entry, and a load that began before it is not stored', async () => {
    const cache = createForgeListCache();
    await cache.get('a', async () => 'v1');
    cache.invalidate('a');
    const gate = deferred();
    const pending = cache.get('a', () => gate.promise);
    cache.invalidate('a');
    gate.resolve('stale');
    expect(await pending).toBe('stale');
    const load = vi.fn().mockResolvedValue('fresh');
    expect(await cache.get('a', load)).toBe('fresh');
    expect(load).toHaveBeenCalledTimes(1);
  });

  describe('stale-while-revalidate', () => {
    const swrCache = (clockRef) => createForgeListCache({ ttlMs: 100, staleWhileRevalidateMs: 1000, now: () => clockRef.t });
    const settle = () => new Promise(resolve => setImmediate(resolve));

    it('serves a lapsed entry at once and refreshes it once in the background', async () => {
      const clock = { t: 0 };
      const cache = swrCache(clock);
      await cache.get('a', async () => 'old');
      clock.t = 500;
      const gate = deferred();
      const load = vi.fn(() => gate.promise);

      expect(await cache.get('a', load)).toBe('old');
      expect(await cache.get('a', load)).toBe('old');
      expect(load).toHaveBeenCalledTimes(1);

      gate.resolve('new');
      await settle();
      expect(await cache.get('a', load)).toBe('new');
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('loads synchronously once the stale window has also lapsed', async () => {
      const clock = { t: 0 };
      const cache = swrCache(clock);
      await cache.get('a', async () => 'old');
      clock.t = 1100;
      expect(await cache.get('a', async () => 'new')).toBe('new');
    });

    it('refresh waits for a fresh read instead of serving the stale entry', async () => {
      const clock = { t: 0 };
      const cache = swrCache(clock);
      await cache.get('a', async () => 'old');
      clock.t = 500;
      expect(await cache.get('a', async () => 'new', { refresh: true })).toBe('new');
    });

    it('never serves an invalidated entry stale', async () => {
      const clock = { t: 0 };
      const cache = swrCache(clock);
      await cache.get('a', async () => 'old');
      clock.t = 500;
      cache.invalidate('a');
      expect(await cache.get('a', async () => 'new')).toBe('new');
    });

    it('keeps the stale entry when the background refresh fails or is not cacheable', async () => {
      const clock = { t: 0 };
      const cache = createForgeListCache({
        ttlMs: 100, staleWhileRevalidateMs: 1000, now: () => clock.t, shouldCache: value => !value.transient,
      });
      await cache.get('a', async () => ({ v: 'old' }));
      clock.t = 500;
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await cache.get('a', async () => { throw new Error('forge down'); })).toEqual({ v: 'old' });
      await settle();
      expect(await cache.get('a', async () => ({ transient: true }))).toEqual({ v: 'old' });
      await settle();
      expect(await cache.get('a', async () => ({ v: 'again' }))).toEqual({ v: 'old' });
      log.mockRestore();
    });
  });
});
