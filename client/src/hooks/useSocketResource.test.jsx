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
    socket.isInitialConnect = true;
    await act(async () => { socket.emit('connect'); });
    expect(load).toHaveBeenCalledTimes(1);
    socket.isInitialConnect = false;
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

  it('does not impose a blanket timeout when requestTimeoutMs is omitted and recovers with REQUEST_TIMEOUT when configured', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers();
    const loadSlow = vi.fn().mockReturnValueOnce(slow.promise);
    const { result: unbounded } = renderHook(() => useSocketResource(loadSlow, { events }));

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(loadSlow.mock.calls[0][0].signal.aborted).toBe(false);
    expect(unbounded.current.loading).toBe(true);
    await act(async () => { slow.resolve('done'); });
    expect(unbounded.current).toMatchObject({ data: 'done', error: null, loading: false });

    const stalled = Promise.withResolvers();
    const load = vi.fn()
      .mockReturnValueOnce(stalled.promise)
      .mockResolvedValueOnce('recovered');
    const { result } = renderHook(() => useSocketResource(load, { events, requestTimeoutMs: 500 }));

    expect(result.current.loading).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    expect(load.mock.calls[0][0].signal.aborted).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toMatchObject({
      code: 'REQUEST_TIMEOUT',
      message: expect.stringContaining('timed out'),
    });

    await act(async () => { await result.current.refetch(); });
    expect(result.current).toMatchObject({ data: 'recovered', error: null, loading: false });
  });
});
