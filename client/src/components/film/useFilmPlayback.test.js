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

  it('loops the last shot instead of stopping at the end of the film', () => {
    const { result } = renderHook(() => useFilmPlayback(plan, 'cabin', undefined, true));
    act(() => { result.current.preview(9.5, true); });
    advance(700);
    expect(result.current.shot.sceneId).toBe('cabin');
    expect(result.current.read()).toEqual(expect.objectContaining({ playing: true }));
    expect(result.current.read().t).toBeGreaterThanOrEqual(4);
    expect(result.current.read().t).toBeLessThan(5);
  });
});
