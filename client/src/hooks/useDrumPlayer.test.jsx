import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useDrumPlayer from './useDrumPlayer.js';
import { createFakeAudio } from '../test/fakeAudioContext.js';

const { FakeAudioContext, audio } = createFakeAudio();

// Invented placeholder drum charts (privacy convention).
const FOUR_BAR_CHART = `time: 4/4
tempo: 120
subdivision: 1

# A
HH: xxxx
K: o-o-

# B
HH: xxxx
S: -x-x

# C
HH: xxxx
K: o--o

# D
HH: xxxx
S: --x-`;

const TWO_BAR_CHART = `time: 4/4
tempo: 120
subdivision: 1

# A
HH: xxxx
K: o-o-

# B
HH: xxxx
S: -x-x`;

const REST_ONLY_CHART = `time: 4/4
tempo: 100
subdivision: 1

# A
HH: ----`;

describe('useDrumPlayer', () => {
  beforeEach(() => {
    window.localStorage.clear();
    audio.reset();
    vi.stubGlobal('AudioContext', FakeAudioContext);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses the chart, exposes defaults, and starts idle', () => {
    const { result } = renderHook(() => useDrumPlayer(FOUR_BAR_CHART));
    expect(result.current.barCount).toBe(4);
    expect(result.current.hasMusic).toBe(true);
    expect(result.current.writtenTempo).toBe(120);
    expect(result.current.beatsPerBar).toBe(4);
    expect(result.current.bpm).toBe(120);
    expect(result.current.countInBars).toBe(1);
    expect(result.current.clickEnabled).toBe(true);
    expect(result.current.playing).toBe(false);
    expect(result.current.loopEnabled).toBe(false);
    expect(result.current.loopFrom).toBe(1);
    expect(result.current.loopTo).toBe(4);
    expect(result.current.currentBar).toBe(1);
  });

  it('gates playback on real hits and stays inert on empty or rest-only charts', () => {
    const empty = renderHook(() => useDrumPlayer(''));
    expect(empty.result.current.barCount).toBe(0);
    expect(empty.result.current.hasMusic).toBe(false);
    act(() => { empty.result.current.toggle(); });
    expect(empty.result.current.playing).toBe(false);

    const restOnly = renderHook(() => useDrumPlayer(REST_ONLY_CHART));
    expect(restOnly.result.current.barCount).toBe(1);
    expect(restOnly.result.current.hasMusic).toBe(false);
    act(() => { restOnly.result.current.toggle(); });
    expect(restOnly.result.current.playing).toBe(false);
  });

  it('persists practice BPM per song and isolates different songs', () => {
    const { result, unmount } = renderHook(
      () => useDrumPlayer(FOUR_BAR_CHART, { songId: 'drum-song-1' }),
    );
    act(() => { result.current.setBpm(96); });
    expect(result.current.bpm).toBe(96);
    unmount();

    const reopened = renderHook(
      () => useDrumPlayer(FOUR_BAR_CHART, { songId: 'drum-song-1' }),
    );
    expect(reopened.result.current.bpm).toBe(96);

    const other = renderHook(
      () => useDrumPlayer(FOUR_BAR_CHART, { songId: 'drum-song-2' }),
    );
    expect(other.result.current.bpm).toBe(120);
  });

  it('computes setBpmPercent from the chart writtenTempo', () => {
    const { result } = renderHook(() => useDrumPlayer(FOUR_BAR_CHART));
    act(() => { result.current.setBpmPercent(75); });
    expect(result.current.bpm).toBe(90);
  });

  it('seeds count-in and clamped loop range from initialSettings', () => {
    const { result } = renderHook(() => useDrumPlayer(FOUR_BAR_CHART, {
      songId: 'drum-song-init',
      initialSettings: {
        countInBars: 3,
        loopEnabled: true,
        loopFrom: 2,
        loopTo: 99,
      },
    }));
    expect(result.current.countInBars).toBe(3);
    expect(result.current.loopEnabled).toBe(true);
    expect(result.current.loopFrom).toBe(2);
    expect(result.current.loopTo).toBe(4);
    expect(result.current.currentBar).toBe(2);
  });

  it('clamps out-of-bounds and reversed loop ranges and resets when barCount changes', () => {
    const { result, rerender } = renderHook(
      ({ text }) => useDrumPlayer(text),
      { initialProps: { text: FOUR_BAR_CHART } },
    );

    act(() => { result.current.setLoopRange(9, 2); });
    expect(result.current.loopFrom).toBe(2);
    expect(result.current.loopTo).toBe(4);

    act(() => { result.current.setLoopRange(-3, 0); });
    expect(result.current.loopFrom).toBe(1);
    expect(result.current.loopTo).toBe(1);

    rerender({ text: TWO_BAR_CHART });
    expect(result.current.barCount).toBe(2);
    expect(result.current.loopFrom).toBe(1);
    expect(result.current.loopTo).toBe(2);
  });

  it('rejects invalid setCountInBars input without stopping active playback', async () => {
    const { result, unmount } = renderHook(() => useDrumPlayer(FOUR_BAR_CHART));

    act(() => { result.current.setCountInBars(2); });
    expect(result.current.countInBars).toBe(2);

    // Start playback against the fake AudioContext.
    await act(async () => {
      result.current.toggle();
      await Promise.resolve();
    });
    expect(result.current.playing).toBe(true);

    // Non-finite and blank values must be rejected without resetting countInBars
    // to 0 and without stopping playback.
    act(() => { result.current.setCountInBars('nonsense'); });
    expect(result.current.countInBars).toBe(2);
    expect(result.current.playing).toBe(true);

    act(() => { result.current.setCountInBars(''); });
    expect(result.current.countInBars).toBe(2);
    expect(result.current.playing).toBe(true);

    act(() => { result.current.setCountInBars('   '); });
    expect(result.current.countInBars).toBe(2);
    expect(result.current.playing).toBe(true);

    act(() => { result.current.setCountInBars('\t\n'); });
    expect(result.current.countInBars).toBe(2);
    expect(result.current.playing).toBe(true);

    act(() => { result.current.setCountInBars(Number.NaN); });
    expect(result.current.countInBars).toBe(2);
    expect(result.current.playing).toBe(true);

    // Valid count-in edits clamp to 0..4 and stop playback as a timing edit.
    act(() => { result.current.setCountInBars(99); });
    expect(result.current.countInBars).toBe(4);
    expect(result.current.playing).toBe(false);

    act(() => { result.current.setCountInBars(0); });
    expect(result.current.countInBars).toBe(0);

    unmount();
  });

  it('applies live click, volume auto-unmute, and kit edits without stopping playback', async () => {
    const { result, unmount } = renderHook(() => useDrumPlayer(FOUR_BAR_CHART));

    await act(async () => {
      result.current.toggle();
      await Promise.resolve();
    });
    expect(result.current.playing).toBe(true);

    act(() => { result.current.setClickEnabled(false); });
    expect(result.current.clickEnabled).toBe(false);
    expect(result.current.playing).toBe(true);

    // Raising clickVolume off silence unmutes without stopping playback.
    act(() => { result.current.setClickVolume(0.6); });
    expect(result.current.clickVolume).toBe(0.6);
    expect(result.current.clickEnabled).toBe(true);
    expect(result.current.playing).toBe(true);

    act(() => { result.current.setKitId('808'); });
    expect(result.current.kitId).toBe('808');
    expect(result.current.playing).toBe(true);

    unmount();
  });
});
