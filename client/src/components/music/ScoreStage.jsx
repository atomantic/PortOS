/**
 * ScoreStage — the compile-and-play stage for the score language in the Code
 * player: PortOS Synth.
 *
 * Compiles user-authored song modules inside an opaque-origin
 * `<iframe sandbox="allow-scripts">` with a zero-network CSP, validates every
 * compiled score on the page, and plays accepted scores with the Synth session.
 *
 * The stage draws no player of its own: it reports the accepted score, lane
 * waveforms (`peaks`, when the engine can render them) and transport
 * `controls` through `onPlayback`, and the studio deck shows them.
 *
 * Nothing here calls an AI provider or the network at preview time.
 */

import { useEffect, useRef, useState } from 'react';
import { resolveSamples } from './studio/sampleBank';
import { readMix } from './studio/studioMix';
import { checkRevision } from './studio/composer';
import useMounted from '../../hooks/useMounted';
import { SYNTH_FRAME_SOURCE, SYNTH_VERSION, buildSynthFrameDoc } from './synthFrame';

const LIVE_UPDATE_DELAY_MS = 400;
// Lane waveform resolution: about two buckets per device pixel of a wide lane.
const LANE_PEAK_BUCKETS = 1600;

/** PortOS Synth keeps the compiler frame isolated and loads its player only on demand. */
const loadSynthPlayer = async () => {
  const mod = await import('./synthPlayer');
  return {
    validate: mod.validateSynthScore,
    createSession: mod.createSynthSession,
    renderPeaks: (validated) => mod.renderSynthPeaks(validated.engineScore, LANE_PEAK_BUCKETS),
  };
};

export default function ScoreStage({ code, revision = null, disabled = false, onErrorLine, onPlayback, refreshKey = 0 }) {
  const mountedRef = useMounted();
  const frameRef = useRef(null);
  const sessionRef = useRef(null);
  const playerModuleRef = useRef(null);
  const requestIdRef = useRef(0);
  const latestCode = useRef(code);
  latestCode.current = code;
  const pendingRef = useRef(null); // { requestId, mode: 'play' | 'update' | 'refresh', code }
  const updateTimerRef = useRef(null);
  const lastCompiledCodeRef = useRef(null);
  const playingRef = useRef(false);
  const onErrorLineRef = useRef(onErrorLine);
  onErrorLineRef.current = onErrorLine;

  const [frameDoc, setFrameDoc] = useState('');
  const [frameReady, setFrameReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [loadingPlay, setLoadingPlay] = useState(false);
  const [playError, setPlayError] = useState('');
  const [paused, setPaused] = useState(false);
  // Last score the validator accepted. A later compile error keeps this picture.
  const [accepted, setAccepted] = useState(null);
  // Rendered lane waveforms of the accepted score; null until the engine delivers them.
  const [peaks, setPeaks] = useState(null);
  const peaksTokenRef = useRef(0);

  playingRef.current = playing;
  const onPlaybackRef = useRef(onPlayback);
  onPlaybackRef.current = onPlayback;
  const startRef = useRef(() => {});
  const stopRef = useRef(() => {});
  const controlsRef = useRef(null);
  if (!controlsRef.current) {
    controlsRef.current = {
      start: () => startRef.current(),
      stop: () => stopRef.current(),
      pause: async () => {
        try {
          const session = sessionRef.current;
          await session?.pause();
          if (mountedRef.current && session === sessionRef.current && session?.isPaused()) {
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
      setLoop: (range) => sessionRef.current?.setLoop(range),
      mix: () => sessionRef.current?.mix(),
      stem: (name) => sessionRef.current?.stem(name),
      setSilent: (names) => sessionRef.current?.setSilent(names),
      setRemix: (name, layer, values) => sessionRef.current?.setRemix(name, layer, values),
      setGroupRemix: (group, values) => sessionRef.current?.setGroupRemix(group, values),
      setTrackLevel: (name, level) => sessionRef.current?.setTrackLevel(name, level),
      analyser: () => sessionRef.current?.analyser() ?? null,
      trackPeaks: () => sessionRef.current?.trackPeaks() ?? null,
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

  useEffect(() => {
    setFrameDoc(buildSynthFrameDoc());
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
      original: accepted?.original,
      engineScore: accepted?.engineScore ?? null,
      source: accepted?.source ?? '',
      peaks,
      canPlay: frameReady && !disabled && !!code.trim(),
      info: `PortOS Synth ${SYNTH_VERSION} · built-in sounds + local samples`,
      error: playError,
      warning: accepted?.warning ?? '',
      playing,
      paused,
      busy: loadingPlay,
      controls: controlsRef.current,
    });
  }, [accepted, peaks, playError, playing, paused, loadingPlay, frameReady, disabled, !!code.trim()]);

  const ensurePlayerModule = async () => {
    if (!playerModuleRef.current) {
      playerModuleRef.current = await loadSynthPlayer();
    }
    return playerModuleRef.current;
  };

  // Receive compile results from our opaque-origin sandbox frame.
  useEffect(() => {
    const onMessage = async (event) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.source !== SYNTH_FRAME_SOURCE) return;

      if (msg.type === 'ready') {
        setFrameReady(true);
        return;
      }

      const pending = pendingRef.current;
      if (!pending || (msg.requestId !== null && msg.requestId !== pending.requestId)) return;
      pendingRef.current = null;

      if (pending.code !== latestCode.current) {
        setLoadingPlay(false);
        return;
      }
      if (msg.type === 'error') {
        const message = String(msg.message || `PortOS Synth compile failed`);
        setPlayError(message);
        setLoadingPlay(false);
        onErrorLineRef.current?.(message);
        return;
      }

      if (msg.type !== 'compiled') return;

      try {
        const mod = await ensurePlayerModule();
        if (!mountedRef.current || requestIdRef.current !== pending.requestId) return;
        if (pending.code !== latestCode.current) {
          setLoadingPlay(false);
          return;
        }
        const validated = mod.validate(msg.result, pending.code);
        if (!validated.ok) {
          setPlayError(validated.error);
          setLoadingPlay(false);
          onErrorLineRef.current?.(validated.error);
          return;
        }

        if (pending.revision) {
          const issue = checkRevision(pending.revision.original, validated.engineScore, pending.revision);
          if (issue) {
            setPlayError(issue);
            setLoadingPlay(false);
            return;
          }
        }
        if (validated.engineScore?.tracks?.some((track) => track.layers?.some((layer) => layer.sample))) {
          await resolveSamples(validated.engineScore);
          if (!mountedRef.current || requestIdRef.current !== pending.requestId || pending.code !== latestCode.current) return;
        }
        if (!sessionRef.current) {
          sessionRef.current = mod.createSession();
          const mix = readMix(pending.code);
          if (mix) {
            sessionRef.current.setIntensity(mix.intensity);
            for (const { name } of validated.score.tracks) {
              if (Object.hasOwn(mix.levels, name)) sessionRef.current.setTrackLevel(name, mix.levels[name]);
            }
          }
        }

        if (pending.mode === 'refresh' && !playingRef.current) {
          sessionRef.current.load(validated);
        } else if (pending.mode !== 'play' && playingRef.current) {
          await sessionRef.current.update(validated);
        } else {
          await sessionRef.current.play(validated);
        }
        // A newer compile started while this one was loading: keep that one.
        if (requestIdRef.current !== pending.requestId || !mountedRef.current) return;
        setAccepted({ score: validated.score, engineScore: validated.engineScore, original: validated.original, warning: validated.warning, source: pending.code });
        if (mod.renderPeaks) {
          const token = ++peaksTokenRef.current;
          mod.renderPeaks(validated)
            .then((next) => {
              if (mountedRef.current && token === peaksTokenRef.current) setPeaks(next);
            })
            // The lanes fall back to note blocks; playback is unaffected.
            .catch((err) => console.log(`🎛️ Lane waveforms unavailable: ${err?.message || err}`));
        }
        setPlayError('');
        setLoadingPlay(false);
        if (pending.mode === 'play') {
          setPlaying(true);
          setPaused(false);
        }
      } catch (err) {
        if (!mountedRef.current || requestIdRef.current !== pending.requestId || pending.code !== latestCode.current) return;
        const message = String(err?.message || err || 'Could not play the PortOS Synth song');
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
    pendingRef.current = { requestId, mode, code: sourceCode, revision };
    lastCompiledCodeRef.current = sourceCode;
    frameRef.current?.contentWindow?.postMessage({ type: 'compile', code: sourceCode, requestId }, '*');
  };

  // Debounced live updates while playing: successful edits take over on the next
  // bar; failed edits show the error and leave the last accepted song playing.
  useEffect(() => {
    cancelPendingUpdate();
    if (!playing || !frameReady) return undefined;
    if (code === lastCompiledCodeRef.current) return undefined;
    updateTimerRef.current = setTimeout(() => {
      updateTimerRef.current = null;
      requestCompile(code, 'update');
    }, LIVE_UPDATE_DELAY_MS);
    return cancelPendingUpdate;
  }, [code, playing, frameReady]);

  // Compile without playing when the host asks (the editor lost focus, an AI
  // edit landed, a song was loaded) and once when the compiler is ready, so the
  // lanes and controls always show the code in the editor.
  useEffect(() => {
    if (!frameReady || disabled || !code.trim()) return;
    if (code === lastCompiledCodeRef.current) return;
    cancelPendingUpdate();
    requestCompile(code, 'refresh');
  }, [refreshKey, frameReady]);

  const handlePlay = () => {
    if (!code.trim()) {
      setPlayError('There is no PortOS Synth code to play.');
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
    requestIdRef.current += 1;
    pendingRef.current = null;
    lastCompiledCodeRef.current = null;
    setLoadingPlay(false);
    setPlaying(false);
    setPaused(false);
    sessionRef.current?.stop();
  };

  startRef.current = handlePlay;
  stopRef.current = handleStop;

  return (
    <div className="space-y-3">
      {frameDoc && (
        <iframe
          ref={frameRef}
          title={`PortOS Synth ${SYNTH_VERSION} compiler`}
          // Opaque origin (no allow-same-origin), zero-network CSP: compiles song
          // modules into a plain JSON score without touching audio or network.
          // It shows nothing, so it takes no room; it must stay rendered to run.
          sandbox="allow-scripts"
          srcDoc={frameDoc}
          tabIndex={-1}
          aria-hidden="true"
          className="pointer-events-none absolute h-0 w-0 border-0 opacity-0"
        />
      )}
    </div>
  );
}
