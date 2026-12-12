import { useEffect, useMemo, useRef, useState } from 'react';
import { createFrameMeter } from './studio/frameMeter';
import { CODE_FRAME_SOURCE } from './strudelFrame';
import { parseStrudelLayers, setStrudelLayerGain } from './codeLayers';
import { CODE_PALETTE_NAMES, buildCodePalette } from './codePalette';

// Pause after the last keystroke before live-updating a playing Strudel song.
const LIVE_UPDATE_DELAY_MS = 400;

export default function useCodeFrame({ code, language, languageRef, editorRef, selectErrorLine, replaceCode, take }) {
  const { takeLength, savePhase, setSavePhase, setRecordedSec, beginRecording, lang, saveContextRef, mountedRef,
    uploadTake, trackId, ensureTrackId, saveBlocked } = take;
  const frameRef = useRef(null);
  const updateTimerRef = useRef(null);
  const lastSentCodeRef = useRef(null);
  const undoSnapshotRef = useRef(null);
  const draftGainsRef = useRef({});
  const [draftGains, setDraftGains] = useState({});
  const [frameReady, setFrameReady] = useState(false);
  const [frameState, setFrameState] = useState('stopped'); // 'stopped' | 'playing' | 'recording' | 'blocked'
  const [frameError, setFrameError] = useState('');
  const [paletteWarning, setPaletteWarning] = useState('');
  // Spectrum, clock and waveform lane of the sandboxed player, fed by its meter reports.
  const frameMeterRef = useRef(null);
  if (!frameMeterRef.current) frameMeterRef.current = createFrameMeter();
  const frameStateRef = useRef('stopped');
  const takeLengthRef = useRef(takeLength);
  const frameActionsRef = useRef({});
  const frameControlsRef = useRef(null);
  if (!frameControlsRef.current) {
    frameControlsRef.current = {
      start: () => frameActionsRef.current.play?.(),
      stop: () => frameActionsRef.current.stop?.(),
      position: () => (frameStateRef.current === 'stopped' ? 0 : frameMeterRef.current.position()),
      loops: () => frameMeterRef.current.loops(),
      analyser: () => frameMeterRef.current.analyser,
    };
  }
  const recordingIdRef = useRef(0);
  const pendingRecordingRef = useRef(null);
  const post = (msg) => frameRef.current?.contentWindow?.postMessage(msg, '*');
  const cancelPendingUpdate = () => {
    if (updateTimerRef.current !== null) {
      clearTimeout(updateTimerRef.current);
      updateTimerRef.current = null;
    }
  };

  // Everything the frame says arrives here. Only messages from OUR frame's
  // window with the protocol tag count; anything else on the page is ignored.
  useEffect(() => {
    const onMessage = (event) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.source !== CODE_FRAME_SOURCE) return;
      if (msg.type === 'ready') {
        setFrameReady(true);
        if (languageRef.current === 'strudel') {
          try {
            const sounds = buildCodePalette();
            const buffers = CODE_PALETTE_NAMES.map((name) => {
              const buf = sounds?.[name];
              if (!(buf instanceof ArrayBuffer) || buf.byteLength <= 44) {
                throw new Error(`Invalid palette buffer: ${name}`);
              }
              return buf;
            });
            setPaletteWarning('');
            frameRef.current?.contentWindow?.postMessage({ type: 'palette', sounds }, '*', buffers);
          } catch {
            setPaletteWarning('Local drum and pluck sounds could not be built; built-in synths still work.');
          }
        }
      } else if (msg.type === 'warning') setPaletteWarning(String(msg.message || ''));
      else if (msg.type === 'state') {
        if (msg.state === 'playing') {
          if (lastSentCodeRef.current === null) lastSentCodeRef.current = editorRef.current?.value ?? '';
          setFrameError('');
        } else {
          lastSentCodeRef.current = null;
        }
        if (msg.state !== 'stopped' && frameStateRef.current === 'stopped') frameMeterRef.current.reset(takeLengthRef.current);
        frameStateRef.current = msg.state;
        setFrameState(msg.state);
      } else if (msg.type === 'meter') {
        if (frameStateRef.current !== 'stopped') frameMeterRef.current.accept(msg);
      } else if (msg.type === 'progress') setRecordedSec(Number(msg.seconds) || 0);
      else if (msg.type === 'error') {
        pendingRecordingRef.current = null;
        const message = String(msg.message || 'The code failed to run');
        setFrameError(message);
        selectErrorLine(editorRef.current, message);
        setSavePhase((phase) => (phase === 'recording' ? null : phase));
      } else if (msg.type === 'recorded' && msg.wav instanceof ArrayBuffer) {
        const pending = pendingRecordingRef.current;
        // The sandbox runs generated code, so only a pending Save grants a write.
        if (!pending || pending.recordingId !== msg.recordingId) return;
        pendingRecordingRef.current = null;
        if (pending.trackId !== saveContextRef.current.trackId) {
          setSavePhase(null);
          return;
        }
        uploadTake(pending.trackId, msg.wav, Number(msg.durationSec) || 0, {
          codeLanguage: pending.language,
          codeSource: pending.code,
          runtimeVersion: pending.version,
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // Subscribed once; uploadTake reads the latest props through saveContextRef.
  }, []);

  // Local-only UI debounce: while Strudel is playing (and not recording), push
  // edits to the frame after 400ms of inactivity so half-typed tokens don't swap.
  useEffect(() => {
    cancelPendingUpdate();
    if (language !== 'strudel' || frameState !== 'playing' || savePhase) return undefined;
    if (code === lastSentCodeRef.current) return undefined;
    updateTimerRef.current = setTimeout(() => {
      updateTimerRef.current = null;
      lastSentCodeRef.current = code;
      post({ type: 'update', code });
    }, LIVE_UPDATE_DELAY_MS);
    return cancelPendingUpdate;
  }, [code, frameState, language, savePhase]);

  const play = () => {
    cancelPendingUpdate();
    lastSentCodeRef.current = code;
    setFrameError('');
    post({ type: 'play', code });
  };
  // Stop also cancels a recording (or one waiting on the audio unlock).
  const stop = () => {
    cancelPendingUpdate();
    lastSentCodeRef.current = null;
    pendingRecordingRef.current = null;
    post({ type: 'stop' });
    setSavePhase((phase) => (phase === 'recording' ? null : phase));
  };

  const save = async () => {
    if (saveBlocked || !code.trim() || pendingRecordingRef.current) return;
    cancelPendingUpdate();
    // Short-circuits so a known track records in the same tick as the tap.
    const targetTrackId = trackId || await ensureTrackId();
    if (!targetTrackId || !mountedRef.current || pendingRecordingRef.current
      || targetTrackId !== saveContextRef.current.trackId) return;
    const recordingId = ++recordingIdRef.current;
    // The code and language ride along so the take records what was playing.
    pendingRecordingRef.current = { recordingId, trackId: targetTrackId, code, language, version: lang.version };
    setFrameError('');
    beginRecording(takeLength);
    post({ type: 'record', code, seconds: takeLength, recordingId });
  };

  const parsedLayers = useMemo(
    () => (language === 'strudel' ? parseStrudelLayers(code) : null),
    [code, language],
  );

  const reset = ({ switching, typing }) => {
    undoSnapshotRef.current = null;
    draftGainsRef.current = {};
    setDraftGains({});
    if (!typing) setFrameError('');
    if (!switching) return;
    cancelPendingUpdate();
    lastSentCodeRef.current = null;
    setPaletteWarning('');
    setFrameReady(false);
    setFrameState('stopped');
  };

  const handleEditorKeyDown = (event) => {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
      && event.key.toLowerCase() === 'z' && undoSnapshotRef.current !== null) {
      event.preventDefault();
      replaceCode(undoSnapshotRef.current);
    }
  };

  const handleLayerSliderChange = (layerIndex, rawValue) => {
    const next = Number(rawValue);
    if (!Number.isFinite(next)) return;
    const updated = { ...draftGainsRef.current, [layerIndex]: next };
    draftGainsRef.current = updated;
    setDraftGains(updated);
  };

  const commitLayerGain = (layerIndex, explicitValue) => {
    if (!(layerIndex in draftGainsRef.current)) return;
    const targetGain = explicitValue ?? draftGainsRef.current[layerIndex];
    const remaining = { ...draftGainsRef.current };
    delete remaining[layerIndex];

    const nextCode = setStrudelLayerGain(code, layerIndex, targetGain);
    if (nextCode !== code) {
      replaceCode(nextCode);
      undoSnapshotRef.current = code;
    }
    draftGainsRef.current = remaining;
    setDraftGains(remaining);
    if (nextCode !== code && frameState === 'playing' && !savePhase) {
      cancelPendingUpdate();
      lastSentCodeRef.current = nextCode;
      setFrameError('');
      post({ type: 'play', code: nextCode });
    }
  };

  const handleLayerSliderKeyUp = (layerIndex, event) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
      commitLayerGain(layerIndex, Number(event.currentTarget.value));
    }
  };
  takeLengthRef.current = takeLength;
  frameStateRef.current = frameState;
  frameActionsRef.current = { play, stop };
  const frameTimeline = useMemo(
    () => ({ seconds: takeLength, lanes: [{ name: 'mix', peaks: frameMeterRef.current.peaks, live: true }] }),
    [takeLength],
  );

  return {
    frameRef, frameReady, frameState, frameError, paletteWarning, frameTimeline, controls: frameControlsRef.current,
    parsedLayers, draftGains, handleLayerSliderChange, handleLayerSliderKeyUp, commitLayerGain, handleEditorKeyDown,
    reset, save,
  };
}
