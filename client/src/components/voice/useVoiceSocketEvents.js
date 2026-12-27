import { useEffect, useRef } from 'react';
import {
  captureVisionFrame,
  isCapturing,
  isContinuous,
  isVisionCaptureEnabled,
  isWebSpeechCapturing,
  onProactiveSpeech,
  onVoiceEvent,
  sendScreenshotResult,
  whenVoiceTurnAudioDrained,
} from '../../services/voiceClient';
import { markVoiceTiming } from '../../services/voiceTimingDebug';
import { claimVoiceTurnEvent, getVoiceTurn } from '../../services/voiceTurn';
import { doClick, doFill, doSelect, doSetCheckbox } from '../../services/uiInteract';
import { mergeVoiceSourceCards } from '../../../../server/lib/voice/voiceSourceRoutes.js';
import { readVoiceSourceCards } from './VoiceSourceCards';
import { pushUiIndexAfterAction } from './useVoiceUiSync';
import { currentRestStage, settleStage } from './voiceStage';
import toast from '../ui/Toast';
import { hasAiPrivateContent } from '../../services/domIndex.js';

/**
 * Subscribes `VoiceWidget` to server-pushed `voice:*` events, DOM-action
 * commands, screenshot frame requests, and proactive CoS speech while voice is
 * enabled. Turn-scoped events apply only to the current turn record
 * (`services/voiceTurn.js`): an event for a retired turn is ignored, whatever
 * order it arrives in.
 */
export function useVoiceSocketEvents({
  enabled,
  navigate,
  applyVoiceTheme,
  applyVoiceTransceiverAction,
  disposedRef,
  turnGenerationRef,
  handleStartRef,
  handleStopRef,
  appendHistory,
  appendAssistantDelta,
  clearHistory,
  setStage,
  setDictationActive,
  setVisionEnabled,
}) {
  // The source cards of the current server turn and whether its reply began.
  const sourceTurnRef = useRef(null);
  const applyVoiceThemeRef = useRef(applyVoiceTheme);
  const applyVoiceTransceiverRef = useRef(applyVoiceTransceiverAction);
  applyVoiceThemeRef.current = applyVoiceTheme;
  applyVoiceTransceiverRef.current = applyVoiceTransceiverAction;

  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    const isLive = () => active && !disposedRef.current;

    const runUiAction = (res, failureMessage) => {
      if (!res.ok) toast.error(failureMessage);
      else pushUiIndexAfterAction();
    };

    // The current turn when this event belongs to it, else null: an event of a
    // retired turn, or one without an id while the user's new turn waits for its id.
    const currentTurnOf = (d) => (isLive() ? claimVoiceTurnEvent(d?.turnId) : null);

    // A tool's UI action from a turn the user already replaced must not run;
    // an action without an id is not tied to a turn and always runs.
    const isRetiredTurnEvent = (d) => Boolean(d?.turnId) && !currentTurnOf(d);

    // Source-card state for a server-named turn; reset whenever the turn changes.
    const sourceTurnOf = (turn) => {
      if (!turn?.turnId) return null;
      if (sourceTurnRef.current?.turn !== turn) sourceTurnRef.current = { turn, cards: [], started: false };
      return sourceTurnRef.current;
    };

    const offs = [
      onVoiceEvent('voice:transcript', (d) => {
        const turn = currentTurnOf(d);
        if (!turn) return;
        // In web-speech mode, user text is already appended client-side when
        // onFinal fires. Server echoes it back with source='text' — skip the
        // duplicate append and do not bump `turnGenerationRef` so a delayed
        // text echo cannot invalidate a newer turn's in-flight fast path.
        // A genuinely new server-transcribed audio turn (`source !== 'text'`)
        // DOES advance `turnGenerationRef` so any earlier pending fast-path
        // lookup is discarded.
        if (d.source !== 'text' && turnGenerationRef) turnGenerationRef.current += 1;
        sourceTurnOf(turn);
        if (d.text && d.source !== 'text') appendHistory({ role: 'user', text: d.text });
        setStage('thinking');
      }),
      // A cold local model: the server saw it was not resident before sending
      // the request, so the wait is a load, not the model thinking.
      onVoiceEvent('voice:llm:loading', (d) => {
        if (!currentTurnOf(d)) return;
        setStage((current) => (current === 'thinking' ? 'loading' : current));
      }),
      onVoiceEvent('voice:tool', (d) => {
        const source = d?.turnId ? sourceTurnOf(currentTurnOf(d)) : null;
        if (!source || !d.sourceCards?.length) return;
        source.cards = mergeVoiceSourceCards(source.cards, readVoiceSourceCards(d.sourceCards));
        if (source.started && source.cards.length) appendAssistantDelta('', d.turnId, source.cards);
      }),
      onVoiceEvent('voice:llm:delta', (d) => {
        const turn = currentTurnOf(d);
        if (!turn) return;
        const source = d.turnId ? sourceTurnOf(turn) : null;
        if (d.delta) {
          if (source) source.started = true;
          appendAssistantDelta(d.delta, d.turnId, source?.cards);
        }
        setStage((current) => (current === 'loading' ? 'thinking' : current));
      }),
      onVoiceEvent('voice:llm:done', (d) => {
        const source = d?.turnId ? sourceTurnOf(currentTurnOf(d)) : null;
        if (source && !source.started && source.cards.length) {
          source.started = true;
          appendAssistantDelta(d.text || '', d.turnId, source.cards);
        }
      }),
      onVoiceEvent('voice:tts:audio', (d) => {
        if (!currentTurnOf(d)) return;
        // 'handsfree' is intentionally NOT preserved here — the arrival of
        // TTS audio means the bot is speaking, so stage must advance.
        setStage((current) => (
          current === 'listening' || current === 'capturing' ? current : 'speaking'
        ));
      }),
      onVoiceEvent('voice:idle', (d) => {
        if (!isLive()) return;
        if (d?.reason === 'reset') {
          sourceTurnRef.current = null;
          clearHistory();
        }
        // An older turn's idle, or the server's anonymous idle for a turn the
        // user already replaced, must not settle the newer turn's stage.
        const turn = currentTurnOf(d);
        if (!turn) return;
        if (d?.turnId) sourceTurnRef.current = null;
        // voice:idle fires when the server finishes *sending* TTS; local
        // playback may still be running. Wait for drain so stage doesn't
        // flip off 'speaking' while audio is still playing, then settle only
        // if no newer turn began meanwhile.
        whenVoiceTurnAudioDrained().then(() => {
          if (!isLive() || getVoiceTurn() !== turn) return;
          if (d?.reason === 'turn-complete') markVoiceTiming('audio.drained (turn end)');
          setStage(settleStage);
        });
      }),
      onVoiceEvent('voice:error', (d) => {
        if (!isLive()) return;
        // A retired turn's error is stale; an error without an id is not tied
        // to a turn (a refused request) and always shows.
        if (d?.turnId && !currentTurnOf(d)) return;
        toast.error(`Voice: ${d.message}`);
        setStage(currentRestStage());
      }),
      onVoiceEvent('voice:navigate', (d) => {
        if (isRetiredTurnEvent(d)) return;
        if (d?.path && typeof d.path === 'string') navigate(d.path);
      }),
      onVoiceEvent('voice:theme', (d) => {
        if (isRetiredTurnEvent(d)) return;
        if (d && typeof d === 'object') applyVoiceThemeRef.current?.(d);
      }),
      onVoiceEvent('voice:transceiver', (d) => {
        if (!d?.action || isRetiredTurnEvent(d)) return;
        applyVoiceTransceiverRef.current?.(d).catch((error) => {
          if (isLive() && !error?.toasted) toast.error('Could not apply the transceiver action.');
        });
      }),
      onVoiceEvent('voice:dictation', (d) => {
        const next = !!d?.enabled;
        setDictationActive((prev) => (prev === next ? prev : next));
        // Auto-start the mic when dictation begins so Daily Log's Dictate button
        // actually captures speech; mirror stop on the way out. Read handlers
        // through refs so we always invoke the latest closure.
        if (next) {
          setTimeout(() => {
            if (isLive()) handleStartRef.current?.();
          }, 0);
        } else if (isWebSpeechCapturing() || isCapturing() || isContinuous()) {
          handleStopRef.current?.();
        }
      }),
      onVoiceEvent('voice:dailyLog:appended', (d) => {
        if (d?.text) {
          const preview = d.text.length > 60 ? `${d.text.slice(0, 60)}…` : d.text;
          toast(`📓 +"${preview}"`);
        }
      }),
      onVoiceEvent('voice:ui:click', (d) => isRetiredTurnEvent(d) || runUiAction(
        doClick(d?.target),
        `Voice: couldn't click "${d?.target?.label || d?.target?.ref}"`,
      )),
      onVoiceEvent('voice:ui:fill', (d) => isRetiredTurnEvent(d) || runUiAction(
        doFill(d?.target, d?.value),
        `Voice: couldn't fill "${d?.target?.label || d?.target?.ref}"`,
      )),
      onVoiceEvent('voice:ui:select', (d) => isRetiredTurnEvent(d) || runUiAction(
        doSelect(d?.target, d?.option),
        `Voice: couldn't select "${d?.option}" on "${d?.target?.label}"`,
      )),
      onVoiceEvent('voice:ui:check', (d) => isRetiredTurnEvent(d) || runUiAction(
        doSetCheckbox(d?.target, d?.checked),
        `Voice: couldn't toggle "${d?.target?.label}"`,
      )),
      // Server asks for a frame of the authorized screen-capture stream. Always
      // reply so the server-side waiter resolves rather than timing out.
      onVoiceEvent('voice:screenshot:request', async (payload) => {
        if (!isLive()) return;
        const requestId = payload && typeof payload === 'object' ? payload.requestId : undefined;
        // A screenshot the agent asked for, not a frame of a tab the user is
        // sharing: take none while Gmail or Google Calendar is on screen.
        if (payload?.refusePrivate && hasAiPrivateContent()) {
          sendScreenshotResult(requestId, null, { privateOmitted: true });
          return;
        }
        if (!isVisionCaptureEnabled()) {
          toast('Voice: click the screen button in the voice controls so I can see your screen.', { icon: '🖥️' });
          setVisionEnabled(false);
          sendScreenshotResult(requestId, null);
          return;
        }
        const captureStart = Date.now();
        const frame = await captureVisionFrame();
        if (!isLive()) return;
        markVoiceTiming(`vision.frame ${frame ? 'ok' : 'none'} ${Date.now() - captureStart}ms`);
        if (!frame) {
          toast('Voice: screen capture was unavailable.', { icon: '📷' });
          setVisionEnabled(isVisionCaptureEnabled());
        }
        sendScreenshotResult(requestId, frame);
      }),
    ];
    return () => {
      active = false;
      offs.forEach((off) => off());
    };
  }, [
    enabled,
    navigate,
    disposedRef,
    turnGenerationRef,
    handleStartRef,
    handleStopRef,
    appendHistory,
    appendAssistantDelta,
    clearHistory,
    setStage,
    setDictationActive,
    setVisionEnabled,
  ]);

  // Proactive CoS speech — surface a transient toast so the user has visual
  // context for unexpected speech, and append to history.
  useEffect(() => {
    if (!enabled) return undefined;
    return onProactiveSpeech(({ sentence, priority }) => {
      if (disposedRef.current) return;
      appendHistory({ role: 'assistant', text: sentence, proactive: true });
      const icon = priority === 'high' ? '🔔' : '🤖';
      toast(`${icon} ${sentence.length > 80 ? `${sentence.slice(0, 80)}…` : sentence}`);
    });
  }, [enabled, disposedRef, appendHistory]);
}
