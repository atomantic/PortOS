/**
 * DawSynthTrackRow — one named track of a compiled PortOS Synth lane on the DAW timeline.
 *
 * Each PortOS Synth song declares multiple named tracks (kick, bass, stabs, pad, lead, ...).
 * Instead of collapsing them into a single audio layer, each track renders here with its own
 * color-coded live peak meter, mute/solo switches, level fader, individual waveform peaks,
 * and draggable bar-window regions. Clicking a track focuses its code section and Synth Studio.
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { CLIP_LABEL } from '../designerStyles';
import { fitCanvas } from '../studio/studioCanvas';
import { studioColor } from '../studio/studioCode';
import { dragTrackWindow, writeTrackWindows } from '../studio/trackWindows';
import { CommitSlider } from './DawFields';
import { mapLane, synthTrackMixOf, synthTrackSilentNames, updateSynthTrackMix } from './dawArrangement.js';

const TOGGLE = 'min-h-7 min-w-7 rounded border border-port-border px-1.5 text-xs hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-port-on-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11';
const DRAG_SLOP_PX = 4;

function SynthTrackMeter({ engine, laneId, trackIndex, color, playing }) {
  const ref = useRef(null);
  useEffect(() => {
    const dot = ref.current;
    if (!dot) return undefined;
    dot.style.transform = 'scale(1)';
    if (!playing || !engine?.synthTrackPeak) return undefined;
    let frame = requestAnimationFrame(function tick() {
      const peak = engine.synthTrackPeak(laneId, trackIndex);
      dot.style.transform = `scale(${1 + Math.min(1, Math.sqrt(Math.max(0, peak)) * 1.4)})`;
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [engine, laneId, trackIndex, playing]);
  return <span ref={ref} aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />;
}

function SynthTrackWave({ peaks, widthPx, color }) {
  const ref = useRef(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas && fitCanvas(canvas, { maxWidth: 4096 });
    if (!ctx || !peaks?.length) return;
    const { width, height } = canvas;
    const buckets = peaks.length / 2;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = color;
    for (let x = 0; x < width; x += 1) {
      const bucket = Math.min(buckets - 1, Math.floor((x / width) * buckets)) * 2;
      const low = peaks[bucket];
      const high = peaks[bucket + 1];
      const top = ((1 - high) / 2) * height;
      ctx.fillRect(x, top, 1, Math.max(1, ((high - low) / 2) * height));
    }
  }, [peaks, widthPx, color]);
  return <canvas ref={ref} role="presentation" className="pointer-events-none absolute inset-0 h-full w-full opacity-80" />;
}

function SynthWindowRegions({ name, windows, bars, widthPx, color, onEdit }) {
  const [drag, setDrag] = useState(null);
  const draggedRef = useRef(false);
  const shown = drag ? drag.windows : windows;
  const editable = typeof onEdit === 'function';

  const begin = (index, mode) => (event) => {
    if (!editable || event.button > 0 || (mode === 'move' && event.pointerType === 'touch')) return;
    if (!(widthPx > 0)) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.stopPropagation();
    draggedRef.current = false;
    setDrag({ index, mode, startX: event.clientX, windows, moved: false });
  };
  const move = (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.startX;
    if (!drag.moved && Math.abs(dx) < DRAG_SLOP_PX) return;
    setDrag({ ...drag, moved: true, windows: dragTrackWindow(windows, drag.index, drag.mode, (dx / widthPx) * bars, bars) });
  };
  const end = () => {
    if (!drag) return;
    draggedRef.current = drag.moved;
    if (drag.moved && drag.windows !== windows) onEdit(drag.windows);
    setDrag(null);
  };
  const swallowClick = (event) => {
    if (draggedRef.current) event.stopPropagation();
    draggedRef.current = false;
  };
  const edge = 'absolute inset-y-0 z-10 w-2 touch-none cursor-ew-resize pointer-coarse:w-4 hover:bg-port-text/25';

  return (
    <div data-synth-regions={name} className="pointer-events-none absolute inset-0">
      {shown.map(([from, to], index) => (
        <div
          key={index}
          title={editable ? `${name}: bars ${from + 1}–${to} (drag to move, drag edges to resize)` : `${name}: bars ${from + 1}–${to}`}
          onPointerDown={begin(index, 'move')}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={() => setDrag(null)}
          onClickCapture={swallowClick}
          className={`absolute inset-y-1 rounded-sm border-x ${editable ? 'pointer-events-auto cursor-grab active:cursor-grabbing' : ''}`}
          style={{
            left: `${(Math.max(0, from) / bars) * 100}%`,
            width: `${((Math.min(bars, to) - Math.max(0, from)) / bars) * 100}%`,
            borderColor: color,
            backgroundColor: `color-mix(in srgb, ${color} 18%, transparent)`,
          }}
        >
          {editable && (
            <>
              <span aria-hidden="true" onPointerDown={begin(index, 'start')} className={`${edge} left-0`} />
              <span aria-hidden="true" onPointerDown={begin(index, 'end')} className={`${edge} right-0`} />
            </>
          )}
        </div>
      ))}
    </div>
  );
}

const DawSynthTrackRow = memo(function DawSynthTrackRow({
  lane, track, trackIndex, allTrackNames, score, peaks, width, pxPerSec, headerWidthRem,
  engine, playing, selected, onSelect, onEdit, onSeek,
}) {
  const color = studioColor(trackIndex);
  const mix = synthTrackMixOf(lane);
  const isMuted = mix.muted.includes(track.name);
  const isSolo = mix.solo.includes(track.name);
  const level = Object.hasOwn(mix.levels, track.name) ? mix.levels[track.name] : 1;
  const silentNames = synthTrackSilentNames(lane, allTrackNames);
  const asleep = (typeof track.intensity === 'number' && track.intensity > mix.intensity) || silentNames.includes(track.name) || lane.muted;
  const spanPx = Math.max(2, (score?.seconds || 0) * pxPerSec);
  const bars = Math.max(1, Math.round(score?.bars || 1));

  const toggleFlag = (key) => onEdit((current) => updateSynthTrackMix(current, lane.id, (prev) => {
    const list = prev[key];
    return { ...prev, [key]: list.includes(track.name) ? list.filter((item) => item !== track.name) : [...list, track.name] };
  }, allTrackNames));

  const setLevel = (next) => onEdit((current) => updateSynthTrackMix(current, lane.id, (prev) => ({
    ...prev, levels: { ...prev.levels, [track.name]: next },
  }), allTrackNames));

  const canEditWindows = useMemo(
    () => Array.isArray(track.windows) && track.windows.length > 0
      && writeTrackWindows(lane.synthSource ?? '', track.name, track.windows, track.windows, bars) !== null,
    [lane.synthSource, track.name, track.windows, bars],
  );

  const commitWindows = (nextWindows) => {
    const updated = writeTrackWindows(lane.synthSource ?? '', track.name, track.windows, nextWindows, bars);
    if (updated && updated !== lane.synthSource) {
      onEdit((current) => mapLane(current, lane.id, () => ({ synthSource: updated })));
    }
  };

  return (
    <div className="flex border-b border-port-border last:border-b-0" data-synth-lane-id={lane.id} data-synth-track={track.name}>
      <div className="sticky left-0 z-10 shrink-0 border-r border-port-border bg-port-card port-opaque-surface" style={{ width: `${headerWidthRem}rem` }}>
        <div className={`h-full space-y-1 p-2 ${selected ? 'bg-port-accent/10' : ''}`}>
          <div className="flex min-w-0 items-center gap-1.5">
            <SynthTrackMeter engine={engine} laneId={lane.id} trackIndex={trackIndex} color={color} playing={playing} />
            <button
              type="button"
              className="min-w-0 flex-1 truncate text-left font-mono text-xs font-medium text-port-text hover:text-port-accent"
              title={`Inspect ${track.name}`}
              aria-pressed={selected}
              onClick={onSelect}
            >
              {track.name}
            </button>
            {typeof track.intensity === 'number' && (
              <span className="shrink-0 font-mono text-[9px] text-port-text-muted" title="Plays from this intensity up">
                ≥{Math.round(track.intensity * 100)}
              </span>
            )}
            <span className="shrink-0 rounded bg-port-border px-1 text-[9px] uppercase tracking-wide text-port-text-muted">Synth</span>
          </div>
          <div className="flex items-center gap-1">
            <button type="button" className={TOGGLE} aria-label={`Mute ${track.name}`} aria-pressed={isMuted} onClick={() => toggleFlag('muted')}>M</button>
            <button type="button" className={TOGGLE} aria-label={`Solo ${track.name}`} aria-pressed={isSolo} onClick={() => toggleFlag('solo')}>S</button>
            <div className="min-w-0 flex-1">
              <CommitSlider
                label={`${track.name} level`}
                value={level}
                min={0}
                max={1.5}
                step={0.05}
                defaultValue={1}
                format={(val) => `${Math.round(val * 100)}%`}
                onCommit={setLevel}
              />
            </div>
          </div>
        </div>
      </div>
      <div
        data-daw-range-track={track.name}
        className="relative h-16 shrink-0 bg-port-bg/60"
        style={{ width }}
        onPointerUp={(event) => {
          if (event.target !== event.currentTarget) return;
          const rect = event.currentTarget.getBoundingClientRect();
          onSelect();
          onSeek(Math.max(0, (event.clientX - rect.left) / pxPerSec));
        }}
      >
        <div
          className={`isolate absolute inset-y-1 left-0 overflow-hidden rounded border transition-opacity ${selected ? 'border-port-text' : 'border-port-border'} ${asleep ? 'opacity-40' : ''}`}
          style={{ width: spanPx, backgroundColor: `color-mix(in srgb, ${color} 18%, transparent)` }}
          onPointerUp={(event) => {
            if (event.button > 0 || event.target.closest('[data-synth-regions]')) return;
            const rect = event.currentTarget.getBoundingClientRect();
            onSelect();
            onSeek(Math.max(0, (event.clientX - rect.left) / pxPerSec));
          }}
        >
          <SynthTrackWave peaks={peaks} widthPx={spanPx} color={color} />
          {Array.isArray(track.windows) && track.windows.length > 0 && (
            <SynthWindowRegions
              name={track.name}
              windows={track.windows}
              bars={bars}
              widthPx={spanPx}
              color={color}
              onEdit={canEditWindows ? commitWindows : null}
            />
          )}
        </div>
        {/* Beside the faded part, so the name of a silent track stays readable. */}
        <span className={`${CLIP_LABEL} pointer-events-none absolute left-1.5 top-1.5 font-mono font-medium`} style={{ maxWidth: spanPx }}>
          {track.name}
        </span>
      </div>
    </div>
  );
});

export default DawSynthTrackRow;
