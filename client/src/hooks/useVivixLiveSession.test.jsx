import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAKE_LIVE_SESSION as opened, installFakeVivixLive, removeFakeVivixLive } from '../test/fakeVivixLive.js';

const api = vi.hoisted(() => ({ prepare: vi.fn(), start: vi.fn(), close: vi.fn() }));
vi.mock('../services/apiVivixLive.js', () => ({
  VIVIX_LIVE_PLAYER_URL: '/api/video-gen/vivix-live/player.js',
  prepareVivixLivePlayer: api.prepare, startVivixLiveSession: api.start, closeVivixLiveSession: api.close,
}));

const { useVivixLiveSession } = await import('./useVivixLiveSession.js');

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

let rtc;
let sockets;
beforeEach(() => {
  ({ rtc, sockets } = installFakeVivixLive());
  for (const fn of Object.values(api)) fn.mockReset();
  api.close.mockResolvedValue({ status: 'closed' });
});
afterEach(removeFakeVivixLive);

describe('useVivixLiveSession', () => {
  it('closes a session that Vivix opens after the page was left, without joining it', async () => {
    const pending = deferred();
    api.start.mockReturnValueOnce(pending.promise);
    const { result, unmount } = renderHook(() => useVivixLiveSession({ current: null }));
    let starting;
    await act(async () => { starting = result.current.start({}); await Promise.resolve(); });
    expect(api.start).toHaveBeenCalled();
    unmount();
    await act(async () => { pending.resolve(opened); await starting; });
    expect(api.close).toHaveBeenCalledWith('sess_1', { silent: true });
    expect(rtc.enterRoom).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
  });

  it('keeps the take when the session ends while recording', async () => {
    api.start.mockResolvedValueOnce(opened);
    const { result } = renderHook(() => useVivixLiveSession({ current: null }));
    await act(async () => { await result.current.start({}); });
    expect(sockets[0].url).toBe('wss://control.example.test/s?token=secret');
    act(() => { result.current.startRecording({ persona: 'A calm narrator.' }); });
    expect(result.current.recording).toBe(true);
    act(() => { result.current.addTranscript({ role: 'director', text: 'Hello there.' }); });
    await act(async () => { await result.current.stop(); });
    expect(api.close).toHaveBeenCalledWith('sess_1', { silent: true });
    expect(result.current.take.blob.size).toBeGreaterThan(0);
    expect(result.current.take.meta).toEqual({ persona: 'A calm narrator.', sessionId: 'sess_1', lines: ['Hello there.'] });
    act(() => { result.current.discardTake(); });
    expect(result.current.take).toBeNull();
  });

  it('refuses a new session or take while an unsaved take is pending', async () => {
    api.start.mockResolvedValue(opened);
    const { result } = renderHook(() => useVivixLiveSession({ current: null }));
    await act(async () => { await result.current.start({}); });
    act(() => { result.current.startRecording({ persona: 'first' }); });
    let finished;
    await act(async () => { finished = await result.current.stopRecording(); });
    expect(finished.meta.persona).toBe('first');
    let again;
    act(() => { again = result.current.startRecording({ persona: 'second' }); });
    expect(again).toBe(false);
    expect(result.current.take.meta.persona).toBe('first');
    await act(async () => { await result.current.stop(); });
    await act(async () => { await result.current.start({}); });
    expect(api.start).toHaveBeenCalledTimes(1);
    expect(result.current.take.meta.persona).toBe('first');
  });
});
