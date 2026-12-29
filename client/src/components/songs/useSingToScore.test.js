import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// Shared capture lifecycle, permission races, micProcessing read-back, and iOS
// audio-session arbitration are covered in usePitchCaptureSession.test.js.
// These tests verify useSingToScore's transcription wiring and public contract.
const analyserClose = vi.fn();
const trackerStop = vi.fn();
const metronomeStop = vi.fn();
const trackStop = vi.fn();
let trackerOnUpdate = null;
let metroOpts = null;
const { transcribeMock } = vi.hoisted(() => ({ transcribeMock: vi.fn(() => '| C4q |') }));

vi.mock('../../lib/audioRecorder.js', async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    createStreamAnalyser: vi.fn(() => ({ analyser: { fftSize: 2048 }, context: {}, close: analyserClose })),
  };
});

vi.mock('../../lib/pitchDetect.js', () => ({
  createPitchTracker: vi.fn((_analyser, opts) => { trackerOnUpdate = opts.onUpdate; return { stop: trackerStop }; }),
}));

vi.mock('../../lib/metronome.js', async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    createMetronome: vi.fn((opts) => {
      metroOpts = opts;
      return { start: vi.fn(async () => {}), stop: metronomeStop };
    }),
  };
});

vi.mock('../../lib/singToScore.js', () => ({ transcribePitchTrack: transcribeMock }));

import useSingToScore, { SING_IDLE, SING_COUNT_IN, SING_RECORDING } from './useSingToScore.js';

const fakeStream = () => ({ getTracks: () => [{ stop: trackStop }] });

describe('useSingToScore', () => {
  beforeEach(() => {
    analyserClose.mockClear();
    trackerStop.mockClear();
    metronomeStop.mockClear();
    trackStop.mockClear();
    transcribeMock.mockClear();
    trackerOnUpdate = null;
    metroOpts = null;
    vi.stubGlobal('navigator', {
      ...globalThis.navigator,
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream()) },
    });
    vi.stubGlobal('performance', { ...globalThis.performance, now: () => 1000 });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('walks idle → count-in → recording → idle and transcribes on stop', async () => {
    const { result } = renderHook(() => useSingToScore({ tempo: 96, score: 'time: 3/4', musicKey: 'Eb' }));
    expect(result.current.phase).toBe(SING_IDLE);

    await act(async () => { await result.current.start(); });
    expect(result.current.phase).toBe(SING_COUNT_IN);

    act(() => { metroOpts.onCountInComplete({ beat: 1 }); });
    expect(result.current.phase).toBe(SING_RECORDING);

    act(() => { trackerOnUpdate({ hz: 261.6, clarity: 0.95 }); });

    act(() => { result.current.stop(); });
    expect(result.current.phase).toBe(SING_IDLE);
    expect(transcribeMock).toHaveBeenCalledWith(
      [{ tMs: 0, hz: 261.6, clarity: 0.95 }],
      { bpm: 96, key: 'Eb', beatsPerBar: 3, beatValue: 4 },
    );
    expect(result.current.result).toBe('| C4q |');
  });

  it('defaults tempo to 120 when tempo prop is absent', async () => {
    const { result } = renderHook(() => useSingToScore({ score: 'tempo: 88\ntime: 4/4' }));
    await act(async () => { await result.current.start(); });
    act(() => { metroOpts.onCountInComplete({ beat: 1 }); });
    act(() => { result.current.stop(); });

    expect(metroOpts.bpm).toBe(120);
    expect(transcribeMock).toHaveBeenCalledWith(
      [],
      { bpm: 120, key: 'C', beatsPerBar: 4, beatValue: 4 },
    );
  });

  it('clears result, error, and micProcessing on reset and clears prior result on a new start', async () => {
    navigator.mediaDevices.getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: trackStop, getSettings: () => ({ autoGainControl: true }) }],
    }));
    const { result } = renderHook(() => useSingToScore({ tempo: 120, score: 'time: 4/4' }));

    await act(async () => { await result.current.start(); });
    act(() => { result.current.stop(); });
    expect(result.current.result).toBe('| C4q |');
    expect(result.current.micProcessing.autoGainControl).toBe(true);

    act(() => { result.current.reset(); });
    expect(result.current.result).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.micProcessing).toBeNull();

    // Starting a new capture also clears any previous result immediately.
    await act(async () => { await result.current.start(); });
    act(() => { result.current.stop(); });
    expect(result.current.result).toBe('| C4q |');
    await act(async () => { await result.current.start(); });
    expect(result.current.result).toBeNull();
  });

  it('does not transcribe when stopped while idle and surfaces mic errors', async () => {
    navigator.mediaDevices.getUserMedia = vi.fn(async () => { throw new Error('Permission denied'); });
    const { result } = renderHook(() => useSingToScore({ tempo: 120 }));

    act(() => { result.current.stop(); });
    expect(transcribeMock).not.toHaveBeenCalled();

    await act(async () => { await result.current.start(); });
    expect(result.current.phase).toBe(SING_IDLE);
    expect(result.current.error).toBe('Permission denied');
  });
});
