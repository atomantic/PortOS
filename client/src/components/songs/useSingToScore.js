// useSingToScore — capture a sung melody from the mic and transcribe it into
// PortOS lead-sheet notation.
//
// Delegates mic capture, count-in metronome, pitch tracking, and teardown to
// `usePitchCaptureSession`; `stop()` runs the pure `transcribePitchTrack`
// pipeline (segment → quantize at the song tempo → spell for the key) and
// exposes the lead-sheet body for the UI to preview and insert. Use when: The
// Song editor's Sing-to-score panel.

import { useCallback, useState } from 'react';
import { clampBpm, timeSignatureFromScore, DEFAULT_BPM } from '../../lib/metronome.js';
import { transcribePitchTrack } from '../../lib/singToScore.js';
import usePitchCaptureSession, {
  CAPTURE_COUNT_IN,
  CAPTURE_IDLE,
  CAPTURE_RECORDING,
} from './usePitchCaptureSession.js';

// Phases the UI renders distinct states for.
export const SING_IDLE = CAPTURE_IDLE;
export const SING_COUNT_IN = CAPTURE_COUNT_IN;
export const SING_RECORDING = CAPTURE_RECORDING;

/**
 * @param {object} opts
 * @param {number|string} [opts.tempo] — song BPM (defaults to 120 when absent).
 * @param {string} [opts.score] — current score text, for the time signature.
 * @param {string} [opts.musicKey] — key name for enharmonic spelling (e.g. "Eb").
 * @returns {{
 *   phase: string, beat: number|null, result: string|null,
 *   error: string|null, micProcessing: object|null,
 *   start: () => Promise<void>, stop: () => void,
 *   reset: () => void,
 * }}
 */
export default function useSingToScore({ tempo, score = '', musicKey = 'C' } = {}) {
  const [result, setResult] = useState(null);

  const bpm = clampBpm(tempo) ?? DEFAULT_BPM;
  const timeSig = timeSignatureFromScore(score);

  const onBeforeStart = useCallback(() => {
    setResult(null);
  }, []);

  const {
    phase,
    beat,
    error,
    micProcessing,
    start,
    stop: stopSession,
    reset: resetSession,
  } = usePitchCaptureSession({
    bpm,
    beatsPerBar: timeSig.beats,
    beatValue: timeSig.beatValue,
    onBeforeStart,
  });

  // Finalize: stop capture, run the transcription over the captured track.
  const stop = useCallback(() => {
    const captured = stopSession();
    if (!captured) return;
    const dsl = transcribePitchTrack(captured.track, {
      bpm,
      key: musicKey,
      beatsPerBar: timeSig.beats,
      beatValue: timeSig.beatValue,
    });
    setResult(dsl || '');
  }, [stopSession, bpm, musicKey, timeSig.beats, timeSig.beatValue]);

  // Clear a produced result (after the user inserts or discards it).
  const reset = useCallback(() => {
    setResult(null);
    resetSession();
  }, [resetSession]);

  return { phase, beat, result, error, micProcessing, start, stop, reset };
}
