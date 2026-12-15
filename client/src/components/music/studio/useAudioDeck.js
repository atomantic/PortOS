/**
 * useAudioDeck — drives the studio deck from a rendered audio file: the
 * transport plays an `<audio>` element, the spectrum reads an analyser on it,
 * and the lane shows the file's own waveform.
 *
 * For engines whose sound is made elsewhere (a server render) and arrives as
 * a file. The element is never attached to the page; `url` must be
 * same-origin so the analyser may read it. Returns `{ timeline, controls,
 * playing, paused, error }` in the deck's own shapes.
 */

import { useEffect, useMemo, useRef, useState } from 'react';

const PEAK_BUCKETS = 1600;

/** Min/max pairs over an AudioBuffer, all channels folded into one lane. */
export function audioBufferPeaks(buffer, buckets = PEAK_BUCKETS) {
  const peaks = new Float32Array(buckets * 2);
  const frames = buffer.length;
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < frames; i += 1) {
      const at = Math.min(buckets - 1, Math.floor((i / frames) * buckets)) * 2;
      const value = data[i];
      if (value < peaks[at]) peaks[at] = value;
      else if (value > peaks[at + 1]) peaks[at + 1] = value;
    }
  }
  return peaks;
}

export default function useAudioDeck(url, { laneName = 'mix', AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext } = {}) {
  const audioRef = useRef(null);
  const graphRef = useRef(null); // { context, analyser } once playback first starts
  const [state, setState] = useState({ playing: false, paused: false, error: '' });
  const [wave, setWave] = useState(null); // { url, seconds, peaks }

  useEffect(() => {
    if (!url || typeof Audio !== 'function') return undefined;
    const audio = new Audio(url);
    audio.preload = 'auto';
    audioRef.current = audio;
    const controller = new AbortController();
    let live = true;
    const sync = () => {
      if (!live) return;
      const stopped = audio.ended || (audio.paused && audio.currentTime === 0);
      setState((prev) => ({ ...prev, playing: !audio.paused && !audio.ended, paused: audio.paused && !stopped }));
    };
    const failed = () => live && setState({ playing: false, paused: false, error: 'The preview audio could not be played.' });
    for (const name of ['play', 'pause', 'ended', 'seeked']) audio.addEventListener(name, sync);
    audio.addEventListener('error', failed);

    // The picture is decoded separately from playback, so a file too odd to decode still plays.
    fetch(url, { signal: controller.signal })
      .then((response) => (response.ok ? response.arrayBuffer() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((bytes) => {
        if (!live) return;
        if (!AudioContextCtor) throw new Error('no AudioContext');
        const context = graphRef.current?.context ?? new AudioContextCtor();
        // Register ownership before decoding so cleanup can close an in-flight context.
        if (!graphRef.current) graphRef.current = { context, analyser: null };
        return context.decodeAudioData(bytes);
      })
      .then((buffer) => {
        if (live) setWave({ url, seconds: buffer.duration, peaks: audioBufferPeaks(buffer) });
      })
      .catch((err) => {
        if (live) console.log(`🎛️ Preview waveform unavailable: ${err?.message || err}`);
      });

    return () => {
      live = false;
      controller.abort();
      audio.pause();
      audio.removeAttribute('src');
      audioRef.current = null;
      graphRef.current?.context?.close?.();
      graphRef.current = null;
      setState({ playing: false, paused: false, error: '' });
    };
  }, [url, AudioContextCtor]);

  const controls = useMemo(() => {
    const ensureAnalyser = () => {
      const audio = audioRef.current;
      if (!audio || !AudioContextCtor) return;
      if (!graphRef.current) graphRef.current = { context: new AudioContextCtor(), analyser: null };
      const graph = graphRef.current;
      if (!graph.analyser) {
        graph.analyser = graph.context.createAnalyser();
        graph.analyser.fftSize = 2048;
        const source = graph.context.createMediaElementSource(audio);
        source.connect(graph.analyser);
        graph.analyser.connect(graph.context.destination);
      }
      graph.context.resume?.();
    };
    const play = () => {
      ensureAnalyser();
      audioRef.current?.play()?.catch((err) => setState({ playing: false, paused: false, error: String(err?.message || err) }));
    };
    return {
      start: play,
      resume: play,
      pause: () => audioRef.current?.pause(),
      stop: () => {
        const audio = audioRef.current;
        if (!audio) return;
        audio.pause();
        audio.currentTime = 0;
        setState((prev) => ({ ...prev, playing: false, paused: false }));
      },
      seek: (seconds) => {
        if (audioRef.current) audioRef.current.currentTime = seconds;
      },
      position: () => audioRef.current?.currentTime ?? 0,
      loops: () => 0,
      analyser: () => graphRef.current?.analyser ?? null,
    };
  }, [AudioContextCtor]);

  const timeline = useMemo(
    () => (wave && wave.url === url ? { seconds: wave.seconds, lanes: [{ name: laneName, peaks: wave.peaks }] } : null),
    [wave, url, laneName],
  );

  return { timeline, controls, ...state };
}
