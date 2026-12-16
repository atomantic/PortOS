/**
 * useDawEngine — owns one `createDawEngine()` for the mounted workstation,
 * keeps it in step with the session, and decodes each library file a clip
 * uses (once) into the engine's AudioContext, with waveform peaks for the
 * timeline. A PortOS Synth lane with no clips is rendered by the server's
 * bounce renderer (`renderDawSynth`) and played as one pass from bar 1, so the
 * preview is what a bounce exports; renders run one at a time, a short while
 * after the source stops changing. Given `compileSynth` (the browser compiler,
 * `useDawSynthCompiler`), each Synth lane also compiles on the page and plays
 * live through an AudioWorklet on the engine's clock; the render stays the
 * fallback until then and whenever the browser compile fails first. A failed
 * edit keeps the last accepted score playing. The context is closed when the
 * workstation unmounts.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { trackAudioUrl } from '../../../services/apiTracks.js';
import { renderDawSynth } from '../../../services/apiDaw.js';
import { audioBufferPeaks } from '../studio/useAudioDeck.js';
import { createDawEngine, synthBufferKey } from './dawAudioEngine.js';
import { loadSynthPlayer } from './useDawSynthCompiler.js';

const CLIP_PEAK_BUCKETS = 2000;
export const SYNTH_RENDER_DELAY_MS = 600;

const without = (map, key) => {
  if (!(key in map)) return map;
  const { [key]: _dropped, ...rest } = map;
  return rest;
};

export default function useDawEngine(session, {
  createEngine = createDawEngine, fetchAudio = globalThis.fetch?.bind(globalThis), renderSynth = renderDawSynth,
  compileSynth = null,
} = {}) {
  const [transport, setTransport] = useState({ playing: false, paused: false });
  const [sources, setSources] = useState({}); // audioFilename → { status, seconds?, peaks?, error? }
  const [error, setError] = useState('');
  const [engine, setEngine] = useState(null);
  const requestedRef = useRef(new Set());
  // laneId → the Synth source last sent for rendering; renders queue on one chain.
  const synthRequestedRef = useRef(new Map());
  const synthChainRef = useRef(Promise.resolve());
  // laneId → { status: 'compiling' | 'live' | 'error', validated?, source?, error? }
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
    synthRequestedRef.current = new Map();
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

  const putBuffer = useCallback((key, buffer, meta = {}) => {
    if (!engine) return;
    engine.setBuffer(key, buffer);
    setSources((prev) => ({
      ...prev,
      [key]: buffer ? { status: 'ready', seconds: buffer.duration, peaks: audioBufferPeaks(buffer, CLIP_PEAK_BUCKETS), ...meta } : undefined,
    }));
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
    .filter((lane) => lane.kind === 'synth' && !lane.clips.length)
    .map((lane) => ({ id: lane.id, source: lane.synthSource?.trim() ? lane.synthSource : '' })), [session]);
  const synthKey = JSON.stringify(synthLanes);

  const renderSynthLane = useCallback(({ id, source }) => {
    const key = synthBufferKey(id);
    const latest = () => engineRef.current === engine && synthRequestedRef.current.get(id) === source;
    if (!source) {
      putBuffer(key, null);
      return;
    }
    setSources((prev) => ({ ...prev, [key]: { ...prev[key], status: 'loading' } }));
    synthChainRef.current = synthChainRef.current.then(async () => {
      if (!latest()) return;
      try {
        const buffer = await engine.decode(await renderSynth(source));
        if (latest()) putBuffer(key, buffer, { renderedSource: source });
      } catch (err) {
        if (latest() && err?.code !== 'DAW_ENGINE_CLOSED') {
          setSources((prev) => ({ ...prev, [key]: { status: 'error', error: err?.message || 'Could not render the Synth lane', renderedSource: source } }));
        }
      }
    });
  }, [engine, putBuffer, renderSynth]);

  useEffect(() => {
    if (!engine) return undefined;
    const lanes = JSON.parse(synthKey);
    const changed = lanes.filter(({ id, source }) => synthRequestedRef.current.get(id) !== source);
    if (!changed.length) return undefined;
    const timer = setTimeout(() => {
      for (const lane of changed) {
        synthRequestedRef.current.set(lane.id, lane.source);
        renderSynthLane(lane);
      }
    }, SYNTH_RENDER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [engine, synthKey, renderSynthLane]);

  /**
   * Compile one lane's source and play it live. Each lane's latest request is
   * the source in `liveRequestedRef`; an answer for an older source, or for a
   * closed engine, is dropped. A failed edit keeps the last accepted score playing.
   */
  const playLaneLive = useCallback(async (id, source) => {
    const latest = () => engineRef.current === engine && liveRequestedRef.current.get(id) === source;
    setLive((prev) => ({ ...prev, [id]: { ...prev[id], status: 'compiling', error: '' } }));
    try {
      const validated = await compileSynth(source);
      if (!latest()) return;
      playerRef.current ??= await loadSynthPlayer();
      if (!latest()) return;
      const playing = await engine.setLiveSynth(id, validated);
      if (!latest()) return;
      if (!playing) throw new Error('This lane cannot play live here, so it plays its render.');
      setLive((prev) => ({ ...prev, [id]: { status: 'live', validated, source, error: '' } }));
    } catch (err) {
      if (!latest() || err?.code === 'DAW_ENGINE_CLOSED') return;
      setLive((prev) => ({ ...prev, [id]: { ...prev[id], status: 'error', error: err?.message || 'Could not compile the Synth lane' } }));
    }
  }, [engine, compileSynth]);

  // Live lanes compile as soon as their source changes: a commit is already one discrete edit.
  useEffect(() => {
    if (!engine || !compileSynth) return;
    const lanes = JSON.parse(synthKey);
    const requested = liveRequestedRef.current;
    const leave = (id) => {
      requested.delete(id);
      engine.setLiveSynth(id, null).catch(() => {});
      setLive((prev) => without(prev, id));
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

  /** Render a Synth lane again now (after an error, or to pick up changed library samples). */
  const rerenderSynth = useCallback((laneId) => {
    const lane = synthLanes.find((candidate) => candidate.id === laneId);
    if (!lane || !engine) return;
    synthRequestedRef.current.set(lane.id, lane.source);
    renderSynthLane(lane);
  }, [engine, synthLanes, renderSynthLane]);

  const controls = useMemo(() => engine && ({
    ...engine,
    start: () => engine.start().catch((err) => setError(err?.message || 'Could not start playback')),
    resume: () => engine.resume().catch((err) => setError(err?.message || 'Could not resume playback')),
  }), [engine]);

  return { engine, controls, transport, sources, live, putBuffer, rerenderSynth, error, clearError: () => setError('') };
}
