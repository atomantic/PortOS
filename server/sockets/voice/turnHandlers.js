// Voice turn, dictation, UI accessibility, vision, and proactive output logic.

import { randomUUID } from 'node:crypto';
import { MAX_UI_TEXT_CHARS, truncateOnWordBoundary } from '../../lib/voice/uiTextLimits.js';
import { isVoiceRequestId } from '../../lib/socketAccessPolicy.js';
import {
  voiceDebugTimingSchema,
  voiceDictationSetSchema,
  voiceImageRemoveSchema,
  voiceInterruptSchema,
  voiceScreenshotResultSchema,
  voiceUiIndexSchema,
  voiceUiReadResponseSchema,
  voiceVisionStateSchema,
} from '../../lib/voice/socketValidation.js';
import { socketHasCurrentHostControl } from '../../services/authGate.js';
import { isIsoDate } from '../../services/brain/brainJournal.js';
import { getVoiceConfig } from '../../services/voice/config.js';
import { registerEchoBuffer, unregisterEchoBuffer } from '../../services/voice/echo.js';
import { attachImage, parseImageAttachment, removeImage, setTabSharing } from '../../services/voice/imageAttachments.js';
import {
  claimVoiceOutput,
  noteVoiceOutputFocus,
  registerVoiceOutputCandidate,
  releaseVoiceOutput,
} from '../../services/voice/voiceOutput.js';
import { runSocketTurn } from './runSocketTurn.js';
import { MAX_AUDIO_BYTES, MAX_SCREENSHOT_BYTES, audioBuffer, audioByteLength } from './audioFrames.js';

// Cap by messages (each user utterance + assistant reply is ~2). 24 → ~12 turns.
const HISTORY_MESSAGES = 24;
// Text utterances are short; 4 KB covers any realistic spoken turn and rejects prompt-stuffing.
const MAX_TEXT_LEN = 4000;
// `{ turnId }` for a valid requested id, else `{}`: spread into the request's
// own refusals so the browser can tell a stale refusal from the current one.
const requestedTurn = (payload) => (
  isVoiceRequestId(payload?.turnId) ? { turnId: payload.turnId } : {}
);

export const createTurnHandlers = (socket, { isRealtimeActive }) => {
  let disposed = false;
  const isClosed = () => disposed || socket.disconnected === true || socket.connected === false;

  const state = {
    history: [],
    ctrl: null,
    dictation: { enabled: false, date: null },
    // `{ text, at }`: spoken words a superseded turn heard but never answered,
    // carried into the next spoken turn by the pipeline.
    unansweredSpeech: null,
    ui: null, // { path, title, elements:[{ ref, kind, label, ... }], text?, textOnDemand, updatedAt }
    // Promises awaiting the NEXT voice:ui:index arrival — used by the
    // pipeline to chain ui_* actions within one LLM turn: after firing a
    // ui:click, wait for the client's fresh index before the next tool
    // runs so the LLM can see the modal/new content it just opened.
    uiWaiters: [],
    // Resolvers keyed by requestId, awaiting a voice:screenshot:result for an
    // in-flight ui_describe_visually capture. Keying by id stops a late result
    // from an earlier capture satisfying a newer waiter.
    screenshotWaiters: new Map(),
    // Resolvers keyed by requestId, awaiting a voice:ui:read-response. The
    // ui_read tool emits voice:ui:read-request and parks a resolver here so
    // the heavy visible-text blob is only computed by the client when needed.
    uiTextWaiters: new Map(),
    // Ring of recently-spoken TTS sentences (with cached trigrams) used to
    // detect the bot's own voice being echoed back through the user's mic.
    recentTts: [],
  };
  registerEchoBuffer(state.recentTts);

  const pushHistory = (role, content) => {
    if (!content) return;
    state.history.push({ role, content });
    if (state.history.length > HISTORY_MESSAGES) {
      state.history = state.history.slice(-HISTORY_MESSAGES);
    }
  };

  const runTurnWithState = async ({ audio, mimeType, text, source, errorStage, clientTurnId }) => {
    // Named before the turn runs so this handler's own error and idle for a
    // failed turn carry the same id as the turn's events.
    const turnId = clientTurnId || randomUUID().slice(0, 8);
    await runSocketTurn({
      owner: state,
      history: state.history,
      pushHistory,
      mapEmit: (event, data) => socket.emit(event, data),
      runTurnArgs: {
        audio, mimeType, text, source, state, turnId,
        hasHostControl: () => socketHasCurrentHostControl(socket),
      },
      // Skip history while dictating — the transcripts aren't part of the
      // conversation with the CoS, just raw journal content. An exception:
      // the stop-dictation reply IS a normal assistant turn, record both sides.
      shouldRecord: ({ reply }) => !state.dictation.enabled || Boolean(reply),
      onError: (err) => {
        if (err.code === 'HOST_CONTROL_FORBIDDEN') {
          socket.emit('voice:error', { turnId, stage: errorStage, code: err.code, message: err.message });
        } else {
          console.error(`🎙️  voice turn: ${errorStage} failed: ${err.message}`);
          socket.emit('voice:error', { turnId, stage: errorStage, message: err.message });
        }
        socket.emit('voice:idle', { turnId, reason: 'error' });
      },
    });
  };

  // A realtime call owns the conversation: drop regular pipeline turns while
  // the realtime call is live or starting so both voices don't answer at once.
  const realtimeOwnsTurn = (stage, turn) => {
    if (!isRealtimeActive()) return false;
    socket.emit('voice:idle', { ...turn, reason: 'realtime-active' });
    socket.emit('voice:error', { ...turn, stage, code: 'REALTIME_ACTIVE', message: 'A realtime call is live. Hang up the realtime call to use the regular voice.' });
    return true;
  };

  // Gate voice:turn / voice:text on the Settings voice.enabled toggle so
  // disabled clients can't run the LLM/TTS pipeline either.
  const ensureEnabled = async (stage, turn = {}) => {
    const cfg = await getVoiceConfig();
    if (isClosed()) return false;
    if (cfg.enabled) return true;
    socket.emit('voice:error', { ...turn, stage, message: 'voice mode disabled' });
    return false;
  };

  const onTurn = async (payload = {}) => {
    const turn = requestedTurn(payload);
    if (!(await ensureEnabled('turn', turn))) return;
    if (isClosed()) return;
    if (realtimeOwnsTurn('turn', turn)) return;
    const { audio, mimeType: rawMime } = payload && typeof payload === 'object' ? payload : {};
    if (!audio) {
      socket.emit('voice:error', { ...turn, stage: 'turn', message: 'audio is required' });
      return;
    }
    const size = audioByteLength(audio);
    if (!size) {
      socket.emit('voice:error', { ...turn, stage: 'turn', message: 'audio is empty or unrecognized' });
      return;
    }
    if (size > MAX_AUDIO_BYTES) {
      socket.emit('voice:error', { ...turn, stage: 'turn', message: `audio too large (${size} > ${MAX_AUDIO_BYTES} bytes)` });
      return;
    }
    // Normalize mimeType — reject anything that isn't a plain string to keep
    // downstream HTTP multipart stable.
    const mimeType = typeof rawMime === 'string' && rawMime.length <= 64 ? rawMime : 'audio/wav';
    await runTurnWithState({ audio: audioBuffer(audio), mimeType, errorStage: 'turn', clientTurnId: turn.turnId });
  };

  const onText = async (payload = {}) => {
    const turn = requestedTurn(payload);
    if (!(await ensureEnabled('text', turn))) return;
    if (isClosed()) return;
    if (realtimeOwnsTurn('text', turn)) return;
    const raw = payload?.text;
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      socket.emit('voice:error', { ...turn, stage: 'text', message: 'text is required' });
      return;
    }
    const text = String(raw).trim();
    if (!text) {
      socket.emit('voice:error', { ...turn, stage: 'text', message: 'text is required' });
      return;
    }
    if (text.length > MAX_TEXT_LEN) {
      socket.emit('voice:error', { ...turn, stage: 'text', message: `text too long (${text.length} > ${MAX_TEXT_LEN} chars)` });
      return;
    }
    const source = payload?.source === 'voice' || payload?.source === 'text' ? payload.source : undefined;
    await runTurnWithState({ text, source, errorStage: 'text', clientTurnId: turn.turnId });
  };

  // Talking over a reply (`bargeIn`) continues the conversation, so the words
  // of the turn it cut off stay to be carried into the next one. Any other
  // interrupt (Stop, a mode switch) discards them.
  const onInterrupt = (payload) => {
    state.ctrl?.abort();
    const parsed = voiceInterruptSchema.safeParse(payload ?? {});
    if (!parsed.success || parsed.data.bargeIn !== true) state.unansweredSpeech = null;
    socket.emit('voice:idle', { reason: 'interrupted' });
  };

  const onReset = () => {
    state.ctrl?.abort();
    state.history = [];
    state.unansweredSpeech = null;
    state.dictation = { enabled: false, date: null };
    // The cleared history no longer holds the last shared frame, so the next
    // turn re-attaches it even when the screen did not change.
    if (state.images) state.images.lastFrame = null;
    socket.emit('voice:dictation', { enabled: false });
    socket.emit('voice:idle', { reason: 'reset' });
  };

  // Explicit UI control — user toggled dictation from the Daily Log page.
  // Enabling is gated on voice.enabled; disabling is always allowed as cleanup.
  const onDictationSet = async (payload) => {
    const parsed = voiceDictationSetSchema.safeParse(payload);
    if (!parsed.success) return;
    const { enabled, date } = parsed.data;
    if (enabled) {
      const ok = await ensureEnabled('dictation');
      if (isClosed()) return;
      if (!ok) {
        state.dictation = { enabled: false, date: null };
        socket.emit('voice:dictation', { enabled: false });
        return;
      }
    }
    if (isClosed()) return;
    const normalizedDate = isIsoDate(date) ? date : (state.dictation.date || null);
    state.dictation = { enabled: !!enabled, date: enabled ? normalizedDate : null };
    socket.emit('voice:dictation', { enabled: state.dictation.enabled, date: state.dictation.date });
  };

  // Client pushes the current page's DOM index whenever voice is enabled
  // and the user navigates or the DOM mutates.
  const onUiIndex = (payload) => {
    const parsed = voiceUiIndexSchema.safeParse(payload);
    if (!parsed.success) return;
    const { path, title, elements, text, textOnDemand, privateOmitted } = parsed.data;
    // Cap elements at 200 to bound prompt size from a malicious or runaway client.
    const MAX_ELEMENTS = 200;
    const filtered = elements
      .filter((e) => e && typeof e === 'object' && Number.isFinite(e.ref) && typeof e.label === 'string')
      .slice(0, MAX_ELEMENTS)
      .map((e) => ({
        ref: e.ref,
        ...(typeof e.kind === 'string' && { kind: e.kind.slice(0, 32) }),
        label: e.label.slice(0, 160),
        ...(e.active === true && { active: true }),
        ...(typeof e.type === 'string' && { type: e.type.slice(0, 32) }),
        ...(typeof e.value === 'string' && { value: e.value.slice(0, 160) }),
        ...(typeof e.checked === 'boolean' && { checked: e.checked }),
        ...(Array.isArray(e.options) && {
          options: e.options.filter((option) => typeof option === 'string').slice(0, 30).map((option) => option.slice(0, 120)),
        }),
      }));
    state.ui = {
      path: typeof path === 'string' ? path.slice(0, 256) : null,
      title: typeof title === 'string' ? title.slice(0, 120) : null,
      elements: filtered,
      text: typeof text === 'string' ? truncateOnWordBoundary(text, MAX_UI_TEXT_CHARS) : null,
      textOnDemand: textOnDemand === true,
      privateOmitted: privateOmitted === true,
      updatedAt: Date.now(),
    };
    if (state.uiWaiters.length) {
      const waiters = state.uiWaiters;
      state.uiWaiters = [];
      waiters.forEach((resolve) => resolve(state.ui));
    }
  };

  // Client replies to a voice:screenshot:request with a base64 data URL (capped at 8 MiB).
  const onScreenshotResult = (payload) => {
    const parsed = voiceScreenshotResultSchema.safeParse(payload);
    if (!parsed.success) return;
    const { requestId, dataUrl: raw, privateOmitted } = parsed.data;
    const dataUrl = (typeof raw === 'string' && raw.startsWith('data:image/') && raw.length <= MAX_SCREENSHOT_BYTES)
      ? raw
      : null;
    const resolve = state.screenshotWaiters.get(requestId);
    if (resolve) {
      state.screenshotWaiters.delete(requestId);
      if (privateOmitted) resolve({ privateOmitted: true });
      else resolve(dataUrl ? { dataUrl, signature: parsed.data.signature, name: parsed.data.name } : null);
    }
  };

  // Images the user shows the agent between turns: an upload or a snapshot of
  // the shared tab. Described right away so the next turn rarely waits.
  const onImageAttach = async (payload) => {
    const parsed = parseImageAttachment(payload, { maxBytes: MAX_SCREENSHOT_BYTES });
    if (parsed.error) {
      if (parsed.id) socket.emit('voice:image', { id: parsed.id, status: 'error', error: parsed.error });
      return;
    }
    const enabled = await ensureEnabled('image');
    if (isClosed()) return;
    if (!enabled) {
      socket.emit('voice:image', { id: parsed.id, status: 'error', error: 'voice mode disabled' });
      return;
    }
    const { describeAttachedImage } = await import('../../services/voice/pipeline.js');
    if (isClosed()) return;
    attachImage(state, parsed, {
      describe: (dataUrl) => describeAttachedImage(dataUrl, { hasHostControl: () => socketHasCurrentHostControl(socket) }),
      emit: (event, data) => socket.emit(event, data),
    });
  };

  const onImageRemove = (payload) => {
    const parsed = voiceImageRemoveSchema.safeParse(payload);
    if (parsed.success) removeImage(state, parsed.data.id, (event, data) => socket.emit(event, data));
  };

  const onVisionState = (payload) => {
    const parsed = voiceVisionStateSchema.safeParse(payload);
    setTabSharing(state, parsed.success && parsed.data.live);
  };

  const onDebugTiming = (payload) => {
    const parsed = voiceDebugTimingSchema.safeParse(payload);
    state.timingDebug = parsed.success && parsed.data.enabled;
  };

  // Lazy visible-text reply. Re-apply the shared ~8 KB word-boundary cap
  // server-side so a runaway client can't blow past it, then resolve the waiter.
  const onUiReadResponse = (payload) => {
    const parsed = voiceUiReadResponseSchema.safeParse(payload);
    if (!parsed.success) return;
    const { requestId, text, privateOmitted } = parsed.data;
    const capped = typeof text === 'string' ? truncateOnWordBoundary(text, MAX_UI_TEXT_CHARS) : null;
    const resolve = state.uiTextWaiters.get(requestId);
    if (resolve) {
      state.uiTextWaiters.delete(requestId);
      // Resolve only — caching onto state.ui.text happens inside requestUiText
      // (pipeline.js), which checks whether the snapshot is still current.
      resolve(capped, privateOmitted);
    }
  };

  // Browser tab announces itself as an eligible recipient of proactive output.
  const onOutputAvailable = () => {
    registerVoiceOutputCandidate(socket);
  };

  // Active tab claims proactive voice output. Re-check connection after await:
  // a tab that disconnected mid-read was already released and must not be re-added.
  const onOutputClaim = async () => {
    const cfg = await getVoiceConfig();
    if (isClosed()) return;
    if (!cfg.enabled) {
      noteVoiceOutputFocus(socket);
      return;
    }
    claimVoiceOutput(socket);
  };

  const dispose = () => {
    disposed = true;
    releaseVoiceOutput(socket);
    state.ctrl?.abort();
    const waiters = state.uiWaiters;
    state.uiWaiters = [];
    waiters.forEach((resolve) => resolve(null));
    const shotWaiters = Array.from(state.screenshotWaiters.values());
    state.screenshotWaiters.clear();
    shotWaiters.forEach((resolve) => resolve(null));
    const textWaiters = Array.from(state.uiTextWaiters.values());
    state.uiTextWaiters.clear();
    textWaiters.forEach((resolve) => resolve(null));
    unregisterEchoBuffer(state.recentTts);
  };

  return {
    state,
    pushHistory,
    onTurn,
    onText,
    onInterrupt,
    onReset,
    onDictationSet,
    onUiIndex,
    onScreenshotResult,
    onImageAttach,
    onImageRemove,
    onVisionState,
    onDebugTiming,
    onUiReadResponse,
    onOutputAvailable,
    onOutputClaim,
    dispose,
  };
};
