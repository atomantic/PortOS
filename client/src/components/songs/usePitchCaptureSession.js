// usePitchCaptureSession — shared microphone, count-in metronome, pitch tracker,
// iOS audio session, and generation-guard lifecycle for song-editor sung input.
//
// Owns the Web Audio + rAF resources (mic stream, analyser graph, pitch tracker
// loop, count-in metronome) and tears them down on stop, cancel, failure, and
// unmount so nothing dangles after navigation-away. Callers (`useSingToScore`,
// `useSingToVerify`) supply tempo/meter and turn the returned `{ track,
// captureEndMs }` from `stop()` into lead-sheet notation or pitch alignments.

import { useCallback, useEffect, useRef, useState } from 'react';
import { createStreamAnalyser, openAnalysisMic } from '../../lib/audioRecorder.js';
import { createMetronome } from '../../lib/metronome.js';
import { createPitchTracker } from '../../lib/pitchDetect.js';
import useAsyncCaptureGuard from '../../hooks/useAsyncCaptureGuard.js';
import useAudioSessionClaim from '../../hooks/useAudioSessionClaim.js';
import useMounted from '../../hooks/useMounted.js';

// Phases the UI renders distinct states for.
export const CAPTURE_IDLE = 'idle';
export const CAPTURE_COUNT_IN = 'countIn';
export const CAPTURE_RECORDING = 'recording';

// Pull a pitch frame this often during capture (ms). Faster than rAF-tied so
// track density is stable across machines; downstream consumers are
// timestamp-driven so the exact rate only affects resolution, not correctness.
const FRAME_INTERVAL_MS = 30;
// Count-in length before capture begins (bars). One bar is the conventional lead.
const COUNT_IN_BARS = 1;

// Monotonic-ish wall clock for frame timestamps; `performance.now()` is more
// precise but may be absent in some test/SSR contexts, so fall back to Date.
const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * @param {object} opts
 * @param {number} opts.bpm — metronome tempo in beats per minute.
 * @param {number} opts.beatsPerBar — time-signature numerator.
 * @param {number} opts.beatValue — time-signature denominator.
 * @param {(...args: any[]) => void} [opts.onBeforeStart] — invoked after a
 *   fresh start passes the idle and pending-request guards, before opening the
 *   microphone. Receives any arguments forwarded to `start(...args)`.
 * @returns {{
 *   phase: string,
 *   beat: number|null,
 *   error: string|null,
 *   micProcessing: object|null,
 *   start: (...args: any[]) => Promise<void>,
 *   stop: () => { track: Array<{ tMs: number, hz: number|null, clarity: number }>, captureEndMs: number }|null,
 *   cancel: () => void,
 *   reset: () => void,
 * }}
 */
export default function usePitchCaptureSession({ bpm, beatsPerBar, beatValue, onBeforeStart } = {}) {
  const [phase, setPhase] = useState(CAPTURE_IDLE);
  const [beat, setBeat] = useState(null);
  const [error, setError] = useState(null);
  // What the browser actually applied to the capture stream — a stage left on
  // despite ANALYSIS_AUDIO_CONSTRAINTS is why a transcription or verification
  // comparison can drift.
  const [micProcessing, setMicProcessing] = useState(null);

  const mountedRef = useMounted();
  const streamRef = useRef(null);     // mic stream we own + must stop
  const analyserRef = useRef(null);   // { close } analyser graph
  const trackerRef = useRef(null);    // { stop } pitch tracker loop
  const metronomeRef = useRef(null);  // { stop } count-in metronome
  const trackRef = useRef([]);        // accumulated { tMs, hz, clarity } frames
  const captureStartRef = useRef(0);  // performance.now() at first music beat
  const capturingRef = useRef(false); // gate frames until the count-in completes

  const onBeforeStartRef = useRef(onBeforeStart);
  onBeforeStartRef.current = onBeforeStart;

  // Held for exactly the window our own mic stream is open, symmetric with
  // `voiceClient` / `audioRecorder`. Output-only `playback` sessions REFUSE
  // capture on iOS — see the audio-session note in lib/audioContext.js.
  const { claim: claimSession, release: releaseSession } = useAudioSessionClaim('play-and-record');

  // Tear down every live resource. Safe to call repeatedly (idempotent refs).
  const teardown = useCallback(() => {
    if (metronomeRef.current) { metronomeRef.current.stop(); metronomeRef.current = null; }
    if (trackerRef.current) { trackerRef.current.stop(); trackerRef.current = null; }
    if (analyserRef.current) { analyserRef.current.close(); analyserRef.current = null; }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    releaseSession();
    capturingRef.current = false;
  }, [releaseSession]);

  const resetAfterCancel = useCallback(() => {
    trackRef.current = [];
    if (!mountedRef.current) return;
    setPhase(CAPTURE_IDLE);
    setBeat(null);
  }, [mountedRef]);

  // Invalidate an in-flight permission request before tearing down. A browser
  // can resolve getUserMedia after cancel or unmount; that continuation owns
  // its stream until it sees this generation change and stops it itself.
  const {
    tryStart,
    settleStart,
    isCurrent,
    cancel,
  } = useAsyncCaptureGuard({ teardown, onCancel: resetAfterCancel });

  const stop = useCallback(() => {
    if (phase === CAPTURE_IDLE) return null;
    const captureEndMs = capturingRef.current
      ? Math.max(0, nowMs() - captureStartRef.current)
      : 0;
    const track = trackRef.current;
    teardown();
    if (!mountedRef.current) return null;
    setPhase(CAPTURE_IDLE);
    setBeat(null);
    return { track, captureEndMs };
  }, [phase, teardown, mountedRef]);

  const start = useCallback(async (...args) => {
    if (phase !== CAPTURE_IDLE) return;
    const requestGeneration = tryStart();
    if (requestGeneration === null) return;
    setError(null);
    // Drop the previous capture's report up front: a denied or aborted request
    // below must not leave the old warning standing next to a new attempt.
    setMicProcessing(null);
    trackRef.current = [];
    onBeforeStartRef.current?.(...args);

    // Resolved (and null-checked) BEFORE the claim: on an insecure origin
    // `navigator.mediaDevices` is undefined, and reaching through it throws
    // synchronously — past a claim, that leaves the document pinned
    // record-capable with no release left to call.
    const getUserMedia = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
    if (!getUserMedia) {
      settleStart(requestGeneration);
      if (mountedRef.current) setError('Microphone access requires a secure browser connection');
      return;
    }

    // Claimed BEFORE getUserMedia — an output-only `playback` session held by a
    // player elsewhere on the page would refuse the request outright — and
    // handed back on every path that never reaches teardown(). Releases are
    // gated on this request still being current so a superseded request never
    // drops a newer start's claim.
    claimSession();
    const opened = await openAnalysisMic({ getUserMedia }).catch((err) => {
      if (settleStart(requestGeneration)) {
        releaseSession();
        if (mountedRef.current) setError(err?.message || 'Microphone access denied');
      }
      return null;
    });
    if (!opened) return;
    const { stream, processing } = opened;
    if (!mountedRef.current || !isCurrent(requestGeneration)) {
      stream.getTracks().forEach((track) => track.stop());
      if (isCurrent(requestGeneration)) releaseSession();
      return;
    }
    settleStart(requestGeneration);
    streamRef.current = stream;
    setMicProcessing(processing);

    const graph = createStreamAnalyser(stream);
    analyserRef.current = graph;

    // Accumulate frames only after the count-in. `capturingRef` flips on the
    // first music downbeat; `captureStartRef` anchors t=0 there so onsets are
    // relative to beat 1 of the bar.
    trackerRef.current = createPitchTracker(graph.analyser, {
      intervalMs: FRAME_INTERVAL_MS,
      // Captured pitch tracks want raw per-frame readings: a single clarity
      // gate (no acquire/hold hysteresis) and an immediate null on an unclear
      // frame (no release-window hold), so a dropout is a real gap rather than
      // a stale held pitch.
      holdClarity: 0.9,
      releaseFrames: 0,
      onUpdate: (update) => {
        if (!capturingRef.current) return;
        trackRef.current.push({
          tMs: nowMs() - captureStartRef.current,
          hz: update.hz,
          clarity: update.clarity,
        });
      },
    });

    setPhase(CAPTURE_COUNT_IN);
    const metronome = createMetronome({
      bpm,
      beatsPerBar,
      beatValue,
      countInBars: COUNT_IN_BARS,
      onBeat: (info) => {
        if (mountedRef.current) setBeat(info.beat);
      },
      onCountInComplete: () => {
        if (!mountedRef.current) return;
        captureStartRef.current = nowMs();
        capturingRef.current = true;
        setPhase(CAPTURE_RECORDING);
      },
    });
    metronomeRef.current = metronome;
    await metronome.start().catch((err) => {
      // A cancellation or fresh request may have already torn this capture
      // down. Do not let its late failure tear down a newer session.
      if (!isCurrent(requestGeneration)) return;
      if (mountedRef.current) setError(err?.message || 'Could not start audio');
      teardown();
      if (mountedRef.current) setPhase(CAPTURE_IDLE);
    });
  }, [phase, bpm, beatsPerBar, beatValue, teardown, mountedRef, claimSession, releaseSession, tryStart, settleStart, isCurrent]);

  const reset = useCallback(() => {
    setError(null);
    setMicProcessing(null);
  }, []);

  // Belt-and-suspenders: cancel everything on unmount so a navigation-away
  // mid-permission or mid-capture can't leave the mic open or a loop running.
  // A ref keeps the effect's dep list empty (run cleanup exactly once on
  // unmount) while still calling the latest cancellation callback.
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  useEffect(() => () => cancelRef.current(), []);

  return { phase, beat, error, micProcessing, start, stop, cancel, reset };
}
