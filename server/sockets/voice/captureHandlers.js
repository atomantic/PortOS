// Meeting capture — the call-host page's other mode. Reads the same
// BlackHole 16ch device and rides the same `voice:call:audio` PCM frames,
// but only transcribes: it never runs the LLM/tools pipeline and never
// plays anything back. Stopping finalizes whatever is still buffered in the
// endpointer, then writes the transcript to the journal and the inbox.

import { pcmToWavBuffer } from '../../lib/chiptuneRender.js';
import { CALL_AUDIO_SAMPLE_RATE, createCallEndpointer, pcmToFloat } from '../../services/voice/callEndpointing.js';
import { getCallHost, isCallActive } from '../../services/voice/callSession.js';
import {
  attachCaptureHost,
  detachCaptureHost,
  endCapture,
  getCaptureHost,
  getCaptureState,
  recordUtterance,
  setCaptureStateListener,
  startCapture,
} from '../../services/voice/captureSession.js';
import { transcribe } from '../../services/voice/stt.js';
import { vadEndpointerOptions } from './audioFrames.js';

export const createCaptureHandlers = (socket, { startHostWhenEnabled, cancelHostStartup }) => {
  const capture = { endpointer: null, queue: Promise.resolve(), stopping: null, ctrl: null };

  const emitCaptureState = (snapshot) => socket.emit('voice:capture:state', snapshot);

  const runCaptureUtterance = async (utterance) => {
    try {
      const { text } = await transcribe(
        pcmToWavBuffer(pcmToFloat(utterance.pcm), { sampleRate: CALL_AUDIO_SAMPLE_RATE }),
        { mimeType: 'audio/wav', signal: capture.ctrl?.signal },
      );
      if (capture.ctrl?.signal.aborted) return;
      if (text) emitCaptureState(recordUtterance(text));
    } catch (err) {
      if (capture.ctrl?.signal.aborted) return;
      console.error(`🎙️ capture transcribe failed: ${err.message}`);
      socket.emit('voice:error', { stage: 'capture', message: err.message });
    }
  };

  // Serialize onto a per-socket queue rather than dropping an utterance that
  // arrives mid-transcription — a dropped chunk here is lost meeting content.
  const enqueueCaptureUtterance = (utterance) => {
    capture.queue = capture.queue.then(() => runCaptureUtterance(utterance));
    return capture.queue;
  };

  const onStart = () => startHostWhenEnabled('capture', (config) => {
    if (isCallActive() || getCallHost() === socket) {
      socket.emit('voice:capture:state', { error: 'call-active', hostAttached: false, active: false, state: 'idle' });
      return;
    }
    const claim = attachCaptureHost(socket);
    if (!claim.ok) {
      socket.emit('voice:capture:state', { error: claim.reason, hostAttached: false, active: false, state: 'idle' });
      return;
    }
    const started = startCapture(socket);
    if (!started.ok) {
      emitCaptureState({ ...getCaptureState(), error: started.reason });
      return;
    }
    capture.endpointer = createCallEndpointer(vadEndpointerOptions(config));
    capture.ctrl = new AbortController();
    capture.queue = Promise.resolve();
    setCaptureStateListener(emitCaptureState);
    emitCaptureState(started.state);
  });

  const onStop = async () => {
    cancelHostStartup();
    if (capture.stopping) { await capture.stopping; return; }
    if (getCaptureHost() !== socket) return;
    capture.stopping = (async () => {
      // Finalize whatever speech is still buffered rather than dropping the
      // last few seconds of the meeting on the floor.
      const endpointer = capture.endpointer;
      capture.endpointer = null;
      const pending = endpointer?.flush();
      if (pending) enqueueCaptureUtterance(pending);
      await capture.queue.catch(() => {});
      capture.ctrl = null;
      const ended = await endCapture('stopped');
      emitCaptureState(ended);
      emitCaptureState(await detachCaptureHost(socket));
    })().finally(() => { capture.stopping = null; });
    await capture.stopping;
  };

  const isActiveHost = () => getCaptureHost() === socket && Boolean(capture.endpointer);

  const getStopping = () => capture.stopping;

  // Meeting capture: STT only, never the LLM/tools pipeline (no cold-bootstrap
  // AI calls — see AGENTS.md). Utterances queue sequentially so concurrent
  // whisper requests cannot interleave the transcript out of order.
  const handleAudio = (view) => {
    const utterance = capture.endpointer.push(view);
    if (utterance) enqueueCaptureUtterance(utterance);
  };

  const dispose = () => {
    // Best-effort detach on disconnect, no final flush of whatever was still
    // mid-utterance (matches the call path on disconnect).
    if (getCaptureHost() === socket && !capture.stopping) {
      capture.ctrl?.abort();
      capture.endpointer = null;
      detachCaptureHost(socket).catch((err) => console.error(`❌ voice capture detach failed: ${err.message}`));
    }
  };

  return { onStart, onStop, isActiveHost, getStopping, handleAudio, dispose };
};
