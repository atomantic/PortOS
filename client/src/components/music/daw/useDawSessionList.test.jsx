import { EventEmitter } from 'node:events';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import socket from '../../../services/socket';
import { listDawProjects, listDawSessions } from '../../../services/apiDaw.js';
import { useDawSessionList } from './useDawSessionList.js';

vi.mock('../../../services/socket', () => ({ default: new EventEmitter() }));
vi.mock('../../../services/apiDaw.js', () => ({
  listDawProjects: vi.fn(),
  listDawSessions: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('refreshes projects and library tracks on socket changes and reconnect', async () => {
  const initial = { sessions: [{ id: 'original' }], library: [] };
  const renamed = { sessions: [{ id: 'original', title: 'Renamed' }], library: [] };
  const withTrack = { ...renamed, library: [{ id: 'track' }] };
  const renamedRead = Promise.withResolvers();
  listDawProjects.mockResolvedValueOnce(initial)
    .mockReturnValueOnce(renamedRead.promise)
    .mockResolvedValueOnce(withTrack)
    .mockResolvedValueOnce({ sessions: [], library: withTrack.library });

  const { result } = renderHook(() => useDawSessionList({ includeLibrary: true }));
  await waitFor(() => expect(result.current).toMatchObject({ ...initial, status: 'ready' }));

  act(() => { socket.emit('daw:changed'); });
  expect(result.current).toMatchObject({ ...initial, status: 'ready' });
  await act(async () => { renamedRead.resolve(renamed); });
  expect(result.current).toMatchObject({ ...renamed, status: 'ready' });

  await act(async () => { socket.emit('track:changed'); });
  expect(result.current).toMatchObject({ ...withTrack, status: 'ready' });

  await act(async () => { socket.emit('connect'); });
  expect(result.current).toMatchObject({ sessions: [], library: withTrack.library, status: 'ready' });
});

it('discards the old read after changing scope and ignores track events in sessions-only mode', async () => {
  const oldRead = Promise.withResolvers();
  const sessions = [{ id: 'session' }];
  listDawProjects.mockReturnValueOnce(oldRead.promise);
  listDawSessions.mockResolvedValueOnce(sessions);
  const { result, rerender, unmount } = renderHook(useDawSessionList, { initialProps: { includeLibrary: true } });

  rerender({ includeLibrary: false });
  await act(async () => { oldRead.resolve({ sessions: [], library: [{ id: 'old-track' }] }); });
  expect(result.current).toMatchObject({ sessions, library: [], status: 'ready' });

  await act(async () => { socket.emit('track:changed'); });
  expect(listDawSessions).toHaveBeenCalledTimes(1);

  const pendingRead = Promise.withResolvers();
  listDawSessions.mockReturnValueOnce(pendingRead.promise);
  act(() => {
    socket.emit('daw:changed');
    socket.emit('daw:changed');
  });
  unmount();
  await act(async () => { pendingRead.resolve([]); });
  expect(listDawSessions).toHaveBeenCalledTimes(2);
});
