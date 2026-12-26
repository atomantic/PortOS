// useSingToVerify — capture a sung phrase and align it note-for-note against an
// existing score, without changing the score until the user accepts pitches.
//
// Delegates mic capture, count-in metronome, pitch tracking, and teardown to
// `usePitchCaptureSession`; `stop()` aligns the captured pitch track to
// written-note windows from the selected start bar and exposes `{ phase, beat,
// rows, error, micProcessing, start, stop, cancel, reset, toggleAccept,
// acceptAll }` for explicit note-by-note correction. Use when: The Song
// editor's Sing-to-verify panel.

import { useCallback, useMemo, useRef, useState } from 'react';
import { clampBpm, DEFAULT_BPM } from '../../lib/metronome.js';
import { parseScore } from '../../lib/scoreNotation.js';
import { alignSingToVerify } from '../../lib/singToVerify.js';
import usePitchCaptureSession, {
  CAPTURE_COUNT_IN,
  CAPTURE_IDLE,
  CAPTURE_RECORDING,
} from './usePitchCaptureSession.js';

export const VERIFY_IDLE = CAPTURE_IDLE;
export const VERIFY_COUNT_IN = CAPTURE_COUNT_IN;
export const VERIFY_RECORDING = CAPTURE_RECORDING;

export default function useSingToVerify({ score: scoreText = '', tempo } = {}) {
  const [rows, setRows] = useState([]);
  const score = useMemo(() => parseScore(scoreText), [scoreText]);
  const startBarRef = useRef(1);

  const bpm = clampBpm(tempo ?? score.tempo) ?? DEFAULT_BPM;

  const onBeforeStart = useCallback((startBar = 1) => {
    setRows([]);
    startBarRef.current = startBar;
  }, []);

  const {
    phase,
    beat,
    error,
    micProcessing,
    start,
    stop: stopSession,
    cancel,
    reset: resetSession,
  } = usePitchCaptureSession({
    bpm,
    beatsPerBar: score.time.beats,
    beatValue: score.time.beatValue,
    onBeforeStart,
  });

  const stop = useCallback(() => {
    const captured = stopSession();
    if (!captured) return;
    const nextRows = alignSingToVerify(score, captured.track, {
      bpm,
      startBar: startBarRef.current,
      captureEndMs: captured.captureEndMs,
    });
    setRows(nextRows);
  }, [stopSession, score, bpm]);

  const reset = useCallback(() => {
    setRows([]);
    resetSession();
  }, [resetSession]);

  const toggleAccept = useCallback((index) => {
    setRows((current) => current.map((row) =>
      row.index === index && row.sung ? { ...row, accepted: !row.accepted } : row));
  }, []);

  const acceptAll = useCallback(() => {
    setRows((current) => current.map((row) => (row.sung ? { ...row, accepted: true } : row)));
  }, []);

  return { phase, beat, rows, error, micProcessing, start, stop, cancel, reset, toggleAccept, acceptAll };
}
