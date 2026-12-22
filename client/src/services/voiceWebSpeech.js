/** Manage browser speech recognition and forward final transcripts or route them locally. */

import socket from './socket';
import { acquireAudioSession } from '../lib/audioContext.js';
import {
  forgetOnDeviceSpeech, getSpeechRecognition, resolveRecognitionLang, startPreferringOnDevice,
} from '../lib/onDeviceSpeech.js';
import { cancelVoicePlayback, isInTtsEchoWindow, looksLikeTtsEcho } from './voicePlayback.js';
import { resumeExistingVoiceAudioContext } from './voiceAudioContext.js';
import { markVoiceTiming } from './voiceTimingDebug.js';

// ─── Web Speech API mode ─────────────────────────────────────────────────
// STT via SpeechRecognition. Recognition runs on this device only when the
// browser offers an installed on-device pack (see lib/onDeviceSpeech.js);
// otherwise the browser may send the recording to its maker's speech service.
// Final transcripts are sent as voice:text (reusing the existing text-input
// path on the server).

const SpeechRecognition = getSpeechRecognition();

let releaseWebSpeechSession = null;
let webSpeechRecognition = null;
let webSpeechShouldListen = false;
let webSpeechGeneration = 0;
// Chrome fires onend immediately when a mic error, OS permission flicker, or
// driver glitch prevents recognition from ever binding. Blindly calling
// start() from onend in that state hot-loops the CPU. Count consecutive
// restarts that never produced a result and back off.
let webSpeechRestartFailures = 0;
let webSpeechRestartTimer = null;
const WEB_SPEECH_MAX_RESTART_FAILURES = 5;
// Same default as the server's vad.endOfSpeechMs, which Settings shows as the
// "End-of-speech pause" for hands-free and Voice Call turns.
const DEFAULT_END_OF_SPEECH_MS = 700;
// Pending pause commit for the live recognizer; cleared on every new result.
let webSpeechPauseTimer = null;

const clearPauseTimer = () => {
  clearTimeout(webSpeechPauseTimer);
  webSpeechPauseTimer = null;
};

export const webSpeechSupported = !!SpeechRecognition;

// start() throws InvalidStateError when the recognizer is already running or
// the page has no mic access. Tear down fully so the audio-session claim is
// returned; callers (and timer callbacks) never see the throw.
const startRecognition = (recognition, callbacks) => {
  try {
    recognition.start();
    return true;
  } catch (err) {
    console.log(`⚠️ [voice] speech recognition start failed: ${err?.name || err}`);
    stopWebSpeechCapture();
    callbacks.onError?.(err?.name || 'start-failed');
    return false;
  }
};

export const startWebSpeechCapture = ({ language, endOfSpeechMs, ...callbacks } = {}, getCaptureOwnerGuard, sendText) => {
  if (!SpeechRecognition) return;
  stopWebSpeechCapture();
  const isOwnerCurrent = getCaptureOwnerGuard();
  const generation = ++webSpeechGeneration;

  // Barge-in: abort any in-flight turn and silence current playback
  socket.emit('voice:interrupt', { bargeIn: true });
  cancelVoicePlayback();

  const recognition = new SpeechRecognition();
  recognition.continuous = true;
  recognition.interimResults = true;
  // Honor cfg.stt.language (threaded in by VoiceWidget) so a user on a
  // non-English locale doesn't silently get US English STT.
  recognition.lang = resolveRecognitionLang(language);
  const pauseMs = Number.isFinite(endOfSpeechMs) && endOfSpeechMs > 0 ? endOfSpeechMs : DEFAULT_END_OF_SPEECH_MS;

  const isCurrent = () => isOwnerCurrent() && webSpeechGeneration === generation && webSpeechRecognition === recognition;

  // Per recognizer session (one start() → onend). `heardAudio` tells a session
  // that really listened from one the browser ended before binding the mic.
  let heardAudio = false;
  let pendingInterim = '';
  let firstWordsAt = null;
  // After a pause commit the session is aborted; anything it still reports is
  // the utterance already committed.
  let committedSession = false;
  let endedAt = null;

  const commitFinal = (final, via) => {
    callbacks.onInterim?.('');
    pendingInterim = '';
    webSpeechRestartFailures = 0;
    markVoiceTiming(`stt.final ${via}${firstWordsAt === null ? '' : ` ${Date.now() - firstWordsAt}ms after first words`}`);
    firstWordsAt = null;
    // Drop finals that are the bot's own TTS echoed back through the mic.
    // Two gates: (1) TTS is currently playing or within the echo tail, or
    // (2) the text is a substring of a recently-spoken sentence. The
    // content gate catches late echoes that sneak past the time window.
    const ttsActive = isInTtsEchoWindow();
    if (ttsActive || looksLikeTtsEcho(final)) {
      console.warn(`🔇 [voice] dropping TTS echo "${final.trim()}" (ttsActive=${ttsActive})`);
      return;
    }
    callbacks.onFinal?.(final);
    // Fast-resolution cascade: when the caller supplies routeFinal it OWNS
    // this turn (triage through trigger/Nano/server itself). Otherwise fall
    // back to the default — send straight to the server pipeline.
    // source='voice' so the server still treats this as a spoken utterance
    // for dictation-mode routing — the text path otherwise bypasses it.
    if (typeof callbacks.routeFinal === 'function') callbacks.routeFinal(final);
    else sendText(final, 'voice');
  };

  // Continuous recognition can hold its final result for seconds after the
  // speaker stops, longest with room noise or speaker output in the mic. Once
  // the interim text has stood still for the configured end-of-speech pause,
  // send it as the turn and abort the session so its late final is discarded;
  // onend then restarts listening at once.
  const armPauseCommit = () => {
    clearPauseTimer();
    webSpeechPauseTimer = setTimeout(() => {
      webSpeechPauseTimer = null;
      if (!isCurrent() || committedSession || !pendingInterim.trim()) return;
      const text = pendingInterim;
      committedSession = true;
      try { recognition.abort(); } catch { /* already ended */ }
      commitFinal(text, `pause ${pauseMs}ms`);
    }, pauseMs);
  };

  recognition.onaudiostart = () => {
    if (!isCurrent()) return;
    heardAudio = true;
    if (endedAt !== null) markVoiceTiming(`stt.listening again ${Date.now() - endedAt}ms after the recognizer ended`);
    endedAt = null;
  };

  recognition.onresult = (event) => {
    if (!isCurrent() || committedSession) return;
    let interim = '';
    let final = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const transcript = event.results[i][0].transcript;
      if (event.results[i].isFinal) {
        final += transcript;
      } else {
        interim += transcript;
      }
    }
    if ((interim || final) && firstWordsAt === null) {
      firstWordsAt = Date.now();
      markVoiceTiming('stt.first words');
    }
    if (final) {
      clearPauseTimer();
      commitFinal(final, 'browser');
      // Words already past this final start the next utterance.
      if (interim) firstWordsAt = Date.now();
    }
    if (interim) {
      callbacks.onInterim?.(interim);
      if (interim !== pendingInterim) {
        pendingInterim = interim;
        armPauseCommit();
      }
    }
  };

  recognition.onend = () => {
    if (!webSpeechShouldListen || !isCurrent()) return;
    clearPauseTimer();
    endedAt = Date.now();
    const listened = heardAudio;
    heardAudio = false;
    committedSession = false;
    pendingInterim = '';
    // A session that listened and ended (silence timeout, session cap, pause
    // commit) restarts at once: any wait here is speech the next session misses.
    if (listened) {
      webSpeechRestartFailures = 0;
      startRecognition(recognition, callbacks);
      return;
    }
    webSpeechRestartFailures += 1;
    if (webSpeechRestartFailures >= WEB_SPEECH_MAX_RESTART_FAILURES) {
      // Full teardown, not a bare flag flip: every caller-side cleanup is gated
      // on isWebSpeechCapturing(), so clearing the flag without releasing the
      // audio-session claim strands it — pinning the document to
      // 'play-and-record' for the rest of the page session, which outranks the
      // 'playback' claim a SongBook play-along needs to beat the silent switch.
      stopWebSpeechCapture();
      callbacks.onError?.('restart-loop');
      return;
    }
    // Exponential backoff (50ms → 800ms) so a broken driver doesn't pin the CPU.
    const delay = Math.min(50 * 2 ** (webSpeechRestartFailures - 1), 800);
    clearTimeout(webSpeechRestartTimer);
    webSpeechRestartTimer = setTimeout(() => {
      if (webSpeechShouldListen && isCurrent()) startRecognition(recognition, callbacks);
    }, delay);
  };

  recognition.onerror = (event) => {
    if (!isCurrent()) return;
    if (recognition.processLocally && (event.error === 'service-not-allowed' || event.error === 'language-not-supported')) {
      forgetOnDeviceSpeech(recognition.lang);
    }
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      // Same reason as onend's restart-cap branch: release the claim here or a
      // denied mic leaves the session pinned record-capable forever.
      stopWebSpeechCapture();
      callbacks.onError?.(event.error);
    }
    // "no-speech" and "aborted" are expected, ignore them
  };

  webSpeechRecognition = recognition;
  webSpeechShouldListen = true;
  webSpeechRestartFailures = 0;
  // The recognizer opens the mic itself — no getUserMedia here to hang a claim
  // off — so it needs the same record-capable session the other two capture
  // paths take, or an output-only session held by a play-along gets its request
  // refused. Held for the whole recognition lifetime, including the auto-restart
  // cycles, since those re-open the mic too.
  releaseWebSpeechSession?.();
  releaseWebSpeechSession = acquireAudioSession('play-and-record');
  startPreferringOnDevice(recognition, SpeechRecognition, () => {
    // A stop or owner disposal may land while the first on-device check is pending.
    if (webSpeechGeneration !== generation || !isOwnerCurrent()) return;
    if (startRecognition(recognition, callbacks)) resumeExistingVoiceAudioContext();
  });
};

export const stopWebSpeechCapture = () => {
  webSpeechGeneration += 1;
  webSpeechShouldListen = false;
  clearTimeout(webSpeechRestartTimer);
  webSpeechRestartTimer = null;
  clearPauseTimer();
  webSpeechRestartFailures = 0;
  if (webSpeechRecognition) {
    try { webSpeechRecognition.stop(); } catch { /* already stopped */ }
    webSpeechRecognition = null;
  }
  releaseWebSpeechSession?.();
  releaseWebSpeechSession = null;
};

export const isWebSpeechCapturing = () => webSpeechShouldListen;

export function disposeWebSpeechCapture() {
  const recognition = webSpeechRecognition;
  webSpeechRecognition = null;
  webSpeechGeneration += 1;
  webSpeechShouldListen = false;
  clearTimeout(webSpeechRestartTimer);
  webSpeechRestartTimer = null;
  clearPauseTimer();
  try { recognition?.stop(); } catch { /* already stopped */ }
  releaseWebSpeechSession?.();
  releaseWebSpeechSession = null;
}
