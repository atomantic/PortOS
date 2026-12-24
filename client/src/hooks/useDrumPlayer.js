/**
 * Drum play-along transport for a SongBook `drum` chart (#3115): parses the chart
 * (`lib/drumNotation.js`), owns one `createDrumPlayer` per chart plus the practice settings and the
 * sheet playhead.
 *
 * Returns `{ chart, barCount, writtenTempo, bpm, setBpm, setBpmPercent, countInBars, setCountInBars,
 * loopEnabled, setLoopEnabled, loopFrom, loopTo, setLoopRange, clickEnabled, setClickEnabled,
 * clickVolume, setClickVolume, kitId, setKitId, playing, activeStep, currentBar, toggle, stop }`. The
 * practice tempo persists per song in `safeStorage` (never into the record) while the selected kit
 * (`songbook:drumKit`), the click toggle (`songbook:drumClick`) and the click level
 * (`songbook:drumClickVolume`) persist per MACHINE; a timing-critical edit (tempo / count-in / loop)
 * STOPS playback rather than re-timing already-scheduled audio, while the click toggle, the click
 * level and the kit swap apply live (raising the level off silence also unmutes, so the slider is
 * never a dead control); the player + its interval + scheduled hits tear down on stop, chart change
 * and unmount. Use when: The SongBook viewer and snapshot-based drum previews. Don't hand-wire
 * `createDrumPlayer` + BPM persistence + playhead state again.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseDrumChart, chartHasMusic } from '../lib/drumNotation.js';
import {
  createDrumPlayer, resolveLoopRange, resolvePlayhead,
  clampClickVolume, DEFAULT_CLICK_VOLUME,
} from '../lib/drumPlayback.js';
import { resolveDrumKit } from '../lib/drumKits.js';
import { clampBpm } from '../lib/metronome.js';
import { useLocalStoragePersisted } from './useLocalStorageBool.js';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage.js';
import usePlayAlongTransport from './usePlayAlongTransport.js';

// The selected kit is global to the machine (see the `kitId` state below).
const KIT_STORAGE_KEY = 'songbook:drumKit';
// So is the metronome level (see the header note).
const CLICK_VOLUME_STORAGE_KEY = 'songbook:drumClickVolume';

/**
 * Drum play-along transport for a SongBook `drum` chart (#3115) — React wrapper
 * over `lib/drumPlayback.js`. Owns the player lifecycle, the practice settings
 * (tempo / count-in / loop range / click on-off and level) and the playback
 * position, so `SongBookViewer` only renders controls.
 *
 * Practice tempo is a PER-MACHINE preference, not synced content: it persists to
 * `safeStorage` under the song id (exactly like the viewer's transpose offset)
 * and is never written into the record. The metronome — both its on/off and its
 * level — is the same kind of preference but global to the MACHINE: the click is
 * a reference pulse you balance against your own playing, not a property of any
 * one song.
 *
 * A timing-critical edit (tempo, count-in, loop range) while playing STOPS
 * playback rather than re-timing a running schedule — already-scheduled audio
 * can't be moved, so a live rebase would desync the position from what you hear.
 * The user presses play again at the new setting. The click toggle, the click
 * level and the kit selection are the exceptions: they gate or scale FUTURE
 * scheduling only, so they apply live.
 *
 * Settings live in state AND are pushed into the player by a sync effect, so the
 * order the seeding effects happen to run in can't leave the player holding a
 * stale tempo (the per-song stored tempo lands after the player is created).
 *
 * POSITION COMES FROM THE AUDIO CLOCK, never from the player's `onStep` event
 * callback — see `resolvePlayhead`. Two consumers, two rates:
 * - `getPlayhead()` is a stable on-demand read for the sheet's own animation
 *   frame loop (a continuous line can't go through React state 8×/second);
 * - `pulse` is the same position quantized to `{ bar, beat, countingIn }` for
 *   the transport's readout, polled per frame but only ever committed to state
 *   when the beat actually turns over — so the whole page re-renders on beats,
 *   not on steps.
 *
 * The player, its interval and its scheduled audio are torn down on stop, on a
 * chart/song change, and on unmount — nothing survives the view.
 *
 * @param {string} text — the raw drum-chart source.
 * @param {{ songId?: string, initialSettings?: object }} [options] — `songId`
 *   keys the persisted tempo; `initialSettings` seeds a second transport that
 *   should inherit the first transport's count-in and loop configuration.
 */
export default function useDrumPlayer(text, { songId, initialSettings } = {}) {
  const chart = useMemo(() => parseDrumChart(text), [text]);
  const barCount = chart.bars.length;
  // Bars can parse while every cell is a rest — there'd be nothing to hear, so
  // the transport gates Play on real hits rather than on the bar count.
  const hasMusic = useMemo(() => chartHasMusic(chart), [chart]);
  // The chart's own `tempo:` marking — the 100% reference for the percent buttons.
  const writtenTempo = clampBpm(chart.tempo) ?? 90;
  const beatsPerBar = chart.time?.beats || 4;
  const subdivision = chart.subdivision || 1;

  const storageKey = songId ? `songbook:drumBpm:${songId}` : null;
  const initialLoop = resolveLoopRange(
    barCount,
    initialSettings?.loopEnabled
      ? { from: initialSettings.loopFrom, to: initialSettings.loopTo }
      : null,
  );
  const [loopEnabled, setLoopEnabledState] = useState(!!initialSettings?.loopEnabled);
  const [loopFrom, setLoopFromState] = useState(initialLoop?.from ?? 1);
  const [loopTo, setLoopToState] = useState(initialLoop?.to ?? Math.max(1, barCount));
  // How loud the click sits over the kit. `parse` only runs on a value that was
  // really stored, and `clampClickVolume` returns null for a garbled one — which
  // together keep "never chosen" (→ full) distinct from a stored 0 (→ silent).
  const [clickVolume, setClickVolumeState] = useLocalStoragePersisted(
    CLICK_VOLUME_STORAGE_KEY,
    DEFAULT_CLICK_VOLUME,
    { parse: (raw) => clampClickVolume(raw) ?? DEFAULT_CLICK_VOLUME },
  );
  // Which synth kit sounds the chart (909 / 808 / acoustic). Like the metronome
  // it's a taste setting global to the MACHINE, not per song — and it changes no
  // timing, so unlike the tempo/loop settings it applies without stopping
  // playback. `resolveDrumKit` normalizes a missing or stale stored id.
  const [kitId, setKitIdState] = useState(() => resolveDrumKit(safeReadStorage(KIT_STORAGE_KEY)).id);

  const mapDrumPulse = useCallback((head) => (head.countIn
    ? { bar: null, beat: head.beat, countingIn: true }
    : { bar: head.bar, beat: Math.floor(head.stepFloat / subdivision) + 1, countingIn: false }
  ), [subdivision]);

  // The click is a play-along METRONOME, so it defaults on — practising a groove
  // against no pulse is the unusual case.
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
    source: chart,
    canMount: barCount > 0,
    canPlay: hasMusic,
    createPlayer: createDrumPlayer,
    resolvePlayhead,
    mapPulse: mapDrumPulse,
    bpmStorageKey: storageKey,
    clickStorageKey: 'songbook:drumClick',
    defaultClickEnabled: true,
    writtenTempo,
    initialCountInBars: initialSettings?.countInBars,
    errorLabel: '🥁 Drum play-along',
  });

  // A later chart change invalidates the loop range. The initial bar count is
  // already represented by the state initializers above, including any range
  // inherited by an edit preview.
  const previousBarCountRef = useRef(barCount);
  useEffect(() => {
    if (previousBarCountRef.current === barCount) return;
    previousBarCountRef.current = barCount;
    setLoopFromState(1);
    setLoopToState(Math.max(1, barCount));
  }, [barCount]);

  // Push drum-specific timing (loop range) after the shared mount effect creates
  // the player.
  useEffect(() => {
    playerRef.current?.setLoop(loopEnabled ? { from: loopFrom, to: loopTo } : null);
  }, [chart, barCount, loopEnabled, loopFrom, loopTo, playerRef]);

  // Live settings that touch no timing get their OWN effect rather than joining
  // the timing effect above, so toggling them never rebuilds the schedule.
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    player.setClickVolume(clickVolume);
    player.setKit(kitId);
  }, [chart, barCount, clickVolume, kitId, playerRef]);

  // Kit swaps affect no timing, so playback keeps running — the sync effect above
  // hands the new kit to the live player and the next scheduled hit uses it.
  const setKitId = useCallback((next) => {
    const id = resolveDrumKit(next).id;
    setKitIdState(id);
    safeWriteStorage(KIT_STORAGE_KEY, id);
  }, []);

  // Metronome level. Like the kit it changes no timing, so playback keeps
  // running and the live-settings effect above hands it to the sounding player.
  //
  // Raising it off silence UNMUTES: reaching for the level is an intent to hear
  // the click, and a slider that moves while the mute button holds it silent is
  // the "I adjusted it and nothing happened" bug. The reverse is deliberately
  // NOT wired — dragging to zero leaves the toggle alone, so unmuting later
  // can't come back silent.
  const setClickVolume = useCallback((next) => {
    const level = clampClickVolume(next);
    if (level == null) return;
    setClickVolumeState(level); // persists as a side effect
    // Guarded so a drag doesn't re-write the toggle's storage on every frame.
    if (level > 0 && !clickEnabled) setClickEnabled(true);
  }, [clickEnabled, setClickEnabled, setClickVolumeState]);

  const setLoopEnabled = useCallback((enabled) => {
    stopIfPlaying();
    setLoopEnabledState(!!enabled);
  }, [stopIfPlaying]);

  // Clamped against the real bar count so the two selects can't describe a range
  // the chart doesn't have.
  const setLoopRange = useCallback((from, to) => {
    const range = resolveLoopRange(barCount, { from, to }) || { from: 1, to: Math.max(1, barCount) };
    stopIfPlaying();
    setLoopFromState(range.from);
    setLoopToState(range.to);
  }, [barCount, stopIfPlaying]);

  // The bar the `[` / `]` loop-endpoint shortcuts act on: the playhead's bar
  // while playing, else the current loop start.
  const currentBar = pulse?.bar || loopFrom;

  return {
    chart,
    barCount,
    hasMusic,
    writtenTempo,
    beatsPerBar,
    bpm,
    setBpm,
    setBpmPercent,
    countInBars,
    setCountInBars,
    loopEnabled,
    setLoopEnabled,
    loopFrom,
    loopTo,
    setLoopRange,
    clickEnabled,
    setClickEnabled,
    clickVolume,
    setClickVolume,
    kitId,
    setKitId,
    playing,
    pulse,
    currentBar,
    getPlayhead,
    toggle,
    stop,
  };
}
