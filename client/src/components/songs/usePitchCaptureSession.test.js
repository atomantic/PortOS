import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const analyserClose = vi.fn();
const trackerStop = vi.fn();
const metronomeStop = vi.fn();
const trackStop = vi.fn();
let trackerOnUpdate = null;
let trackerOptions = null;
let metronomeOptions = null;
let metronomeStartImpl = null;
let clock = 1000;

vi.mock('../../lib/audioRecorder.js', async (importActual) => {
  const actual = await importActual(); // keep real openAnalysisMic / getSettings read-back
  return {
    ...actual,
    createStreamAnalyser: vi.fn(() => ({ analyser: { fftSize: 2048 }, context: {}, close: analyserClose })),
  };
});

vi.mock('../../lib/pitchDetect.js', () => ({
  createPitchTracker: vi.fn((_analyser, options) => {
    trackerOptions = options;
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
      return {
        start: vi.fn(() => (metronomeStartImpl ? metronomeStartImpl() : Promise.resolve())),
        stop: metronomeStop,
      };
    }),
  };
});

import usePitchCaptureSession, {
  CAPTURE_COUNT_IN,
  CAPTURE_IDLE,
  CAPTURE_RECORDING,
} from './usePitchCaptureSession.js';

const fakeStream = () => ({ getTracks: () => [{ stop: trackStop }] });
const defaultOpts = { bpm: 120, beatsPerBar: 4, beatValue: 4 };

describe('usePitchCaptureSession', () => {
  beforeEach(() => {
    analyserClose.mockClear();
    trackerStop.mockClear();
    metronomeStop.mockClear();
    trackStop.mockClear();
    trackerOnUpdate = null;
    trackerOptions = null;
    metronomeOptions = null;
    metronomeStartImpl = null;
    clock = 1000;
    vi.stubGlobal('performance', { ...globalThis.performance, now: () => clock });
    // Safari 16.4+ only — jsdom/happy-dom has no `navigator.audioSession`, so
    // the iOS session tests below stub the shape the arbiter writes to.
    vi.stubGlobal('navigator', {
      ...globalThis.navigator,
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream()) },
      audioSession: { type: 'auto' },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('walks idle → countIn → recording → idle and returns { track, captureEndMs } on stop', async () => {
    const onBeforeStart = vi.fn();
    const { result } = renderHook(() => usePitchCaptureSession({ ...defaultOpts, onBeforeStart }));
    expect(result.current.phase).toBe(CAPTURE_IDLE);
    expect(result.current.stop()).toBeNull();

    await act(async () => { await result.current.start('arg1'); });
    expect(onBeforeStart).toHaveBeenCalledWith('arg1');
    expect(result.current.phase).toBe(CAPTURE_COUNT_IN);
    expect(trackerOptions).toMatchObject({ intervalMs: 30, holdClarity: 0.9, releaseFrames: 0 });
    expect(metronomeOptions).toMatchObject({ bpm: 120, beatsPerBar: 4, beatValue: 4, countInBars: 1 });

    act(() => metronomeOptions.onBeat({ beat: 2 }));
    expect(result.current.beat).toBe(2);

    act(() => metronomeOptions.onCountInComplete({ beat: 1 }));
    expect(result.current.phase).toBe(CAPTURE_RECORDING);

    clock = 1120;
    act(() => trackerOnUpdate({ hz: 261.6, clarity: 0.96 }));
    clock = 1600;

    let captured;
    act(() => { captured = result.current.stop(); });
    expect(result.current.phase).toBe(CAPTURE_IDLE);
    expect(result.current.beat).toBeNull();
    expect(captured).toEqual({
      track: [{ tMs: 120, hz: 261.6, clarity: 0.96 }],
      captureEndMs: 600,
    });
  });

  it('does not capture frames during count-in and returns captureEndMs 0 if stopped early', async () => {
    const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));
    await act(async () => { await result.current.start(); });

    act(() => trackerOnUpdate({ hz: 440, clarity: 0.95 }));
    let captured;
    act(() => { captured = result.current.stop(); });

    expect(captured).toEqual({ track: [], captureEndMs: 0 });
  });

  it('opens the mic with browser processing off and reports what actually stuck', async () => {
    const settings = { echoCancellation: false, noiseSuppression: false, autoGainControl: true };
    navigator.mediaDevices.getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: trackStop, getSettings: () => settings }],
    }));
    const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));

    await act(async () => { await result.current.start(); });

    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    expect(result.current.micProcessing).toEqual(settings);
  });

  it('reports an unknown processing stage as null rather than as honored', async () => {
    navigator.mediaDevices.getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: trackStop, getSettings: () => ({ echoCancellation: false }) }],
    }));
    const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));

    await act(async () => { await result.current.start(); });

    expect(result.current.micProcessing).toEqual({
      echoCancellation: false,
      noiseSuppression: null,
      autoGainControl: null,
    });
  });

  it('clears micProcessing on reset and before a fresh start', async () => {
    navigator.mediaDevices.getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: trackStop, getSettings: () => ({ autoGainControl: true }) }],
    }));
    const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));

    await act(async () => { await result.current.start(); });
    expect(result.current.micProcessing.autoGainControl).toBe(true);

    act(() => result.current.reset());
    expect(result.current.micProcessing).toBeNull();
  });

  it('reports unavailable microphone APIs without pinning audioSession or getting stuck', async () => {
    vi.stubGlobal('navigator', { ...globalThis.navigator, mediaDevices: undefined });
    const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));

    await act(async () => { await result.current.start(); });
    expect(result.current.error).toMatch(/secure browser connection/i);
    expect(navigator.audioSession.type).toBe('auto');

    await act(async () => { await result.current.start(); });
    expect(result.current.error).toMatch(/secure browser connection/i);
    expect(navigator.audioSession.type).toBe('auto');
  });

  it('surfaces a mic-denied error, stays idle, and allows retry', async () => {
    navigator.mediaDevices.getUserMedia = vi.fn(async () => { throw new Error('Permission denied'); });
    const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));

    await act(async () => { await result.current.start(); });
    expect(result.current.phase).toBe(CAPTURE_IDLE);
    expect(result.current.error).toBe('Permission denied');

    navigator.mediaDevices.getUserMedia = vi.fn(async () => fakeStream());
    await act(async () => { await result.current.start(); });
    expect(result.current.phase).toBe(CAPTURE_COUNT_IN);
    expect(result.current.error).toBeNull();
  });

  it('allows only one microphone request while permission is pending', async () => {
    let resolveStream;
    navigator.mediaDevices.getUserMedia = vi.fn(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));
    const onBeforeStart = vi.fn();
    const { result } = renderHook(() => usePitchCaptureSession({ ...defaultOpts, onBeforeStart }));

    let firstStart;
    act(() => {
      firstStart = result.current.start(1);
      result.current.start(2);
    });
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(onBeforeStart).toHaveBeenCalledTimes(1);
    expect(onBeforeStart).toHaveBeenCalledWith(1);

    await act(async () => {
      resolveStream(fakeStream());
      await firstStart;
    });
    expect(result.current.phase).toBe(CAPTURE_COUNT_IN);
  });

  it('tears down mic stream, analyser, tracker, and metronome on cancel and unmount', async () => {
    const { result, unmount } = renderHook(() => usePitchCaptureSession(defaultOpts));
    await act(async () => { await result.current.start(); });

    act(() => result.current.cancel());
    expect(result.current.phase).toBe(CAPTURE_IDLE);
    expect(metronomeStop).toHaveBeenCalledTimes(1);
    expect(trackerStop).toHaveBeenCalledTimes(1);
    expect(analyserClose).toHaveBeenCalledTimes(1);
    expect(trackStop).toHaveBeenCalledTimes(1);

    await act(async () => { await result.current.start(); });
    unmount();
    expect(metronomeStop).toHaveBeenCalledTimes(2);
    expect(trackerStop).toHaveBeenCalledTimes(2);
    expect(analyserClose).toHaveBeenCalledTimes(2);
    expect(trackStop).toHaveBeenCalledTimes(2);
  });

  it('stops a permission-pending stream when cancelled before getUserMedia resolves', async () => {
    let resolveStream;
    navigator.mediaDevices.getUserMedia = vi.fn(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));
    const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));

    let startPromise;
    act(() => { startPromise = result.current.start(); });
    act(() => result.current.cancel());
    await act(async () => {
      resolveStream(fakeStream());
      await startPromise;
    });

    expect(trackStop).toHaveBeenCalledOnce();
    expect(result.current.phase).toBe(CAPTURE_IDLE);
  });

  it('ignores a permission rejection that arrives after capture was already cancelled', async () => {
    let rejectStream;
    navigator.mediaDevices.getUserMedia = vi.fn(() => new Promise((_resolve, reject) => {
      rejectStream = reject;
    }));
    const { result, unmount } = renderHook(() => usePitchCaptureSession(defaultOpts));

    let startPromise;
    act(() => { startPromise = result.current.start(); });
    unmount();

    await act(async () => {
      rejectStream(new Error('Permission denied'));
      await startPromise.catch(() => {});
    });

    expect(result.current.error).toBeNull();
    expect(trackStop).not.toHaveBeenCalled();
  });

  it('tears down on metronome start failure and ignores late rejections from superseded starts', async () => {
    let rejectFirstMetro;
    metronomeStartImpl = () => new Promise((_resolve, reject) => {
      rejectFirstMetro = reject;
    });
    const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));

    let firstStart;
    await act(async () => {
      firstStart = result.current.start();
      await Promise.resolve();
    });
    act(() => result.current.cancel());

    // Start a fresh session whose metronome succeeds.
    metronomeStartImpl = () => Promise.resolve();
    await act(async () => { await result.current.start(); });
    expect(result.current.phase).toBe(CAPTURE_COUNT_IN);

    // Late rejection from the cancelled session must not tear down the newer one.
    await act(async () => {
      rejectFirstMetro(new Error('AudioContext suspended'));
      await firstStart;
    });
    expect(result.current.phase).toBe(CAPTURE_COUNT_IN);
    expect(result.current.error).toBeNull();
    expect(navigator.audioSession.type).toBe('play-and-record');

    // A live metronome rejection tears down and surfaces the error.
    act(() => result.current.cancel());
    metronomeStartImpl = () => Promise.reject(new Error('AudioContext failed'));
    await act(async () => { await result.current.start(); });
    expect(result.current.phase).toBe(CAPTURE_IDLE);
    expect(result.current.error).toBe('AudioContext failed');
    expect(navigator.audioSession.type).toBe('auto');
  });

  // `playback` REFUSES capture on iOS, and the transport-driven players declare
  // it document-wide, so this hook claims `play-and-record` around its own
  // getUserMedia rather than relying on nothing else having claimed first (#4131).
  describe('iOS audio session', () => {
    it('claims play-and-record for the mic window and hands it back on stop', async () => {
      const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));
      await act(async () => { await result.current.start(); });
      expect(navigator.audioSession.type).toBe('play-and-record');

      act(() => { result.current.stop(); });
      expect(navigator.audioSession.type).toBe('auto');
    });

    it('hands the session back on cancel', async () => {
      const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));
      await act(async () => { await result.current.start(); });
      act(() => result.current.cancel());
      expect(navigator.audioSession.type).toBe('auto');
    });

    it('hands the session back when the mic is denied', async () => {
      navigator.mediaDevices.getUserMedia = vi.fn(async () => { throw new Error('Permission denied'); });
      const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));
      await act(async () => { await result.current.start(); });
      expect(result.current.error).toBe('Permission denied');
      expect(navigator.audioSession.type).toBe('auto');
    });

    // A cancel during the permission prompt, then a fresh start: the superseded
    // request must NOT release on its way out — cancel() already released its
    // claim, and the slot now belongs to the newer start, which is still live.
    it('keeps the newer start\'s claim when a superseded request settles', async () => {
      let resolveStream;
      navigator.mediaDevices.getUserMedia = vi.fn(() => new Promise((resolve) => { resolveStream = resolve; }));
      const { result } = renderHook(() => usePitchCaptureSession(defaultOpts));

      let stalePromise;
      act(() => { stalePromise = result.current.start(); });
      act(() => result.current.cancel());
      expect(navigator.audioSession.type).toBe('auto');

      navigator.mediaDevices.getUserMedia = vi.fn(async () => fakeStream());
      await act(async () => { await result.current.start(); });
      expect(navigator.audioSession.type).toBe('play-and-record');

      await act(async () => { resolveStream(fakeStream()); await stalePromise; });
      expect(navigator.audioSession.type).toBe('play-and-record');

      act(() => { result.current.stop(); });
      expect(navigator.audioSession.type).toBe('auto');
    });

    it('hands the session back on unmount mid-capture', async () => {
      const { result, unmount } = renderHook(() => usePitchCaptureSession(defaultOpts));
      await act(async () => { await result.current.start(); });
      unmount();
      expect(navigator.audioSession.type).toBe('auto');
    });
  });
});
