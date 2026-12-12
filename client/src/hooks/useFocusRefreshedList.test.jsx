import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useFocusRefreshedList } from './useFocusRefreshedList.js';

const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    on: vi.fn((event, handler) => handlers.set(event, [...(handlers.get(event) || []), handler])),
    off: vi.fn((event, handler) => handlers.set(event, (handlers.get(event) || []).filter((h) => h !== handler))),
    emit: (event, data) => (handlers.get(event) || []).forEach((h) => h(data)),
    count: (event) => (handlers.get(event) || []).length,
  };
});
vi.mock('../services/socket', () => ({
  default: socket,
  onSocketReconnect: (handler) => {
    socket.on('reconnect', handler);
    return () => socket.off('reconnect', handler);
  },
}));

const RECORD_EVENTS = ['example:record:changed'];

const reconnect = () => act(() => { socket.emit('reconnect'); });

describe('useFocusRefreshedList', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fetches once on mount and returns a name-sorted array', async () => {
    const fetchFn = vi.fn().mockResolvedValue([
      { id: '2', name: 'Zebra' },
      { id: '1', name: 'apple' },
    ]);
    const { result } = renderHook(() => useFocusRefreshedList(fetchFn));

    await waitFor(() => expect(result.current.length).toBe(2));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith({ silent: true, signal: expect.any(AbortSignal) });
    // Case-insensitive sort: 'apple' before 'Zebra'.
    expect(result.current.map((i) => i.id)).toEqual(['1', '2']);
  });

  it('preserves the previous array reference when the signature is unchanged', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce([{ id: '1', name: 'A' }])
      .mockResolvedValue([{ id: '1', name: 'A' }]);
    const { result } = renderHook(() => useFocusRefreshedList(fetchFn));

    await waitFor(() => expect(result.current.length).toBe(1));
    const first = result.current;

    reconnect();
    await waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(2));
    expect(result.current).toBe(first); // same id|name signature → no new array
  });

  it('replaces the array when the signature changes', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce([{ id: '1', name: 'A' }])
      .mockResolvedValue([{ id: '1', name: 'A renamed' }]);
    const { result } = renderHook(() => useFocusRefreshedList(fetchFn));

    await waitFor(() => expect(result.current[0].name).toBe('A'));

    reconnect();
    await waitFor(() => expect(result.current[0].name).toBe('A renamed'));
  });

  it('coerces a non-array result to an empty array and warns on rejection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchFn = vi.fn().mockResolvedValue(null);
    const { result } = renderHook(() => useFocusRefreshedList(fetchFn, 'widgets'));
    await waitFor(() => expect(fetchFn).toHaveBeenCalled());
    expect(result.current).toEqual([]);

    const rejectFn = vi.fn().mockRejectedValue(new Error('boom'));
    renderHook(() => useFocusRefreshedList(rejectFn, 'widgets'));
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(warn.mock.calls.some((c) => String(c[0]).includes('widgets'))).toBe(true);
    warn.mockRestore();
  });

  it('reloads once per burst of record change events so an in-app create, rename or delete reaches the list', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce([{ id: '1', name: 'A' }])
      .mockResolvedValue([{ id: '1', name: 'A' }, { id: '2', name: 'B' }]);
    const { result } = renderHook(() => useFocusRefreshedList(fetchFn, 'records', RECORD_EVENTS));
    await waitFor(() => expect(result.current.length).toBe(1));

    act(() => {
      socket.emit('example:record:changed', { id: '2' });
      socket.emit('example:record:changed', { id: '2' });
      socket.emit('example:record:changed', { id: '1' });
    });
    await waitFor(() => expect(result.current.map((i) => i.id)).toEqual(['1', '2']), { timeout: 3000 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('reconciles after an in-flight read without displaying its stale result', async () => {
    let resolveFirst;
    const fetchFn = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValue([{ id: '2', name: 'B' }]);
    const { result } = renderHook(() => useFocusRefreshedList(fetchFn, 'records', RECORD_EVENTS));
    await waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    act(() => { socket.emit('connect'); });
    await act(async () => {});
    expect(socket.count('connect')).toBe(0);
    reconnect();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await act(async () => { resolveFirst([{ id: '1', name: 'A deleted since' }]); });
    await waitFor(() => expect(result.current.map((i) => i.id)).toEqual(['2']));
  });

  it('detaches record and reconnect listeners on unmount', async () => {
    const fetchFn = vi.fn().mockResolvedValue([]);
    const { unmount } = renderHook(() => useFocusRefreshedList(fetchFn, 'records', RECORD_EVENTS));
    await waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    expect(socket.count('example:record:changed')).toBe(1);
    unmount();
    expect(socket.count('example:record:changed')).toBe(0);
    expect(socket.count('reconnect')).toBe(0);
  });
});
