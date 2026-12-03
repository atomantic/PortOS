import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { startRealtimeServer } from '../../../test/fixtures/realtimeServer.js';
import useLoomPlaybackState from './useLoomPlaybackState.js';

const { endpoint } = vi.hoisted(() => ({ endpoint: { url: '' } }));

vi.mock('../../services/socket', () => ({ default: null }));
vi.mock('../../../../server/lib/realtime/client.js', async (importOriginal) => {
  const client = await importOriginal();
  return {
    ...client,
    io: (path, options) => client.io(endpoint.url + path, { ...options, reconnection: false }),
  };
});

it('receives hosted playback status after switching session ids', async () => {
  const { server, url } = await startRealtimeServer();
  const hosted = server.of('/fableloom-hosted');
  const connections = [];
  hosted.on('connection', (socket) => {
    const { sessionId } = socket.handshake.auth;
    connections.push(sessionId);
    socket.emit('hosted:turn:phase', { phase: sessionId === 'first' ? 'listening' : 'speaking' });
  });
  endpoint.url = url;
  const episode = { id: 'episode', nodes: [] };
  const { result, unmount } = renderHook(() => useLoomPlaybackState({ episodes: [episode] }, episode));
  try {
    act(() => result.current.hosted.setHostedSession({ id: 'first', hostToken: 'test-token' }));
    await waitFor(() => expect(result.current.hosted.hostedTurnPhase).toBe('listening'));
    act(() => result.current.hosted.setHostedSession({ id: 'second', hostToken: 'test-token' }));
    await waitFor(() => {
      expect(result.current.hosted.hostedTurnPhase).toBe('speaking');
      expect([...hosted.sockets.values()].map((socket) => socket.handshake.auth.sessionId)).toEqual(['second']);
    });
    expect(connections).toEqual(['first', 'second']);
  } finally {
    unmount();
    await server.close();
  }
});
