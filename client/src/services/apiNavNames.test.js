import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const handlers = vi.hoisted(() => ({}));
vi.mock('../hooks/useSocketEvent', () => ({
  subscribeSocketEvent: (event, handler) => { handlers[event] = handler; return () => {}; },
}));
vi.mock('../components/ui/Toast', () => {
  const toastFn = vi.fn();
  toastFn.error = vi.fn();
  return { default: toastFn };
});

import { listUniverseNames, getApps, navReadsReady } from './apiNavNames.js';

const ok = (json) => ({ ok: true, status: 200, json: async () => json });

beforeEach(async () => {
  await navReadsReady;
  vi.useFakeTimers();
  global.fetch = vi.fn(async () => ok([{ id: 'u1', name: 'One' }]));
});
afterEach(() => {
  handlers['universe:changed']?.();
  handlers['apps:changed']?.();
  vi.useRealTimers();
});

describe('shared nav reads', () => {
  it('aborting caller A does not abort caller B sharing the read', async () => {
    const a = new AbortController();
    const pa = listUniverseNames({ silent: true, signal: a.signal });
    const pb = listUniverseNames({ silent: true, signal: new AbortController().signal });
    a.abort();
    await expect(pa).rejects.toMatchObject({ name: 'AbortError' });
    await expect(pb).resolves.toEqual([{ id: 'u1', name: 'One' }]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][1].signal).toBeUndefined();
  });

  it('reuses the snapshot within the TTL and refetches after it', async () => {
    await listUniverseNames({ silent: true });
    await listUniverseNames({ silent: true });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2100);
    await listUniverseNames({ silent: true });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('universe:changed and apps:changed invalidate immediately', async () => {
    await listUniverseNames({ silent: true });
    handlers['universe:changed']();
    await listUniverseNames({ silent: true });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    await getApps();
    await getApps();
    expect(global.fetch).toHaveBeenCalledTimes(3);
    handlers['apps:changed']();
    await getApps();
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });
});
