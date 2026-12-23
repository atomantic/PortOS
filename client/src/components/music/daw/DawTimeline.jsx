/**
 * DawTimeline — the zoomable multi-track arrangement.
 *
 * A bar ruler (click or arrow keys to seek, drag to set the loop range, which the
 * corner beside it also sets by bar number) over one row per lane: a sticky header with the lane's mute/solo, level and pan, and a track
 * of clips (`DawClipTrack`). Every drag previews locally and commits one edit
 * on release, so each gesture is one undo step.
 */

import { useEffect, useReducer, useRef, useState } from 'react';
import { Code2, Trash2, X } from '../../icons';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import { studioColor } from '../studio/studioCode';
import { barSeconds, mapLane, snapSeconds, synthTrackMixOf, updateSynthTrackMix } from './dawArrangement.js';
import { synthBufferKey } from './dawAudioEngine.js';
import DawClipTrack from './DawClipTrack';
import DawLaneHeader from './DawLaneHeader';
import DawSynthTrackRow from './DawSynthTrackRow';

export const HEADER_WIDTH_REM = 14;
const DRAG_SLOP_PX = 3;
const LOOP_BARS = 4;
// Bar lines are stored rounded to a sample, so a range that sits on one can read a hair past it.
const BAR_SLOP = 1e-3;
const barCount = (seconds, bar) => Math.max(1, Math.ceil(seconds / bar - BAR_SLOP));

/** The loop range by bar number, for anyone who does not drag the ruler. Changing one end leaves the other where it is. */
function LoopControls({ session, seconds, engine, onEdit }) {
  const range = session.loopRange;
  const bar = barSeconds(session);
  const bars = barCount(seconds, bar);
  const first = range ? Math.floor(range.startSec / bar + BAR_SLOP) + 1 : null;
  const last = range ? Math.max(first, Math.ceil(range.endSec / bar - BAR_SLOP)) : null;
  const barLine = (index) => snapSeconds(index * bar, session, 'bar');
  const setLoop = (loopRange) => onEdit((current) => ({ ...current, loopRange }));
  const loopFromPlayhead = () => {
    const start = Math.min(bars - 1, Math.floor((engine?.position() ?? 0) / bar + BAR_SLOP));
    setLoop({ startSec: barLine(start), endSec: barLine(Math.min(bars, start + LOOP_BARS)) });
  };
  const setFirst = (value) => setLoop({ startSec: barLine(value - 1), endSec: value > last ? barLine(value) : range.endSec });
  const setLast = (value) => setLoop({ startSec: value < first ? barLine(value - 1) : range.startSec, endSec: barLine(value) });
  const barSelect = (label, value, onChange) => (
    <select aria-label={label} title={`${label} of the loop`} value={value} onChange={(event) => onChange(Number(event.target.value))}
      className="min-h-6 min-w-0 rounded border border-port-border bg-port-bg px-0.5 text-[10px] text-port-text hover:border-port-accent pointer-coarse:min-h-11">
      {Array.from({ length: Math.max(bars, last) }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}
    </select>
  );
  return (
    <>
      {range && (
        <span className="mr-auto flex min-w-0 items-center gap-0.5 text-[10px] text-port-text-muted">
          {barSelect('First bar', first, setFirst)}<span aria-hidden="true">–</span>{barSelect('Last bar', last, setLast)}
        </span>
      )}
      <button type="button" className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded border border-port-border px-1.5 text-[10px] text-gray-300 hover:border-port-accent pointer-coarse:min-h-11"
        aria-label={range ? 'Clear loop' : undefined} title={range ? undefined : `Loop ${LOOP_BARS} bars from the playhead`}
        onClick={range ? () => setLoop(null) : loopFromPlayhead}>
        {range && <X className="h-3 w-3" />} Loop
      </button>
    </>
  );
}

function Ruler({ session, seconds, pxPerSec, snap, engine, onSeek, onLoop }) {
  const [drag, setDrag] = useState(null); // { from, to, moved }
  // The song moves without re-rendering, so the value is read again when the ruler takes focus.
  const [, refresh] = useReducer((count) => count + 1, 0);
  const bar = barSeconds(session);
  const bars = barCount(seconds, bar);
  const position = engine?.position() ?? 0;
  const barAt = (at) => Math.min(bars - 1, Math.floor(at / bar + 1e-9));
  const labelEvery = [1, 2, 4, 8, 16, 32, 64].find((step) => step * bar * pxPerSec >= 36) ?? 128;
  const timeAt = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(seconds, (event.clientX - rect.left) / pxPerSec));
  };
  const loop = drag?.moved ? { startSec: Math.min(drag.from, drag.to), endSec: Math.max(drag.from, drag.to) } : session.loopRange;
  return (
    <div
      role="slider" tabIndex={0} aria-label="Timeline ruler" aria-valuemin={0} aria-valuemax={Math.round(seconds)}
      aria-valuenow={Math.round(position)} aria-valuetext={`Bar ${barAt(position) + 1}`}
      className="relative min-h-7 cursor-pointer touch-none border-b border-port-border bg-port-bg"
      style={{ width: seconds * pxPerSec }}
      onPointerDown={(event) => {
        if (event.button > 0) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        const at = timeAt(event);
        setDrag({ from: at, to: at, x: event.clientX, moved: false });
      }}
      onPointerMove={(event) => {
        if (!drag) return;
        const moved = drag.moved || Math.abs(event.clientX - drag.x) >= DRAG_SLOP_PX;
        setDrag({ ...drag, to: timeAt(event), moved });
      }}
      onPointerUp={() => {
        if (!drag) return;
        setDrag(null);
        if (!drag.moved) {
          onSeek(drag.from);
          return;
        }
        const startSec = snapSeconds(Math.min(drag.from, drag.to), session, snap === 'off' ? 'off' : 'bar');
        const endSec = snapSeconds(Math.max(drag.from, drag.to), session, snap === 'off' ? 'off' : 'bar');
        if (endSec > startSec) onLoop({ startSec, endSec });
      }}
      onPointerCancel={() => setDrag(null)}
      onFocus={refresh}
      onKeyDown={(event) => {
        const at = barAt(engine?.position() ?? 0);
        const target = { Home: 0, End: bars - 1, ArrowLeft: at - 1, ArrowRight: at + 1 }[event.key];
        if (target === undefined) return;
        event.preventDefault();
        onSeek(Math.min(bars - 1, Math.max(0, target)) * bar);
      }}
    >
      {loop && (
        <span aria-hidden="true" data-loop className="absolute inset-y-0 bg-port-accent/30"
          style={{ left: loop.startSec * pxPerSec, width: (loop.endSec - loop.startSec) * pxPerSec }} />
      )}
      {Array.from({ length: Math.ceil(bars / labelEvery) }, (_, index) => index * labelEvery).map((at) => (
        <span key={at} aria-hidden="true" className="absolute top-0 h-full border-l border-port-border pl-1 font-mono text-[10px] leading-4 text-gray-500"
          style={{ left: at * bar * pxPerSec }}>
          {at + 1}
        </span>
      ))}
    </div>
  );
}

/** One line across the lanes, moved straight from the engine clock while playing. */
function Playhead({ engine, playing, pxPerSec, revision }) {
  const ref = useRef(null);
  useEffect(() => {
    const place = () => {
      if (ref.current) ref.current.style.transform = `translateX(${(engine?.position() ?? 0) * pxPerSec}px)`;
    };
    place();
    if (!playing) return undefined;
    let frame = requestAnimationFrame(function tick() {
      place();
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [engine, playing, pxPerSec, revision]);
  return <span ref={ref} aria-hidden="true" data-playhead className="pointer-events-none absolute inset-y-0 left-0 z-20 w-0.5 bg-port-accent" />;
}

function SynthGroupHeader({ lane, score, session, width, headerWidthRem, selected, onSelect, onOpenCode, onEdit }) {
  const [confirming, setConfirming] = useState(false);
  const mix = synthTrackMixOf(lane);
  const hasIntensity = score.tracks.some((track) => typeof track.intensity === 'number');
  const change = (fields) => onEdit((current) => mapLane(current, lane.id, () => fields));
  return (
    <div className="flex border-b border-port-border bg-port-card/70" data-lane-id={lane.id}>
      <div className={`sticky left-0 z-10 flex shrink-0 items-center gap-1.5 border-r border-port-border px-2 py-1 ${selected ? 'bg-port-accent/15' : 'bg-port-card/90'}`}
        style={{ width: `${headerWidthRem}rem` }}>
        <button type="button" className="min-w-0 flex-1 truncate text-left text-[11px] font-semibold text-white hover:text-port-accent"
          title={`Select ${lane.name} Synth group`} aria-pressed={selected} onClick={onSelect}>
          {lane.name}
        </button>
        <span className="shrink-0 font-mono text-[10px] text-port-text-muted">{score.tracks.length} tracks</span>
        {onOpenCode && (
          <button type="button" className="inline-flex min-h-6 min-w-6 items-center justify-center rounded border border-port-border px-1 text-[10px] text-port-text-muted hover:border-port-accent hover:text-white pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            aria-label={`View code for ${lane.name}`} title="View PortOS Synth code" onClick={onOpenCode}>
            <Code2 className="h-3 w-3" />
          </button>
        )}
        {session.lanes.length > 1 && (confirming ? (
          <ConfirmButtonPair prompt="" confirmText="Remove" tone="error" ariaLabel={`Confirm remove ${lane.name}`}
            onConfirm={() => {
              setConfirming(false);
              onEdit((current) => ({
                ...current,
                lanes: current.lanes.filter((other) => other.id !== lane.id)
                  .map((other) => (other.duckByLaneId === lane.id ? { ...other, duckByLaneId: null, duckAmount: 0 } : other)),
              }));
            }}
            onCancel={() => setConfirming(false)} />
        ) : (
          <button type="button" className="inline-flex min-h-6 min-w-6 items-center justify-center rounded border border-port-border px-1 text-[10px] text-port-text-muted hover:border-port-accent hover:text-white pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            aria-label={`Remove ${lane.name}`} onClick={() => setConfirming(true)}>
            <Trash2 className="h-3 w-3" />
          </button>
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-3 px-2 py-1 text-[11px] text-port-text-muted" style={{ width }}>
        <span>PortOS Synth · {Math.round(score.bpm)} BPM · {score.bars} bars</span>
        {hasIntensity && (
          <label className="inline-flex items-center gap-1.5">
            <span className="text-[10px] uppercase tracking-wider">Intensity</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={Math.round(mix.intensity * 100) / 100}
              aria-label={`${lane.name} intensity`}
              onChange={(event) => {
                const intensity = Math.min(1, Math.max(0, Number(event.target.value)));
                onEdit((current) => updateSynthTrackMix(current, lane.id, (prev) => ({ ...prev, intensity })));
              }}
              className="h-4 w-24 accent-port-accent"
            />
            <span className="font-mono text-[10px] tabular-nums">{Math.round(mix.intensity * 100)}%</span>
          </label>
        )}
        <button type="button" className="rounded border border-port-border px-1.5 py-0.5 text-[10px] hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-white pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          aria-label={`Mute ${lane.name}`} aria-pressed={lane.muted} onClick={() => change({ muted: !lane.muted })}>M</button>
        <button type="button" className="rounded border border-port-border px-1.5 py-0.5 text-[10px] hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-white pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          aria-label={`Solo ${lane.name}`} aria-pressed={lane.solo} onClick={() => change({ solo: !lane.solo })}>S</button>
      </div>
    </div>
  );
}

export default function DawTimeline({
  session, seconds, sources, live = null, engine, playing, positionRevision, pxPerSec, snap,
  selection, onSelect, onOpenCode = null, onEdit, onSeek, footer = null, flush = false,
}) {
  const width = seconds * pxPerSec;
  return (
    <div
      className={flush ? 'min-w-0 min-h-full overflow-x-auto bg-transparent' : 'min-w-0 overflow-x-auto rounded-lg border border-port-border bg-port-card'}
      data-daw-timeline
    >
      <div className="relative" style={{ width: `calc(${HEADER_WIDTH_REM}rem + ${width}px)` }}>
        <div className="sticky top-0 z-30 flex">
          <div className="sticky left-0 z-30 flex shrink-0 items-center justify-between gap-1 border-b border-r border-port-border bg-port-card px-2"
            style={{ width: `${HEADER_WIDTH_REM}rem` }}>
            <span className="text-[10px] uppercase tracking-wider text-gray-500">Bars</span>
            <LoopControls session={session} seconds={seconds} engine={engine} onEdit={onEdit} />
          </div>
          <Ruler session={session} seconds={seconds} pxPerSec={pxPerSec} snap={snap} engine={engine} onSeek={onSeek}
            onLoop={(loopRange) => onEdit((current) => ({ ...current, loopRange }))} />
        </div>
        {session.lanes.length === 0 ? (
          <p className="p-4 text-xs text-gray-500">No lanes yet. Add a track take, a PortOS Synth part, Tone.js, SuperCollider, or AI part to start arranging.</p>
        ) : session.lanes.map((lane, index) => {
          const synthScore = lane.kind === 'synth' ? live?.[lane.id]?.validated?.engineScore : null;
          if (synthScore?.tracks?.length) {
            const synthSource = sources[synthBufferKey(lane.id)];
            const allTrackNames = synthScore.tracks.map((track) => track.name);
            return (
              <div key={lane.id} data-synth-group={lane.id}>
                <SynthGroupHeader
                  lane={lane}
                  score={synthScore}
                  session={session}
                  width={width}
                  headerWidthRem={HEADER_WIDTH_REM}
                  selected={selection?.laneId === lane.id && !selection?.synthTrack}
                  onSelect={() => onSelect({ laneId: lane.id, clipId: null, synthTrack: null })}
                  onOpenCode={onOpenCode ? () => onOpenCode(lane.id, null) : null}
                  onEdit={onEdit}
                />
                {synthScore.tracks.map((track, trackIndex) => (
                  <DawSynthTrackRow
                    key={track.name}
                    lane={lane}
                    track={track}
                    trackIndex={trackIndex}
                    allTrackNames={allTrackNames}
                    score={synthScore}
                    peaks={synthSource?.trackPeaks?.[trackIndex] ?? null}
                    width={width}
                    pxPerSec={pxPerSec}
                    headerWidthRem={HEADER_WIDTH_REM}
                    engine={engine}
                    playing={playing}
                    selected={selection?.laneId === lane.id && selection?.synthTrack === track.name}
                    onSelect={() => onSelect({ laneId: lane.id, clipId: null, synthTrack: track.name })}
                    onEdit={onEdit}
                    onSeek={onSeek}
                  />
                ))}
              </div>
            );
          }
          return (
            <div key={lane.id} className="flex border-b border-port-border last:border-b-0" data-lane-id={lane.id}>
              <div className="sticky left-0 z-10 shrink-0 border-r border-port-border bg-port-card" style={{ width: `${HEADER_WIDTH_REM}rem` }}>
                <DawLaneHeader lane={lane} color={lane.color || studioColor(index)} engine={engine} playing={playing} groups={session.groups}
                  selected={selection?.laneId === lane.id} onSelect={() => onSelect({ laneId: lane.id, clipId: null, synthTrack: null })} onEdit={onEdit} />
              </div>
              <DawClipTrack
                lane={lane} color={lane.color || studioColor(index)} session={session} sources={sources} width={width}
                pxPerSec={pxPerSec} snap={snap} selectedClipId={selection?.laneId === lane.id ? selection.clipId : null}
                onSelect={(clipId) => onSelect({ laneId: lane.id, clipId, synthTrack: null })} onEdit={onEdit} onSeek={onSeek}
              />
            </div>
          );
        })}
        {footer}
        <div className="pointer-events-none absolute inset-y-0 right-0" style={{ left: `${HEADER_WIDTH_REM}rem` }}>
          <Playhead engine={engine} playing={playing} pxPerSec={pxPerSec} revision={positionRevision} />
        </div>
      </div>
    </div>
  );
}
