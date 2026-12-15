/**
 * useDawEngine — owns one `createDawEngine()` for the mounted workstation,
 * keeps it in step with the session, and decodes each library file a clip
 * uses (once) into the engine's AudioContext, with waveform peaks for the
 * timeline. The context is closed when the workstation unmounts.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { trackAudioUrl } from '../../../services/apiTracks.js';
import { audioBufferPeaks } from '../studio/useAudioDeck.js';
import { createDawEngine } from './dawAudioEngine.js';

const CLIP_PEAK_BUCKETS = 2000;

export default function useDawEngine(session, { createEngine = createDawEngine, fetchAudio = globalThis.fetch?.bind(globalThis) } = {}) {
  const [transport, setTransport] = useState({ playing: false, paused: false });
  const [sources, setSources] = useState({}); // audioFilename → { status, seconds?, peaks?, error? }
  const [error, setError] = useState('');
  const [engine, setEngine] = useState(null);
  const requestedRef = useRef(new Set());

  // Created in an effect (not a memo) so a StrictMode remount gets a live engine, not a closed one.
  useEffect(() => {
    const created = createEngine({ onStateChange: setTransport });
    requestedRef.current = new Set();
    setSources({});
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

  const controls = useMemo(() => engine && ({
    ...engine,
    start: () => engine.start().catch((err) => setError(err?.message || 'Could not start playback')),
    resume: () => engine.resume().catch((err) => setError(err?.message || 'Could not resume playback')),
  }), [engine]);

  return { engine, controls, transport, sources, putBuffer, error, clearError: () => setError('') };
}
