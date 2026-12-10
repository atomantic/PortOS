/**
 * Plays one sandboxed page from outside its frame, through the player bridge in htmlPreviewDoc.js.
 *
 * A film (a page with renderAt and renderAudio) is driven entirely from here: its soundtrack plays in this
 * window's AudioContext, created inside the Play click so every browser lets it sound, and the frame draws
 * renderAt from that clock. Any other page falls back to pressing its own Play control, with a clock that
 * starts when the page's sound starts; Stop reloads the frame, the only stop every page honours.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { PLAYER_BRIDGE_SOURCE } from '../../lib/htmlPreviewDoc.js';

// How long a page's own Play waits to hear sound before suggesting the page's own control.
const START_HINT_MS = 4000;
// How often the display clock ticks and the frame is re-synced to the sound clock.
const TICK_MS = 250;

export default function usePagePlayer(duration) {
  const frameRef = useRef(null);
  const [frameKey, setFrameKey] = useState(0);
  const [mode, setMode] = useState('loading');
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [status, setStatus] = useState(null);
  const [soundLength, setSoundLength] = useState(null);
  const modeRef = useRef('loading');
  const audio = useRef({ ctx: null, buffer: null, source: null, anchor: 0, offset: 0, fetching: null, loading: null, waiting: null });
  const wantPlay = useRef(false);
  const startedAt = useRef(0);
  const playOnLoad = useRef(false);
  const hintTimer = useRef(null);
  const length = duration > 0 ? duration : soundLength;

  const send = useCallback((type, extra) => {
    frameRef.current?.contentWindow?.postMessage({ source: PLAYER_BRIDGE_SOURCE, type, ...extra }, '*');
  }, []);
  const clearHint = () => { clearTimeout(hintTimer.current); hintTimer.current = null; };

  // Film playback: the sound clock is the film's clock. Without a soundtrack it runs silent on the wall clock.
  const clockNow = () => (audio.current.buffer ? audio.current.ctx.currentTime : performance.now() / 1000);
  const position = () => audio.current.offset + (clockNow() - audio.current.anchor);
  const stopSource = () => {
    const { source } = audio.current;
    audio.current.source = null;
    if (source) { source.onended = null; source.stop(); source.disconnect(); }
  };
  const startAt = useCallback((at) => {
    const a = audio.current;
    stopSource();
    if (a.buffer) {
      const source = a.ctx.createBufferSource();
      source.buffer = a.buffer;
      source.connect(a.ctx.destination);
      source.start(0, Math.min(at, a.buffer.duration));
      a.source = source;
    }
    a.offset = at;
    a.anchor = clockNow();
    setElapsed(at);
    setPlaying(true);
    send('seek', { t: at, playing: true });
  }, [send]);
  const holdAt = useCallback((at) => {
    stopSource();
    audio.current.offset = at;
    setElapsed(at);
    setPlaying(false);
    send('seek', { t: at, playing: false });
  }, [send]);

  // The frame renders its soundtrack once, as soon as it says it is a film, so it is usually ready by Play.
  // Decoding waits for the AudioContext made in the Play click. A film whose soundtrack fails still plays, silent.
  const fetchSound = useCallback(() => {
    const a = audio.current;
    if (!a.fetching) a.fetching = new Promise((resolve, reject) => { a.waiting = { resolve, reject }; send('audio'); });
    return a.fetching;
  }, [send]);
  const loadSound = useCallback(() => {
    const a = audio.current;
    if (!a.loading) {
      a.loading = fetchSound()
        .then((data) => a.ctx.decodeAudioData(data))
        .then((buffer) => { a.buffer = buffer; setSoundLength(buffer.duration); })
        .catch((error) => setStatus(`No soundtrack (${error?.message || 'it did not decode'}). Playing silent.`));
    }
    return a.loading;
  }, [fetchSound]);

  const playFilm = useCallback(async () => {
    const a = audio.current;
    const end = length;
    const from = end > 0 && a.offset >= end - 0.05 ? 0 : a.offset;
    if (!a.buffer && !a.loading) setStatus('Preparing the soundtrack…');
    await loadSound();
    setStatus((current) => (current === 'Preparing the soundtrack…' ? null : current));
    startAt(from);
  }, [length, loadSound, startAt]);

  const playPage = useCallback(() => {
    setStatus('Starting…');
    send('play');
    clearHint();
    hintTimer.current = setTimeout(() => setStatus('Still silent? Press Play in the page itself.'), START_HINT_MS);
  }, [send]);

  useEffect(() => {
    const onMessage = (event) => {
      const data = event.data;
      if (event.source !== frameRef.current?.contentWindow || data?.source !== PLAYER_BRIDGE_SOURCE) return;
      if (data.type === 'film' || data.type === 'page') {
        modeRef.current = data.type;
        setMode(data.type);
        if (data.type === 'film') {
          send('seek', { t: audio.current.offset, playing: false });
          fetchSound().catch(() => {});
        }
        if (wantPlay.current) {
          wantPlay.current = false;
          if (data.type === 'film') playFilm(); else playPage();
        }
      } else if (data.type === 'audio' && data.data instanceof ArrayBuffer) {
        audio.current.waiting?.resolve(data.data);
      } else if (data.type === 'audio-error') {
        audio.current.waiting?.reject(new Error(String(data.message || 'renderAudio failed')));
      } else if (data.type === 'started' && modeRef.current === 'page') {
        clearHint();
        startedAt.current = performance.now();
        setElapsed(0);
        setPlaying(true);
        setStatus(null);
      } else if (data.type === 'pressed' && modeRef.current === 'page') {
        setStatus((current) => current || 'Starting…');
      } else if (data.type === 'no-control') {
        clearHint();
        setStatus('This page has no Play control. It plays on its own.');
      }
    };
    window.addEventListener('message', onMessage);
    return () => { window.removeEventListener('message', onMessage); clearHint(); };
  }, [send, fetchSound, playFilm, playPage]);

  useEffect(() => () => {
    stopSource();
    audio.current.ctx?.close();
  }, []);

  // The display clock. For a film it also re-syncs the frame to the sound clock and stops at the end.
  useEffect(() => {
    if (!playing) return undefined;
    // biome-ignore lint/plugin/lint-no-view-interval: Local display clock for the player; no I/O.
    const tick = setInterval(() => {
      if (modeRef.current === 'film') {
        const at = position();
        if (length > 0 && at >= length) { holdAt(length); return; }
        setElapsed(at);
        send('seek', { t: at, playing: true });
        return;
      }
      const seconds = (performance.now() - startedAt.current) / 1000;
      if (length > 0 && seconds >= length) { setElapsed(length); setPlaying(false); return; }
      setElapsed(seconds);
    }, TICK_MS);
    return () => clearInterval(tick);
  }, [playing, length, holdAt, send]);

  const play = useCallback(() => {
    // The AudioContext is made inside the click, so it may sound once the soundtrack is ready.
    const a = audio.current;
    if (!a.ctx) a.ctx = new AudioContext();
    a.ctx.resume();
    if (modeRef.current === 'film') playFilm();
    else if (modeRef.current === 'page') playPage();
    else { wantPlay.current = true; setStatus('Starting…'); }
  }, [playFilm, playPage]);
  const pause = useCallback(() => holdAt(position()), [holdAt]);
  const reload = () => {
    clearHint();
    stopSource();
    modeRef.current = 'loading';
    setMode('loading');
    setPlaying(false);
    setElapsed(0);
    setStatus(null);
    setFrameKey((key) => key + 1);
  };
  const stop = useCallback(reload, []);
  const restart = useCallback(() => {
    if (modeRef.current === 'film') {
      audio.current.offset = 0;
      play();
      return;
    }
    reload();
    playOnLoad.current = true;
  }, [play]);
  const onFrameLoad = useCallback(() => {
    if (!playOnLoad.current) return;
    playOnLoad.current = false;
    wantPlay.current = true;
  }, []);

  return {
    frameRef, frameKey, film: mode === 'film', playing, elapsed, duration: length, status,
    play, pause, stop, restart, onFrameLoad,
  };
}
