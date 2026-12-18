/**
 * useDawEngine — owns one `createDawEngine()` for the mounted workstation,
 * keeps it in step with the session, and decodes each library file a clip
 * uses (once) into the engine's AudioContext, with waveform peaks for the
 * timeline. Given `compileSynth` (the browser compiler, `useDawSynthCompiler`),
 * each PortOS Synth lane with no clips compiles on the page as soon as its
 * source changes and plays live through an AudioWorklet on the engine's
 * clock, as one pass from bar 1. Its timeline waveform is drawn offline from
 * the same compiled score. A failed edit keeps the last accepted score
 * playing. A bounce sends the compiled score of each lane (`live[id].raw`),
 * so the server renders what plays here. The context is closed when the
 * workstation unmounts.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { trackAudioUrl } from '../../../services/apiTracks.js';
import { audioBufferPeaks } from '../studio/useAudioDeck.js';
import { createDawEngine, synthBufferKey } from './dawAudioEngine.js';
import { loadSynthPlayer } from './useDawSynthCompiler.js';

const CLIP_PEAK_BUCKETS = 2000;

const without = (map, key) => {
  if (!(key in map)) return map;
  const { [key]: _dropped, ...rest } = map;
  return rest;
};

/** One pass's waveform: per-track peaks (one Float32Array per Synth track) and their clamped sum. */
export async function synthLanePeaks(engineScore, buckets = CLIP_PEAK_BUCKETS) {
  const { renderSynthPeaks } = await loadSynthPlayer();
  const trackPeaks = await renderSynthPeaks(engineScore, buckets);
  const peaks = new Float32Array(buckets * 2);
  for (const track of trackPeaks) for (let i = 0; i < peaks.length; i += 1) peaks[i] += track[i];
  for (let i = 0; i < peaks.length; i += 1) peaks[i] = Math.max(-1, Math.min(1, peaks[i]));
  return { peaks, trackPeaks };
}

export default function useDawEngine(session, {
  createEngine = createDawEngine, fetchAudio = globalThis.fetch?.bind(globalThis), compileSynth = null, synthPeaks = synthLanePeaks,
} = {}) {
  const [transport, setTransport] = useState({ playing: false, paused: false });
  const [sources, setSources] = useState({}); // audioFilename → { status, seconds?, peaks?, error? }
  const [error, setError] = useState('');
  const [engine, setEngine] = useState(null);
  const requestedRef = useRef(new Set());
  // laneId → { status: 'compiling' | 'live' | 'error', validated?, raw?, source?, error? }. `validated`
  // (the page's checked score), `raw` (the compile result a bounce sends) and `source` are the last
  // successful compile; `status` says whether it plays.
  const [live, setLive] = useState({});
  const liveRequestedRef = useRef(new Map());
  const playerRef = useRef(null);

  // Created in an effect (not a memo) so a StrictMode remount gets a live engine, not a closed one.
  useEffect(() => {
    // The Synth player module is loaded before any lane goes live (see the live effect).
    const created = createEngine({
      onStateChange: setTransport,
      createSynth: ({ context, destination }) => playerRef.current.createSynthSession({ hostContext: context, destination }),
    });
    requestedRef.current = new Set();
    liveRequestedRef.current = new Map();
    setSources({});
    setLive({});
    setEngine(created);
    return () => {
      setEngine(null);
      setTransport({ playing: false, paused: false });
      Promise.resolve(created.dispose()).catch(() => {});
    };
  }, [createEngine]);

  useEffect(() => {
    if (engine && session) engine.setSession(session);
  }, [engine, session]);

  const putBuffer = useCallback((key, buffer) => {
    engine.setBuffer(key, buffer);
    setSources((prev) => ({ ...prev, [key]: { status: 'ready', seconds: buffer.duration, peaks: audioBufferPeaks(buffer, CLIP_PEAK_BUCKETS) } }));
  }, [engine]);

  const filenames = useMemo(() => [...new Set((session?.lanes ?? []).flatMap((lane) => lane.clips.map((clip) => clip.audioFilename)))], [session]);

  const engineRef = useRef(null);
  engineRef.current = engine;

  // Results are keyed by filename, so only a load for an engine that has since closed is stale.
  const loadSource = useCallback((filename) => {
    if (!engine || requestedRef.current.has(filename)) return;
    requestedRef.current.add(filename);
    const current = () => engineRef.current === engine;
    setSources((prev) => ({ ...prev, [filename]: { status: 'loading' } }));
    Promise.resolve()
      .then(() => fetchAudio(trackAudioUrl(filename)))
      .then((response) => (response.ok ? response.arrayBuffer() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((bytes) => engine.decode(bytes))
      .then((buffer) => { if (current()) putBuffer(filename, buffer); })
      .catch((err) => {
        if (!current() || err?.code === 'DAW_ENGINE_CLOSED') return;
        // A failed file is retried the next time the arrangement asks for it.
        requestedRef.current.delete(filename);
        setSources((prev) => ({ ...prev, [filename]: { status: 'error', error: err?.message || 'Could not load audio' } }));
      });
  }, [engine, fetchAudio, putBuffer]);

  useEffect(() => {
    for (const filename of filenames) loadSource(filename);
  }, [filenames, loadSource]);

  const synthLanes = useMemo(() => (session?.lanes ?? [])
    .filter((lane) => lane.kind === 'synth' && lane.synthSource?.trim())
    .map((lane) => ({ id: lane.id, source: lane.synthSource })), [session]);
  const synthKey = JSON.stringify(synthLanes);

  /**
   * Compile one lane's source and play it live. Each lane's latest request is
   * the source in `liveRequestedRef`; an answer for an older source, or for a
   * closed engine, is dropped. A failed edit keeps the last accepted score playing.
   */
  const playLaneLive = useCallback(async (id, source) => {
    const latest = () => engineRef.current === engine && liveRequestedRef.current.get(id) === source;
    const key = synthBufferKey(id);
    setLive((prev) => ({ ...prev, [id]: { ...prev[id], status: 'compiling', error: '' } }));
    let compiled = null;
    try {
      const { raw, ...validated } = await compileSynth(source);
      if (!latest()) return;
      compiled = { validated, raw, source };
      const seconds = validated.engineScore.seconds;
      setSources((prev) => ({ ...prev, [key]: { status: 'ready', seconds, peaks: null, trackPeaks: null } }));
      synthPeaks(validated.engineScore).then((rendered) => {
        if (!latest()) return;
        const normalized = rendered && typeof rendered === 'object' && 'peaks' in rendered
          ? rendered
          : { peaks: rendered, trackPeaks: null };
        setSources((prev) => ({ ...prev, [key]: { status: 'ready', seconds, peaks: normalized.peaks, trackPeaks: normalized.trackPeaks } }));
      }).catch(() => {}); // The lane still plays and bounces without its picture.
      playerRef.current ??= await loadSynthPlayer();
      if (!latest()) return;
      const playing = await engine.setLiveSynth(id, validated);
      if (!latest()) return;
      if (!playing) throw new Error('This browser cannot play the lane live. A bounce still renders it.');
      setLive((prev) => ({ ...prev, [id]: { status: 'live', ...compiled, error: '' } }));
    } catch (err) {
      if (!latest() || err?.code === 'DAW_ENGINE_CLOSED') return;
      setLive((prev) => ({ ...prev, [id]: { ...prev[id], ...compiled, status: 'error', error: err?.message || 'Could not compile the Synth lane' } }));
    }
  }, [engine, compileSynth, synthPeaks]);

  // Live lanes compile as soon as their source changes: a commit is already one discrete edit.
  useEffect(() => {
    if (!engine || !compileSynth) return;
    const lanes = JSON.parse(synthKey);
    const requested = liveRequestedRef.current;
    const leave = (id) => {
      requested.delete(id);
      engine.setLiveSynth(id, null).catch(() => {});
      setLive((prev) => without(prev, id));
      setSources((prev) => without(prev, synthBufferKey(id)));
    };
    for (const id of [...requested.keys()]) if (!lanes.some((lane) => lane.id === id)) leave(id);
    for (const { id, source } of lanes) {
      if (requested.get(id) === source) continue;
      if (!source) {
        leave(id);
        continue;
      }
      requested.set(id, source);
      void playLaneLive(id, source);
    }
  }, [engine, synthKey, compileSynth, playLaneLive]);

  const controls = useMemo(() => engine && ({
    ...engine,
    start: () => engine.start().catch((err) => setError(err?.message || 'Could not start playback')),
    resume: () => engine.resume().catch((err) => setError(err?.message || 'Could not resume playback')),
  }), [engine]);

  return { engine, controls, transport, sources, live, error, clearError: () => setError('') };
}
