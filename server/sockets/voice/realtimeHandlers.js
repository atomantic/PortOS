// Realtime (speech-to-speech) call handlers.
//
// The browser streams 16 kHz PCM16 microphone audio; a local full-duplex
// voice model hears it, takes turns, can be interrupted and speaks. When it
// needs a lookup or an action it delegates a task, which runs through the
// regular Voice tool pipeline as a text-only turn, and the voice speaks the
// result. One realtime call per socket.

import { mergeVoiceSourceCards } from '../../../lib/voiceSourceRoutes.js';
import { voiceRealtimeCutSchema, voiceRealtimeInterruptSchema } from '../../lib/socketValidation.js';
import { HOST_CONTROL_FORBIDDEN_MESSAGE, socketHasCurrentHostControl } from '../../services/authGate.js';
import { getVoiceConfig } from '../../services/voice/config.js';
import { MAX_CALL_FRAME_BYTES, audioBuffer, audioByteLength } from './audioFrames.js';

// Pipeline events a delegated turn may send the tab: tool side effects
// (navigation, UI actions, dictation, errors). Its own speech, transcript and
// streaming text are dropped — the realtime voice says the result.
const DELEGATE_DROPPED = /^voice:(tts:|transcript$|llm:(delta|done|loading)$|idle$)/;

export const createRealtimeHandlers = (socket, { state, pushHistory }) => {
  let realtime = null;
  let realtimeStarting = false;
  let realtimeGeneration = 0;
  let unsubscribeRealtimeStop = null;
  // Aborts startup and delegated turns still running when the call ends, so
  // tool actions stop and nothing reaches the tab after hang-up or sidecar exit.
  let realtimeCtrl = null;

  const closeRealtime = () => {
    realtimeGeneration += 1;
    realtimeStarting = false;
    unsubscribeRealtimeStop?.();
    unsubscribeRealtimeStop = null;
    const session = realtime;
    realtime = null;
    realtimeCtrl?.abort();
    realtimeCtrl = null;
    session?.close();
  };

  const runRealtimeDelegate = async (task) => {
    const signal = realtimeCtrl?.signal;
    if (!signal || signal.aborted) return { text: '' };
    let sourceCards = [];
    const { runTurn } = await import('../../services/voice/pipeline.js');
    const { reply } = await runTurn({
      text: task,
      source: 'delegate',
      history: state.history,
      state,
      speak: false,
      signal,
      hasHostControl: () => socketHasCurrentHostControl(socket),
      emit: (event, data) => {
        if (signal.aborted) return;
        if (event === 'voice:tool') {
          sourceCards = mergeVoiceSourceCards(sourceCards, data.sourceCards || []);
        }
        if (!DELEGATE_DROPPED.test(event)) socket.emit(event, data);
      },
    });
    if (signal.aborted) return { text: '' };
    pushHistory('user', task);
    pushHistory('assistant', reply);
    return { text: reply, sourceCards };
  };

  const onStart = async () => {
    if (realtime || realtimeStarting) return;
    realtimeStarting = true;
    const gen = ++realtimeGeneration;
    const ctrl = new AbortController();
    realtimeCtrl = ctrl;
    try {
      const cfg = await getVoiceConfig();
      if (realtimeGeneration !== gen) return;
      if (socket.disconnected || socket.connected === false) {
        realtimeStarting = false;
        if (realtimeCtrl === ctrl) realtimeCtrl = null;
        return;
      }
      if (await socketHasCurrentHostControl(socket) !== true) {
        if (realtimeGeneration !== gen) return;
        realtimeStarting = false;
        if (realtimeCtrl === ctrl) realtimeCtrl = null;
        socket.emit('voice:realtime:state', { active: false, code: 'HOST_CONTROL_FORBIDDEN', error: HOST_CONTROL_FORBIDDEN_MESSAGE });
        return;
      }
      if (realtimeGeneration !== gen || socket.disconnected) return;
      if (!cfg.enabled || !cfg.realtime?.enabled) {
        realtimeStarting = false;
        if (realtimeCtrl === ctrl) realtimeCtrl = null;
        const error = !cfg.enabled
          ? 'Voice mode is turned off in Voice settings.'
          : 'Realtime voice is turned off in Voice settings.';
        socket.emit('voice:realtime:state', { active: false, error });
        return;
      }
      socket.emit('voice:realtime:state', { active: false, loading: true });
      const [{ openRealtimeCall }, { onRealtimeSidecarStop }] = await Promise.all([
        import('../../services/voice/realtimeSession.js'),
        import('../../services/voice/realtimeRuntime.js'),
      ]);
      if (realtimeGeneration !== gen || socket.disconnected) return;
      unsubscribeRealtimeStop?.();
      unsubscribeRealtimeStop = onRealtimeSidecarStop((reason) => {
        const wasActiveOrStarting = Boolean(realtime || realtimeStarting);
        closeRealtime();
        if (wasActiveOrStarting && !socket.disconnected) {
          socket.emit('voice:realtime:state', {
            active: false,
            reason,
            ...(reason === 'disabled' ? { error: 'Realtime voice is turned off in Voice settings.' } : {}),
          });
        }
      });
      const session = await openRealtimeCall({
        cfg,
        signal: ctrl.signal,
        emit: (event, data) => { if (realtimeGeneration === gen && !socket.disconnected) socket.emit(event, data); },
        runDelegate: runRealtimeDelegate,
        onClose: () => {
          if (realtimeGeneration !== gen) return;
          realtimeStarting = false;
          realtime = null;
          unsubscribeRealtimeStop?.();
          unsubscribeRealtimeStop = null;
          if (realtimeCtrl === ctrl) {
            realtimeCtrl = null;
            ctrl.abort();
          }
        },
      });
      if (realtimeGeneration !== gen || socket.disconnected) { session?.close(); return; }
      realtimeStarting = false;
      realtime = session;
    } catch (err) {
      if (realtimeGeneration !== gen || socket.disconnected) return;
      realtimeStarting = false;
      unsubscribeRealtimeStop?.();
      unsubscribeRealtimeStop = null;
      if (realtimeCtrl === ctrl) {
        realtimeCtrl = null;
        ctrl.abort();
      }
      console.error(`🗣️ voice:realtime:start failed: ${err.message}`);
      socket.emit('voice:realtime:state', { active: false, error: err.message });
    }
  };

  // `far` is the playback reference for the same frame (what the speaker played), and must match the mic frame's length.
  // A missing or mismatched reference sends the frame without one (browser echo cancellation only).
  const onAudio = (payload = {}) => {
    const pcm = payload?.pcm;
    const bytes = audioByteLength(pcm);
    if (!realtime || !bytes || bytes > MAX_CALL_FRAME_BYTES) return;
    const far = audioByteLength(payload?.far) === bytes ? audioBuffer(payload.far) : undefined;
    realtime.pushAudio(audioBuffer(pcm), far);
  };

  const onInterrupt = (payload) => {
    const parsed = voiceRealtimeInterruptSchema.safeParse(payload ?? {});
    const heard = parsed.success && parsed.data.replyId && parsed.data.playedS !== undefined ? parsed.data : undefined;
    realtime?.interrupt(heard);
  };

  const onCut = (payload) => {
    const parsed = voiceRealtimeCutSchema.safeParse(payload);
    if (parsed.success) realtime?.cut(parsed.data);
  };

  return {
    onStart,
    onAudio,
    onInterrupt,
    onCut,
    onStop: closeRealtime,
    isActive: () => Boolean(realtime || realtimeStarting),
    dispose: closeRealtime,
  };
};
