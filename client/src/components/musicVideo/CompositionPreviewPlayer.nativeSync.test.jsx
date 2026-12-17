
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getMusicVideoCompositionPreview: vi.fn(),
  getMusicVideoLyricPlaythroughPreview: vi.fn(),
  fetchMusicVideoPreviewAsset: vi.fn(),
  upgradeMusicVideoCompositionEngine: vi.fn(),
}));
const socket = vi.hoisted(() => {
  const handlers = new Map();
  let sessions = 0;
  const reply = (event, payload) => {
    if (event !== 'generated-preview:open') return;
    sessions += 1;
    const opened = {
      requestId: payload.requestId,
      sessionId: `00000000-0000-4000-8000-${String(sessions).padStart(12, '0')}`,
      durationSec: 10,
      fps: 24,
      width: 1920,
      height: 1080,
      revision: payload.revision,
      audio: 'none',
    };
    for (const fn of handlers.get('generated-preview:opened') || []) fn(opened);
    for (const fn of handlers.get('generated-preview:frame') || []) {
      fn({ ...opened, generation: 0, mime: 'image/jpeg', data: btoa('frame') });
    }
  };
  return {
    emit: vi.fn(reply),
    reply,
    on: vi.fn((event, cb) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(cb);
    }),
    off: vi.fn((event, cb) => { handlers.get(event)?.delete(cb); }),
    connected: true,
    __handlers: handlers,
  };
});
vi.mock('../../services/apiMusicVideo.js', () => api);
vi.mock('../../services/socket', () => ({ default: socket }));
const uploadGalleryImage = vi.hoisted(() => vi.fn(async () => ({ filename: 'upload-1234abcd.png' })));
vi.mock('../../services/apiImageVideo.js', () => ({ uploadGalleryImage }));

import CompositionPreviewPlayer from './CompositionPreviewPlayer.jsx';

const DOCUMENT = { directory: 'music-video/mv-1/composition/doc-a', entry: 'index.html' };
const project = {
  id: 'mv-1', name: 'Example', updatedAt: '2026-01-01T00:00:00.000Z', composition: { mode: 'document', document: DOCUMENT },
  lyricCues: [{ id: 'l1', text: 'first line', startSec: 1, endSec: 3 }, { id: 'l2', text: 'second line', startSec: 3, endSec: 6 }],
};

const opens = () => socket.emit.mock.calls.filter(([event]) => event === 'generated-preview:open');

// The player decodes each frame off screen before the visible element takes
// it. happy-dom loads no blob images, so these tests drive the visible
// element's own boundary; the off-screen step has its own test below.
beforeEach(() => {
  vi.stubGlobal('Image', undefined);
  for (const fn of Object.values(api)) fn.mockReset();
  socket.emit.mockReset();
  socket.emit.mockImplementation(socket.reply);
  socket.__handlers.clear();
  socket.connected = true;
});

afterEach(() => vi.unstubAllGlobals());

// Exercise the rendered player through the socket boundary. In particular,
// action sequence numbers and capture frame sequence numbers are independent.
describe('native composition playback', () => {
  const receive = (event, payload) => {
    for (const handler of socket.__handlers.get(`generated-preview:${event}`) || []) handler(payload);
  };
  const playbackMessages = (action) => socket.emit.mock.calls.filter(([event, payload]) => event === 'generated-preview:playback' && payload.action === action).map(([, payload]) => payload);
  let advanceWall;
  const installNative = ({ prepare = true, roundTrips = [0, 0, 0] } = {}) => {
    let now = 100;
    let probes = 0;
    let opened;
    advanceWall = (ms) => { now += ms; };
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    socket.emit.mockImplementation((event, payload) => {
      if (event === 'generated-preview:open') {
        opened = { requestId: payload.requestId, sessionId: '10000000-0000-4000-8000-000000000001', durationSec: 10, fps: 30, playback: { version: 1 } };
        receive('opened', opened);
        receive('frame', { ...opened, generation: 0, data: btoa('initial') });
      }
      if (event !== 'generated-preview:playback') return;
      if (payload.action === 'clock') {
        const rtt = roundTrips[probes++ % roundTrips.length];
        now += rtt;
        receive('playback-state', { ...payload, workerTime: payload.clientTime + rtt / 2 + 5000 });
      }
      if (payload.action === 'prepare' && prepare) receive('playback-state', { ...payload, status: 'ready' });
    });
    return { advance: advanceWall, session: () => opened };
  };
  const media = ({ holdClock = false } = {}) => {
    let audio = null;
    let paused = true;
    let startupFrames = 0;
    let frameId = 0;
    vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(() => paused);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function () {
      audio = this;
      paused = false;
      startupFrames = holdClock ? 0 : 12;
      return Promise.resolve();
    });
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => { paused = true; startupFrames = 0; });
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      // Native tests model an advancing audio clock; legacy RAFs stay manual.
      if (startupFrames > 0 && playbackMessages('prepare').length > playbackMessages('play').length) {
        startupFrames -= 1;
        queueMicrotask(() => { if (!paused) { advanceWall(1000 / 60); audio.currentTime += 1 / 60; callback(); } });
      }
      return ++frameId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    return { play, pause, raf };
  };
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('displays delayed fallback frames in order while playing, then rejects them across pause and resume', async () => {
    const native = installNative({ roundTrips: [120, 160, 200] });
    const { raf } = media();
    const { container } = render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' />);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await screen.findByText(/Native playback clock could not be synchronized/);
    expect(playbackMessages('prepare')).toHaveLength(0);
    expect(playbackMessages('play')).toHaveLength(0);
    // The fallback message renders before the player schedules its first tick.
    await waitFor(() => expect(raf).toHaveBeenCalled());
    const audio = container.querySelector('audio');
    const image = container.querySelector('img');
    const initial = image.src;
    const frame = (generation) => receive('frame', { ...native.session(), generation, data: btoa(`fallback-${generation}`) });
    audio.currentTime = 1;
    act(() => raf.mock.calls.at(-1)[0]());
    audio.currentTime = 2;
    act(() => raf.mock.calls.at(-1)[0]());
    expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ t: 2, generation: 2, playing: true }));
    act(() => frame(1));
    const first = image.src;
    expect(first).not.toBe(initial);
    act(() => frame(0));
    expect(image.src).toBe(first);
    act(() => frame(2));
    const second = image.src;
    expect(second).not.toBe(first);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ generation: 3, playing: false }));
    act(() => { frame(1); frame(2); });
    expect(image.src).toBe(second);
    act(() => frame(3));
    const paused = image.src;
    expect(paused).not.toBe(second);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Play' })));
    audio.currentTime = 3;
    act(() => raf.mock.calls.at(-1)[0]());
    audio.currentTime = 4;
    act(() => raf.mock.calls.at(-1)[0]());
    act(() => frame(2));
    expect(image.src).toBe(paused);
    act(() => frame(4));
    expect(image.src).not.toBe(paused);
  });

  // Uniquely catches the fallback shot counter running ahead of the delayed picture (#15609).
  it('names the shot pictured, not the shot the audio has reached, during fallback playback', async () => {
    const native = installNative({ roundTrips: [120, 160, 200] });
    const { raf } = media();
    const scenes = [{ sceneId: 'a', startSec: 0 }, { sceneId: 'b', startSec: 1 }, { sceneId: 'c', startSec: 2 }];
    const { container } = render(<CompositionPreviewPlayer project={{ ...project, scenes }} audioUrl='/song.mp3' shotNav />);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await screen.findByText(/Native playback clock could not be synchronized/);
    await waitFor(() => expect(raf).toHaveBeenCalled());
    const audio = container.querySelector('audio');
    const frame = (generation) => receive('frame', { ...native.session(), generation, data: btoa(`fallback-${generation}`) });
    audio.currentTime = 0.5;
    act(() => raf.mock.calls.at(-1)[0]());
    audio.currentTime = 1.5;
    act(() => raf.mock.calls.at(-1)[0]());
    act(() => frame(1)); // The 0.5 s picture arrives while the audio is in shot 2.
    expect(screen.getByText('Shot 1 / 3')).toBeTruthy();
    audio.currentTime = 2.5;
    act(() => raf.mock.calls.at(-1)[0]());
    act(() => frame(2));
    expect(screen.getByText('Shot 2 / 3')).toBeTruthy();
    act(() => frame(3));
    expect(screen.getByText('Shot 3 / 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(screen.getByText('Shot 3 / 3')).toBeTruthy();
  });

  it('resynchronizes clock drift at actual audio time and stops repeated clock failures with a visible error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    installNative();
    media();
    const { container } = render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' />);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(playbackMessages('play')).toHaveLength(1));
    container.querySelector('audio').currentTime = 3;
    for (let i = 1; i <= 3; i += 1) {
      const previous = playbackMessages('play').at(-1);
      await act(async () => receive('playback-state', { ...previous, action: 'sync', status: 'resync-required' }));
      await waitFor(() => expect(playbackMessages('play')).toHaveLength(i + 1));
      expect(playbackMessages('play').at(-1)).toEqual(expect.objectContaining({ t: container.querySelector('audio').currentTime, epoch: expect.any(Number) }));
      expect(playbackMessages('play').at(-1).epoch).toBeGreaterThan(previous.epoch);
    }
    await act(async () => receive('playback-state', { ...playbackMessages('play').at(-1), action: 'sync', status: 'resync-required' }));
    expect(screen.getByRole('alert')).toHaveTextContent('repeatedly lost synchronization');
    expect(log).toHaveBeenCalledExactlyOnceWith('❌ Generated preview repeatedly lost audio synchronization');
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    expect(playbackMessages('prepare')).toHaveLength(4);
  });

  it('reprepares repeated intentional control edits without consuming the clock retry budget', async () => {
    installNative();
    media();
    const { container } = render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' />);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(playbackMessages('play')).toHaveLength(1));
    container.querySelector('audio').currentTime = 2;
    for (let i = 1; i <= 5; i += 1) {
      await act(async () => receive('playback-state', { ...playbackMessages('play').at(-1), action: 'sync', status: 'resync-required', reason: 'controls' }));
      expect(playbackMessages('play')).toHaveLength(i + 1);
      expect(playbackMessages('play').at(-1).t).toBe(container.querySelector('audio').currentTime);
    }
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled();
    expect(playbackMessages('prepare')).toHaveLength(6);
    await act(async () => receive('playback-state', { ...playbackMessages('play').at(-1), action: 'sync', status: 'resync-required', reason: 'clock' }));
    expect(playbackMessages('play')).toHaveLength(7);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps native playback stopped when audio play fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    installNative();
    const { play, pause } = media();
    play.mockRejectedValue(new Error('Audio permission denied'));
    render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' />);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Audio permission denied');
    expect(pause).toHaveBeenCalled();
    expect(playbackMessages('play')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Retry preview' })).toBeEnabled();
    expect(log).toHaveBeenCalledExactlyOnceWith('❌ Generated preview failed during audio-start');
  });

  it('stops native playback and reports a media error without logging the audio source', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    installNative();
    const { pause } = media();
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function () {
      this.currentTime = 0;
      Object.defineProperty(this, 'error', { configurable: true, value: null });
    });
    const { container } = render(<CompositionPreviewPlayer project={project} audioUrl='/private-example.mp3' />);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(playbackMessages('play')).toHaveLength(1));
    const audio = container.querySelector('audio');
    audio.currentTime = 3;
    Object.defineProperty(audio, 'error', { configurable: true, value: { code: 3, message: 'private-example.mp3' } });
    fireEvent.error(audio);
    fireEvent.error(audio);
    expect(pause).toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('song audio could not be played');
    expect(screen.getByRole('button', { name: 'Retry preview' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    expect(log).toHaveBeenCalledExactlyOnceWith('❌ Generated preview audio failed (decode)');
    fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
    expect(load).toHaveBeenCalledOnce();
    expect(audio.currentTime).toBe(3);
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    await waitFor(() => expect(playbackMessages('play')).toHaveLength(2));
    expect(playbackMessages('play').at(-1).t).toBeGreaterThanOrEqual(3);
  });

  it('pauses with a visible error when native preparation never becomes ready', async () => {
    installNative({ prepare: false });
    const { play } = media();
    render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' />);
    vi.useFakeTimers();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Play' })));
    expect(playbackMessages('prepare')).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(screen.getByRole('alert')).toHaveTextContent('Native preview preparation failed');
    expect(play).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves play intent across shot navigation and gates queued frames when hidden', async () => {
    const native = installNative();
    const { play } = media();
    const shots = { ...project, scenes: [{ sceneId: 'a', startSec: 0 }, { sceneId: 'b', startSec: 4 }] };
    const { container } = render(<CompositionPreviewPlayer project={shots} audioUrl='/song.mp3' shotNav />);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(playbackMessages('play')).toHaveLength(1));
    const previous = playbackMessages('play')[0];
    fireEvent.click(screen.getByRole('button', { name: 'Next shot' }));
    await waitFor(() => expect(playbackMessages('play')).toHaveLength(2));
    const anchor = playbackMessages('play')[1];
    expect(anchor.t).toBeGreaterThanOrEqual(4.1);
    expect(anchor.t).toBe(container.querySelector('audio').currentTime);
    expect(anchor.epoch).toBeGreaterThan(previous.epoch);
    expect(play).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled();
    const image = container.querySelector('img');
    const initial = image.src;
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    act(() => receive('frame', { ...native.session(), playbackEpoch: anchor.epoch, sequence: 100, data: btoa('hidden frame') }));
    expect(image.src).toBe(initial);
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
    expect(socket.emit).toHaveBeenLastCalledWith('generated-preview:seek', expect.objectContaining({ t: container.querySelector('audio').currentTime, playing: false }));
  });

  it('preserves a terminal error through closed and reconnect until explicit retry', async () => {
    const native = installNative();
    media();
    render(<CompositionPreviewPlayer project={project} audioUrl='/song.mp3' />);
    act(() => {
      receive('error', { ...native.session(), message: 'Native worker failed' });
      receive('closed', { ...native.session(), reason: 'error' });
      receive('frame', { ...native.session(), generation: 0, data: btoa('late') });
      for (const fn of socket.__handlers.get('disconnect') || []) fn();
      for (const fn of socket.__handlers.get('connect') || []) fn();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Native worker failed');
    expect(opens()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
    expect(opens()).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
