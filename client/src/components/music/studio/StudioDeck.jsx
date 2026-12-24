/**
 * StudioDeck — the player of the music studio: transport, intensity, a
 * ridgeline spectrum with an output meter, and one color-coded lane per
 * track with its level fader. Shared by every code music engine.
 *
 * The deck is engine-agnostic. It reads a score preview
 * (`{ bpm, bars, seconds, tracks, events }`), optional rendered lane
 * waveforms (`peaks`, min/max pairs per track), and a `controls` object
 * (`start, stop, pause, resume, seek, position, loops, analyser,
 * setIntensity, intensity, setTrackLevel, trackPeaks`); every control is
 * optional, and a missing one hides or disables its part. Lane colors come
 * from `studioColor`, the same source the editor uses for sections.
 *
 * A lane whose track reports the bars it plays in (`windows`) shows them as
 * shaded regions. With `onEditWindows` and `canEditWindows(name)`, a region
 * can be dragged to another bar and its edges dragged to make it longer or
 * shorter; the host writes the result into the song's code.
 *
 * An engine with no score (a live-coded pattern, a rendered audio file)
 * passes `timeline` instead: `{ seconds, lanes: [{ name, peaks, live? }] }`.
 * The ruler then counts seconds, and a `live` lane is redrawn every frame
 * from a peaks array its owner keeps writing into.
 *
 * A host that also moves the song itself (the DAW's timeline) counts those moves
 * in `positionRevision`, so a stopped or paused readout follows them.
 *
 * The three cards are direct children of a `display: contents` root so the
 * host grid can place them around the editor (transport above it on a
 * phone, the whole deck beside it on a wide screen).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import useKeyCapture from '../../../hooks/useKeyCapture';
import { noPointerFocusSurfaceProps } from '../../../lib/a11yKeyboard.js';
import { formatDurationSec, formatTimecode } from '../../../lib/formatters';
import { Loader2, Pause, Play, Square } from '../../icons';
import { GHOST_BTN, PRIMARY_BTN } from '../designerStyles';
import {
  SCORE_DEFAULT_INTENSITY as DEFAULT_INTENSITY,
  clampScoreIntensity as clampIntensity,
  readScorePreview,
  barTime,
  scoreBarAt as barAt,
  mixGroups,
  scoreSeekSeconds as seekSeconds,
} from './scoreLanes';
import { decibelLevel, drawLane, drawRidgeline, fitCanvas, spectrumBands, spectrumPosition } from './studioCanvas';
import { studioColor } from './studioCode';
import { dragTrackWindow } from './trackWindows';

const CARD = 'min-w-0 rounded-lg border border-port-border bg-port-card p-3';
const STAT_LABEL = 'text-[10px] uppercase tracking-wider text-gray-500';
const SPECTRUM_BANDS = 56;
const SPECTRUM_ROWS = 22;
const SPECTRUM_STEP_MS = 60;
const FREQ_MARKS = [[63, '63'], [250, '250'], [1000, '1K'], [4000, '4K']];
const METER_FLOOR_DB = -48;

const clockOf = (controls) => ({
  position: controls?.position?.() ?? 0,
  loops: controls?.loops?.() ?? 0,
});

const themeColor = (element, name, fallback) => {
  const value = globalThis.getComputedStyle?.(element)?.getPropertyValue(name)?.trim();
  return value ? `rgb(${value})` : fallback;
};

function Stat({ label, name, children }) {
  return (
    <div className="min-w-0">
      <div className={STAT_LABEL}>{label}</div>
      <div role="group" aria-label={name} className="truncate font-mono text-sm tabular-nums text-gray-200">{children}</div>
    </div>
  );
}

function LaneCanvas({ peaks, events, seconds, color, live = false }) {
  const canvasRef = useRef(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    const draw = () => {
      const ctx = fitCanvas(canvas);
      if (ctx) drawLane(ctx, { peaks, events, seconds, color });
    };
    draw();
    if (live) {
      let frame = 0;
      const tick = () => {
        draw();
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(frame);
    }
    if (typeof ResizeObserver !== 'function' || !canvas) return undefined;
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [peaks, events, seconds, color, live]);
  return <canvas ref={canvasRef} role="presentation" className="block h-full w-full" />;
}

const DRAG_SLOP_PX = 4;

/**
 * The bars a track plays in, as shaded regions over its lane. When `onEdit`
 * is set, dragging a region moves it and dragging an edge resizes it, in
 * whole bars; the lane shows the result while dragging and `onEdit(windows)`
 * fires once on release. A press that does not move stays a click on the lane.
 */
function LaneRegions({ name, windows, bars, color, onEdit }) {
  const [drag, setDrag] = useState(null); // { index, mode, startX, width, windows, moved }
  const draggedRef = useRef(false);
  const shown = drag ? drag.windows : windows;
  const editable = typeof onEdit === 'function';

  const begin = (index, mode) => (event) => {
    // A finger on the region itself scrolls the page; the edge handles are the touch targets.
    if (!editable || event.button > 0 || (mode === 'move' && event.pointerType === 'touch')) return;
    const lane = event.currentTarget.closest('[data-regions]');
    const width = lane?.getBoundingClientRect().width || 0;
    if (!width) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.stopPropagation();
    draggedRef.current = false;
    setDrag({ index, mode, startX: event.clientX, width, windows, moved: false });
  };
  const move = (event) => {
    if (!drag) return;
    const distance = event.clientX - drag.startX;
    if (!drag.moved && Math.abs(distance) < DRAG_SLOP_PX) return;
    setDrag({ ...drag, moved: true, windows: dragTrackWindow(windows, drag.index, drag.mode, (distance / drag.width) * bars, bars) });
  };
  const end = () => {
    if (!drag) return;
    draggedRef.current = drag.moved;
    if (drag.moved && drag.windows !== windows) onEdit(drag.windows);
    setDrag(null);
  };
  // The click that ends a drag must not also seek the lane. It arrives after the release cleared the drag, hence the ref.
  const swallowDragClick = (event) => {
    if (draggedRef.current) event.stopPropagation();
    draggedRef.current = false;
  };
  const handle = 'absolute inset-y-0 w-2 touch-none cursor-ew-resize pointer-coarse:w-4';

  return (
    <div data-regions={name} className="pointer-events-none absolute inset-0">
      {shown.map(([from, to], index) => (
        <div
          key={index}
          data-region={index}
          title={editable ? `Bars ${from + 1} to ${to}: drag to move, drag an edge to resize` : undefined}
          onPointerDown={begin(index, 'move')}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={() => setDrag(null)}
          onClickCapture={swallowDragClick}
          className={`absolute inset-y-0 rounded-sm border-x ${editable ? 'pointer-events-auto cursor-grab active:cursor-grabbing' : ''}`}
          style={{
            left: `${(Math.max(0, from) / bars) * 100}%`,
            width: `${((Math.min(bars, to) - Math.max(0, from)) / bars) * 100}%`,
            borderColor: color,
            backgroundColor: `color-mix(in srgb, ${color} 14%, transparent)`,
          }}
        >
          {editable && (
            <>
              <span data-edge="start" onPointerDown={begin(index, 'start')} className={`${handle} left-0`} />
              <span data-edge="end" onPointerDown={begin(index, 'end')} className={`${handle} right-0`} />
            </>
          )}
        </div>
      ))}
    </div>
  );
}

function Spectrum({ analyser, active }) {
  const canvasRef = useRef(null);
  const meterRef = useRef(null);
  const dbRef = useRef(null);
  const sampleRate = analyser?.context?.sampleRate || 44100;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!analyser || !active || !canvas || typeof analyser.getByteFrequencyData !== 'function') return undefined;
    const decibels = typeof analyser.getFloatFrequencyData === 'function';
    const bins = new (decibels ? Float32Array : Uint8Array)(analyser.frequencyBinCount || 0);
    const wave = typeof analyser.getFloatTimeDomainData === 'function' ? new Float32Array(analyser.fftSize || 2048) : null;
    const rows = [];
    const line = themeColor(canvas, '--port-accent', '#a78bfa');
    let frame = 0;
    let last = 0;
    let held = METER_FLOOR_DB;
    let ceiling = 0.2;
    const draw = (now) => {
      frame = requestAnimationFrame(draw);
      if (now - last < SPECTRUM_STEP_MS || !bins.length) return;
      last = now;
      if (decibels) analyser.getFloatFrequencyData(bins);
      else analyser.getByteFrequencyData(bins);
      const row = rows.length >= SPECTRUM_ROWS ? rows.pop() : new Float32Array(SPECTRUM_BANDS);
      spectrumBands(bins, sampleRate, SPECTRUM_BANDS, row, decibels ? decibelLevel : undefined);
      // Follow the song's own loudness so a quiet intro still draws a readable ridge.
      let top = 0;
      for (let i = 0; i < row.length; i += 1) top = Math.max(top, row[i]);
      ceiling = Math.max(top, ceiling * 0.99, 0.2);
      for (let i = 0; i < row.length; i += 1) row[i] = Math.min(1, row[i] / ceiling);
      rows.unshift(row);
      const ctx = fitCanvas(canvas);
      if (ctx) drawRidgeline(ctx, rows, { line });
      if (wave && meterRef.current) {
        analyser.getFloatTimeDomainData(wave);
        let peak = 0;
        for (let i = 0; i < wave.length; i += 1) peak = Math.max(peak, Math.abs(wave[i]));
        const db = peak > 0 ? Math.max(METER_FLOOR_DB, 20 * Math.log10(peak)) : METER_FLOOR_DB;
        held = Math.max(db, held - 1.5);
        meterRef.current.style.height = `${Math.max(0, Math.min(100, (1 - held / METER_FLOOR_DB) * 100))}%`;
        if (dbRef.current) dbRef.current.textContent = held <= METER_FLOOR_DB ? '-∞' : held.toFixed(1);
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [analyser, active, sampleRate]);

  return (
    <div className="flex items-stretch gap-3">
      <div className="min-w-0 flex-1">
        <canvas ref={canvasRef} role="img" aria-label="Live spectrum" className="block h-28 w-full @md:h-36" />
        <div aria-hidden="true" className="relative mt-1 h-3 font-mono text-[10px] text-gray-500">
          {FREQ_MARKS.map(([hz, label]) => (
            <span key={hz} className="absolute -translate-x-1/2" style={{ left: `${spectrumPosition(hz, sampleRate) * 100}%` }}>{label}</span>
          ))}
        </div>
      </div>
      <div className="flex w-9 shrink-0 flex-col items-center gap-1">
        <span className={STAT_LABEL}>Out</span>
        <div className="relative w-2 flex-1 overflow-hidden rounded-full bg-port-border">
          <span ref={meterRef} className="absolute inset-x-0 bottom-0 rounded-full bg-port-accent" style={{ height: '0%' }} />
        </div>
        <span ref={dbRef} role="group" aria-label="Output level in decibels" className="font-mono text-[10px] tabular-nums text-gray-400">-∞</span>
      </div>
    </div>
  );
}

/** A timeline read as a preview: each second is one ruler step and every lane is always awake. */
function timelinePreview(timeline) {
  const seconds = Number(timeline?.seconds);
  const lanes = Array.isArray(timeline?.lanes) ? timeline.lanes : [];
  if (!(seconds > 0)) return null;
  const bpm = Number.isFinite(timeline?.bpm) && timeline.bpm > 0 ? timeline.bpm : null;
  const bars = Number.isFinite(timeline?.bars) && timeline.bars > 0 ? Math.round(timeline.bars) : null;
  return {
    readable: true,
    timed: !bars,
    hasIntensity: false,
    bpm,
    bars,
    barCount: bars ?? Math.max(1, Math.ceil(seconds)),
    seconds,
    barSeconds: bars ? seconds / bars : 1,
    lanes: lanes.map((lane, trackIndex) => ({ name: String(lane?.name || `lane ${trackIndex + 1}`), trackIndex, intensity: null })),
  };
}

function seekRatio(event) {
  const rect = event.currentTarget.getBoundingClientRect();
  if (!rect.width) return 0;
  return (event.clientX - rect.left) / rect.width;
}

export default function StudioDeck({
  score = null,
  peaks = null,
  timeline = null,
  error = '',
  warning = '',
  playing = false,
  paused = false,
  busy = false,
  canPlay = true,
  controls,
  engineInfo = '',
  playingLabel = 'Pause',
  canStop = null,
  onEditWindows = null,
  canEditWindows = null,
  onLocate = null,
  visual = false,
  onLoop = null,
  compact = false,
  hideLanes = false,
  positionRevision = 0,
}) {
  const preview = useMemo(() => {
    const read = readScorePreview(score);
    return read.readable ? read : timelinePreview(timeline) || read;
  }, [score, timeline]);
  const laneEvents = useMemo(() => {
    const events = Array.isArray(score?.events) ? score.events : [];
    return preview.lanes.map((lane) => events.filter((event) => event?.track === lane.trackIndex));
  }, [score, preview]);
  const [clock, setClock] = useState(() => clockOf(controls));
  const [intensity, setIntensity] = useState(() => clampIntensity(controls?.intensity?.()));
  const [levels, setLevels] = useState({});
  const [snapshot, setSnapshot] = useState(null);
  const hasScore = !!score;
  useEffect(() => {
    const mix = hasScore && controls?.mix?.();
    if (mix) {
      setIntensity(mix.intensity);
      setLevels(mix.levels);
    }
  }, [controls, hasScore]);
  const recall = () => {
    if (!snapshot) return;
    setSnapshot(controls.mix());
    setIntensity(snapshot.intensity);
    controls.setIntensity(snapshot.intensity);
    setLevels(snapshot.levels);
    for (const { name } of preview.lanes) controls.setTrackLevel(name, Object.hasOwn(snapshot.levels, name) ? snapshot.levels[name] : 1);
  };
  const [muted, setMuted] = useState([]);
  const [solo, setSolo] = useState([]);
  const [soloGroups, soloGroup] = useState([]);
  const [muteGroups, muteGroup] = useState([]);
  const groups = useMemo(() => mixGroups(score), [score]);
  const [range, setRange] = useState(null);
  const [spectrum, setSpectrum] = useState(true);
  const dragStart = useRef(null);
  const suppressClick = useRef(false);
  const loop = range && range[1] <= preview.barCount ? range : null;
  const canLoop = !!controls?.setLoop && preview.readable && !preview.timed;
  const toggle = (set, name) => set((old) => old.includes(name) ? old.filter((n) => n !== name) : [...old, name]);
  useEffect(() => {
    if (range && !loop) setRange(null);
    controls?.setLoop?.(loop);
    onLoop?.(loop);
  }, [controls, loop, range, onLoop]);
  useEffect(() => {
    if (!controls?.setSilent) return;
    const names = preview.lanes.map((lane) => lane.name);
    const solos = solo.filter((name) => names.includes(name));
    const excluded = new Set(muted);
    for (const { index, members } of groups) {
      if (soloGroups.includes(index)) solos.push(...members);
      if (muteGroups.includes(index)) for (const name of members) excluded.add(name);
    }
    controls.setSilent(names.filter((name) => excluded.has(name) || (solos.length && !solos.includes(name))));
  }, [controls, preview, muted, solo, groups, soloGroups, muteGroups]);
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const lanesRef = useRef(null);
  const playRef = useRef(null);

  useEffect(() => {
    if (!playing) return undefined;
    let frame = 0;
    const tick = () => {
      const next = clockOf(controlsRef.current);
      setClock((prev) => (prev.position === next.position && prev.loops === next.loops ? prev : next));
      // Live lane meters are written straight to the dots: no React work per frame.
      const live = controlsRef.current?.trackPeaks?.();
      if (live && lanesRef.current) {
        lanesRef.current.querySelectorAll('[data-meter]').forEach((dot) => {
          const level = live[Number(dot.dataset.meter)] || 0;
          dot.style.transform = `scale(${1 + Math.min(1, Math.sqrt(level) * 1.4)})`;
        });
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  // A stopped player reports position 0: show it rather than the last frame seen.
  useEffect(() => {
    if (!playing && !paused) setClock(clockOf(controlsRef.current));
  }, [playing, paused]);

  useEffect(() => {
    if (positionRevision) setClock(clockOf(controlsRef.current));
  }, [positionRevision]);

  const timeAt = (index) => barTime(preview, index);
  const seekTo = (seconds) => {
    if (loop && (seconds < timeAt(loop[0]) || seconds >= timeAt(loop[1]))) {
      setRange(null);
      controlsRef.current?.setLoop?.(null);
    }
    setClock((prev) => ({ ...prev, position: seconds }));
    controlsRef.current?.seek?.(seconds);
  };
  const rulerBar = (event) => barAt(preview, seekSeconds(preview, seekRatio(event)));
  const selectLoop = (start, end) => {
    setRange([start, end]);
    setClock((prev) => ({ ...prev, position: timeAt(start) }));
    controls?.setLoop?.([start, end]);
    controls?.seek?.(timeAt(start));
  };
  const seekFromEvent = (event) => {
    if (suppressClick.current && event.currentTarget.getAttribute('aria-label') === 'Song ruler') {
      suppressClick.current = false;
      return;
    }
    seekTo(seekSeconds(preview, seekRatio(event)));
  };

  const bar = preview.readable ? barAt(preview, clock.position) : 0;
  const beatsPerBar = score?.meters?.[bar] ?? (preview.readable ? Math.max(1, Math.round((preview.barSeconds * preview.bpm) / 60)) : 4);
  const beat = preview.readable
    ? Math.min(beatsPerBar, Math.floor(((clock.position - timeAt(bar)) / (timeAt(bar + 1) - timeAt(bar))) * beatsPerBar) + 1)
    : 1;
  const playhead = preview.readable && preview.seconds
    ? `${Math.min(100, Math.max(0, (clock.position / preview.seconds) * 100))}%`
    : '0%';

  const seekOneBar = (step) => {
    if (!preview.readable) return;
    const next = Math.min(preview.barCount - 1, Math.max(0, bar + step));
    seekTo(timeAt(next));
  };

  const onSeekKeyDown = (event) => {
    if (event.key === 'Home') {
      event.preventDefault();
      seekTo(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      seekTo(timeAt(preview.barCount - 1));
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      seekOneBar(event.key === 'ArrowRight' ? 1 : -1);
    }
  };

  const togglePlay = () => {
    // An engine that cannot pause restarts instead: its button says so through `playingLabel`.
    if (playing) (controlsRef.current?.pause ?? controlsRef.current?.start)?.();
    else if (paused) controlsRef.current?.resume?.();
    else controlsRef.current?.start?.();
  };

  useKeyCapture({
    enabled: true,
    onKeyDown: (event) => {
      if (event.key === ' ' || event.code === 'Space') {
        // Claim Space only when it does something here: an empty or unready deck must leave it
        // to the app-wide handlers (push-to-talk).
        if (busy || !(playing || paused || canPlay)) return false;
        togglePlay();
        return true;
      }
      if (!preview.readable || !controlsRef.current?.seek) return false;
      if (canLoop && event.key === 'l' && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (loop) setRange(null);
        else selectLoop(bar, Math.min(bar + 4, preview.barCount));
        return true;
      }
      if (event.key === 'Home') {
        seekTo(0);
        return true;
      }
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        seekOneBar(event.key === 'ArrowRight' ? 1 : -1);
        return true;
      }
      return false;
    },
  });

  const seekable = typeof controls?.seek === 'function';
  const sliderProps = seekable
    ? {
      role: 'slider',
      'aria-valuemin': 0,
      'aria-valuemax': Math.max(0, preview.barCount - 1),
      'aria-valuenow': bar,
      'aria-valuetext': preview.timed ? formatDurationSec(timeAt(bar)) : `Bar ${bar + 1}`,
      tabIndex: 0,
      onClick: seekFromEvent,
      onKeyDown: onSeekKeyDown,
    }
    : { role: 'img' };
  const seekClass = seekable ? 'cursor-pointer' : '';
  const hasLevels = typeof controls?.setTrackLevel === 'function';
  const rulerStep = [1, 2, 4, 8, 15, 30, 60, 120].find((step) => preview.barCount / step <= 12) ?? 300;
  const analyser = typeof controls?.analyser === 'function' ? controls.analyser() : null;
  const laneGrid = 'grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-x-2 @md:grid-cols-[13rem_minmax(0,1fr)]';

  const sectionCard = compact
    ? 'min-w-0 border-b border-port-border/60 pb-2.5 last:border-b-0 last:pb-0'
    : CARD;

  return (
    <div role="region" aria-label="Song player" className={compact ? 'space-y-2.5' : 'contents'} {...noPointerFocusSurfaceProps}>
      <section data-deck="transport" className={`${sectionCard} order-1 ${compact ? 'space-y-2' : 'space-y-3'} @4xl:order-none`}>
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
          <Stat label="BPM" name="Tempo">{preview.bpm ? Math.round(score?.tempos?.[bar] ?? preview.bpm) : '—'}</Stat>
          <Stat label="Bars" name="Bar count">{preview.readable && !preview.timed ? preview.barCount : '—'}</Stat>
          <Stat label="Length" name="Song length">{preview.seconds ? formatDurationSec(preview.seconds) : '—'}</Stat>
          <Stat label="Loop" name="Loop count">{clock.loops}</Stat>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div role="group" aria-label="Elapsed time" className={`font-mono ${compact ? 'text-xl' : 'text-3xl'} leading-none tabular-nums text-white`}>
              {formatTimecode(clock.position)}
            </div>
            <div role="group" aria-label="Current bar" className="mt-0.5 font-mono text-[11px] tabular-nums text-gray-400">
              {preview.timed ? `of ${formatDurationSec(preview.seconds)}` : `Bar ${preview.readable ? `${String(bar + 1).padStart(2, '0')}.${beat}` : '—'}`}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={(event) => {
                controls?.stop?.();
                // Stopping disables this button: a keyboard press moves on to Play.
                if (event.detail === 0) playRef.current?.focus();
              }}
              disabled={canStop === null ? !playing && !paused && !busy : !canStop}
              className={compact ? 'port-studio-btn' : GHOST_BTN}
            >
              <Square className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
              <span>Stop</span>
            </button>
            <button ref={playRef} type="button" onClick={togglePlay} disabled={busy || !canPlay} className={compact ? 'port-studio-btn port-studio-btn-primary' : `${PRIMARY_BTN} min-w-[6.5rem]`}>
              {busy ? <Loader2 className={compact ? 'h-3.5 w-3.5 animate-spin' : 'h-4 w-4 animate-spin'} /> : playing && controls?.pause ? <Pause className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} /> : <Play className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />}
              <span>{busy ? 'Loading…' : playing ? playingLabel : 'Play'}</span>
            </button>
          </div>
        </div>
        {preview.hasIntensity && (
          <div className="flex items-center gap-3">
            <label htmlFor="studio-intensity" className={`${STAT_LABEL} shrink-0`}>Intensity</label>
            <div className="relative min-w-0 flex-1">
              <input
                id="studio-intensity"
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={Math.round(intensity * 100) / 100}
                title="Double-click to reset"
                onChange={(event) => {
                  const next = clampIntensity(Number(event.target.value));
                  setIntensity(next);
                  controls?.setIntensity?.(next);
                }}
                onDoubleClick={() => {
                  setIntensity(DEFAULT_INTENSITY);
                  controls?.setIntensity?.(DEFAULT_INTENSITY);
                }}
                className="block w-full accent-port-accent"
              />
              <div aria-hidden="true" className="pointer-events-none relative mx-2 h-1.5">
                {preview.lanes.map((lane, index) => (lane.intensity === null ? null : (
                  <span
                    key={lane.trackIndex}
                    className="absolute top-0 h-1.5 w-0.5 rounded-full"
                    style={{ left: `${lane.intensity * 100}%`, backgroundColor: studioColor(index) }}
                  />
                )))}
              </div>
            </div>
            <span className="w-9 shrink-0 text-right font-mono text-xs tabular-nums text-gray-300">
              {Math.round(intensity * 100)}%
            </span>
          </div>
        )}
        {warning && !error && <p role="status" className="break-words text-xs text-port-warning">{warning}</p>}
        {error
          ? <p role="alert" className="whitespace-pre-wrap break-words rounded border border-port-error/50 bg-port-error/10 px-2 py-1.5 font-mono text-xs text-port-error">{error}</p>
          : (
            <p className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500">
              {score ? <span role="status" className="rounded border border-port-success/50 px-1.5 py-0.5 uppercase tracking-wider text-port-success">Song compiles</span> : <span />}
              {engineInfo && <span>{engineInfo}</span>}
            </p>
          )}
      </section>

      <section data-deck="spectrum" className={`${sectionCard} @container order-4 @4xl:order-none`}>
        <button type="button" className={compact ? 'port-studio-btn' : GHOST_BTN} aria-expanded={spectrum} onClick={() => setSpectrum(!spectrum)}>
          {spectrum ? 'Hide spectrum' : 'Show spectrum'}
        </button>
        {spectrum && <Spectrum analyser={analyser} active={playing} />}
      </section>
      {!hideLanes && <section data-deck="lanes" className={`${sectionCard} @container order-3 @4xl:order-none`}>
        {preview.readable ? (
          <div ref={lanesRef} className="space-y-1">
            {score?.sections && (
              <div className="flex flex-wrap gap-1">
                {score.sections.map(({ name, start }) => (
                  <button key={start} type="button" className={`${GHOST_BTN} max-w-full break-all`} onClick={() => seekTo(timeAt(start))}>
                    {start + 1} · {name}
                  </button>
                ))}
              </div>
            )}
            {!!groups.length && controls?.setSilent && <div className="flex flex-wrap gap-2 text-xs">
              {groups.map(({ name, index, members }) => <div key={index} className="flex max-w-full items-center gap-1 rounded border border-port-border bg-port-bg px-2">
                <span className="break-all" title={members.join(', ')}>{name} · {members.length}</span>
                {[[muteGroups, muteGroup, 'Mute'], [soloGroups, soloGroup, 'Solo']].map(([selected, change, label]) =>
                  <button key={label} type="button" className={GHOST_BTN + ' min-h-9 aria-pressed:bg-port-accent aria-pressed:text-port-on-accent'}
                    aria-label={label + ' group ' + name} aria-pressed={selected.includes(index)} onClick={() => toggle(change, index)}>{label}</button>)}
              </div>)}
            </div>}
            {canLoop && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <button type="button" className={GHOST_BTN} aria-pressed={!!loop} onClick={() => loop ? setRange(null) : selectLoop(bar, Math.min(bar + 4, preview.barCount))}>
                  {loop ? 'Clear loop' : 'Loop from playhead'} (L)
                </button>
                {loop && ['First bar', 'Last bar'].map((label, i) => (
                  <label key={label} className="flex items-center gap-1">{label}
                    <select aria-label={label} className="rounded border border-port-border bg-port-bg p-1" value={i ? loop[1] : loop[0] + 1}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (i) selectLoop(Math.min(loop[0], value - 1), value);
                        else selectLoop(value - 1, Math.max(value, loop[1]));
                      }}>
                      {Array.from({ length: preview.barCount }, (_, n) => <option key={n} value={n + 1}>{n + 1}</option>)}
                    </select>
                  </label>
                ))}
                {controls?.mix && <>
                  <button type="button" className={GHOST_BTN} onClick={() => setSnapshot(controls.mix())}>Capture mix</button>
                  <button type="button" className={GHOST_BTN} disabled={!snapshot} onClick={recall}>Swap mix</button>
                </>}
                <span className="text-gray-400">Drag ruler to loop · Mute, solo and loop affect preview only</span>
              </div>
            )}
            <div className={laneGrid}>
              <span aria-hidden="true" />
              <div {...sliderProps} aria-label="Song ruler" className={`relative h-6 border-b border-port-border ${seekClass} ${canLoop ? 'touch-none' : ''}`}
                onPointerDown={(event) => {
                  suppressClick.current = false;
                  if (!canLoop || event.button > 0) return;
                  event.currentTarget.setPointerCapture?.(event.pointerId);
                  dragStart.current = rulerBar(event);
                }}
                onPointerCancel={() => { dragStart.current = null; }}
                onPointerUp={(event) => {
                  const start = dragStart.current;
                  dragStart.current = null;
                  if (start === null) return;
                  const end = rulerBar(event);
                  if (start === end) return;
                  suppressClick.current = true;
                  selectLoop(Math.min(start, end), Math.max(start, end) + 1);
                }}
              >
                {loop && <span aria-hidden="true" className="absolute inset-y-0 bg-port-accent/30" style={{ left: `${100 * timeAt(loop[0]) / preview.seconds}%`, width: `${100 * (timeAt(loop[1]) - timeAt(loop[0])) / preview.seconds}%` }} />}
                {Array.from({ length: Math.ceil(preview.barCount / rulerStep) }, (_, index) => index * rulerStep).map((at) => (
                  <span
                    key={at}
                    aria-hidden="true"
                    className="absolute top-0 border-l border-port-border pl-1 font-mono text-[10px] leading-4 text-gray-500"
                    style={{ left: `${(preview.barTimes ? timeAt(at) / preview.seconds : at / preview.barCount) * 100}%` }}
                  >
                    {preview.timed ? at : at + 1}
                  </span>
                ))}
                <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-0.5 bg-port-accent" style={{ left: playhead }} />
              </div>
            </div>
            {preview.lanes.map((lane, index) => {
              const color = studioColor(index);
              const level = Object.hasOwn(levels, lane.name) ? levels[lane.name] : 1;
              const asleep = lane.intensity !== null && lane.intensity > intensity;
              return (
                <div key={lane.trackIndex} className={laneGrid} data-lane={lane.name}>
                  <div className="min-w-0 @md:flex @md:flex-wrap @md:items-center @md:gap-2">
                    <div className="flex min-w-0 items-center gap-1.5 @md:w-24 @md:shrink-0">
                      <span
                        data-meter={lane.trackIndex}
                        aria-hidden="true"
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: color }}
                      />
                      {onLocate ? (
                        <button type="button" className="truncate rounded border border-port-border px-1 py-0.5 font-mono text-xs hover:text-port-accent" title={visual ? `Edit ${lane.name}` : `Go to ${lane.name} in code`} onClick={() => onLocate(lane.name)}>{lane.name}</button>
                      ) : <span className="truncate font-mono text-xs text-gray-200" title={lane.name}>{lane.name}</span>}
                      {lane.intensity !== null && (
                        <span className="shrink-0 font-mono text-[10px] text-gray-500" title="Plays from this intensity up">
                          ≥{Math.round(lane.intensity * 100)}
                        </span>
                      )}
                    </div>
                    {controls?.setSilent && (
                      <div className="flex gap-1">
                        {[[muted, setMuted, 'Mute'], [solo, setSolo, 'Solo']].map(([names, set, label]) => (
                          <button key={label} type="button" aria-label={`${label} ${lane.name}`} aria-pressed={names.includes(lane.name)}
                            onClick={() => toggle(set, lane.name)}
                            className="rounded border border-port-border px-1.5 py-1 text-xs hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-port-on-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11">
                            {label[0]}
                          </button>
                        ))}
                      </div>
                    )}
                    {hasLevels && (
                      <div className="flex min-w-0 items-center gap-1.5 @md:basis-full">
                        <input
                          type="range"
                          min={0}
                          max={1}
                          step={0.01}
                          value={level}
                          aria-label={`${lane.name} level`}
                          onChange={(event) => {
                            const next = Math.min(1, Math.max(0, Number(event.target.value)));
                            setLevels((prev) => ({ ...prev, [lane.name]: next }));
                            controls.setTrackLevel(lane.name, next);
                          }}
                          className="h-5 min-w-0 flex-1"
                          style={{ accentColor: color }}
                        />
                        <span className="hidden w-7 shrink-0 text-right font-mono text-[10px] tabular-nums text-gray-500 @md:inline">
                          {Math.round(level * 100)}
                        </span>
                      </div>
                    )}
                  </div>
                  <div
                    {...sliderProps}
                    aria-label={`${lane.name} lane`}
                    data-asleep={asleep ? 'true' : 'false'}
                    className={`relative h-10 overflow-hidden rounded bg-port-bg transition-opacity @md:h-8 ${seekClass} ${asleep ? 'opacity-30' : ''}`}
                  >
                    <LaneCanvas
                      peaks={(preview.timed ? timeline.lanes[index]?.peaks : peaks?.[lane.trackIndex]) ?? null}
                      live={preview.timed && !!timeline.lanes[index]?.live}
                      events={laneEvents[index]}
                      seconds={preview.seconds}
                      color={color}
                    />
                    {lane.windows && !preview.timed && (
                      <LaneRegions
                        name={lane.name}
                        windows={lane.windows}
                        bars={preview.barCount}
                        color={color}
                        onEdit={onEditWindows && canEditWindows?.(lane.name) ? (next) => onEditWindows(lane.name, next) : null}
                      />
                    )}
                    <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-0.5 bg-port-accent" style={{ left: playhead }} />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-gray-500">Play the song to see its tracks.</p>
        )}
      </section>}

    </div>
  );
}
