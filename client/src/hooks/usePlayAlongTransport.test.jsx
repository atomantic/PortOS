import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import usePlayAlongTransport from './usePlayAlongTransport.js';

function createMockPlayer(overrides = {}) {
  return {
    play: vi.fn(() => Promise.resolve()),
    stop: vi.fn(),
    setBpm: vi.fn(),
    setCountIn: vi.fn(),
    setClick: vi.fn(),
    schedule: vi.fn(() => ({ totalSec: 4 })),
    position: vi.fn(() => 0),
    ...overrides,
  };
}

describe('usePlayAlongTransport', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('syncs persisted bpm, countInBars, and click to a newly mounted player', () => {
    window.localStorage.setItem('test:bpm:song-1', '132');
    const source = { id: 'a' };
    const player = createMockPlayer();
    const createPlayer = vi.fn(() => player);
    const resolvePlayhead = () => null;
    const mapPulse = (h) => h;

    renderHook(() => usePlayAlongTransport({
      source,
      canMount: true,
      canPlay: true,
      createPlayer,
      resolvePlayhead,
      mapPulse,
      bpmStorageKey: 'test:bpm:song-1',
      clickStorageKey: 'test:click',
      defaultClickEnabled: true,
      writtenTempo: 100,
      initialCountInBars: 2,
    }));

    expect(createPlayer).toHaveBeenCalledTimes(1);
    expect(player.setBpm).toHaveBeenLastCalledWith(132);
    expect(player.setCountIn).toHaveBeenLastCalledWith(2);
    expect(player.setClick).toHaveBeenLastCalledWith(true);
  });

  it('toggles click live without re-syncing timing or stopping playback', async () => {
    const source = { id: 'a' };
    const player = createMockPlayer();
    const createPlayer = vi.fn(() => player);
    const resolvePlayhead = () => null;
    const mapPulse = (h) => h;

    const { result } = renderHook(() => usePlayAlongTransport({
      source,
      canMount: true,
      canPlay: true,
      createPlayer,
      resolvePlayhead,
      mapPulse,
      bpmStorageKey: null,
      clickStorageKey: 'test:click',
      defaultClickEnabled: false,
      writtenTempo: 100,
    }));

    await act(async () => {
      result.current.toggle();
      await Promise.resolve();
    });
    expect(result.current.playing).toBe(true);

    player.setBpm.mockClear();
    player.setCountIn.mockClear();
    player.stop.mockClear();

    act(() => { result.current.setClickEnabled(true); });
    expect(player.setClick).toHaveBeenLastCalledWith(true);
    expect(player.setBpm).not.toHaveBeenCalled();
    expect(player.setCountIn).not.toHaveBeenCalled();
    expect(player.stop).not.toHaveBeenCalled();
    expect(result.current.playing).toBe(true);
  });

  it('cancels on rapid double-toggle while play() is still pending', () => {
    let resolvePlay;
    const source = { id: 'a' };
    const player = createMockPlayer({
      play: vi.fn(() => new Promise((r) => { resolvePlay = r; })),
    });
    const createPlayer = vi.fn(() => player);
    const resolvePlayhead = () => null;
    const mapPulse = (h) => h;

    const { result } = renderHook(() => usePlayAlongTransport({
      source,
      canMount: true,
      canPlay: true,
      createPlayer,
      resolvePlayhead,
      mapPulse,
      bpmStorageKey: null,
      clickStorageKey: 'test:click',
      writtenTempo: 100,
    }));

    act(() => {
      result.current.toggle();
      result.current.toggle();
    });

    expect(player.play).toHaveBeenCalledTimes(1);
    expect(player.stop).toHaveBeenCalledTimes(1);
    expect(result.current.playing).toBe(false);
    resolvePlay();
  });

  it('resets to idle and logs when autoplay is rejected', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const source = { id: 'a' };
    const player = createMockPlayer({
      play: vi.fn(() => Promise.reject(new Error('NotAllowedError'))),
    });
    const createPlayer = vi.fn(() => player);
    const resolvePlayhead = () => null;
    const mapPulse = (h) => h;

    const { result } = renderHook(() => usePlayAlongTransport({
      source,
      canMount: true,
      canPlay: true,
      createPlayer,
      resolvePlayhead,
      mapPulse,
      bpmStorageKey: null,
      clickStorageKey: 'test:click',
      writtenTempo: 100,
      errorLabel: '🎵 Test play-along',
    }));

    await act(async () => {
      result.current.toggle();
      await Promise.resolve();
    });

    expect(result.current.playing).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith('🎵 Test play-along failed to start: NotAllowedError');
  });

  it('polls pulse via requestAnimationFrame and tolerates absent requestAnimationFrame', async () => {
    const callbacks = [];
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb) => {
      callbacks.push(cb);
      return callbacks.length;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    let head = { bar: 1, beat: 1, countIn: false };
    const sourceA = { id: 'a' };
    const player = createMockPlayer();
    const createPlayer = vi.fn(() => player);
    const resolvePlayhead = vi.fn(() => head);
    const mapPulse = vi.fn((h) => ({ bar: h.bar, beat: h.beat, countingIn: !!h.countIn }));

    const { result, unmount } = renderHook(() => usePlayAlongTransport({
      source: sourceA,
      canMount: true,
      canPlay: true,
      createPlayer,
      resolvePlayhead,
      mapPulse,
      bpmStorageKey: null,
      clickStorageKey: 'test:click',
      writtenTempo: 100,
    }));

    await act(async () => {
      result.current.toggle();
      await Promise.resolve();
    });

    act(() => { callbacks.shift()(); });
    const firstPulse = result.current.pulse;
    expect(firstPulse).toEqual({ bar: 1, beat: 1, countingIn: false });

    // Same beat keeps the previous object reference (no extra state churn).
    act(() => { callbacks.shift()(); });
    expect(result.current.pulse).toBe(firstPulse);

    head = { bar: 1, beat: 2, countIn: false };
    act(() => { callbacks.shift()(); });
    expect(result.current.pulse).toEqual({ bar: 1, beat: 2, countingIn: false });

    unmount();

    // Absent requestAnimationFrame must not throw.
    vi.stubGlobal('requestAnimationFrame', undefined);
    const sourceB = { id: 'b' };
    const createPlayerB = vi.fn(() => createMockPlayer());
    const noRaf = renderHook(() => usePlayAlongTransport({
      source: sourceB,
      canMount: true,
      canPlay: true,
      createPlayer: createPlayerB,
      resolvePlayhead,
      mapPulse,
      bpmStorageKey: null,
      clickStorageKey: 'test:click',
      writtenTempo: 100,
    }));
    await act(async () => {
      noRaf.result.current.toggle();
      await Promise.resolve();
    });
    expect(noRaf.result.current.playing).toBe(true);
    expect(noRaf.result.current.pulse).toBeNull();
  });

  it('rejects blank, whitespace-only, boolean, and non-finite setCountInBars without stopping playback', async () => {
    const source = { id: 'a' };
    const player = createMockPlayer();
    const createPlayer = vi.fn(() => player);
    const resolvePlayhead = () => null;
    const mapPulse = (h) => h;

    const { result } = renderHook(() => usePlayAlongTransport({
      source,
      canMount: true,
      canPlay: true,
      createPlayer,
      resolvePlayhead,
      mapPulse,
      bpmStorageKey: null,
      clickStorageKey: 'test:click',
      writtenTempo: 100,
      initialCountInBars: 2,
    }));

    await act(async () => {
      result.current.toggle();
      await Promise.resolve();
    });
    expect(result.current.playing).toBe(true);

    player.stop.mockClear();
    player.setCountIn.mockClear();

    for (const invalid of [null, undefined, '', '   ', '\t\n', true, false, Number.NaN, 'abc']) {
      act(() => { result.current.setCountInBars(invalid); });
      expect(result.current.countInBars).toBe(2);
      expect(result.current.playing).toBe(true);
    }

    expect(player.stop).not.toHaveBeenCalled();
    expect(player.setCountIn).not.toHaveBeenCalled();
  });
});
