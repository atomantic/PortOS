import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../services/apiVoiceAvatar', () => ({ fetchAvatarLibrary: vi.fn() }));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));

import { fetchAvatarLibrary } from '../../services/apiVoiceAvatar';
import socket from '../../services/socket';
import { useAvatarLibrary } from './useAvatarLibrary';

const LIBRARY_CHANGED = 'voice:avatar:library:changed';
const first = { active: 0, channels: [], avatars: [] };
const second = { ...first, active: 1 };
const handlers = new Map();

beforeEach(() => {
  vi.resetAllMocks();
  handlers.clear();
  fetchAvatarLibrary.mockResolvedValue(first);
  socket.on.mockImplementation((event, handler) => handlers.set(event, handler));
  socket.off.mockImplementation((event, handler) => {
    if (handlers.get(event) === handler) handlers.delete(event);
  });
});

afterEach(() => vi.restoreAllMocks());

it('shares one initial fetch and listener set until the last enabled consumer leaves', async () => {
  const addListener = vi.spyOn(document, 'addEventListener');
  const removeListener = vi.spyOn(document, 'removeEventListener');
  const a = renderHook(() => useAvatarLibrary());
  const b = renderHook(({ enabled }) => useAvatarLibrary(enabled), { initialProps: { enabled: true } });

  await waitFor(() => expect(b.result.current.data).toBe(first));
  expect(a.result.current.data).toBe(first);
  expect(fetchAvatarLibrary).toHaveBeenCalledTimes(1);
  expect(socket.on.mock.calls.map(([event]) => event)).toEqual([LIBRARY_CHANGED, 'connect']);
  const visibilitySubscriptions = addListener.mock.calls.filter(([event]) => event === 'visibilitychange');
  expect(visibilitySubscriptions).toHaveLength(1);

  a.unmount();
  expect(socket.off).not.toHaveBeenCalled();
  b.rerender({ enabled: false });
  expect(handlers.size).toBe(0);
  expect(removeListener).toHaveBeenCalledWith(...visibilitySubscriptions[0]);
});

it('keeps disabled consumers idle even when an enabled consumer is present', async () => {
  const disabled = renderHook(() => useAvatarLibrary(false));
  await act(async () => disabled.result.current.refetch());
  expect(fetchAvatarLibrary).not.toHaveBeenCalled();
  expect(socket.on).not.toHaveBeenCalled();

  const enabled = renderHook(() => useAvatarLibrary());
  await waitFor(() => expect(enabled.result.current.data).toBe(first));
  await act(async () => {
    disabled.result.current.updateData(second);
    await disabled.result.current.refetch();
  });
  expect(disabled.result.current.data).toBeNull();
  expect(enabled.result.current.data).toBe(first);
  expect(fetchAvatarLibrary).toHaveBeenCalledTimes(1);
});

it('coalesces socket invalidations and reconnect while a read is pending', async () => {
  const stale = Promise.withResolvers();
  const reconciled = Promise.withResolvers();
  fetchAvatarLibrary.mockReturnValueOnce(stale.promise).mockReturnValueOnce(reconciled.promise);
  const { result } = renderHook(() => useAvatarLibrary());
  await waitFor(() => expect(fetchAvatarLibrary).toHaveBeenCalledTimes(1));

  act(() => {
    handlers.get(LIBRARY_CHANGED)();
    handlers.get(LIBRARY_CHANGED)();
    handlers.get('connect')();
  });
  expect(fetchAvatarLibrary).toHaveBeenCalledTimes(1);
  await act(async () => stale.resolve(first));
  expect(fetchAvatarLibrary).toHaveBeenCalledTimes(2);
  expect(result.current.data).toBeNull();

  await act(async () => reconciled.resolve(second));
  expect(result.current.data).toBe(second);

  await act(async () => handlers.get('connect')());
  expect(fetchAvatarLibrary).toHaveBeenCalledTimes(3);
  expect(result.current.data).toBe(first);
});

it('defers hidden socket refreshes until visibility returns', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const { result } = renderHook(() => useAvatarLibrary());
  await act(async () => {
    handlers.get(LIBRARY_CHANGED)();
    handlers.get('connect')();
  });
  expect(fetchAvatarLibrary).not.toHaveBeenCalled();

  visibility.mockReturnValue('visible');
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(fetchAvatarLibrary).toHaveBeenCalledTimes(1);
  expect(result.current.data).toBe(first);
});

it('publishes a mutation to every enabled consumer and ignores an older read', async () => {
  const stale = Promise.withResolvers();
  fetchAvatarLibrary.mockReturnValueOnce(stale.promise);
  const a = renderHook(() => useAvatarLibrary());
  const b = renderHook(() => useAvatarLibrary());
  await waitFor(() => expect(fetchAvatarLibrary).toHaveBeenCalledTimes(1));

  act(() => a.result.current.updateData(second));
  expect(a.result.current.data).toBe(second);
  expect(b.result.current).toMatchObject({ data: second, loading: false, error: null });

  await act(async () => stale.resolve(first));
  expect(b.result.current.data).toBe(second);
  expect(fetchAvatarLibrary).toHaveBeenCalledTimes(1);
});

it('retains loaded data after a failed refresh and clears the error on retry', async () => {
  const { result } = renderHook(() => useAvatarLibrary());
  await waitFor(() => expect(result.current.data).toBe(first));

  const error = new Error('Library read failed');
  fetchAvatarLibrary.mockRejectedValueOnce(error);
  await act(async () => result.current.refetch());
  expect(result.current).toMatchObject({ data: first, loading: false, error });

  fetchAvatarLibrary.mockResolvedValueOnce(second);
  await act(async () => result.current.refetch());
  expect(result.current).toMatchObject({ data: second, loading: false, error: null });
});

it('aborts a pending request and drops queued invalidations when the last consumer unmounts', async () => {
  const stale = Promise.withResolvers();
  fetchAvatarLibrary.mockReturnValueOnce(stale.promise);
  const { unmount } = renderHook(() => useAvatarLibrary());
  await waitFor(() => expect(fetchAvatarLibrary).toHaveBeenCalledTimes(1));
  const { signal } = fetchAvatarLibrary.mock.calls[0][0];
  act(() => handlers.get(LIBRARY_CHANGED)());

  unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => stale.resolve(second));
  expect(fetchAvatarLibrary).toHaveBeenCalledTimes(1);

  const { result } = renderHook(() => useAvatarLibrary());
  expect(result.current.data).toBeNull();
  await waitFor(() => expect(result.current.data).toBe(first));
});
