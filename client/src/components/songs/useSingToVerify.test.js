import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Shared capture lifecycle, permission races, micProcessing read-back, and iOS
// audio-session arbitration are covered in usePitchCaptureSession.test.js.
// These tests verify useSingToVerify's alignment, tempo fallback, and row state.
const analyserClose = vi.fn();
const trackerStop = vi.fn();
const metronomeStop = vi.fn();
const trackStop = vi.fn();
let trackerOnUpdate = null;
let metronomeOptions = null;
let clock = 1000;
const { alignMock } = vi.hoisted(() => ({
  alignMock: vi.fn(() => [
    { index: 0, sung: { letter: 'C', accidental: '', octave: 4 }, accepted: false },
    { index: 1, sung: null, accepted: false },
  ]),
}));

vi.mock('../../lib/audioRecorder.js', async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    createStreamAnalyser: vi.fn(() => ({ analyser: {}, close: analyserClose })),
  };
});

vi.mock('../../lib/pitchDetect.js', () => ({
  createPitchTracker: vi.fn((_analyser, options) => {
    trackerOnUpdate = options.onUpdate;
    return { stop: trackerStop };
  }),
}));

vi.mock('../../lib/metronome.js', async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    createMetronome: vi.fn((options) => {
      metronomeOptions = options;
      return { start: vi.fn(async () => {}), stop: metronomeStop };
    }),
  };
});

vi.mock('../../lib/singToVerify.js', () => ({ alignSingToVerify: alignMock }));

import useSingToVerify, {
  VERIFY_COUNT_IN,
  VERIFY_IDLE,
  VERIFY_RECORDING,
} from './useSingToVerify.js';

const fakeStream = () => ({ getTracks: () => [{ stop: trackStop }] });

describe('useSingToVerify', () => {
  beforeEach(() => {
    analyserClose.mockClear();
    trackerStop.mockClear();
    metronomeStop.mockClear();
    trackStop.mockClear();
    alignMock.mockClear();
    trackerOnUpdate = null;
    metronomeOptions = null;
    clock = 1000;
    vi.stubGlobal('performance', { ...globalThis.performance, now: () => clock });
    vi.stubGlobal('navigator', {
      ...globalThis.navigator,
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream()) },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('captures from the selected start bar and aligns rows on stop', async () => {
    const { result } = renderHook(() => useSingToVerify({
      tempo: 120,
      score: 'time: 4/4\n| C4q D4q |',
    }));
    expect(result.current.phase).toBe(VERIFY_IDLE);

    await act(async () => { await result.current.start(2); });
    expect(result.current.phase).toBe(VERIFY_COUNT_IN);
    act(() => metronomeOptions.onCountInComplete());
    expect(result.current.phase).toBe(VERIFY_RECORDING);

    clock = 1100;
    act(() => trackerOnUpdate({ hz: 261.6, clarity: 0.98 }));
    clock = 1600;
    act(() => result.current.stop());

    expect(alignMock).toHaveBeenCalledWith(
      expect.any(Object),
      [{ tMs: 100, hz: 261.6, clarity: 0.98 }],
      expect.objectContaining({ bpm: 120, startBar: 2, captureEndMs: 600 }),
    );
    expect(result.current.rows).toHaveLength(2);
  });

  it('falls back to score.tempo when tempo prop is omitted', async () => {
    const { result } = renderHook(() => useSingToVerify({
      score: 'tempo: 88\ntime: 3/4\n| C4q D4q E4q |',
    }));

    await act(async () => { await result.current.start(); });
    expect(metronomeOptions).toMatchObject({ bpm: 88, beatsPerBar: 3, beatValue: 4 });

    act(() => metronomeOptions.onCountInComplete());
    act(() => result.current.stop());

    expect(alignMock).toHaveBeenCalledWith(
      expect.any(Object),
      [],
      expect.objectContaining({ bpm: 88, startBar: 1 }),
    );
  });

  it('cancels an active capture without aligning stale rows', async () => {
    const { result } = renderHook(() => useSingToVerify({
      tempo: 120,
      score: 'time: 4/4\n| C4q |',
    }));
    await act(async () => { await result.current.start(1); });

    act(() => result.current.cancel());

    expect(result.current.phase).toBe(VERIFY_IDLE);
    expect(alignMock).not.toHaveBeenCalled();
    expect(metronomeStop).toHaveBeenCalled();
    expect(trackerStop).toHaveBeenCalled();
    expect(analyserClose).toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();
  });

  it('toggles and accepts sung rows and clears state on reset', async () => {
    navigator.mediaDevices.getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: trackStop, getSettings: () => ({ autoGainControl: true }) }],
    }));
    const { result } = renderHook(() => useSingToVerify({
      tempo: 120,
      score: 'time: 4/4\n| C4q D4q |',
    }));

    await act(async () => { await result.current.start(1); });
    act(() => result.current.stop());

    act(() => result.current.toggleAccept(0));
    act(() => result.current.toggleAccept(1)); // no sung pitch — stays false
    expect(result.current.rows.map((r) => r.accepted)).toEqual([true, false]);

    act(() => result.current.toggleAccept(0));
    expect(result.current.rows.map((r) => r.accepted)).toEqual([false, false]);

    act(() => result.current.acceptAll());
    expect(result.current.rows.map((r) => r.accepted)).toEqual([true, false]);

    act(() => result.current.reset());
    expect(result.current.rows).toEqual([]);
    expect(result.current.micProcessing).toBeNull();
    expect(result.current.error).toBeNull();
  });
});
