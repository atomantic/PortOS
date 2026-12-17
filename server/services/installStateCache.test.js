import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  getCachedInstallState,
  refreshInstallState,
  INSTALL_STATE_MAX_AGE_MS,
  __resetInstallStateCacheForTest
} from './installState.js';
import { updateEvents } from './socket/updateEvents.js';

const state = (outOfSync, currentCommit = 'aaa') => ({ outOfSync, currentCommit, extra: 1 });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const settle = () => new Promise(resolve => setImmediate(resolve));

describe('install state cache', () => {
  let pushed;
  let clock;
  beforeEach(() => {
    __resetInstallStateCacheForTest();
    pushed = [];
    clock = 1_000_000;
    updateEvents.removeAllListeners('update:install-state');
    updateEvents.on('update:install-state', (payload) => pushed.push(payload));
  });
  const opts = (read) => ({ read, now: () => clock });

  it('returns null at once on the first call and never waits for the read', () => {
    const gate = deferred();
    const read = vi.fn(() => gate.promise);
    expect(getCachedInstallState(opts(read))).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('serves the remembered value and reads once for calls inside the max age', async () => {
    const read = vi.fn(async () => state(true));
    getCachedInstallState(opts(read));
    await settle();
    clock += INSTALL_STATE_MAX_AGE_MS - 1;
    expect(getCachedInstallState(opts(read))).toEqual(state(true));
    expect(getCachedInstallState(opts(read))).toEqual(state(true));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('refreshes in the background after the max age while still serving the old value', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(state(false))
      .mockResolvedValueOnce(state(true, 'bbb'));
    getCachedInstallState(opts(read));
    await settle();
    clock += INSTALL_STATE_MAX_AGE_MS + 1;
    expect(getCachedInstallState(opts(read))).toEqual(state(false));
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(getCachedInstallState(opts(read))).toEqual(state(true, 'bbb'));
  });

  it('shares one read between concurrent callers', async () => {
    const gate = deferred();
    const read = vi.fn(() => gate.promise);
    getCachedInstallState(opts(read));
    getCachedInstallState(opts(read));
    const a = refreshInstallState(opts(read));
    expect(refreshInstallState(opts(read))).toBe(a);
    gate.resolve(state(false));
    await a;
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('pushes the advisory on the first read and when outOfSync or the commit changes, not otherwise', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(state(false))
      .mockResolvedValueOnce(state(false))
      .mockResolvedValueOnce(state(true))
      .mockResolvedValueOnce(state(true, 'bbb'));
    for (let i = 0; i < 4; i += 1) await refreshInstallState(opts(read));
    expect(pushed).toEqual([
      { outOfSync: false, currentCommit: 'aaa' },
      { outOfSync: true, currentCommit: 'aaa' },
      { outOfSync: true, currentCommit: 'bbb' }
    ]);
  });

  it('keeps the previous value and retries after a failed read', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(state(true))
      .mockRejectedValueOnce(new Error('git unavailable'))
      .mockResolvedValueOnce(state(false));
    await refreshInstallState(opts(read));
    clock += INSTALL_STATE_MAX_AGE_MS + 1;
    expect(getCachedInstallState(opts(read))).toEqual(state(true));
    await settle();
    expect(getCachedInstallState(opts(read))).toEqual(state(true));
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
    expect(getCachedInstallState(opts(read))).toEqual(state(false));
  });
});
