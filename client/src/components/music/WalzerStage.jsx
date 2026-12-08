/**
 * WalzerStage — the Walzer half of the Music Designer's Code engine (#22108).
 *
 * Compiles user-authored Walzer song modules inside an opaque-origin
 * `<iframe sandbox="allow-scripts">` with a zero-network CSP (`walzerFrame.js`),
 * validates every compiled score against the pinned permissive sound allowlist
 * (`walzerScore.js`), and plays accepted scores on the parent page via the
 * pinned `walzerjs` WASM engine pointed at PortOS's local sample cache.
 *
 * Nothing here calls an AI provider or fetches samples from GitHub at preview time.
 */

import { useEffect, useRef, useState } from 'react';
import { Loader2, Play, Settings2, Square } from '../icons';
import toast from '../ui/Toast';
import useMounted from '../../hooks/useMounted';
import { GHOST_BTN, PRIMARY_BTN } from './designerStyles';
import { getWalzerStatus, setupWalzer } from '../../services/apiMusic.js';
import {
  WALZER_FRAME_SOURCE,
  WALZER_VERSION,
  buildWalzerFrameDoc,
  loadWalzerCompilerScript,
} from './walzerFrame';

const LIVE_UPDATE_DELAY_MS = 400;
const LOG_TAIL = 12;

export default function WalzerStage({ code, disabled = false, onErrorLine, onPlayback }) {
  const mountedRef = useMounted();
  const frameRef = useRef(null);
  const sessionRef = useRef(null);
  const playerModuleRef = useRef(null);
  const requestIdRef = useRef(0);
  const pendingRef = useRef(null); // { requestId, mode: 'play' | 'update', code }
  const updateTimerRef = useRef(null);
  const lastCompiledCodeRef = useRef(null);
  const playingRef = useRef(false);
  const onErrorLineRef = useRef(onErrorLine);
  onErrorLineRef.current = onErrorLine;

  const [status, setStatus] = useState(null); // null = checking
  const [statusError, setStatusError] = useState('');
  const [setupLog, setSetupLog] = useState(null); // null = not running
  const [frameDoc, setFrameDoc] = useState('');
  const [compilerError, setCompilerError] = useState('');
  const [frameReady, setFrameReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [loadingPlay, setLoadingPlay] = useState(false);
  const [playError, setPlayError] = useState('');
  const [paused, setPaused] = useState(false);
  // Last score the validator accepted. A later compile error keeps this picture.
  const [accepted, setAccepted] = useState(null);

  playingRef.current = playing;
  const onPlaybackRef = useRef(onPlayback);
  onPlaybackRef.current = onPlayback;
  const startRef = useRef(() => {});
  const controlsRef = useRef(null);
  if (!controlsRef.current) {
    controlsRef.current = {
      start: () => startRef.current(),
      pause: async () => {
        try {
          await sessionRef.current?.pause();
          if (mountedRef.current) {
            setPlaying(false);
            setPaused(true);
          }
        } catch (err) {
          if (mountedRef.current) setPlayError(String(err?.message || err || 'Could not pause'));
        }
      },
      resume: async () => {
        try {
          await sessionRef.current?.resume();
          if (mountedRef.current) {
            setPlaying(true);
            setPaused(false);
          }
        } catch (err) {
          if (mountedRef.current) setPlayError(String(err?.message || err || 'Could not resume'));
        }
      },
      seek: (seconds) => sessionRef.current?.seek(seconds),
      position: () => sessionRef.current?.position() ?? 0,
      loops: () => sessionRef.current?.loops() ?? 0,
      setIntensity: (value) => sessionRef.current?.setIntensity(value),
      intensity: () => sessionRef.current?.intensity() ?? 0.7,
      setTrackLevel: (name, level) => sessionRef.current?.setTrackLevel(name, level),
      analyser: () => sessionRef.current?.analyser() ?? null,
      record: async (seconds, onProgress) => {
        if (!sessionRef.current?.record) throw new Error('Play the song before saving a take.');
        try {
          return await sessionRef.current.record(seconds, onProgress);
        } finally {
          if (mountedRef.current) {
            setPlaying(sessionRef.current?.isPlaying() ?? false);
            setPaused(sessionRef.current?.isPaused() ?? false);
          }
        }
      },
    };
  }

  const cancelPendingUpdate = () => {
    if (updateTimerRef.current !== null) {
      clearTimeout(updateTimerRef.current);
      updateTimerRef.current = null;
    }
  };

  const refreshStatus = async () => {
    const next = await getWalzerStatus({ silent: true })
      .catch((err) => {
        if (mountedRef.current) setStatusError(err?.message || 'Could not read Walzer sample cache status');
        return null;
      });
    if (!mountedRef.current || !next) return;
    setStatusError('');
    setStatus(next);
  };

  useEffect(() => {
    refreshStatus();
    loadWalzerCompilerScript()
      .then((script) => {
        if (!mountedRef.current) return;
        setCompilerError('');
        setFrameDoc(buildWalzerFrameDoc(script));
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        setCompilerError(err?.message || 'Could not load the Walzer compiler');
      });
  }, []);

  // Cleanup playback session and timers on unmount.
  useEffect(() => () => {
    cancelPendingUpdate();
    pendingRef.current = null;
    sessionRef.current?.stop();
    sessionRef.current = null;
    onPlaybackRef.current?.(null);
  }, []);

  useEffect(() => {
    onPlaybackRef.current?.({
      score: accepted?.score ?? null,
      source: accepted?.source ?? '',
      error: playError,
      playing,
      paused,
      busy: loadingPlay,
      ready: !!status?.ready,
      controls: controlsRef.current,
    });
  }, [accepted, playError, playing, paused, loadingPlay, status]);

  const ensurePlayerModule = async () => {
    if (!playerModuleRef.current) {
      playerModuleRef.current = await import('./walzerPlayer');
    }
    return playerModuleRef.current;
  };

  // Receive compile results from our opaque-origin sandbox frame.
  useEffect(() => {
    const onMessage = async (event) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.source !== WALZER_FRAME_SOURCE) return;

      if (msg.type === 'ready') {
        setFrameReady(true);
        return;
      }

      const pending = pendingRef.current;
      if (!pending || (msg.requestId !== null && msg.requestId !== pending.requestId)) return;
      pendingRef.current = null;

      if (msg.type === 'error') {
        const message = String(msg.message || 'Walzer compile failed');
        setPlayError(message);
        setLoadingPlay(false);
        onErrorLineRef.current?.(message);
        return;
      }

      if (msg.type !== 'compiled') return;

      try {
        const mod = await ensurePlayerModule();
        if (!mountedRef.current) return;
        const validated = mod.validateWalzerScore(msg.result, pending.code);
        if (!validated.ok) {
          setPlayError(validated.error);
          setLoadingPlay(false);
          onErrorLineRef.current?.(validated.error);
          return;
        }

        if (!sessionRef.current) {
          sessionRef.current = mod.createWalzerSession();
        }

        if (pending.mode === 'update' && playingRef.current) {
          await sessionRef.current.update(validated);
        } else {
          await sessionRef.current.play(validated);
        }
        // A newer compile started while this one was loading: keep that one.
        if (pendingRef.current && pendingRef.current.requestId !== pending.requestId) return;
        if (!mountedRef.current) return;
        setAccepted({ score: validated.score, source: pending.code });
        setPlayError('');
        setLoadingPlay(false);
        if (pending.mode !== 'update') {
          setPlaying(true);
          setPaused(false);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const message = String(err?.message || err || 'Could not play Walzer song');
        setPlayError(message);
        setLoadingPlay(false);
        if (pending.mode === 'play') {
          sessionRef.current?.stop();
          setPlaying(false);
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const requestCompile = (sourceCode, mode) => {
    const requestId = ++requestIdRef.current;
    pendingRef.current = { requestId, mode, code: sourceCode };
    lastCompiledCodeRef.current = sourceCode;
    frameRef.current?.contentWindow?.postMessage({ type: 'compile', code: sourceCode, requestId }, '*');
  };

  // Debounced live updates while playing: successful edits take over on the next
  // bar; failed edits show the error and leave the last accepted song playing.
  useEffect(() => {
    cancelPendingUpdate();
    if (!playing || !frameReady || !status?.ready) return undefined;
    if (code === lastCompiledCodeRef.current) return undefined;
    updateTimerRef.current = setTimeout(() => {
      updateTimerRef.current = null;
      requestCompile(code, 'update');
    }, LIVE_UPDATE_DELAY_MS);
    return cancelPendingUpdate;
  }, [code, playing, frameReady, status?.ready]);

  const handleSetup = async () => {
    setSetupLog([]);
    setPlayError('');
    let failed = '';
    await setupWalzer((frame) => {
      if (!mountedRef.current) return;
      if (frame.type === 'log') setSetupLog((log) => [...(log || []), frame.message].slice(-200));
      else if (frame.type === 'complete' && frame.status) setStatus(frame.status);
    }).catch((err) => {
      failed = err?.message || 'Walzer setup failed';
    });
    if (!mountedRef.current) return;
    if (failed) toast.error(failed);
    else toast.success('Walzer sound samples are ready');
    setSetupLog(null);
    refreshStatus();
  };

  const handlePlay = () => {
    if (!code.trim()) {
      setPlayError('There is no Walzer code to play.');
      return;
    }
    if (!status?.ready) {
      setPlayError(status?.message || 'Walzer sounds are not installed yet. Run setup first.');
      return;
    }
    if (!frameReady) return;
    cancelPendingUpdate();
    setPlayError('');
    setLoadingPlay(true);
    requestCompile(code, 'play');
  };

  const handleStop = () => {
    cancelPendingUpdate();
    pendingRef.current = null;
    lastCompiledCodeRef.current = null;
    setLoadingPlay(false);
    setPlaying(false);
    setPaused(false);
    sessionRef.current?.stop();
  };

  startRef.current = handlePlay;

  const settingUp = setupLog !== null;
  const hasCode = !!code.trim();
  const ready = !!status?.ready;

  return (
    <div className="space-y-3">
      {statusError && !status && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-port-error">{statusError}</p>
          <button type="button" onClick={refreshStatus} className={GHOST_BTN}><span>Retry</span></button>
        </div>
      )}

      {!status && !statusError && (
        <p className="text-xs text-gray-500">Checking Walzer sound cache…</p>
      )}

      {status && !ready && (
        <div className="space-y-3 rounded border border-port-border bg-port-bg/60 p-3">
          <p className="text-sm text-gray-300">{status.message}</p>
          <p className="text-xs text-gray-500">
            Walzer plays from a local cache of its pinned permissive sample set (CC0, Unlicense, MIT).
            Playback refuses to run until the cache is installed so previewing never fetches sounds from GitHub.
          </p>
          {settingUp && (
            <pre aria-label="Walzer setup log" className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded bg-port-bg p-2 text-[11px] text-gray-400">
              {setupLog.slice(-LOG_TAIL).join('\n')}
            </pre>
          )}
          <button
            type="button"
            onClick={handleSetup}
            disabled={disabled || settingUp}
            className={PRIMARY_BTN}
          >
            {settingUp ? <Loader2 className="h-4 w-4 animate-spin" /> : <Settings2 className="h-4 w-4" />}
            <span>{settingUp ? 'Downloading Walzer sounds…' : 'Set up Walzer sounds'}</span>
          </button>
        </div>
      )}

      {compilerError && (
        <p role="alert" className="rounded border border-port-error/50 bg-port-error/10 px-3 py-2 font-mono text-xs text-port-error">
          {compilerError}
        </p>
      )}

      {playError && !accepted && (
        <p role="alert" className="whitespace-pre-wrap break-words rounded border border-port-error/50 bg-port-error/10 px-3 py-2 font-mono text-xs text-port-error">
          {playError}
        </p>
      )}

      {frameDoc && (
        <iframe
          ref={frameRef}
          title={`Walzer ${WALZER_VERSION} compiler`}
          // Opaque origin (no allow-same-origin), zero-network CSP: compiles song
          // modules into a plain JSON score without touching audio or network.
          sandbox="allow-scripts"
          srcDoc={frameDoc}
          className="h-10 w-full rounded border border-port-border bg-port-bg"
        />
      )}

      <div className="flex flex-wrap items-center gap-2">
        {!accepted && (
          <button
            type="button"
            onClick={handlePlay}
            disabled={disabled || settingUp || !frameReady || !hasCode || loadingPlay}
            className={GHOST_BTN}
          >
            {loadingPlay ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            <span>{loadingPlay ? 'Loading…' : 'Play'}</span>
          </button>
        )}
        <button
          type="button"
          onClick={handleStop}
          disabled={!playing && !loadingPlay}
          className={GHOST_BTN}
        >
          <Square className="h-4 w-4" />
          <span>Stop</span>
        </button>
        {status?.ready && (
          <span className="text-xs text-gray-500">
            Walzer {WALZER_VERSION} · {status.installedCount}/{status.totalCount} local samples cached
          </span>
        )}
      </div>
    </div>
  );
}
