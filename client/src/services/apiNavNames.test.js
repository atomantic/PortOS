import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const handlers = vi.hoisted(() => ({}));
vi.mock('../hooks/useSocketEvent', () => ({
  subscribeSocketEvent: (event, handler) => { handlers[event] = handler; return () => {}; },
}));
vi.mock('./socket', () => ({
  onSocketReconnect: (handler) => { handlers.reconnect = handler; return () => {}; },
}));
vi.mock('../components/ui/Toast', () => {
  const toastFn = vi.fn();
  toastFn.error = vi.fn();
  return { default: toastFn };
});

import './navReadInvalidation.js';
import { listUniverseNames, getApps } from './apiNavNames.js';

const ok = (json) => ({ ok: true, status: 200, json: async () => json });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => ok([{ id: 'u1', name: 'One' }])));
});
afterEach(() => {
  handlers['universe:changed']?.();
  handlers['apps:changed']?.();
  vi.unstubAllGlobals();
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
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch.mock.calls[0][1].signal).toBeUndefined();
  });

  it('reuses the snapshot within the TTL and refetches after it', async () => {
    await listUniverseNames({ silent: true });
    await listUniverseNames({ silent: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2100);
    await listUniverseNames({ silent: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('a socket reconnect invalidates both nav reads so they refetch fresh', async () => {
    await listUniverseNames({ silent: true });
    await getApps();
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    handlers.reconnect();
    await listUniverseNames({ silent: true });
    await getApps();
    expect(globalThis.fetch).toHaveBeenCalledTimes(4);
  });

  it('universe:changed and apps:changed invalidate immediately', async () => {
    await listUniverseNames({ silent: true });
    handlers['universe:changed']();
    await listUniverseNames({ silent: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    await getApps();
    await getApps();
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    handlers['apps:changed']();
    await getApps();
    expect(globalThis.fetch).toHaveBeenCalledTimes(4);
  });

  it('deduplicates getApps reads per query string and invalidates all views on apps:changed', async () => {
    await getApps({ silent: true, view: 'picker' });
    await getApps({ silent: true, view: 'picker' });
    await getApps({ silent: true, view: 'picker', includeGit: true });
    await getApps({ silent: true, view: 'picker', includeGit: true });
    await getApps({ silent: true, view: 'nav' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(globalThis.fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/apps?view=picker',
      '/api/apps?view=picker&includeGit=true',
      '/api/apps?view=nav',
    ]);

    handlers['apps:changed']();
    await getApps({ silent: true, view: 'picker' });
    await getApps({ silent: true, view: 'picker', includeGit: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(5);
  });
});
