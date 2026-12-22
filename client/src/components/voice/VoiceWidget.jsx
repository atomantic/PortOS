import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useId } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from '../../lib/router/index.js';
import { Mic, MicOff, Brain, Hourglass, Volume2 } from '../icons';
import VoiceCallConsole from './VoiceCallConsole';
import SatPhoneHandset from './SatPhoneHandset';
import VoiceCompactBar, { DictationBanner, VoiceMobileFab } from './VoiceCompactBar';
import { useVoiceImages } from './useVoiceImages';
import { useVoiceFastPath } from './useVoiceFastPath';
import { useVoiceSocketEvents } from './useVoiceSocketEvents';
import { useAvatarRuntime } from './useAvatarRuntime';
import { activeChannelOf, useAvatarLibrary } from './useAvatarLibrary';
import { useVoiceUiSync } from './useVoiceUiSync';
import { useTtsRateSupport } from './useTtsRateSupport';
import { applyChannelPersonality, hasChannelPersona } from '../../../../server/lib/voice/channels.js';
import { resolveThemeSelection } from '../../../../server/lib/voice/uiCommands.js';
import { useSidebarContext } from '../SidebarContext';
import { useThemeContext } from '../ThemeContext';
import { openCmdKSearch } from '../../hooks/useCmdKSearch';
import useMediaQuery from '../../hooks/useMediaQuery';
import {
  startCapture, stopCapture, interrupt, resetConversation, sendText, isCapturing,
  startContinuous, stopContinuous, isContinuous, getVadLevel,
  webSpeechSupported, startWebSpeechCapture, stopWebSpeechCapture, isWebSpeechCapturing,
  disposeCaptureOwner, enableVisionCapture, disableVisionCapture, onVisionCaptureEnded,
  onVoiceOutputPrimary, claimVoiceOutput, prepareVoicePlayback,
  getVoiceVolume, setVoiceVolume, isVoiceMuted, setVoiceMuted, onVoiceAudioPrefs, getVoiceOutputLevel, getVoiceOutputSpectrum,
} from '../../services/voiceClient';
import { updateVoiceConfig } from '../../services/apiVoice';
import { saveAvatarChannels } from '../../services/apiVoiceAvatar';
import toast from '../ui/Toast';
import { REALTIME_ACTIVE_EVENT, isRealtimeCallActive } from '../../services/voiceRealtime';
import { beginClientVoiceTurn } from '../../services/voiceTurn';
import {
  VISIBILITY_EVENT,
  VISUAL_MODE_EVENT,
  ENGAGE_EVENT,
  DISENGAGE_EVENT,
  END_CALL_EVENT,
  readVoiceHidden,
  writeVoiceHidden,
  isVoiceHiddenStorageEvent,
  readVoiceVisualMode,
  writeVoiceVisualMode,
  isVoiceVisualModeStorageEvent,
} from '../../services/voiceVisibility';
import {
  SFX_EVENT,
  readTransceiverSfx,
  isTransceiverSfxStorageEvent,
  playRadioCue,
} from '../../lib/voiceTransceiverSfx';
import { isPushToTalkKey } from '../../lib/a11yKeyboard';
import { ACTIVE_STAGES, settleStage } from './voiceStage';
import { safeReadStorage, safeWriteStorage } from '../../lib/safeStorage';

// Peak below this (0..1) is usually whisper's [BLANK_AUDIO] territory.
const QUIET_MIC_THRESHOLD = 0.02;

const HANDS_FREE_KEY = 'portos.voice.handsFree';

const STAGE = {
  idle: { icon: Mic, label: '', tone: 'text-gray-300' },
  listening: { icon: MicOff, label: 'Listening… (click to send)', tone: 'text-port-accent' },
  handsfree: { icon: MicOff, label: 'Hands-free — speak anytime', tone: 'text-port-accent' },
  capturing: { icon: MicOff, label: 'Capturing your voice…', tone: 'text-port-accent animate-pulse' },
  loading: { icon: Hourglass, label: 'Loading model into memory…', tone: 'text-port-warning animate-pulse' },
  thinking: { icon: Brain, label: 'Thinking…', tone: 'text-port-warning' },
  speaking: { icon: Volume2, label: 'Speaking (talk to interrupt)', tone: 'text-port-success' },
};

const MAX_HISTORY = 50;

const warnIfQuiet = (peak) => {
  if (typeof peak === 'number' && peak < QUIET_MIC_THRESHOLD) {
    toast(`Mic very quiet (peak ${peak.toFixed(3)}). Check input device / volume.`, { icon: '🎤' });
  }
};

// Loaded on demand by `VoiceWidgetGate`, which owns the voice config read and
// its `voice:config:changed` subscription and hands the result down as
// `config`. `claimHeld` returns, once, what happened while this chunk was
// still loading: `{ start, dictation }`.
export default function VoiceWidget({ config, claimHeld, consoleHost, consoleLayout = 'page', onCallLive }) {
  // Read at capture start so a settings change applies to the next turn without rebinding the mic.
  const vadRef = useRef(config.vad);
  vadRef.current = config.vad;
  const navigate = useNavigate();
  const { enabled, hotkey, sttEngine, sttLanguage, fastPath, personality: globalPersonality, llm, tts } = config;
  // The on-device fast path answers as the on-air channel's persona, as the server does.
  const { data: channelLibrary } = useAvatarLibrary(Boolean(enabled && fastPath?.enabled && fastPath?.browserLlm));
  const onAirAgent = activeChannelOf(channelLibrary)?.agent;
  const personality = useMemo(
    () => (hasChannelPersona(onAirAgent) ? applyChannelPersonality(globalPersonality, onAirAgent) : globalPersonality),
    [globalPersonality, onAirAgent],
  );
  const [llmOverride, setLlmOverride] = useState(null);
  useEffect(() => { setLlmOverride(null); }, [llm?.provider, llm?.model]);
  const [ttsRateOverride, setTtsRateOverride] = useState(null);
  useEffect(() => { setTtsRateOverride(null); }, [tts?.rate]);
  const activeLlmProvider = llmOverride?.provider || llm?.provider;
  const activeLlmModel = llmOverride?.model || llm?.model || 'auto';
  const activeTtsRate = ttsRateOverride ?? tts?.rate ?? 1;
  const ttsRateDisabledReason = useTtsRateSupport(tts?.engine, Boolean(enabled));
  // Advances whenever the user starts or abandons a turn, so an in-flight
  // fast-path lookup knows it was superseded.
  const turnGenerationRef = useRef(0);
  // The user started a turn: retire the current server turn at once, so its
  // late events and audio are dropped, and supersede any pending fast path.
  const startClientTurn = useCallback(() => {
    beginClientVoiceTurn();
    turnGenerationRef.current += 1;
    return turnGenerationRef.current;
  }, []);
  const [stage, setStage] = useState('idle');
  const [history, setHistory] = useState([]);
  const [collapsed, setCollapsed] = useState(false);
  const [draft, setDraft] = useState('');
  const [interimTranscript, setInterimTranscript] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [dictationActive, setDictationActive] = useState(false);
  // Refs held by the voice:dictation listener and the sidebar engage/disengage
  // listeners so they call the latest closures without re-binding listeners.
  const handleStartRef = useRef(null);
  const handleStopRef = useRef(null);
  const handleCancelRef = useRef(null);
  const hideWidgetRef = useRef(null);
  const disposedRef = useRef(false);
  // Queues an engage that arrived while voice was disabled so it replays once enabled flips true.
  const pendingEngageRef = useRef(false);
  // Tracks the in-flight handleCancel() promise so a rapid disengage/hide→engage
  // awaits teardown before opening a new capture on voiceClient's module-level recorder.
  const cancelInFlightRef = useRef(null);
  // Bumped by engage, disengage, hide, endCall and unmount so an engage waiting
  // on cancelInFlightRef knows it was superseded and must not reopen the mic.
  const engageSeqRef = useRef(0);
  const [handsFree, setHandsFree] = useState(() => {
    const stored = safeReadStorage(HANDS_FREE_KEY);
    return stored === null ? true : stored === '1';
  });
  const [hidden, setHidden] = useState(readVoiceHidden);
  const [visualMode, setVisualMode] = useState(readVoiceVisualMode);
  const [audioPrefs, setAudioPrefs] = useState(() => ({
    volume: typeof getVoiceVolume === 'function' ? getVoiceVolume() : 0.85,
    muted: typeof isVoiceMuted === 'function' ? isVoiceMuted() : false,
  }));
  const [sfxEnabled, setSfxEnabled] = useState(readTransceiverSfx);
  const { collapsed: sidebarCollapsed, desktop: desktopNav, setCollapsed: setSidebarCollapsed } = useSidebarContext();
  const desktopHandset = useMediaQuery('(min-width: 768px)');
  const consoleHostRef = useRef(consoleHost);
  consoleHostRef.current = consoleHost;
  const { themeId, setTheme } = useThemeContext();
  const themeIdRef = useRef(themeId);
  themeIdRef.current = themeId;
  const [level, setLevel] = useState(0);
  const [spectrum, setSpectrum] = useState(null);
  const [visionEnabled, setVisionEnabled] = useState(false);
  const [isVoiceOutputTab, setIsVoiceOutputTab] = useState(false);
  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  const fabRef = useRef(null);
  // Focus target restored after an expand/minimize render commits.
  const pendingFocusRef = useRef(null);
  const conversationId = useId();
  const useWebSpeech = sttEngine === 'web-speech' && webSpeechSupported;
  const effectiveHandsFree = !useWebSpeech && handsFree;

  // `at` lets the Voice Call timing debug interleave its lines with the turns.
  const appendHistory = useCallback((entry) => {
    setHistory((h) => [...h, { at: Date.now(), ...entry }].slice(-MAX_HISTORY));
  }, []);

  const appendAssistantDelta = useCallback((delta, turnId, sourceCards) => {
    setHistory((h) => {
      const index = turnId
        ? h.findLastIndex(turn => turn.role === 'assistant' && turn.turnId === turnId)
        : h.length - 1;
      const last = h[index];
      if (last?.role === 'assistant' && last.turnId === turnId && !last.proactive) {
        return h.map((turn, i) => i === index
          ? { ...turn, text: turn.text + delta, ...(sourceCards?.length && { sourceCards }) }
          : turn);
      }
      return [...h, { role: 'assistant', text: delta, turnId, sourceCards, at: Date.now() }].slice(-MAX_HISTORY);
    });
  }, []);

  const clearHistory = useCallback(() => setHistory([]), []);

  const playCue = useCallback((cue, overrides = {}) => {
    playRadioCue(cue, {
      volume: audioPrefs.volume,
      muted: audioPrefs.muted,
      enabled: sfxEnabled,
      ...overrides,
    });
  }, [audioPrefs.volume, audioPrefs.muted, sfxEnabled]);

  // Images queued for the next turn; a sent image moves onto the user's turn.
  const images = useVoiceImages({
    enabled,
    onSent: (image) => setHistory((h) => {
      const at = h.findLastIndex((turn) => turn.role === 'user');
      if (at === -1) return h;
      const turn = h[at];
      return [...h.slice(0, at), { ...turn, images: [...(turn.images || []), image] }, ...h.slice(at + 1)];
    }),
  });

  // Keep the server's UI index fresh so the LLM can drive the current page.
  useVoiceUiSync(enabled);

  const applyVoiceTheme = useCallback((spec) => {
    const resolved = resolveThemeSelection({
      ...spec,
      mode: spec?.toggle ? 'toggle' : spec?.mode,
      currentThemeId: themeIdRef.current,
    });
    if (!resolved) return null;
    setTheme(resolved.id);
    return resolved;
  }, [setTheme]);

  const applyVoiceTransceiverAction = useCallback(async (payload) => {
    const action = payload?.action;
    if (consoleHostRef.current && (action === 'minimize' || action === 'hide')) return false;
    if (action === 'minimize') {
      playCue('click');
      writeVoiceVisualMode('compact');
      setVisualMode('compact');
      return;
    }
    if (action === 'show') {
      playCue('click');
      writeVoiceHidden(false);
      setHidden(false);
      writeVoiceVisualMode('full');
      setVisualMode('full');
      setExpanded(true);
      return;
    }
    if (action === 'hide') {
      hideWidgetRef.current?.();
      return;
    }
    if (action === 'mute') {
      setVoiceMuted?.(true);
      return;
    }
    if (action === 'unmute') {
      setVoiceMuted?.(false);
      playCue('click', { muted: false });
      return;
    }
    if (action === 'channel' && Number.isInteger(payload?.channel) && payload.channel >= 1 && payload.channel <= 6) {
      playCue('click');
      return saveAvatarChannels({ active: payload.channel - 1 }, { silent: true });
    }
    if (action === 'command_palette') {
      openCmdKSearch();
      return;
    }
    if (action === 'sidebar_collapse') {
      setSidebarCollapsed?.(true);
      return;
    }
    if (action === 'sidebar_expand') {
      setSidebarCollapsed?.(false);
      return;
    }
    if (action === 'sidebar_toggle') {
      setSidebarCollapsed?.((c) => !c);
    }
  }, [playCue, setSidebarCollapsed]);

  const { runFastPath, fastPathRef } = useVoiceFastPath({
    enabled,
    fastPath,
    personality,
    tts,
    dictationActive,
    pendingImagesRef: images.pendingRef,
    disposedRef,
    turnGenerationRef,
    navigate,
    applyVoiceTheme,
    applyVoiceTransceiverAction,
    appendHistory,
    setStage,
  });

  useVoiceSocketEvents({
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
  });

  // Stop every active capture engine unconditionally (independent of current
  // `useWebSpeech` so a mid-capture engine switch cannot strand a live mic)
  // and drop queued TTS once mic teardown settles.
  const handleCancel = useCallback(async ({ updateUi = true } = {}) => {
    startClientTurn();
    if (isWebSpeechCapturing()) stopWebSpeechCapture();
    if (updateUi && !disposedRef.current) setInterimTranscript('');
    const stops = [];
    if (isContinuous()) stops.push(stopContinuous().catch(() => {}));
    if (isCapturing()) stops.push(stopCapture({ submit: false }).catch(() => {}));
    if (stops.length) await Promise.all(stops);
    interrupt();
    if (updateUi && !disposedRef.current) setStage('idle');
  }, [startClientTurn]);

  // Serialize teardown through `cancelInFlightRef` so any engage that lands
  // while a previous stop/hide/disengage/unmount is releasing tracks waits.
  // Overlapping cancellations combine with any still-pending teardown so a
  // faster second cancel can never clear `cancelInFlightRef` before an earlier
  // mic release settles.
  const trackCancel = useCallback((options) => {
    const previous = cancelInFlightRef.current;
    const teardown = handleCancelRef.current?.(options);
    if (!teardown || typeof teardown.then !== 'function') return previous || teardown;
    const combined = previous ? Promise.allSettled([previous, teardown]).then(() => undefined) : teardown;
    cancelInFlightRef.current = combined;
    combined.finally(() => {
      if (cancelInFlightRef.current === combined) cancelInFlightRef.current = null;
    });
    return combined;
  }, []);

  // Disabling voice mode must release every mic path and drop queued TTS.
  useEffect(() => {
    if (enabled) return;
    trackCancel();
  }, [enabled, trackCancel]);

  // Keep the vision toggle in sync with the actual capture stream and release on unmount.
  useEffect(() => {
    const off = onVisionCaptureEnded(() => setVisionEnabled(false));
    return () => { off(); disableVisionCapture(); };
  }, []);

  useEffect(() => onVoiceOutputPrimary(setIsVoiceOutputTab), []);

  useEffect(() => {
    if (typeof onVoiceAudioPrefs !== 'function') return undefined;
    return onVoiceAudioPrefs(setAudioPrefs);
  }, []);

  // Sync visibility, visual mode (handset vs compact bar), and transceiver SFX across tabs.
  useEffect(() => {
    const syncHidden = () => setHidden(readVoiceHidden());
    const syncVisual = () => setVisualMode(readVoiceVisualMode());
    const syncSfx = () => setSfxEnabled(readTransceiverSfx());
    const onStorage = (e) => {
      if (isVoiceHiddenStorageEvent(e)) syncHidden();
      if (isVoiceVisualModeStorageEvent(e)) syncVisual();
      if (isTransceiverSfxStorageEvent(e)) syncSfx();
    };
    window.addEventListener(VISIBILITY_EVENT, syncHidden);
    window.addEventListener(VISUAL_MODE_EVENT, syncVisual);
    window.addEventListener(SFX_EVENT, syncSfx);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(VISIBILITY_EVENT, syncHidden);
      window.removeEventListener(VISUAL_MODE_EVENT, syncVisual);
      window.removeEventListener(SFX_EVENT, syncSfx);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const [avatarIdlePaused, setAvatarIdlePaused] = useState(false);
  const floatingFullVisible = enabled && !hidden && !consoleHost && visualMode === 'full' && (desktopHandset || expanded);
  const { data: floatingAvatarData, error: floatingAvatarError } = useAvatarRuntime(floatingFullVisible, { autoStart: true });
  const runningFloatingAvatar = Boolean(!floatingAvatarError && floatingAvatarData?.supported && floatingAvatarData.phase === 'running');

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [history, interimTranscript]);

  const handleStart = useCallback(async () => {
    if (!enabled || disposedRef.current) return;
    // A realtime call has the mic and the conversation; listening here would answer the same words a second time.
    if (isRealtimeCallActive()) {
      toast('Hang up the realtime call to use the regular voice.');
      return;
    }

    setAvatarIdlePaused(false);
    if (useWebSpeech) {
      if (isWebSpeechCapturing()) return;
      setStage('listening');
      setInterimTranscript('');
      startWebSpeechCapture({
        language: sttLanguage,
        endOfSpeechMs: vadRef.current?.endOfSpeechMs,
        onInterim: (text) => {
          if (!disposedRef.current) setInterimTranscript(text);
        },
        onFinal: (text) => {
          if (disposedRef.current) return;
          setInterimTranscript('');
          appendHistory({ role: 'user', text });
          setStage('thinking');
        },
        routeFinal: async (text) => {
          if (disposedRef.current) return;
          const generation = startClientTurn();
          const handled = fastPathRef.current?.enabled ? await runFastPath(text) : false;
          if (!disposedRef.current && generation === turnGenerationRef.current && !handled) sendText(text, 'voice');
        },
        onError: (err) => {
          if (disposedRef.current) return;
          toast.error(`Mic: ${err}`);
          setStage('idle');
        },
      });
      return;
    }

    if (handsFree) {
      if (isContinuous()) return;
      setStage('handsfree');
      await startContinuous({
        vad: vadRef.current,
        onSpeechStart: () => {
          if (!disposedRef.current) setStage('capturing');
        },
        onSpeechEnd: () => {
          if (!disposedRef.current) setStage('thinking');
        },
        onSubmit: ({ submitted, peak }) => {
          if (disposedRef.current) return;
          if (!submitted) {
            setStage('handsfree');
            return;
          }
          // The submitted utterance is the user's newest turn (voiceContinuousVad
          // already named it), so a typed fast-path lookup still pending is stale.
          turnGenerationRef.current += 1;
          warnIfQuiet(peak);
        },
      }).catch((err) => {
        if (disposedRef.current) return;
        toast.error(`Mic: ${err.message}`);
        setStage('idle');
      });
      return;
    }
    if (isCapturing()) return;
    setStage('listening');
    await startCapture().catch((err) => {
      if (disposedRef.current) return;
      toast.error(`Mic: ${err.message}`);
      setStage('idle');
    });
  }, [enabled, handsFree, useWebSpeech, sttLanguage, appendHistory, runFastPath, fastPathRef, startClientTurn]);

  const handleStop = useCallback(async () => {
    if (disposedRef.current) return;
    if (useWebSpeech) {
      stopWebSpeechCapture();
      setInterimTranscript('');
      setStage('idle');
      return;
    }
    if (handsFree && isContinuous()) {
      await stopContinuous();
      if (disposedRef.current) return;
      setStage('idle');
      return;
    }
    if (!isCapturing()) return;
    setStage('thinking');
    const r = await stopCapture().catch((err) => {
      if (disposedRef.current) return null;
      toast.error(`Mic: ${err.message}`);
      setStage('idle');
      return null;
    });
    if (disposedRef.current) return;
    if (!r) {
      setStage('idle');
      return;
    }
    warnIfQuiet(r.peak);
  }, [handsFree, useWebSpeech]);

  // Synchronously refresh handler refs after commit so same-tick window/socket
  // events never observe a stale closure where `enabled` was still false.
  useLayoutEffect(() => { handleStartRef.current = handleStart; }, [handleStart]);
  useLayoutEffect(() => { handleStopRef.current = handleStop; }, [handleStop]);
  useLayoutEffect(() => { handleCancelRef.current = handleCancel; }, [handleCancel]);

  // Invalidate module-level capture callbacks synchronously on unmount, then
  // run the awaited cancel teardown without updating React state.
  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      engageSeqRef.current += 1;
      pendingEngageRef.current = false;
      disposeCaptureOwner();
      trackCancel({ updateUi: false });
    };
  }, [trackCancel]);

  const handleClear = useCallback(() => {
    startClientTurn();
    resetConversation();
    clearHistory();
  }, [clearHistory, startClientTurn]);

  const handleInterrupt = useCallback(() => {
    startClientTurn();
    interrupt();
    setStage(settleStage);
  }, [startClientTurn]);

  const handleSend = useCallback(async () => {
    const text = draft.trim();
    if (!text) return;
    prepareVoicePlayback();
    setAvatarIdlePaused(false);
    appendHistory({ role: 'user', text });
    setDraft('');
    setStage('thinking');
    const generation = startClientTurn();
    const handled = fastPathRef.current?.enabled ? await runFastPath(text) : false;
    if (disposedRef.current || generation !== turnGenerationRef.current || handled) return;
    sendText(text);
  }, [draft, appendHistory, runFastPath, fastPathRef, startClientTurn]);

  const toggleCapture = useCallback(() => {
    if (cancelInFlightRef.current) return;
    prepareVoicePlayback();
    const active = isWebSpeechCapturing() || isCapturing() || isContinuous();
    playCue(active ? 'tx-end' : 'tx-start');
    if (active) handleStop();
    else handleStart();
  }, [handleStart, handleStop, playCue]);

  const toggleHandsFree = useCallback(() => {
    playCue('click');
    const next = !handsFree;
    safeWriteStorage(HANDS_FREE_KEY, next ? '1' : '0');
    setHandsFree(next);
    // Discard any in-flight PTT/continuous recording — toggling modes
    // mid-utterance shouldn't ship a partial turn to the server.
    trackCancel();
  }, [handsFree, playCue, trackCancel]);

  const handleVolumeChange = useCallback((nextVolume) => {
    setVoiceVolume?.(nextVolume);
  }, []);

  const handleToggleMute = useCallback((explicit) => {
    const next = typeof explicit === 'boolean' ? explicit : !audioPrefs.muted;
    setVoiceMuted?.(next);
    if (!next) {
      prepareVoicePlayback();
      playCue('click', { muted: false });
    }
  }, [audioPrefs.muted, playCue]);

  const handleTtsRateChange = useCallback((nextRate) => {
    playCue('click');
    setTtsRateOverride(nextRate);
    updateVoiceConfig({ tts: { rate: nextRate } }, { silent: true })
      .catch((error) => {
        if (disposedRef.current) return;
        if (!error?.toasted) toast.error('Could not save the speech speed.');
        setTtsRateOverride((current) => (current === nextRate ? null : current));
      });
  }, [playCue]);

  const handleSetVisualMode = useCallback((nextMode) => {
    playCue('click');
    writeVoiceVisualMode(nextMode);
    setVisualMode(nextMode);
  }, [playCue]);

  const toggleVision = useCallback(async () => {
    if (visionEnabled) {
      disableVisionCapture();
      setVisionEnabled(false);
      return;
    }
    // getDisplayMedia must run inside this click (user gesture).
    const ok = await enableVisionCapture();
    if (disposedRef.current) {
      if (ok) disableVisionCapture();
      return;
    }
    setVisionEnabled(ok);
    if (!ok) toast('Voice: screen sharing was declined or is unavailable.', { icon: '🖥️' });
  }, [visionEnabled]);

  // Sample the VAD RMS level while capturing, or Web Audio output level + FFT
  // spectrum while speaking. Idle at rest; deadbanded at 0.002.
  const pollLevel = ACTIVE_STAGES.has(stage) || stage === 'speaking';
  useEffect(() => {
    if (!pollLevel) {
      setLevel(0);
      setSpectrum(null);
      return undefined;
    }
    // biome-ignore lint/plugin/lint-no-view-interval: Samples the in-memory VAD/analyser RMS and FFT bins every 100ms; no I/O.
    const id = setInterval(() => {
      if (stage === 'speaking') {
        const v = typeof getVoiceOutputLevel === 'function' ? getVoiceOutputLevel() : 0;
        const bins = typeof getVoiceOutputSpectrum === 'function' ? getVoiceOutputSpectrum(12) : null;
        setLevel((prev) => (Math.abs(prev - v) > 0.002 ? v : prev));
        setSpectrum(bins);
      } else {
        const v = getVadLevel();
        setLevel((prev) => (Math.abs(prev - v) > 0.002 ? v : prev));
        setSpectrum(null);
      }
    }, 100);
    return () => clearInterval(id);
  }, [pollLevel, stage]);

  // Global push-to-talk hotkey; also un-hides the widget so mic state is visible.
  useEffect(() => {
    if (!enabled) return undefined;
    const onKey = (e) => {
      if (!isPushToTalkKey(e, hotkey)) return;
      e.preventDefault();
      if (hidden) writeVoiceHidden(false);
      toggleCapture();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled, hotkey, hidden, toggleCapture]);

  // Sidebar engage/disengage listeners plus one-shot claim of starts/dictation
  // queued while this chunk was loading (deferred one microtask for StrictMode).
  useEffect(() => {
    let live = true;
    const onEngage = async () => {
      // Prime TTS playback synchronously inside the engage tap before any await
      // so iOS Safari unlocks the AudioContext for hands-free replies.
      prepareVoicePlayback();
      const seq = ++engageSeqRef.current;
      if (cancelInFlightRef.current) await cancelInFlightRef.current;
      if (!live || disposedRef.current || seq !== engageSeqRef.current) return;
      if (!enabled) {
        pendingEngageRef.current = true;
        return;
      }
      handleStartRef.current?.();
    };
    const onDisengage = () => {
      engageSeqRef.current += 1;
      pendingEngageRef.current = false;
      trackCancel();
    };
    window.addEventListener(ENGAGE_EVENT, onEngage);
    window.addEventListener(DISENGAGE_EVENT, onDisengage);
    queueMicrotask(() => {
      if (!live) return;
      const held = claimHeld?.();
      if (held?.dictation) setDictationActive(true);
      if (held?.start) onEngage();
    });
    return () => {
      live = false;
      window.removeEventListener(ENGAGE_EVENT, onEngage);
      window.removeEventListener(DISENGAGE_EVENT, onDisengage);
    };
  }, [enabled, claimHeld, trackCancel]);

  // Drain a queued engage once voice turns on, serialized behind any cancel.
  useEffect(() => {
    if (!enabled || !pendingEngageRef.current) return undefined;
    pendingEngageRef.current = false;
    const seq = ++engageSeqRef.current;
    (async () => {
      if (cancelInFlightRef.current) await cancelInFlightRef.current;
      if (disposedRef.current || seq !== engageSeqRef.current) return;
      handleStartRef.current?.();
    })();
    return undefined;
  }, [enabled]);

  // Route hide through tracked cancel so a rapid hide→re-engage waits for mic
  // teardown instead of tearing down tracks from the freshly opened capture.
  // If a newer engage supersedes the hide before teardown settles, keep the
  // controls visible instead of leaving the mic live behind a hidden widget.
  const hideWidget = useCallback(async () => {
    const seq = ++engageSeqRef.current;
    pendingEngageRef.current = false;
    await trackCancel();
    if (disposedRef.current || seq !== engageSeqRef.current) return;
    writeVoiceHidden(true);
    // Hand focus to the sidebar toggle before this widget unmounts.
    const target = document.querySelector('[data-voice-toggle]') || document.getElementById('main-content');
    target?.focus();
    setHidden(true);
    toast('Voice widget hidden. Re-enable from the sidebar mic or Settings → Voice.');
  }, [trackCancel]);

  useLayoutEffect(() => { hideWidgetRef.current = hideWidget; }, [hideWidget]);

  useLayoutEffect(() => {
    const next = pendingFocusRef.current;
    if (!next) return;
    pendingFocusRef.current = null;
    (next === 'input' ? inputRef : fabRef).current?.focus();
  }, [expanded]);

  const endCall = useCallback(({ pauseAvatar = true } = {}) => {
    if (pauseAvatar) setAvatarIdlePaused(true);
    startClientTurn();
    engageSeqRef.current += 1;
    pendingEngageRef.current = false;
    // Stop even a pending permission request or an unsent push-to-talk turn.
    disposeCaptureOwner();
    disableVisionCapture();
    setVisionEnabled(false);
    interrupt();
    setInterimTranscript('');
    setStage('idle');
  }, [startClientTurn]);

  // A realtime call takes over the microphone and the conversation: stop this
  // widget's listening and speech when one starts, so the regular pipeline does
  // not hear the same words and answer them in its own voice.
  useEffect(() => {
    const onRealtime = (event) => {
      const active = Boolean(event.detail?.active);
      setAvatarIdlePaused(!active);
      if (active) endCall({ pauseAvatar: false });
    };
    window.addEventListener(REALTIME_ACTIVE_EVENT, onRealtime);
    return () => window.removeEventListener(REALTIME_ACTIVE_EVENT, onRealtime);
  }, [endCall]);

  // A surface's Hang up ends the call here, before its console host goes away.
  useEffect(() => {
    const onEndCall = () => endCall();
    window.addEventListener(END_CALL_EVENT, onEndCall);
    return () => window.removeEventListener(END_CALL_EVENT, onEndCall);
  }, [endCall]);

  // The call is live while the conversation is anywhere but idle (hands-free
  // rests in 'handsfree'). A console surface reads it to re-dock a call that
  // carried on while the user (or the assistant) was on another page.
  const callLive = stage !== 'idle';
  useEffect(() => { onCallLive?.(callLive); }, [onCallLive, callLive]);
  useEffect(() => () => onCallLive?.(false), [onCallLive]);

  // Leaving the call console, by a link or by the assistant navigating, keeps
  // the call: the same capture carries on in the floating controls, which are
  // shown if they were hidden so a live mic is never out of sight. Only Hang
  // up or End stops it. Switching surfaces never mounts a second capture engine.
  const previousConsole = useRef(null);
  const callLiveRef = useRef(callLive);
  callLiveRef.current = callLive;
  useEffect(() => {
    if (previousConsole.current && !consoleHost && callLiveRef.current && readVoiceHidden()) writeVoiceHidden(false);
    if (consoleHost && !previousConsole.current) setAvatarIdlePaused(false);
    previousConsole.current = consoleHost;
  }, [consoleHost]);

  if (!enabled) return null;

  const capturing = ACTIVE_STAGES.has(stage) || isWebSpeechCapturing();
  const sharedSurfaceProps = {
    stage,
    history,
    scrollRef,
    interimTranscript,
    capturing,
    handsFree: effectiveHandsFree,
    canChangeMicMode: !useWebSpeech,
    hotkey,
    draft,
    onDraft: setDraft,
    onSend: handleSend,
    onMic: toggleCapture,
    onMode: toggleHandsFree,
    onInterrupt: handleInterrupt,
    // Through the event, so a surface hosting the console hears that the call ended.
    onEnd: () => window.dispatchEvent(new Event(END_CALL_EVENT)),
    avatarIdlePaused,
    onClear: handleClear,
    agentName: globalPersonality?.name || '',
    voiceLabel: tts?.voice || tts?.engine,
    llmProvider: activeLlmProvider,
    llmModel: activeLlmModel,
    onLlmSaved: setLlmOverride,
    volume: audioPrefs.volume,
    muted: audioPrefs.muted,
    onVolumeChange: handleVolumeChange,
    onToggleMute: handleToggleMute,
    ttsRate: activeTtsRate,
    onTtsRateChange: handleTtsRateChange,
    ttsRateDisabledReason,
    signalLevel: level,
    signalSpectrum: spectrum,
    visionEnabled,
    onToggleVision: toggleVision,
    images,
  };

  if (consoleHost) {
    return createPortal(
      <VoiceCallConsole
        {...sharedSurfaceProps}
        layout={consoleLayout}
        agentDefaults={{ personality: globalPersonality }}
      />,
      consoleHost,
    );
  }
  if (hidden) return null;

  const { icon: Icon, label, tone } = STAGE[stage] || STAGE.idle;
  const claimSpeaker = () => {
    prepareVoicePlayback();
    if (!isVoiceOutputTab) claimVoiceOutput();
  };
  const toggleCollapsed = () => setCollapsed((c) => !c);
  const expandMobile = () => { pendingFocusRef.current = 'input'; setExpanded(true); };
  const minimizeMobile = () => { pendingFocusRef.current = 'fab'; setExpanded(false); };
  // Anchor in the bottom-left corner of the workspace, clearing the fixed desktop sidebar.
  const leftOffsetClass = desktopNav
    ? (sidebarCollapsed ? 'left-20' : 'left-[17rem]')
    : 'left-4';

  return (
    // data-voice-widget marker is used by client/src/services/domIndex.js
    // TEXT_EXCLUDE_SELECTORS to keep the widget's own conversation transcript
    // out of the ui_read visible-text snapshot.
    <aside
      data-voice-widget
      aria-label="Voice assistant"
      className={`fixed bottom-4 z-50 flex flex-col items-start gap-2 transition-[left] duration-300 ${leftOffsetClass}`}
    >
      {!expanded && (
        <VoiceMobileFab
          fabRef={fabRef}
          icon={Icon}
          label={label}
          tone={tone}
          capturing={capturing}
          onExpand={expandMobile}
          onHide={hideWidget}
        />
      )}

      {visualMode === 'full' ? (
        floatingFullVisible && <div className="flex flex-col items-start gap-2">
          {dictationActive && <DictationBanner />}
          <SatPhoneHandset
            {...sharedSurfaceProps}
            variant="floating"
            avatarData={floatingAvatarData}
            runningAvatar={runningFloatingAvatar}
            isVoiceOutputTab={isVoiceOutputTab}
            onClaimVoiceOutput={claimSpeaker}
            collapsed={collapsed}
            onToggleCollapsed={toggleCollapsed}
            conversationId={conversationId}
            inputRef={inputRef}
            onCompactMode={() => handleSetVisualMode('compact')}
            onHideWidget={hideWidget}
            onMinimizeMobile={minimizeMobile}
          />
        </div>
      ) : (
        <VoiceCompactBar
          expanded={expanded}
          collapsed={collapsed}
          conversationId={conversationId}
          history={history}
          interimTranscript={interimTranscript}
          scrollRef={scrollRef}
          inputRef={inputRef}
          draft={draft}
          onDraft={setDraft}
          onSend={handleSend}
          onClear={handleClear}
          onToggleCollapsed={toggleCollapsed}
          images={images}
          dictationActive={dictationActive}
          stage={stage}
          icon={Icon}
          label={label}
          tone={tone}
          capturing={capturing}
          continuousLive={isContinuous()}
          level={level}
          hotkey={hotkey}
          useWebSpeech={useWebSpeech}
          handsFree={effectiveHandsFree}
          visionEnabled={visionEnabled}
          isVoiceOutputTab={isVoiceOutputTab}
          onFullMode={() => handleSetVisualMode('full')}
          onInterrupt={handleInterrupt}
          onToggleCapture={toggleCapture}
          onMinimizeMobile={minimizeMobile}
          onHideWidget={hideWidget}
          onToggleHandsFree={toggleHandsFree}
          onToggleVision={toggleVision}
          onClaimVoiceOutput={claimSpeaker}
        />
      )}
    </aside>
  );
}
