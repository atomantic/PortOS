// Call host — the FaceTime Audio bridge.
//
// The page is a plain browser tab reading BlackHole, so it speaks the same
// socket the widget does. What differs is the shape of the input: a
// continuous PCM stream with no push-to-talk, endpointed here into the same
// `runTurn` utterances the microphone produces, and the destination of the
// reply, which is played into the call rather than out of the speakers.

import { pcmToWavBuffer } from '../../lib/chiptuneRender.js';
import { socketHasCurrentHostControl } from '../../services/authGate.js';
import { CALL_AUDIO_SAMPLE_RATE, createCallEndpointer, pcmToFloat } from '../../services/voice/callEndpointing.js';
import {
  attachHost,
  clearCallOpeningLine,
  detachHost,
  endCall,
  getCallContext,
  getCallHost,
  getCallState,
  isCallActive,
  markListening,
  markSpeaking,
  noteCallerSpeech,
  peekCallOpeningLine,
  recordTurn,
  setCallStateListener,
} from '../../services/voice/callSession.js';
import { getCaptureHost, isCaptureActive } from '../../services/voice/captureSession.js';
import { synthesizeAgentSpeech } from '../../services/voice/channelAgent.js';
import { runSocketTurn } from './runSocketTurn.js';
import { vadEndpointerOptions } from './audioFrames.js';

// Attempts allowed at the same call opening line before it is given up on.
// The retry rides the recurring `voice:call:state` broadcast rather than a
// timer, so this is what keeps a dead TTS provider from being hammered for the
// whole call.
const OPENING_LINE_MAX_ATTEMPTS = 3;
// Same cap as the widget's history: ~12 turns of messages.
const HISTORY_MESSAGES = 24;

export const createCallHostHandlers = (socket, { state, startHostWhenEnabled, cancelHostStartup }) => {
  const call = { endpointer: null, endpointerOptions: undefined, busy: false, ctrl: null, openingLine: '', openingLineFailures: 0, history: [], historyStartedAt: null };

  // The call's own conversation memory, kept apart from the widget's
  // state.history so call turns never leak into it (and vice versa).
  const pushCallHistory = (role, content) => {
    if (!content) return;
    call.history = [...call.history, { role, content }].slice(-HISTORY_MESSAGES);
  };

  // Speak the line the caller was rung to hear, once, as soon as the far end
  // picks up. Without this a mind-placed call connects to silence and the user
  // says "hello?" into a bot that has not been told why it is on the phone.
  const deliverOpeningLine = async () => {
    // Busy is checked BEFORE consuming: taking the line while a turn is in
    // flight would drop it for good. Leaving it pending means the next state
    // emit (that turn's own markListening) retries it.
    if (call.busy) return;
    const line = peekCallOpeningLine();
    if (!line) return;
    // A different line means a different call — restart the failure budget.
    if (call.openingLine !== line) {
      call.openingLine = line;
      call.openingLineFailures = 0;
    }
    if (call.openingLineFailures >= OPENING_LINE_MAX_ATTEMPTS) return;
    call.busy = true;
    markSpeaking();
    try {
      const { wav, latencyMs } = await synthesizeAgentSpeech(line);
      socket.emit('voice:call:tts', { sentence: line, wav, latencyMs });
      // Consume only now that the line has actually been delivered.
      clearCallOpeningLine();
      recordTurn('assistant', line);
    } catch (error) {
      // Deliberately does NOT clear: the line stays pending so markListening()
      // below re-broadcasts and retries it.
      call.openingLineFailures += 1;
      console.error(`❌ voice call: opening line attempt ${call.openingLineFailures}/${OPENING_LINE_MAX_ATTEMPTS} failed: ${error.message}`);
    } finally {
      call.busy = false;
      markListening();
    }
  };

  const emitCallState = (snapshot) => {
    socket.emit('voice:call:state', snapshot);
    // A new call (different start) or a finished one starts from empty memory.
    if (snapshot?.active === false || (snapshot?.startedAt ?? null) !== call.historyStartedAt) {
      // A turn still in flight belongs to the previous call: abort it so it
      // cannot land in the next call's history or transcript.
      call.ctrl?.abort();
      call.history = [];
      call.historyStartedAt = snapshot?.active === false ? null : (snapshot?.startedAt ?? null);
    }
    // A call just started (placed, or answered): prefill the persona and tool
    // prompt while it rings so the caller's first turn starts from the cache.
    if (snapshot?.state === 'dialing' || snapshot?.state === 'connected') {
      import('../../services/voice/pipeline.js')
        .then(({ warmPromptPrefix }) => warmPromptPrefix({ reason: 'call' }))
        .catch((err) => console.error(`❌ voice call: prompt warm-up failed: ${err.message}`));
    }
    if (snapshot?.state === 'listening') {
      deliverOpeningLine().catch((err) => console.error(`❌ voice call: opening line failed: ${err.message}`));
    }
  };

  const runCallUtterance = async (utterance) => {
    call.busy = true;
    markSpeaking();
    // Held until the turn completes: a barge-in that aborts it must leave
    // nothing in the transcript, including the caller's own words.
    let callerText = '';
    try {
      await runSocketTurn({
        owner: call,
        history: call.history,
        pushHistory: pushCallHistory,
        // The pipeline speaks the widget's event vocabulary; only the audio is
        // re-addressed, so persona, tools, and the confirm gate are unchanged.
        mapEmit: (event, data) => {
          if (event === 'voice:tts:audio') {
            socket.emit('voice:call:tts', data);
            return;
          }
          if (event === 'voice:transcript' && data?.text) callerText = data.text;
          socket.emit(event, data);
        },
        runTurnArgs: () => ({
          audio: pcmToWavBuffer(pcmToFloat(utterance.pcm), { sampleRate: CALL_AUDIO_SAMPLE_RATE }),
          mimeType: 'audio/wav',
          state,
          // A mind-placed call carries the mind's own briefing, so the voice on
          // the phone continues that conversation instead of answering cold.
          systemContext: getCallContext(),
          hasHostControl: () => socketHasCurrentHostControl(socket),
        }),
        // The transcript gets the whole reply, not the last spoken sentence.
        onComplete: ({ reply }) => {
          if (callerText) recordTurn('caller', callerText);
          if (reply) recordTurn('assistant', reply);
        },
        onError: (err) => {
          console.error(`📞 call turn failed: ${err.message}`);
          socket.emit('voice:error', { stage: 'call', message: err.message });
        },
      });
    } finally {
      call.busy = false;
      markListening();
    }
  };

  const onAttach = () => startHostWhenEnabled('call', (config) => {
    // Mutually exclusive with meeting capture: both want the same BlackHole
    // input device and host tab.
    if (isCaptureActive() || getCaptureHost() === socket) {
      socket.emit('voice:call:state', { error: 'capture-active', hostAttached: false, active: false, state: 'idle' });
      return;
    }
    const claim = attachHost(socket);
    if (!claim.ok) {
      // Refused, not displaced: two tabs reading the same device would each
      // answer, and the loser could not tell it had been muted.
      socket.emit('voice:call:state', { error: claim.reason, hostAttached: false, active: false, state: 'idle' });
      return;
    }
    call.endpointerOptions = vadEndpointerOptions(config);
    call.endpointer = createCallEndpointer(call.endpointerOptions);
    setCallStateListener(emitCallState);
    emitCallState(claim.state);
  });

  const onDetach = async () => {
    cancelHostStartup();
    call.endpointer = null;
    emitCallState(await detachHost(socket));
  };

  // Emits current state so the client call widget leaves its detaching state
  // even when teardown throws.
  const emitCurrentState = () => emitCallState(getCallState());

  // Hang up the active call from any tab via endCall() so journal write, mind
  // handoff, and state reset run uniformly. A no-op when nothing is active.
  const onHangup = async () => {
    if (isCallActive()) await endCall('user-hangup');
  };

  const isActiveHost = () => getCallHost() === socket && Boolean(call.endpointer);

  const handleAudio = async (view) => {
    // Only a connected turn may endpoint into runTurn; drop everything else
    // and reset so audio buffered before connect cannot finish as first speech.
    const phase = getCallState().state;
    if (phase !== 'listening' && phase !== 'speaking') {
      call.endpointer = createCallEndpointer(call.endpointerOptions);
      return;
    }
    const wasSpeaking = Boolean(call.endpointer.speaking);
    const utterance = call.endpointer.push(view);
    // Barge-in: caller speech onset cancels playback on the host socket
    // whether or not a reply turn is still actively generating.
    if (!wasSpeaking && call.endpointer.speaking) {
      socket.emit('voice:tts:cancel', { reason: 'barge-in' });
      if (call.busy) {
        call.ctrl?.abort();
        state.pendingDestructive = null;
      }
    }
    if (!utterance) return;
    noteCallerSpeech();
    if (call.busy) return;
    await runCallUtterance(utterance);
  };

  const dispose = () => {
    call.ctrl?.abort();
    // A closed tab is a detached host: the call loses its audio path, so the
    // session ends rather than running on deaf.
    if (getCallHost() === socket) {
      call.endpointer = null;
      detachHost(socket).catch((err) => console.error(`❌ voice call detach failed: ${err.message}`));
    }
  };

  return { onAttach, onDetach, emitCurrentState, onHangup, isActiveHost, handleAudio, dispose };
};
