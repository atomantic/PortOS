/**
 * Chord-sheet play-along transport for SongBook tab/chordpro sheets: parses transposed text, owns a
 * chord player and persisted tempo and beats-per-chord settings.
 *
 * Chord-sheet play-along transport for a SongBook `tab`/`chordpro` sheet (#4104) — the chord
 * counterpart of `useDrumPlayer`: parses the (already-transposed) text, owns one `createChordPlayer`,
 * the practice settings (tempo + beats-per-chord persisted per song, count-in, machine-global click)
 * and the sounding-chord highlight read off the audio clock. Returns `{ chordCount, hasChords,
 * writtenTempo, bpm, setBpm, setBpmPercent, beatsPerBar, setBeatsPerBar, countInBars, setCountInBars,
 * clickEnabled, setClickEnabled, playing, pulse, sounding, getPlayhead, toggle, stop }`. Timing edits
 * stop playback rather than re-time a running schedule. Use when: `<ChordTransportBar>` +
 * `<ChordPreview>` (SongBook viewer/editor/importer).
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { parseTabSheet } from '../lib/tabNotation.js';
import {
  buildChordSchedule, createChordPlayer, resolveChordPlayhead, sheetChordOccurrences,
  DEFAULT_CHORD_TEMPO, DEFAULT_CHORD_BEATS_PER_BAR, CHORD_BEATS_MIN, CHORD_BEATS_MAX,
} from '../lib/chordPlayback.js';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage.js';
import usePlayAlongTransport from './usePlayAlongTransport.js';

const mapChordPulse = (head) => ({
  index: head.countIn ? null : head.index,
  beat: head.beat,
  countingIn: !!head.countIn,
});

/**
 * Chord-sheet play-along transport for a SongBook `tab` / `chordpro` sheet
 * (#4104) — the React wrapper over `lib/chordPlayback.js`, and the chord-sheet
 * counterpart of `useDrumPlayer`. Owns the player lifecycle, the practice
 * settings (tempo / beats-per-chord / count-in / click) and the sounding-chord
 * highlight, so a host only renders controls.
 *
 * Practice tempo and beats-per-chord are PER-SONG, per-machine preferences (a
 * chord sheet carries no tempo of its own, and how long a chord is held is a
 * reading of the sheet rather than a property of it) — they persist to
 * `safeStorage` under the song id, exactly like the viewer's transpose offset,
 * and are never written into the record. The click is global to the machine: a
 * reference pulse you balance against your own playing, not a song property.
 *
 * A timing-critical edit (tempo, beats-per-chord, count-in) while playing STOPS
 * playback rather than re-timing a running schedule — already-scheduled audio
 * can't be moved. The click toggle is the exception: it gates future scheduling
 * only, so it applies live.
 *
 * THE HIGHLIGHT COMES FROM THE AUDIO CLOCK, not the player's `onChord` callback
 * — an event callback stands still through the count-in and cannot say WHERE in
 * a chord you are. One animation-frame loop polls the clock and commits to state
 * only when the sounding chord (or the beat) actually turns over, so the page
 * re-renders on chord changes rather than 60×/second.
 *
 * @param {string} text — the sheet source, already transposed by the caller.
 * @param {{ songId?: string }} [options] — `songId` keys the persisted settings.
 */
export default function useChordPlayer(text, { songId } = {}) {
  const { lines } = useMemo(() => parseTabSheet(text), [text]);
  const occurrences = useMemo(() => sheetChordOccurrences(lines), [lines]);
  const chordCount = occurrences.length;
  // A sheet can hold chord tokens that none of them voice ("N.C." alone) — Play
  // gates on something actually sounding, not on the token count.
  const hasChords = useMemo(
    () => buildChordSchedule(lines).events.some((ev) => !ev.rest),
    [lines],
  );

  const bpmKey = songId ? `songbook:chordBpm:${songId}` : null;
  const beatsKey = songId ? `songbook:chordBeats:${songId}` : null;

  const [beatsPerBar, setBeatsPerBarState] = useState(DEFAULT_CHORD_BEATS_PER_BAR);

  // Off by default: a strummed backing already lands on its own downbeats, so a
  // click over it is the deliberate choice rather than the resting state.
  const {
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
  } = usePlayAlongTransport({
    source: lines,
    canMount: chordCount > 0,
    canPlay: hasChords,
    createPlayer: createChordPlayer,
    resolvePlayhead: resolveChordPlayhead,
    mapPulse: mapChordPulse,
    bpmStorageKey: bpmKey,
    clickStorageKey: 'songbook:chordClick',
    defaultClickEnabled: false,
    writtenTempo: DEFAULT_CHORD_TEMPO,
    errorLabel: '🎸 Chord play-along',
  });

  // Seed per-song beats-per-chord. `null` (never set) must not reach Number(),
  // which would turn it into a 0 that then has to be rescued by the range check
  // — the sentinel is tested for explicitly instead.
  useEffect(() => {
    const raw = beatsKey ? safeReadStorage(beatsKey) : null;
    const stored = raw == null ? null : Number(raw);
    setBeatsPerBarState(
      stored != null && Number.isFinite(stored) && stored >= CHORD_BEATS_MIN && stored <= CHORD_BEATS_MAX
        ? Math.trunc(stored)
        : DEFAULT_CHORD_BEATS_PER_BAR,
    );
  }, [beatsKey]);

  // Push chord-specific timing after the shared mount effect creates the player.
  useEffect(() => {
    playerRef.current?.setBeatsPerBar(beatsPerBar);
  }, [lines, chordCount, beatsPerBar, playerRef]);

  // Which sheet token to light. `null` while counting in and while stopped — a
  // stale highlight left on the last chord reads as "still playing".
  const sounding = useMemo(() => {
    if (!playing || pulse?.index == null) return null;
    const occurrence = occurrences[pulse.index];
    return occurrence ? { index: pulse.index, ...occurrence } : null;
  }, [playing, pulse?.index, occurrences]);

  const setBeatsPerBar = useCallback((next) => {
    const n = Math.trunc(Number(next));
    if (!Number.isFinite(n) || n < CHORD_BEATS_MIN || n > CHORD_BEATS_MAX) return;
    stopIfPlaying();
    setBeatsPerBarState(n);
    if (beatsKey) safeWriteStorage(beatsKey, String(n));
  }, [stopIfPlaying, beatsKey]);

  return {
    chordCount,
    hasChords,
    writtenTempo: DEFAULT_CHORD_TEMPO,
    bpm,
    setBpm,
    setBpmPercent,
    beatsPerBar,
    setBeatsPerBar,
    countInBars,
    setCountInBars,
    clickEnabled,
    setClickEnabled,
    playing,
    pulse,
    sounding,
    getPlayhead,
    toggle,
    stop,
  };
}
