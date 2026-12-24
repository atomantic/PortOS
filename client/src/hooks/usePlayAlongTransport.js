/**
 * Shared play-along transport hook for SongBook chord and drum players: owns player mount/teardown,
 * RAF pulse polling, and persisted tempo / count-in / click controls.
 *
 * Mirrors play intent via `playingRef`, recovers from autoplay rejections, and returns `{ playerRef,
 * bpm, setBpm, setBpmPercent, countInBars, setCountInBars, clickEnabled, setClickEnabled, playing,
 * pulse, getPlayhead, toggle, stop, stopIfPlaying }`. Timing-critical edits stop playback rather
 * than re-timing a running schedule, while the click toggle applies live in its own effect. Use
 * when: `useChordPlayer` and `useDrumPlayer`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { CHORD_COUNT_IN_MAX } from '../lib/chordPlayback.js';
import { clampBpm } from '../lib/metronome.js';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage.js';
import { useLocalStorageBool } from './useLocalStorageBool.js';

// Reject missing, blank, boolean, or non-finite input rather than collapsing it
// to 0 — 0 is a legitimate "no count-in" choice, so invalid input must not
// masquerade as it or stop active playback.
function clampCountInBars(value) {
  if (value == null || (typeof value === 'string' && !value.trim()) || typeof value === 'boolean') {
    return null;
  }
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(CHORD_COUNT_IN_MAX, n));
}

function samePulse(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => a[k] === b[k]);
}

/**
 * Shared SongBook play-along transport lifecycle and controls.
 *
 * @param {object} options
 * @param {*} options.source — parsed format data passed to `createPlayer` (re-mounts on identity change).
 * @param {boolean} options.canMount — whether a player instance should be mounted for `source`.
 * @param {boolean} options.canPlay — whether `toggle()` is allowed to start playback.
 * @param {Function} options.createPlayer — `(source, { onEnded }) => player` factory.
 * @param {Function} options.resolvePlayhead — `(schedule, position) => head | null` clock resolver.
 * @param {Function} options.mapPulse — `(head) => pulse` mapper for beat/chord/bar readouts.
 * @param {string|null} options.bpmStorageKey — per-song `safeStorage` key for practice BPM.
 * @param {string} options.clickStorageKey — per-machine `localStorage` key for metronome click.
 * @param {boolean} [options.defaultClickEnabled=false] — default click state when never stored.
 * @param {number} options.writtenTempo — 100% reference BPM for initial/fallback tempo and percents.
 * @param {number} [options.initialCountInBars=1] — initial count-in bars before user edits.
 * @param {string} [options.errorLabel='🎵 Play-along'] — prefix for autoplay failure error logs.
 */
export default function usePlayAlongTransport({
  source,
  canMount,
  canPlay,
  createPlayer,
  resolvePlayhead,
  mapPulse,
  bpmStorageKey,
  clickStorageKey,
  defaultClickEnabled = false,
  writtenTempo,
  initialCountInBars = 1,
  errorLabel = '🎵 Play-along',
}) {
  const [bpm, setBpmState] = useState(writtenTempo);
  const [countInBars, setCountInBarsState] = useState(
    () => clampCountInBars(initialCountInBars) ?? 1,
  );
  const [clickEnabled, setClickEnabled] = useLocalStorageBool(clickStorageKey, defaultClickEnabled);
  const [playing, setPlaying] = useState(false);
  const [pulse, setPulse] = useState(null);

  const playerRef = useRef(null);
  // Intent mirror of `playing`: during a first play the player's own flag only
  // flips after `await ctx.resume()`, so a rapid double-toggle read off the
  // player would start playback twice instead of netting out to a cancel.
  const playingRef = useRef(false);
  const setPlayingBoth = useCallback((v) => {
    playingRef.current = v;
    setPlaying(v);
  }, []);

  // Seed the per-song practice tempo. `null` from safeReadStorage is "never set"
  // — distinct from a stored value — so a fresh song takes its reference tempo.
  useEffect(() => {
    const stored = bpmStorageKey ? clampBpm(safeReadStorage(bpmStorageKey)) : null;
    setBpmState(stored ?? writtenTempo);
  }, [bpmStorageKey, writtenTempo]);

  // One player per source; torn down when the source changes or the host unmounts,
  // so no interval or scheduled audio outlives the view. Settings arrive from the
  // sync effects below, which run right after this one.
  useEffect(() => {
    if (!canMount) {
      playerRef.current = null;
      return undefined;
    }
    const player = createPlayer(source, { onEnded: () => setPlayingBoth(false) });
    playerRef.current = player;
    return () => {
      player.stop();
      playerRef.current = null;
      setPlayingBoth(false);
    };
  }, [source, canMount, createPlayer, setPlayingBoth]);

  // Push shared timing settings into whatever player is mounted. The player's
  // own setters rebuild only while idle, and every timing setter below stops
  // playback first — so this never re-times live audio.
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    player.setBpm(bpm);
    player.setCountIn(countInBars);
  }, [source, canMount, bpm, countInBars]);

  // Click touches no timing, so it gets its own effect rather than joining the
  // timing effect above — folding it in would rebuild the schedule to deliver a
  // one-line assignment.
  useEffect(() => {
    playerRef.current?.setClick(clickEnabled);
  }, [source, canMount, clickEnabled]);

  // Live playhead read off the audio clock. Stable identity when `resolvePlayhead`
  // is a module-level function, so callers can depend on it without restarting
  // their own animation-frame loops.
  const getPlayhead = useCallback(() => {
    const player = playerRef.current;
    if (!player || !playingRef.current) return null;
    return resolvePlayhead(player.schedule(), player.position());
  }, [resolvePlayhead]);

  // Beat/bar/chord readout polled per frame and committed only when it changes.
  useEffect(() => {
    if (!playing || typeof requestAnimationFrame !== 'function') {
      setPulse(null);
      return undefined;
    }
    let raf = requestAnimationFrame(function tick() {
      raf = requestAnimationFrame(tick);
      const head = getPlayhead();
      const next = head ? mapPulse(head) : null;
      setPulse((prev) => (samePulse(prev, next) ? prev : next));
    });
    return () => cancelAnimationFrame(raf);
  }, [playing, getPlayhead, mapPulse]);

  const stop = useCallback(() => {
    playerRef.current?.stop();
    setPlayingBoth(false);
  }, [setPlayingBoth]);

  const toggle = useCallback(() => {
    const player = playerRef.current;
    if (!player) return;
    if (playingRef.current) { stop(); return; }
    // Same gate the Play button carries — an unplayable sheet/chart has nothing
    // to sound, and key bindings must not route around a disabled button.
    if (!canPlay) return;
    setPlayingBoth(true);
    // play() resolves once playback has STARTED; an autoplay-policy failure
    // lands here — reset the button rather than lying "playing".
    Promise.resolve(player.play()).catch((err) => {
      console.error(`${errorLabel} failed to start: ${err.message}`);
      setPlayingBoth(false);
    });
  }, [setPlayingBoth, stop, canPlay, errorLabel]);

  // Timing-critical edits stop playback first; the sync effects above then hand
  // the new value to the now-idle player.
  const stopIfPlaying = useCallback(() => {
    if (playingRef.current) stop();
  }, [stop]);

  const setBpm = useCallback((next) => {
    const clamped = clampBpm(next);
    if (clamped == null) return;
    stopIfPlaying();
    setBpmState(clamped);
    if (bpmStorageKey) safeWriteStorage(bpmStorageKey, String(clamped));
  }, [stopIfPlaying, bpmStorageKey]);

  const setBpmPercent = useCallback((percent) => {
    setBpm(Math.round((writtenTempo * percent) / 100));
  }, [setBpm, writtenTempo]);

  const setCountInBars = useCallback((next) => {
    const clamped = clampCountInBars(next);
    if (clamped == null) return;
    stopIfPlaying();
    setCountInBarsState(clamped);
  }, [stopIfPlaying]);

  return {
    playerRef,
    bpm,
    setBpm,
    setBpmPercent,
    countInBars,
    setCountInBars,
    clickEnabled,
    setClickEnabled,
    playing,
    pulse,
    getPlayhead,
    toggle,
    stop,
    stopIfPlaying,
  };
}
