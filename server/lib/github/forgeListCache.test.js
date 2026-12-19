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
});
