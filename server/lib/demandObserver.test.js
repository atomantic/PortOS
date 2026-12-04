import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { broadcastToSet, createDemandObserver, createJsonSignature } from './demandObserver.js';

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('demandObserver', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('deduplicates concurrent probes and upgrades in-flight non-fresh reads', async () => {
    let resolveFirst;
    const probe = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValue({ status: 'fresh' });
    const observer = createDemandObserver({ intervalMs: 5000, probe });

    const a = observer.read();
    const b = observer.read();
    await flush();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenLastCalledWith({ fresh: false });

    const c = observer.read({ fresh: true });
    resolveFirst({ status: 'stale' });
    await expect(Promise.all([a, b, c])).resolves.toEqual([
      { status: 'fresh' },
      { status: 'fresh' },
      { status: 'fresh' },
    ]);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenLastCalledWith({ fresh: true });
  });

  it('fences internal invalidate() and external getRevision() changes during in-flight probes', async () => {
    let resolveFirst;
    let externalRev = 0;
    const probe = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ version: 2 });
    const onChange = vi.fn();
    const observer = createDemandObserver({
      intervalMs: 5000,
      probe,
      emitInitial: true,
      getRevision: () => externalRev,
      onChange,
    });

    const socket = { connected: true, emit: vi.fn() };
    observer.subscribe(socket);
    const waiter = observer.read();
    await flush();
    expect(probe).toHaveBeenCalledTimes(1);

    externalRev += 1;
    resolveFirst({ version: 1 });
    await expect(waiter).resolves.toEqual({ version: 2 });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ value: { version: 2 } }));

    let resolveSecond;
    probe.mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }))
      .mockResolvedValueOnce({ version: 3 });
    const thirdRead = observer.read({ fresh: true });
    await flush();
    observer.invalidate();
    resolveSecond({ version: 2 });
    await expect(thirdRead).resolves.toEqual({ version: 3 });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ value: { version: 3 } }));

    observer.reset();
  });

  it('suppresses stale state, callbacks, and timers after stop() while retrying on reconnect', async () => {
    let resolveStale;
    const probe = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockResolvedValue({ count: 2 });
    const onChange = vi.fn();
    const onSample = vi.fn();
    const onStop = vi.fn();
    const observer = createDemandObserver({
      intervalMs: 5000,
      probe,
      cache: true,
      emitInitial: true,
      onChange,
      onSample,
      onStop,
    });

    const socketA = { connected: true, emit: vi.fn() };
    observer.subscribe(socketA);
    await flush();
    expect(observer.isPending()).toBe(true);

    expect(observer.unsubscribe(socketA)).toBe(true);
    expect(onStop).toHaveBeenCalledTimes(1);

    // Settling after stop() must not repopulate cache, notify, or schedule timers.
    resolveStale({ count: 1 });
    await flush();
    expect(onSample).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Subsequent read does not receive suppressed pre-stop state from cache.
    await expect(observer.read()).resolves.toEqual({ count: 2 });
    expect(probe).toHaveBeenCalledTimes(2);

    // Now test disconnect + new subscriber while a probe is still in flight.
    let resolvePreReconnect;
    probe.mockImplementationOnce(() => new Promise((resolve) => { resolvePreReconnect = resolve; }))
      .mockResolvedValueOnce({ count: 3 });
    const socketB = { connected: true, emit: vi.fn() };
    observer.subscribe(socketB, { fresh: true });
    await flush();
    observer.unsubscribe(socketB);
    const socketC = { connected: true, emit: vi.fn() };
    observer.subscribe(socketC, { fresh: true });
    resolvePreReconnect({ count: 999 });
    await flush();

    expect(probe).toHaveBeenCalledTimes(4);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ value: { count: 3 } }));
    observer.reset();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('strips volatile keys, schedules unref timers while subscribed, and cleans up on unsubscribe', async () => {
    const probe = vi.fn()
      .mockResolvedValueOnce({ ready: true, timestamp: 't1', uptime: 10, latencyMs: 5 })
      .mockResolvedValueOnce({ ready: true, timestamp: 't2', uptime: 20, latencyMs: 12 })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ready: true, timestamp: 't3', uptime: 30 });
    const onChange = vi.fn();
    const observer = createDemandObserver({
      intervalMs: 2000,
      probe,
      signature: createJsonSignature(),
      onChange,
    });

    const socket = { connected: true, emit: vi.fn() };
    observer.subscribe(socket, { fresh: true });
    await flush();
    expect(onChange).not.toHaveBeenCalled(); // initial baseline when emitInitial=false
    expect(vi.getTimerCount()).toBe(1);

    // Volatile-only changes stay quiet.
    await vi.advanceTimersByTimeAsync(2000);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();

    // Probe error transitions signature to errorSignature, then recovery transitions back.
    await vi.advanceTimersByTimeAsync(2000);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ signature: 'probe-unavailable' }));

    await vi.advanceTimersByTimeAsync(2000);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ value: { ready: true, timestamp: 't3', uptime: 30 } }));

    observer.unsubscribe(socket);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe).toHaveBeenCalledTimes(4);
  });

  it('broadcasts only to connected sockets in a subscriber set', () => {
    const connected = { connected: true, emit: vi.fn() };
    const disconnected = { connected: false, emit: vi.fn() };
    const subscribers = new Set([connected, disconnected]);

    broadcastToSet(subscribers, 'sample:changed', { ok: true });

    expect(connected.emit).toHaveBeenCalledExactlyOnceWith('sample:changed', { ok: true });
    expect(disconnected.emit).not.toHaveBeenCalled();
  });
});
