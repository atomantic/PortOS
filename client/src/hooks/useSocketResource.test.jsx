import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import socket from '../services/socket';
import { useSocketResource } from './useSocketResource';

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

const event = 'resource:changed';
const events = [event];

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('useSocketResource', () => {
  it('reads missed changes on visible reconnect or tab show without duplicating the entry read', async () => {
    let record = 'initial';
    const load = vi.fn(() => Promise.resolve(record));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const { result } = renderHook(() => useSocketResource(load, { events }));
    await act(async () => { socket.emit('connect'); });
    expect(load.mock.calls.length).toBeLessThanOrEqual(2);
    expect(result.current.data).toBe('initial');

    record = 'changed while disconnected';
    await act(async () => { socket.emit('connect'); });
    expect(result.current.data).toBe(record);
    load.mockClear();

    await act(async () => {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      record = 'changed while hidden';
      socket.emit('connect');
    });
    expect(load).not.toHaveBeenCalled();
    await act(async () => {
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBe(record);
  });

  it('ignores unrelated events and drops queued work and late results on a resource switch', async () => {
    const stale = Promise.withResolvers();
    const load = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue('current');
    const { result, rerender } = renderHook(({ resourceKey }) => useSocketResource(load, {
      events,
      resourceKey,
      matchesEvent: payload => payload.key === resourceKey,
    }), { initialProps: { resourceKey: 'old' } });

    await act(async () => {});
    await act(async () => { socket.emit(event, { key: 'old' }); });
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => { rerender({ resourceKey: 'new' }); });
    expect(load.mock.calls[0][0].signal.aborted).toBe(true);
    expect(load.mock.calls[1][0]).toMatchObject({ reconcile: true, events: [] });

    await act(async () => {
      socket.emit(event, { key: 'old' });
      stale.resolve('stale');
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current.data).toBe('current');
  });

  it('keeps a local mutation when a pre-mutation read settles', async () => {
    const stale = Promise.withResolvers();
    const load = vi.fn()
      .mockResolvedValueOnce(['initial'])
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(['local', 'b']);
    const { result } = renderHook(() => useSocketResource(load, { events }));
    await act(async () => {});
    await act(async () => { socket.emit(event, 'a'); });
    act(() => { result.current.updateData(previous => [...previous, 'local']); });
    await act(async () => { stale.resolve(['stale']); });
    expect(result.current.data).toEqual(['initial', 'local']);
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => { socket.emit(event, 'b'); });
    expect(load.mock.calls[2][0].events).toEqual([{ event, payload: 'b' }]);
    expect(result.current.data).toEqual(['local', 'b']);
  });

  it('carries ordered events past a superseded timeout and allows a full retry after a failed read', async () => {
    vi.useFakeTimers();
    const stalled = Promise.withResolvers();
    const load = vi.fn()
      .mockResolvedValueOnce('initial')
      .mockReturnValueOnce(stalled.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('reconciled');
    const { result } = renderHook(() => useSocketResource(load, { events, requestTimeoutMs: 100 }));
    await act(async () => {});
    await act(async () => { socket.emit(event, 'a'); });
    await act(async () => { socket.emit(event, 'b'); });
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(load.mock.calls[1][0].signal.aborted).toBe(true);
    expect(load.mock.calls[2][0]).toMatchObject({
      reconcile: false,
      events: [{ event, payload: 'a' }, { event, payload: 'b' }],
    });
    expect(result.current).toMatchObject({ data: 'initial', error: { message: 'offline' } });

    await act(async () => { await result.current.refetch(); });
    expect(load.mock.calls[3][0]).toMatchObject({ reconcile: true, events: [] });
    await act(async () => { stalled.resolve('stale'); });
    expect(result.current).toMatchObject({ data: 'reconciled', error: null });
  });

  it('skips duplicate cold-boot read on initial connect when healthy, retries when initial read failed, and reconciles on reconnect', async () => {
    const ON_RECONNECT = Symbol.for('portos.socket.onReconnect');
    const reconnectHandlers = new Set();
    let seenConnect = false;
    socket[ON_RECONNECT] = (fn) => {
      reconnectHandlers.add(fn);
      return () => reconnectHandlers.delete(fn);
    };
    const emitConnect = () => {
      const isReconnect = seenConnect;
      seenConnect = true;
      socket.emit('connect');
      if (isReconnect) {
        for (const fn of [...reconnectHandlers]) fn();
      }
    };
    try {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      const load = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('after-reconnect');
      const { result, unmount } = renderHook(() => useSocketResource(load, { events }));
      await act(async () => {});
      expect(load).toHaveBeenCalledTimes(1);
      expect(result.current.data).toBe('first');

      // Initial cold-boot connect does NOT duplicate the healthy entry read.
      await act(async () => { emitConnect(); });
      expect(load).toHaveBeenCalledTimes(1);

      // Subsequent reconnect reconciles.
      await act(async () => { emitConnect(); });
      expect(load).toHaveBeenCalledTimes(2);
      expect(result.current.data).toBe('after-reconnect');
      unmount();

      // If the entry read failed during an outage, initial connect recovers it.
      seenConnect = false;
      const recoveringLoad = vi.fn()
        .mockRejectedValueOnce(new Error('boot-outage'))
        .mockResolvedValueOnce('recovered');
      const second = renderHook(() => useSocketResource(recoveringLoad, { events }));
      await act(async () => {});
      expect(recoveringLoad).toHaveBeenCalledTimes(1);
      expect(second.result.current.error?.message).toBe('boot-outage');
      await act(async () => { emitConnect(); });
      expect(recoveringLoad).toHaveBeenCalledTimes(2);
      expect(second.result.current).toMatchObject({ data: 'recovered', error: null });
      second.unmount();
    } finally {
      delete socket[ON_RECONNECT];
    }
  });
});
