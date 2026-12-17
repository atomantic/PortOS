// Per-socket voice coordinator: binds Socket.IO events for turns/UI/vision,
// FaceTime call host, meeting capture, and full-duplex realtime voice to
// focused protocol modules under `server/sockets/voice/`, and disposes each
// protocol handler on socket disconnect.

import { getVoiceConfig } from '../services/voice/config.js';
import { MAX_CALL_FRAME_BYTES, audioByteLength, toInt16Samples } from './voice/audioFrames.js';
import { createCallHostHandlers } from './voice/callHostHandlers.js';
import { createCaptureHandlers } from './voice/captureHandlers.js';
import { createRealtimeHandlers } from './voice/realtimeHandlers.js';
import { createTurnHandlers } from './voice/turnHandlers.js';

// Re-exported for direct unit testing and smoke checks without standing up a socket.
export { truncateOnWordBoundary } from '../lib/voice/uiTextLimits.js';
export { MAX_AUDIO_BYTES, MAX_CALL_FRAME_BYTES, MAX_SCREENSHOT_BYTES, vadEndpointerOptions } from './voice/audioFrames.js';

export const registerVoiceHandlers = (socket) => {
  // Call and capture share one host; a stop, switch or disconnect supersedes
  // startup even while the enabled check is still reading configuration.
  let hostRequestGeneration = 0;
  const cancelHostStartup = () => { hostRequestGeneration += 1; };

  let realtime = null;
  const turns = createTurnHandlers(socket, { isRealtimeActive: () => realtime?.isActive() ?? false });

  let capture = null;
  const startHostWhenEnabled = async (stage, attach) => {
    const generation = ++hostRequestGeneration;
    const isCurrent = () => generation === hostRequestGeneration && socket.connected !== false;
    try {
      const stopping = capture?.getStopping();
      if (stopping) await stopping;
      const config = await getVoiceConfig();
      if (!isCurrent()) return;
      if (!config.enabled) {
        socket.emit('voice:error', { stage, message: 'voice mode disabled' });
        return;
      }
      attach(config);
    } catch (err) {
      if (!isCurrent()) return;
      console.error(`❌ voice ${stage} startup failed: ${err.message}`);
      socket.emit('voice:error', { stage, message: err.message });
    }
  };

  capture = createCaptureHandlers(socket, { startHostWhenEnabled, cancelHostStartup });
  const callHost = createCallHostHandlers(socket, { state: turns.state, startHostWhenEnabled, cancelHostStartup });
  realtime = createRealtimeHandlers(socket, { state: turns.state, pushHistory: turns.pushHistory });

  const emitStageError = (event, stage, err) => {
    console.error(`❌ voice: ${event} failed: ${err.message}`);
    socket.emit('voice:error', { stage, message: err.message });
  };

  // Turns, dictation, UI accessibility, vision, and proactive output
  socket.on('voice:turn', async (payload = {}) => {
    try {
      await turns.onTurn(payload);
    } catch (err) { emitStageError('voice:turn', 'turn', err); }
  });
  socket.on('voice:text', async (payload = {}) => {
    try {
      await turns.onText(payload);
    } catch (err) { emitStageError('voice:text', 'text', err); }
  });
  socket.on('voice:interrupt', turns.onInterrupt);
  socket.on('voice:reset', turns.onReset);
  socket.on('voice:dictation:set', async (payload) => {
    try {
      await turns.onDictationSet(payload);
    } catch (err) { emitStageError('voice:dictation:set', 'dictation', err); }
  });
  socket.on('voice:ui:index', turns.onUiIndex);
  socket.on('voice:screenshot:result', turns.onScreenshotResult);
  socket.on('voice:image:attach', async (payload) => {
    try {
      await turns.onImageAttach(payload);
    } catch (err) { console.error(`❌ voice:image:attach failed: ${err.message}`); }
  });
  socket.on('voice:image:remove', turns.onImageRemove);
  socket.on('voice:vision:state', turns.onVisionState);
  socket.on('voice:debug:timing', turns.onDebugTiming);
  socket.on('voice:ui:read-response', turns.onUiReadResponse);
  socket.on('voice:output:available', turns.onOutputAvailable);
  socket.on('voice:output:claim', async () => {
    try {
      await turns.onOutputClaim();
    } catch (err) { console.error(`❌ voice: output claim failed: ${err.message}`); }
  });

  // Call host & meeting capture (shared BlackHole PCM stream)
  socket.on('voice:call:attach', callHost.onAttach);
  socket.on('voice:call:audio', async (payload = {}) => {
    try {
      const asCallHost = callHost.isActiveHost();
      const asCaptureHost = capture.isActiveHost();
      if (!asCallHost && !asCaptureHost) return;
      const bytes = audioByteLength(payload?.pcm);
      if (!bytes || bytes > MAX_CALL_FRAME_BYTES) return;
      const view = toInt16Samples(payload.pcm);
      if (asCallHost) await callHost.handleAudio(view);
      else capture.handleAudio(view);
    } catch (err) { console.error(`❌ voice:call:audio failed: ${err.message}`); }
  });
  socket.on('voice:call:detach', async () => {
    try {
      await callHost.onDetach();
    } catch (err) {
      console.error(`❌ voice:call:detach failed: ${err.message}`);
      callHost.emitCurrentState();
    }
  });
  socket.on('voice:call:hangup', async () => {
    try {
      await callHost.onHangup();
    } catch (err) { console.error(`❌ voice:call:hangup failed: ${err.message}`); }
  });
  socket.on('voice:capture:start', capture.onStart);
  socket.on('voice:capture:stop', async () => {
    try {
      await capture.onStop();
    } catch (err) { emitStageError('voice:capture:stop', 'capture', err); }
  });

  // Realtime speech-to-speech call
  socket.on('voice:realtime:start', async () => {
    try {
      await realtime.onStart();
    } catch (err) { console.error(`🗣️ voice:realtime:start failed: ${err.message}`); }
  });
  socket.on('voice:realtime:audio', realtime.onAudio);
  socket.on('voice:realtime:interrupt', realtime.onInterrupt);
  socket.on('voice:realtime:cut', realtime.onCut);
  socket.on('voice:realtime:stop', realtime.onStop);

  socket.on('disconnect', () => {
    cancelHostStartup();
    turns.dispose();
    realtime.dispose();
    callHost.dispose();
    capture.dispose();
  });
};
