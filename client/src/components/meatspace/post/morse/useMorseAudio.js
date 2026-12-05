import { useState, useEffect, useRef, useCallback } from 'react';
import useAudioSessionClaim from '../../../../hooks/useAudioSessionClaim.js';
import useKeyCapture from '../../../../hooks/useKeyCapture';
import { resumeAudioContext } from '../../../../lib/audioContext.js';
import { MORSE_LOOKUP, RAMP_SEC, TONE_GAIN } from './morseData';

export function useAudioContext() {
  const ctxRef = useRef(null);
  // MorseTrainer sounds through a PER-MOUNT AudioContext (it close()s it on
  // unmount, which would kill a shared one for everyone else), so it can't
  // inherit the shared lookahead transport's `audioSession` option — it claims
  // the iOS `playback` session by hand instead. Every tone this component makes
  // is output-only: the copy drill's prompt and the send-mode sidetone, which
  // are never mounted at the same time, so one claim slot is enough. Callers
  // `claim()` before the resume await (the context should come up on the right
  // session) and `release()` when they stop sounding; unmount releases whatever
  // is still held. See the audio-session note in lib/audioContext.js.
  const { claim: claimSession, release: releaseSession } = useAudioSessionClaim('playback');
  const ensureCtx = useCallback(async () => {
    if (!ctxRef.current) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      ctxRef.current = new Ctor();
    }
    // Autoplay policy starts the context suspended until a user gesture — and on
    // iOS Safari resume() is async, so we MUST await it before scheduling any
    // oscillator. Firing resume() without awaiting (the old behavior) laid tones
    // down against a still-suspended clock: silent on mobile Safari. The shared
    // helper is the one gate every playback entry point uses (it also covers
    // iOS's `'interrupted'`), and it no-ops on the closed context this component
    // leaves behind on unmount.
    await resumeAudioContext(ctxRef.current);
    return ctxRef.current;
  }, []);
  useEffect(() => () => {
    if (ctxRef.current) ctxRef.current.close();
    ctxRef.current = null;
  }, []);
  return { ensureCtx, claimSession, releaseSession };
}

// `enabled` defaults to false so callers must explicitly opt in to attaching
// the global spacebar listener — it's only safe in Send mode. In other modes
// it would compete with text input and suppress the voice-widget push-to-talk
// hotkey via stopImmediatePropagation.
export function useKeyingDecoder({ unitMs, hz, ensureCtx, claimSession, releaseSession, enabled = false }) {
  const oscRef = useRef(null);
  const gainRef = useRef(null);
  const pressStartRef = useRef(0);
  const lastReleaseRef = useRef(0);
  const flushTimerRef = useRef(null);
  const wordTimerRef = useRef(null);
  const patternRef = useRef('');
  // Per-letter completion log (send mode): each decoded letter's char + the
  // performance.now() timestamp it flushed at, so SendDrill can derive a
  // per-character response time (inter-letter delta) for the round it submits.
  const letterLogRef = useRef([]);
  // Mirror of `pressing` state read by beginPress/endPress so those callbacks
  // don't have to re-derive it from state that lags a keystroke behind.
  const pressingRef = useRef(false);
  // Bumped once per beginPress so a startTone whose resume await settles after a
  // newer press started can tell it's been superseded and bail.
  const toneGenRef = useRef(0);

  const [pattern, setPattern] = useState('');
  const [decoded, setDecoded] = useState('');
  const [pressing, setPressing] = useState(false);

  const startTone = useCallback(async () => {
    const gen = ++toneGenRef.current;
    // Claimed BEFORE the resume await so the context comes up on the `playback`
    // session — the sidetone is output-only and the iPhone's ring/silent switch
    // would otherwise mute the whole send drill.
    claimSession();
    const ctx = await ensureCtx().catch((err) => {
      // claimSession has one slot. A newer key press replaces this claim while
      // the first resume is pending, so an older failure must not release the
      // newer press's playback session.
      if (gen === toneGenRef.current) {
        releaseSession();
        pressingRef.current = false;
        setPressing(false);
      }
      console.error(`❌ Morse sidetone unavailable: ${err.message}`);
      return null;
    });
    // Unmounting close()s and nulls the per-mount context, so a press parked in
    // the unlock window resumes with nothing to sound into (same bail as
    // CopyDrill.playPrompt). Release rather than throwing into createOscillator.
    if (!ctx) {
      if (gen === toneGenRef.current) {
        releaseSession();
        pressingRef.current = false;
        setPressing(false);
      }
      return;
    }
    // A fast tap can release (endPress → stopTone), or a newer press can start,
    // before the first-press-only resume await settles. Bail if the key is no
    // longer held (`!pressingRef.current`) OR a newer press superseded this one
    // (`gen !== toneGenRef.current`) — a bare boolean can't distinguish the two,
    // so two overlapping starts would both create an oscillator and orphan the
    // first, leaving it droning with no matching stop. Either bail leaves the
    // session claim alone: a released key already ran stopTone (which releases),
    // and a newer press's claimSession() now owns the slot — releasing here
    // would silence the tone that superseded this one.
    if (!pressingRef.current || gen !== toneGenRef.current) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = hz;
    gain.gain.value = 0;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(TONE_GAIN, now + RAMP_SEC);
    oscRef.current = osc;
    gainRef.current = gain;
  }, [ensureCtx, hz, claimSession, releaseSession]);

  const stopTone = useCallback(() => {
    // Released FIRST, before the early return: a tap short enough to end before
    // startTone's resume await settles has a claim but no oscillator yet, and
    // that claim would otherwise be stranded until unmount. Presses are
    // serialized by `pressingRef`, so this can only ever be releasing our own.
    releaseSession();
    const osc = oscRef.current;
    const gain = gainRef.current;
    if (!osc || !gain) return;
    // Read the clock straight off the live oscillator's context — a tone is only
    // playing on an already-running context, so there's nothing to resume here
    // (and stopTone stays synchronous, which endPress/clear/cleanup rely on).
    const now = osc.context.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(0, now + RAMP_SEC);
    osc.stop(now + 0.02);
    osc.onended = () => { osc.disconnect(); gain.disconnect(); };
    oscRef.current = null;
    gainRef.current = null;
  }, [releaseSession]);

  const flushLetter = useCallback(() => {
    const buf = patternRef.current;
    if (!buf) return;
    const ch = MORSE_LOOKUP[buf] || '?';
    letterLogRef.current.push({ char: ch, at: performance.now() });
    setDecoded((d) => d + ch);
    patternRef.current = '';
    setPattern('');
  }, []);

  const beginPress = useCallback(() => {
    if (pressingRef.current) return;
    if (flushTimerRef.current) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null; }
    if (wordTimerRef.current) { clearTimeout(wordTimerRef.current); wordTimerRef.current = null; }
    pressingRef.current = true;
    setPressing(true);
    pressStartRef.current = performance.now();
    startTone();
  }, [startTone]);

  const endPress = useCallback(() => {
    if (!pressingRef.current) return;
    pressingRef.current = false;
    setPressing(false);
    stopTone();
    const now = performance.now();
    const duration = now - pressStartRef.current;
    const sym = duration < 2 * unitMs ? '.' : '-';
    patternRef.current += sym;
    setPattern(patternRef.current);
    lastReleaseRef.current = now;
    flushTimerRef.current = setTimeout(flushLetter, 3 * unitMs);
    wordTimerRef.current = setTimeout(() => setDecoded((d) => d.endsWith(' ') ? d : d + ' '), 7 * unitMs);
  }, [stopTone, unitMs, flushLetter]);

  // Reset every piece of keying state — including in-flight press tracking and
  // the audible tone — so a missed keyup or a mid-keying mode switch can't leave
  // `pressing` stuck true (which would block the next beginPress).
  const clear = useCallback(() => {
    if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
    if (wordTimerRef.current) clearTimeout(wordTimerRef.current);
    flushTimerRef.current = null;
    wordTimerRef.current = null;
    patternRef.current = '';
    letterLogRef.current = [];
    pressStartRef.current = 0;
    lastReleaseRef.current = 0;
    stopTone();
    pressingRef.current = false;
    setPressing(false);
    setPattern('');
    setDecoded('');
  }, [stopTone]);

  // The keyer OWNS the spacebar while Send mode is up: useKeyCapture claims it
  // in the capture phase, so other global spacebar handlers (notably the voice
  // widget's push-to-talk hotkey) never fire mid-transmission. Only spacebar is
  // claimed; the voice hotkey works normally everywhere else in the app.
  useKeyCapture({
    enabled,
    onKeyDown: (e) => {
      if (e.code !== 'Space') return false;
      if (!e.repeat) beginPress();
      return true;
    },
    onKeyUp: (e) => {
      if (e.code !== 'Space') return false;
      endPress();
      return true;
    },
  });

  // Tear down the tone and the pending flush timers when Send mode goes away.
  useEffect(() => {
    if (!enabled) return undefined;
    return () => {
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
      if (wordTimerRef.current) clearTimeout(wordTimerRef.current);
      stopTone();
      // If the user mode-switches mid-keydown, the matching keyup fires after
      // the listener is gone — reset the press tracking so the next mode
      // change doesn't leave beginPress permanently blocked by a stuck ref.
      pressingRef.current = false;
      setPressing(false);
    };
  }, [enabled, stopTone]);

  // getLetterLog exposes the ref's current array without making it reactive —
  // SendDrill reads it once at check time, so a ref (no re-render) is correct.
  const getLetterLog = useCallback(() => letterLogRef.current, []);

  return { pattern, decoded, pressing, beginPress, endPress, clear, getLetterLog };
}
