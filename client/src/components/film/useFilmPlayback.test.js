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

function stream(readyState = 4, extra = {}) {
  return {
    readyState, currentTime: 0, duration: 20, paused: true, seeking: false,
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
    ...extra,
  };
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

  it('freezes the shared clock through a slow incoming clip and resumes the same cut with audio', () => {
    const tracks = [{ role: 'score', filename: 'score.wav', offsetSec: 0 }];
    const { result } = renderHook(() => useFilmPlayback(plan, 'pier', tracks));
    const audio = stream();
    const outgoing = stream();
    result.current.video.current = outgoing;
    result.current.trackMedia.current.set('score', audio);
    act(() => result.current.preview(3.5, true));
    advance(520);
    expect(result.current.shot.sceneId).toBe('cabin');
    const incoming = stream(1, { seeking: true });
    result.current.video.current = incoming;
    advance(100);
    const held = result.current.read().t;
    expect(held).toBeGreaterThanOrEqual(4);
    expect(held).toBeLessThan(4.05);
    expect(result.current.position.buffering).toBe(true);
    expect(audio.paused).toBe(true);
    advance(3000);
    expect(result.current.read()).toEqual({ t: held, playing: true });
    expect(result.current.shot.sceneId).toBe('cabin');
    expect(audio.paused).toBe(true);
    incoming.readyState = 4;
    incoming.seeking = false;
    advance(250);
    expect(result.current.position.buffering).toBeUndefined();
    expect(result.current.read().t).toBeGreaterThan(held);
    expect(result.current.read().t).toBeLessThan(held + 0.3);
    expect(audio.paused).toBe(false);
  });

  it('waits for audible cue buffering but not future, muted, failed or exhausted tracks', () => {
    const tracks = [
      { id: 'active', filename: 'active.wav', offsetSec: 1, stopSec: 3 },
      { id: 'future', filename: 'future.wav', offsetSec: 8 },
      { id: 'quiet', filename: 'quiet.wav', offsetSec: 0 },
      { id: 'failed', filename: 'failed.wav', offsetSec: 0 },
      { id: 'short', filename: 'short.wav', offsetSec: 0 },
    ];
    const { result } = renderHook(() => useFilmPlayback(plan, 'pier', tracks));
    const active = stream(1);
    const video = stream();
    result.current.video.current = video;
    for (const [key, media] of [
      ['active', active], ['future', stream(0)], ['quiet', stream(0, { muted: true })],
      ['failed', stream(0, { error: { code: 4 } })], ['short', stream(2, { duration: 0.5 })],
    ]) result.current.trackMedia.current.set(key, media);
    // A deliberately short source is already exhausted.
    act(() => result.current.preview(0.6, true));
    advance(520);
    expect(result.current.position.buffering).toBe(true);
    expect(video.paused).toBe(true);
    const held = result.current.read().t;
    expect(held).toBeGreaterThanOrEqual(1);
    advance(1500);
    expect(result.current.read().t).toBe(held);
    active.readyState = 4;
    advance(250);
    expect(video.paused).toBe(false);
    expect(result.current.read().t).toBeGreaterThan(held);
    // Pause during a new stall; late readiness cannot restart the transport.
    video.readyState = 2;
    advance(100);
    expect(result.current.position.buffering).toBe(true);
    act(() => result.current.preview(result.current.read().t));
    video.readyState = 4;
    advance(520);
    expect(result.current.read().playing).toBe(false);
    expect(video.paused).toBe(true);
  });

  it('does not replace an in-flight forward seek and can still scrub manually', () => {
    const { result } = renderHook(() => useFilmPlayback(plan, 'pier'));
    const seeks = [];
    const video = stream(1);
    Object.defineProperty(video, 'currentTime', {
      get: () => seeks.at(-1) ?? 0,
      set: (t) => { seeks.push(t); video.seeking = true; },
    });
    result.current.video.current = video;
    act(() => result.current.preview(2, true));
    advance(2000);
    expect(seeks).toHaveLength(1);
    expect(result.current.position.buffering).toBe(true);
    act(() => result.current.preview(1.2));
    expect(seeks).toHaveLength(2);
    expect(Math.floor(seeks.at(-1) * 24)).toBe(28);
  });

  it('waits for a mounted still but plays missing picture and short footage normally', () => {
    const { result } = renderHook(() => useFilmPlayback(plan, 'pier'));
    const still = { complete: false };
    result.current.still.current = still;
    act(() => result.current.preview(0, true));
    advance(2000);
    expect(result.current.position.buffering).toBe(true);
    expect(result.current.read().t).toBeLessThan(0.05);
    still.complete = true;
    advance(520);
    expect(result.current.read().t).toBeGreaterThan(0.4);
    result.current.still.current = null;
    result.current.video.current = stream(2, { duration: 0.4 });
    advance(1000);
    expect(result.current.read().t).toBeGreaterThan(1.4);
    expect(result.current.position.buffering).toBeUndefined();
  });

  it('keeps the wall clock during microphone capture even if a take cannot keep up', () => {
    const { result } = renderHook(() => useFilmPlayback(plan, 'pier', undefined, false, undefined, null, undefined, true));
    result.current.video.current = stream(1);
    act(() => result.current.preview(3.5, true));
    advance(1000);
    expect(result.current.read().t).toBeCloseTo(4.5);
    expect(result.current.shot.sceneId).toBe('cabin');
    expect(result.current.position.buffering).toBeUndefined();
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
    expect(Math.floor(media.currentTime * 24)).toBe(60);
  });

  // The frames are those of a real cut: server/routes/writersRoom.filmHandoff.test.js.
  it.each([
    ['at normal speed', { clipStartSec: 0.458 }, [11, 12, 13, 14, 23, 34]],
    ['at half speed', { clipStartSec: 0.458, speedFps: -12 }, [11, 11, 12, 12, 17, 22]],
    ['at 1.5x', { clipStartSec: 0.458, speedFps: 12 }, [12, 13, 15, 16, 30, 46]],
    ['at 2x', { clipStartSec: 1.041, speedFps: 24 }, [26, 28, 30, 32, 50, 72]],
  ])('parks a clip that starts just before a frame on the frames of the finished film %s', (_name, finish, frames) => {
    const { result } = renderHook(() => useFilmPlayback(plan, 'cabin', undefined, false, undefined, null, { cabin: finish }));
    const narration = stream();
    result.current.voice.current = narration;
    result.current.video.current = stream();
    const shown = [0, 1, 2, 3, 12, 23].map((frame) => {
      act(() => { result.current.preview(4 + (frame + 0.3) / 24); });
      // The sound stays on the clock itself.
      expect(narration.currentTime).toBeCloseTo(4 + (frame + 0.3) / 24, 9);
      return Math.floor(result.current.video.current.currentTime * 24);
    });
    expect(shown).toEqual(frames);
  });

  // A take that plays on by itself and counts the seeks it gets.
  const roll = (duration) => {
    let from = 0;
    let since = null;
    const media = { duration, seeking: false, playbackRate: 1, seeks: [], starts: 0 };
    const now = () => Math.min(duration, from + (since === null ? 0 : ((performance.now() - since) / 1000) * media.playbackRate));
    return Object.defineProperties(media, {
      currentTime: { get: now, set: (t) => { media.seeks.push(t); from = t; if (since !== null) since = performance.now(); } },
      ended: { get: () => now() >= duration },
      readyState: { get: () => (now() >= duration ? 2 : 4) },
      paused: { get: () => since === null || now() >= duration },
      pause: { value: () => { from = now(); since = null; } },
      play: { value: () => { media.starts += 1; since = performance.now(); if (from >= duration) from = 0; return Promise.resolve(); } },
    });
  };

  it('seeks a playing clip once, to the frame its shot opens on, even when that is only two frames in', () => {
    const { result } = renderHook(() => useFilmPlayback(plan, 'cabin', undefined, false, undefined, null, { cabin: { clipStartSec: 0.083, speedFps: 24 } }));
    const media = roll(20);
    result.current.video.current = media;
    act(() => { result.current.preview(4, true); });
    advance(5500);
    expect(media.seeks.map((t) => Math.floor(t * 24))).toEqual([3]);
    expect(media.currentTime).toBeCloseTo(0.083 + 5.5 * 2, 0);
  });

  it('plays on from a parked picture without a seek, and does not restart a take that runs out just before the clock', () => {
    const { result } = renderHook(() => useFilmPlayback(plan, 'pier', undefined, false, undefined, null, { pier: { speedFps: 48 } }));
    // At 3x the picture is two frames ahead of the clock, so this take ends just before the clock's second second and
    // the clock reaches that end just after it.
    const media = roll(6.05);
    result.current.video.current = media;
    act(() => { result.current.preview(0); });
    act(() => { result.current.preview(0, true); });
    advance(2900);
    expect(media.seeks).toHaveLength(1);
    expect(media.ended).toBe(true);
    expect(media.starts).toBe(1);
    expect(result.current.position.buffering).toBeUndefined();
    expect(result.current.read().t).toBeGreaterThan(2.8);
  });
});
