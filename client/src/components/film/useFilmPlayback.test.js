import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import useFilmPlayback from './useFilmPlayback.js';

const plan = {
  scenes: [{ sceneId: 'pier', startSec: 0, endSec: 4 }, { sceneId: 'cabin', startSec: 4, endSec: 10 }],
  duration: 10,
};

// React flushes the clock's state (and restarts its frame loop) when each act ends.
function advance(ms) {
  for (let left = ms; left > 0; left -= 50) act(() => { vi.advanceTimersByTime(Math.min(50, left)); });
}

describe('useFilmPlayback', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['plays through the cut into the next shot', false, 'cabin', true],
    ['starts the shot again at its cut when looping', true, 'pier', true],
  ])('%s', (_name, loop, shotAfter, playing) => {
    const { result } = renderHook(() => useFilmPlayback(plan, 'pier', undefined, loop));
    act(() => { result.current.preview(0, true); });
    advance(4100);
    expect(result.current.shot.sceneId).toBe(shotAfter);
    expect(result.current.read().playing).toBe(playing);
    expect(result.current.read().t).toBeLessThan(loop ? 1 : 10);
  });

  it('lets reverse seeks land, catches up to the clock and still scrubs immediately when paused', () => {
    const finish = { pier: { reverse: true, speedFps: 12, clipStartSec: 1 } };
    const { result } = renderHook(() => useFilmPlayback(plan, 'pier', undefined, false, undefined, null, finish));
    const seeks = [];
    const media = {
      readyState: 4, duration: 12, pause() {},
      get currentTime() { return seeks.at(-1) ?? 0; },
      set currentTime(t) { seeks.push(t); this.seeking = true; },
    };
    result.current.video.current = media;
    act(() => { result.current.preview(0, true); });
    advance(250);
    expect(seeks).toHaveLength(1);
    expect(seeks[0]).toBeCloseTo(6.999, 5);
    media.seeking = false;
    advance(100);
    expect(seeks).toHaveLength(2);
    // Six film frames have passed at 1.5x by the next display tick.
    expect(seeks[1]).toBeCloseTo(6.624, 5);
    act(() => { result.current.preview(1); });
    expect(media.currentTime).toBeCloseTo(5.499, 5);
  });

  it('loops the last shot instead of stopping at the end of the film', () => {
    const { result } = renderHook(() => useFilmPlayback(plan, 'cabin', undefined, true));
    act(() => { result.current.preview(9.5, true); });
    advance(700);
    expect(result.current.shot.sceneId).toBe('cabin');
    expect(result.current.read()).toEqual(expect.objectContaining({ playing: true }));
    expect(result.current.read().t).toBeGreaterThanOrEqual(4);
    expect(result.current.read().t).toBeLessThan(5);
  });

  it('seeks a shot\'s clip to its start offset plus the time into the shot', () => {
    const { result, rerender } = renderHook(({ starts }) => useFilmPlayback(plan, 'cabin', undefined, false, starts), { initialProps: { starts: { cabin: 1.5 } } });
    const media = { readyState: 4, duration: 20, currentTime: 0, paused: true, pause() {}, play: () => Promise.resolve() };
    result.current.video.current = media;
    act(() => { result.current.preview(5); });
    rerender({ starts: { cabin: 1.5 } });
    expect(media.currentTime).toBeCloseTo(2.5);
  });
});
