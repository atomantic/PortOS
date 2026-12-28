/**
 * DawTimeline — the zoomable multi-track arrangement.
 *
 * A bar ruler (click or arrow keys to seek, drag to set the loop range, which the
 * corner beside it also sets by bar number) over one row per lane: a sticky header with the lane's mute/solo, level and pan, and a track
 * of clips (`DawClipTrack`). Every drag previews locally and commits one edit
 * on release, so each gesture is one undo step.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Code2, Copy, Repeat, X } from '../../icons';
import useSwapFocus from '../../../hooks/useSwapFocus';
import { studioColor } from '../studio/studioCode';
import {
  AUTOMATION_META, AUTOMATION_TARGETS, applyManualStripEdit, automationCurveOf,
  BAR_SLOP, barNumberAt, barSeconds, hasActiveAutomation, hasOverriddenAutomation,
  mapLane, moveLane, setAutomationEnabled, setDawSend, setOwnerAutomation, snapSeconds,
  synthTrackMixOf, updateSynthTrackMix,
} from './dawArrangement.js';
import { synthBufferKey } from './dawAudioEngine.js';
import DawAutomationOverlay, { AutomationGestureBar } from './DawAutomationOverlay';
import DawClipTrack from './DawClipTrack';
import DawLaneHeader, { RemoveLane } from './DawLaneHeader';
import DawLaneMixControls from './DawLaneMixControls';
import DawSynthTrackRow from './DawSynthTrackRow';
import { DawSendPopover } from './DawSendControls';

export const HEADER_WIDTH_REM = 14;
export const MIN_PX_PER_SEC = 4;
export const MAX_PX_PER_SEC = 200;
export const clampPxPerSec = (value) => Math.min(MAX_PX_PER_SEC, Math.max(MIN_PX_PER_SEC, value));

export function timelineHeaderPx(container) {
  const corner = container?.querySelector('[data-daw-corner]');
  const measured = corner?.getBoundingClientRect?.().width ?? 0;
  if (measured > 0) return measured;
  const rootFontSize = typeof getComputedStyle === 'function'
    ? Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    : 16;
  return HEADER_WIDTH_REM * rootFontSize;
}

export function fitPxPerSec(container, seconds) {
  if (!container || !(seconds > 0)) return MIN_PX_PER_SEC;
  const trackWidth = container.clientWidth - timelineHeaderPx(container);
  if (!(trackWidth > 0)) return MIN_PX_PER_SEC;
  return clampPxPerSec(Math.floor(trackWidth / seconds));
}
const DRAG_SLOP_PX = 3;
const LOOP_BARS = 4;
// The timeline clips a focus ring drawn outside its own edges.
const INSET_RING = 'focus-visible:-outline-offset-2!';
const barCount = (seconds, bar) => Math.max(1, Math.ceil(seconds / bar - BAR_SLOP));

function formatBarSpan(range, session) {
  const bar = barSeconds(session);
  const first = barNumberAt(range.startSec, session);
  const last = Math.max(first, Math.ceil(range.endSec / bar - BAR_SLOP));
  return first === last ? `Bar ${first}` : `Bars ${first}–${last}`;
}

/** Contextual action bar revealed directly above the ruler when a time range or selection loop is active. */
function ContextualRangeBar({
  session, timeSelection, auditionLoop, onDuplicateSelection, onToggleAudition, onCommitAuditionLoop, onClearRange,
}) {
  const activeRange = timeSelection ?? auditionLoop;
  if (!activeRange) return null;
  const span = formatBarSpan(activeRange, session);
  const hasArrangementLoop = Boolean(session.loopRange);
  return (
    <div
      role="region"
      aria-label="Range actions"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-port-border bg-port-bg/95 px-2.5 py-1 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-port-text tabular-nums">
          {timeSelection ? `${span} selected` : `Looping ${span.toLowerCase()}`}
        </span>
        <span className="h-3.5 w-px bg-port-border" aria-hidden="true" />
        {timeSelection && onDuplicateSelection && (
          <button
            type="button"
            className="port-studio-btn h-6 px-2 text-[11px]"
            onClick={onDuplicateSelection}
            title="Duplicate time range (⌘/Ctrl+D)"
          >
            <Copy className="h-3 w-3" aria-hidden="true" /> Duplicate range
          </button>
        )}
        {onToggleAudition && (
          <button
            type="button"
            className="port-studio-btn h-6 px-2 text-[11px] aria-pressed:border-port-accent aria-pressed:bg-port-accent/20 aria-pressed:text-port-accent"
            aria-pressed={Boolean(auditionLoop)}
            onClick={onToggleAudition}
            title="Toggle selection loop (⌘/Ctrl+L)"
          >
            <Repeat className="h-3 w-3" aria-hidden="true" /> Loop selection
          </button>
        )}
        {onCommitAuditionLoop && (
          <button
            type="button"
            className="port-studio-btn h-6 px-2 text-[11px]"
            onClick={onCommitAuditionLoop}
            title="Apply this selection as the persistent arrangement loop"
          >
            Set as arrangement loop
          </button>
        )}
        {onClearRange && (
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-[11px] text-port-text-muted hover:bg-port-border/40 hover:text-port-text"
            onClick={onClearRange}
            title="Clear selection and audition loop (Esc)"
          >
            Clear (Esc)
          </button>
        )}
      </div>
      {auditionLoop ? (
        <span
          role="status"
          className="inline-flex items-center gap-1.5 rounded-full border border-port-accent/40 bg-port-accent/15 px-2 py-0.5 text-[11px] font-medium text-port-accent"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-port-accent" aria-hidden="true" />
          {hasArrangementLoop ? 'Auditioning selection (overrides arrangement loop)' : 'Auditioning selection'}
        </span>
      ) : hasArrangementLoop ? (
        <span className="text-[11px] text-port-text-muted tabular-nums">
          Arrangement loop: {formatBarSpan(session.loopRange, session)}
        </span>
      ) : null}
    </div>
  );
}

/** The loop range by bar number, for anyone who does not drag the ruler. Changing one end leaves the other where it is. */
function LoopControls({ session, seconds, engine, onEdit, auditionOverriding = false }) {
  const range = session.loopRange;
  const bar = barSeconds(session);
  const bars = barCount(seconds, bar);
  const first = range ? barNumberAt(range.startSec, session) : null;
  const last = range ? Math.max(first, Math.ceil(range.endSec / bar - BAR_SLOP)) : null;
  const barLine = (index) => snapSeconds(index * bar, session, 'bar');
  const setLoop = (loopRange) => onEdit((current) => ({ ...current, loopRange }));
  const loopFromPlayhead = () => {
    const start = Math.min(bars, barNumberAt(engine?.position() ?? 0, session)) - 1;
    setLoop({ startSec: barLine(start), endSec: barLine(Math.min(bars, start + LOOP_BARS)) });
  };
  const setFirst = (value) => setLoop({ startSec: barLine(value - 1), endSec: value > last ? barLine(value) : range.endSec });
  const setLast = (value) => setLoop({ startSec: value < first ? barLine(value - 1) : range.startSec, endSec: barLine(value) });
  const barSelect = (label, value, onChange) => (
    <select aria-label={label} title={auditionOverriding ? `${label} of the arrangement loop (overridden by selection loop)` : `${label} of the loop`} value={value} onChange={(event) => onChange(Number(event.target.value))}
      className="min-h-6 min-w-0 rounded border border-port-border bg-port-bg px-0.5 text-[10px] text-port-text hover:border-port-accent pointer-coarse:min-h-11">
      {Array.from({ length: Math.max(bars, last) }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}
    </select>
  );
  return (
    <>
      {range && (
        <span className={`mr-auto flex min-w-0 items-center gap-0.5 text-[10px] text-port-text-muted ${auditionOverriding ? 'opacity-50' : ''}`}>
          {barSelect('First bar', first, setFirst)}<span aria-hidden="true">–</span>{barSelect('Last bar', last, setLast)}
        </span>
      )}
      <button type="button" className={`inline-flex min-h-6 shrink-0 items-center gap-1 rounded border px-1.5 text-[10px] hover:border-port-accent pointer-coarse:min-h-11 ${
        range && !auditionOverriding ? 'border-port-accent/60 bg-port-accent/15 text-port-accent' : 'border-port-border text-port-text-muted'
      }`}
        aria-label={range ? 'Clear loop' : undefined} title={range ? (auditionOverriding ? 'Arrangement loop is overridden by active selection loop' : 'Clear arrangement loop') : `Loop ${LOOP_BARS} bars from the playhead`}
        onClick={range ? () => setLoop(null) : loopFromPlayhead}>
        {range && <X className="h-3 w-3" />} Loop
      </button>
    </>
  );
}

function Ruler({ session, seconds, pxPerSec, snap, engine, onSeek, onLoop, auditionLoop }) {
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
      className={`relative min-h-7 cursor-pointer touch-none border-b border-port-border bg-port-bg ${INSET_RING}`}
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
        <span
          aria-hidden="true"
          data-loop
          data-overridden={auditionLoop && !drag?.moved ? 'true' : undefined}
          className={`pointer-events-none absolute inset-y-0 ${
            auditionLoop && !drag?.moved
              ? 'border-b border-dashed border-port-text-muted/60 bg-port-text-muted/15 opacity-50'
              : 'border-x border-t-2 border-port-accent bg-port-accent/25'
          }`}
          style={{ left: loop.startSec * pxPerSec, width: (loop.endSec - loop.startSec) * pxPerSec }}
        />
      )}
      {auditionLoop && (
        <span
          aria-hidden="true"
          data-audition-loop
          className="pointer-events-none absolute inset-y-0 border-x border-t-2 border-port-accent bg-port-accent/25"
          style={{ left: auditionLoop.startSec * pxPerSec, width: (auditionLoop.endSec - auditionLoop.startSec) * pxPerSec }}
        />
      )}
      {Array.from({ length: Math.ceil(bars / labelEvery) }, (_, index) => index * labelEvery).map((at) => (
        <span key={at} aria-hidden="true" className="absolute top-0 h-full border-l border-port-border pl-1 font-mono text-[10px] leading-4 text-port-text"
          style={{ left: at * bar * pxPerSec }}>
          {at + 1}
        </span>
      ))}
      {(session.sections ?? []).map((section) => (
        <span key={section.id} data-section className="pointer-events-none absolute bottom-0 max-w-full truncate border-l-2 border-port-accent px-1 font-mono text-[10px] leading-4 text-port-accent"
          style={{ left: section.startSec * pxPerSec }}>
          {section.label}
        </span>
      ))}
    </div>
  );
}

/**
 * One line across the lanes, moved straight from the engine clock while playing.
 *
 * The line lives in the lanes' content coordinates, so scrolling right slides it left under the sticky
 * track headers. The wrapper clips its left `scrollLeft` px, which is exactly the part that has slid
 * under the header column, so the playhead only shows over the lane/timeline area.
 */
function Playhead({ engine, playing, pxPerSec, revision, follow = false, scrollRef = null, lastProgrammaticScrollRef = null }) {
  const ref = useRef(null);
  const clipRef = useRef(null);
  useEffect(() => {
    const scroller = scrollRef?.current ?? null;
    const clip = () => {
      if (!clipRef.current) return;
      const hidden = Math.max(0, scroller?.scrollLeft ?? 0);
      clipRef.current.style.clipPath = hidden > 0 ? `inset(0 0 0 ${hidden}px)` : '';
    };
    const place = () => {
      const x = (engine?.position() ?? 0) * pxPerSec;
      if (ref.current) ref.current.style.transform = `translateX(${x}px)`;
      clip();
      if (follow && playing && scrollRef?.current) {
        const el = scrollRef.current;
        const visibleWidth = el.clientWidth - timelineHeaderPx(el);
        if (visibleWidth > 0 && (x < el.scrollLeft || x > el.scrollLeft + visibleWidth * 0.85)) {
          const target = Math.max(0, x - visibleWidth * 0.25);
          if (lastProgrammaticScrollRef) lastProgrammaticScrollRef.current = target;
          el.scrollLeft = target;
          clip();
        }
      }
    };
    place();
    scroller?.addEventListener('scroll', clip, { passive: true });
    let frame = null;
    if (playing) {
      frame = requestAnimationFrame(function tick() {
        place();
        frame = requestAnimationFrame(tick);
      });
    }
    return () => {
      scroller?.removeEventListener('scroll', clip);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [engine, playing, pxPerSec, revision, follow, scrollRef, lastProgrammaticScrollRef]);
  return (
    <div ref={clipRef} aria-hidden="true" data-playhead-clip className="pointer-events-none absolute inset-0 z-20">
      <span ref={ref} aria-hidden="true" data-playhead className="pointer-events-none absolute inset-y-0 left-0 z-20 w-0.5 bg-port-accent" />
    </div>
  );
}

const SynthGroupHeader = memo(function SynthGroupHeader({
  lane, score, session, width, headerWidthRem, selected, onSelect, onOpenCode, onEdit,
  canMoveUp = false, canMoveDown = false, onMoveUp = null, onMoveDown = null,
}) {
  const mix = synthTrackMixOf(lane);
  const hasIntensity = score.tracks.some((track) => typeof track.intensity === 'number');
  const change = (fields) => onEdit((current) => mapLane(current, lane.id, (item) => applyManualStripEdit(item, fields)));
  return (
    <div className="flex border-b border-port-border bg-port-card/70">
      <div className="sticky left-0 z-10 shrink-0 border-r border-port-border port-opaque-surface" style={{ width: `${headerWidthRem}rem` }}>
        <div className={`flex h-full flex-col justify-center gap-1 px-2 py-1 ${selected ? 'bg-port-accent/15' : ''}`}>
          <div className="flex items-center gap-1.5">
            <button type="button" className="min-w-0 flex-1 truncate text-left text-[11px] font-semibold text-port-text hover:text-port-accent"
              title={`Select ${lane.name} Synth group`} aria-pressed={selected} onClick={onSelect}>
              {lane.name}
            </button>
            <span className="shrink-0 font-mono text-[10px] text-port-text-muted">{score.tracks.length} {score.tracks.length === 1 ? 'track' : 'tracks'}</span>
            {onMoveUp && onMoveDown && (
              <div className="flex items-center gap-0.5">
                <button type="button" className="inline-flex min-h-6 min-w-6 items-center justify-center rounded border border-port-border px-1 text-[10px] text-port-text-muted hover:border-port-accent hover:text-port-text disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  aria-label={`Move ${lane.name} up`} disabled={!canMoveUp} onClick={onMoveUp}>
                  <ChevronUp className="h-3 w-3" aria-hidden="true" />
                </button>
                <button type="button" className="inline-flex min-h-6 min-w-6 items-center justify-center rounded border border-port-border px-1 text-[10px] text-port-text-muted hover:border-port-accent hover:text-port-text disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  aria-label={`Move ${lane.name} down`} disabled={!canMoveDown} onClick={onMoveDown}>
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            )}
            {onOpenCode && (
              <button type="button" className="inline-flex min-h-6 min-w-6 items-center justify-center rounded border border-port-border px-1 text-[10px] text-port-text-muted hover:border-port-accent hover:text-port-text pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                aria-label={`View code for ${lane.name}`} title="View PortOS Synth code" onClick={onOpenCode}>
                <Code2 className="h-3 w-3" />
              </button>
            )}
            <DawSendPopover owner={lane} returns={session.returns}
              onSend={(id, gain) => onEdit((current) => mapLane(current, lane.id, (item) => setDawSend(item, id, gain)))} />
            {session.lanes.length > 1 && (
              <RemoveLane lane={lane} onEdit={onEdit}
                className="inline-flex min-h-6 min-w-6 items-center justify-center rounded border border-port-border px-1 text-[10px] text-port-text-muted hover:border-port-accent hover:text-port-text pointer-coarse:min-h-11 pointer-coarse:min-w-11" />
            )}
          </div>
          <DawLaneMixControls lane={lane} groups={session.groups} onChange={change} />
        </div>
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
        <button type="button" className="rounded border border-port-border px-1.5 py-0.5 text-[10px] hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-port-on-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          aria-label={`Mute ${lane.name}`} aria-pressed={lane.muted} onClick={() => change({ muted: !lane.muted })}>M</button>
        <button type="button" className="rounded border border-port-border px-1.5 py-0.5 text-[10px] hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-port-on-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          aria-label={`Solo ${lane.name}`} aria-pressed={lane.solo} onClick={() => change({ solo: !lane.solo })}>S</button>
      </div>
    </div>
  );
});

function AutomationBusRow({
  owner, ownerKind, ownerName, color, target, onTargetChange,
  session, seconds, width, pxPerSec, snap, headerWidthRem, interactive, onCommitCurve, onToggleEnabled,
}) {
  const targets = AUTOMATION_TARGETS[ownerKind];
  const curve = automationCurveOf(owner, target);
  const overridden = hasOverriddenAutomation(owner, target);
  const active = hasActiveAutomation(owner, target);
  return (
    <div role="group" aria-label={`${ownerName} automation`} className={`flex border-b border-port-border bg-port-card/40 ${INSET_RING}`}>
      <div className="sticky left-0 z-10 flex shrink-0 flex-wrap items-center gap-1 border-r border-port-border bg-port-card port-opaque-surface px-2 py-1.5"
        style={{ width: `${headerWidthRem}rem` }}>
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-port-text">{ownerName}</span>
        <select
          aria-label={`${ownerName} automation parameter`}
          className="min-h-6 rounded border border-port-border bg-port-bg px-1 text-[10px] text-port-text pointer-coarse:min-h-11"
          value={target}
          onChange={(event) => onTargetChange(event.target.value)}
        >
          {targets.map((item) => (
            <option key={item} value={item}>
              {AUTOMATION_META[item].label}{hasActiveAutomation(owner, item) ? ' •' : ''}
            </option>
          ))}
        </select>
        {overridden ? (
          <button
            type="button"
            className="min-h-6 rounded border border-port-warning/60 bg-port-warning/15 px-1.5 text-[10px] text-port-text hover:border-port-accent pointer-coarse:min-h-11"
            aria-label={`Re-enable ${ownerName} ${AUTOMATION_META[target].label} automation`}
            onClick={() => onToggleEnabled(true)}
          >
            Re-enable
          </button>
        ) : curve?.points?.length > 0 ? (
          <>
            <button
              type="button"
              className="min-h-6 rounded border border-port-border px-1 text-[10px] hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-port-on-accent pointer-coarse:min-h-11"
              aria-label={`Toggle ${ownerName} ${AUTOMATION_META[target].label} automation`}
              aria-pressed={active}
              onClick={() => onToggleEnabled(!active)}
            >
              {active ? 'On' : 'Off'}
            </button>
            <button
              type="button"
              className="min-h-6 rounded border border-port-border px-1 text-[10px] text-port-text-muted hover:border-port-accent hover:text-port-text pointer-coarse:min-h-11"
              aria-label={`Clear ${ownerName} ${AUTOMATION_META[target].label} automation`}
              onClick={() => onCommitCurve(null)}
            >
              Clear
            </button>
          </>
        ) : null}
      </div>
      <div className="relative h-14 shrink-0" style={{ width }}>
        <DawAutomationOverlay
          owner={owner} ownerKind={ownerKind} ownerName={ownerName} target={target} color={color}
          session={session} seconds={seconds} width={width} pxPerSec={pxPerSec} snap={snap}
          interactive={interactive} onCommit={onCommitCurve}
        />
      </div>
    </div>
  );
}

function sameTimeRange(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.startSec === b.startSec
    && a.endSec === b.endSec
    && a.laneIds.length === b.laneIds.length
    && a.laneIds.every((id, index) => id === b.laneIds[index]);
}

function timeRangeAt(event, drag, session, snap, seconds, pxPerSec) {
  const { lanes } = drag;
  const first = lanes.findIndex((item) => item.laneId === drag.laneId);
  const scrollTopDelta = (event.currentTarget?.scrollTop ?? 0) - drag.startScrollTop;
  const scrollLeftDelta = (event.currentTarget?.scrollLeft ?? 0) - drag.startScrollLeft;
  const clientY = event.clientY + scrollTopDelta;
  const hit = lanes.findIndex((item) => clientY < item.bottom);
  const last = hit < 0 ? lanes.length - 1 : hit;
  const x = drag.trackLeft - scrollLeftDelta;
  const at = (clientX) => Math.min(seconds, snapSeconds(Math.min(seconds, (clientX - x) / pxPerSec), session, event.altKey ? 'off' : snap));
  const a = at(x + drag.fromSec * pxPerSec);
  const b = at(event.clientX);
  if (first < 0 || a === b) return null;
  return {
    laneIds: lanes.slice(Math.min(first, last), Math.max(first, last) + 1).map((item) => item.laneId),
    startSec: Math.min(a, b),
    endSec: Math.max(a, b),
  };
}

function TimeRangeTint({ range, laneId, pxPerSec }) {
  if (!range?.laneIds.includes(laneId)) return null;
  return (
    <span aria-hidden="true" data-time-selection className="pointer-events-none absolute inset-y-0 z-[1] border-x border-port-accent/70 bg-port-accent/20"
      style={{ left: `calc(${HEADER_WIDTH_REM}rem + ${range.startSec * pxPerSec}px)`, width: (range.endSec - range.startSec) * pxPerSec }} />
  );
}

export default function DawTimeline({
  session, seconds, sources, live = null, engine, playing, positionRevision, pxPerSec, snap,
  selection, onSelect, onOpenCode = null, onEdit, onSeek, footer = null, flush = false,
  follow = false, onFollowChange = null, onPxPerSecChange = null, scrollContainerRef = null,
  automationMode = false, timeSelection = null, onTimeSelection = null, auditionLoop = null,
  onDuplicateSelection = null, onToggleAudition = null, onCommitAuditionLoop = null, onClearRange = null,
}) {
  const width = seconds * pxPerSec;
  const rangeDrag = useRef(null);
  const [rangePreview, setRangePreview] = useState(null);
  const displayedRange = rangePreview ?? timeSelection;
  const beginRange = (event) => {
    if (!onTimeSelection || event.button !== 0 || rangeDrag.current) return;
    const track = event.target.closest('[data-daw-range-track]');
    const laneId = track?.closest('[data-daw-lane-id]')?.dataset.dawLaneId;
    const empty = track === event.target;
    const clipId = event.target.closest('[data-clip-id]')?.dataset.clipId;
    if (!laneId || (!empty && !(event.shiftKey && clipId))) return;
    const trackLeft = track.getBoundingClientRect().left;
    const lanes = [...event.currentTarget.querySelectorAll('[data-daw-lane-id]')].map((node) => ({
      laneId: node.dataset.dawLaneId,
      bottom: node.getBoundingClientRect().bottom,
    }));
    rangeDrag.current = {
      track,
      laneId,
      clipId,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      trackLeft,
      lanes,
      startScrollLeft: event.currentTarget.scrollLeft ?? 0,
      startScrollTop: event.currentTarget.scrollTop ?? 0,
      fromSec: (event.clientX - trackLeft) / pxPerSec,
      lastPreview: null,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.stopPropagation();
  };
  const rangeMoved = (event, drag) => Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= DRAG_SLOP_PX;
  const moveRange = (event) => {
    const drag = rangeDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const next = rangeMoved(event, drag) ? timeRangeAt(event, drag, session, snap, seconds, pxPerSec) : null;
    if (sameTimeRange(drag.lastPreview, next)) return;
    drag.lastPreview = next;
    setRangePreview(next);
  };
  const cancelRange = () => {
    rangeDrag.current = null;
    setRangePreview(null);
  };
  const endRange = (event) => {
    const drag = rangeDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    cancelRange();
    if (rangeMoved(event, drag)) {
      const range = timeRangeAt(event, drag, session, snap, seconds, pxPerSec);
      if (range) onTimeSelection(range);
    } else {
      onSelect({ laneId: drag.laneId, clipId: drag.clipId ?? null, synthTrack: drag.track.dataset.dawRangeTrack || null });
      if (!drag.clipId) onSeek(Math.max(0, drag.fromSec));
    }
  };
  const [targetsByOwner, setTargetsByOwner] = useState({});
  const targetFor = (ownerKey) => targetsByOwner[ownerKey] ?? 'gainDb';
  const setTargetFor = useCallback((ownerKey, nextTarget) => setTargetsByOwner((prev) => ({ ...prev, [ownerKey]: nextTarget })), []);
  const commitLaneAutomation = useCallback((laneId, target, nextCurve) => onEdit((current) => mapLane(current, laneId, (item) => setOwnerAutomation(item, target, nextCurve))), [onEdit]);
  const laneHandlers = useMemo(() => {
    const map = new Map();
    for (const lane of session.lanes) {
      const ownerKey = `lane:${lane.id}`;
      const laneTarget = targetsByOwner[ownerKey] ?? 'gainDb';
      map.set(lane.id, {
        moveUp: () => onEdit((current) => moveLane(current, lane.id, -1)),
        moveDown: () => onEdit((current) => moveLane(current, lane.id, 1)),
        selectLane: () => onSelect({ laneId: lane.id, clipId: null, synthTrack: null }),
        openCode: onOpenCode ? () => onOpenCode(lane.id, null) : null,
        selectClip: (clipId) => onSelect({ laneId: lane.id, clipId, synthTrack: null }),
        setTarget: (next) => setTargetFor(ownerKey, next),
        commitAutomation: (nextCurve) => commitLaneAutomation(lane.id, laneTarget, nextCurve),
      });
    }
    return map;
  }, [session.lanes, onSelect, onEdit, onOpenCode, targetsByOwner, setTargetFor, commitLaneAutomation]);
  const synthLaneData = useMemo(() => {
    const map = new Map();
    for (const lane of session.lanes) {
      const synthScore = lane.kind === 'synth' ? live?.[lane.id]?.validated?.engineScore : null;
      if (!synthScore?.tracks?.length) continue;
      const allTrackNames = synthScore.tracks.map((track) => track.name);
      const selectTrack = new Map(
        synthScore.tracks.map((track) => [track.name, () => onSelect({ laneId: lane.id, clipId: null, synthTrack: track.name })]),
      );
      map.set(lane.id, { allTrackNames, selectTrack });
    }
    return map;
  }, [session.lanes, live, onSelect]);
  const commitGroupAutomation = (groupId, target, nextCurve) => onEdit((current) => ({
    ...current,
    groups: current.groups.map((group) => (group.id === groupId ? { ...group, ...setOwnerAutomation(group, target, nextCurve) } : group)),
  }));
  const toggleGroupAutomation = (groupId, target, enabled) => onEdit((current) => ({
    ...current,
    groups: current.groups.map((group) => (group.id === groupId ? { ...group, ...setAutomationEnabled(group, target, enabled) } : group)),
  }));
  const commitMasterAutomation = (target, nextCurve) => onEdit((current) => ({
    ...current,
    master: { ...current.master, ...setOwnerAutomation(current.master, target, nextCurve) },
  }));
  const toggleMasterAutomation = (target, enabled) => onEdit((current) => ({
    ...current,
    master: { ...current.master, ...setAutomationEnabled(current.master, target, enabled) },
  }));
  // An undo can remove the lane that has the keyboard: the timeline takes over.
  const lanesRef = useSwapFocus(session.lanes.length);
  const lastProgrammaticScrollRef = useRef(null);
  const pendingZoomScrollRef = useRef(null);

  useLayoutEffect(() => {
    const el = lanesRef.current;
    if (!el || pendingZoomScrollRef.current === null) return;
    const nextScrollLeft = pendingZoomScrollRef.current;
    pendingZoomScrollRef.current = null;
    lastProgrammaticScrollRef.current = nextScrollLeft;
    el.scrollLeft = nextScrollLeft;
  }, [pxPerSec, lanesRef]);

  useEffect(() => {
    const el = lanesRef.current;
    if (!el || !onPxPerSecChange) return undefined;
    const onWheel = (event) => {
      if (!event.altKey && !event.ctrlKey) return;
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.004);
      let nextPx = clampPxPerSec(Math.round(pxPerSec * factor));
      if (nextPx === pxPerSec && event.deltaY !== 0) {
        nextPx = clampPxPerSec(pxPerSec + (event.deltaY < 0 ? 1 : -1));
      }
      if (nextPx === pxPerSec) return;
      const rect = el.getBoundingClientRect();
      const pointerOffset = event.clientX - rect.left - timelineHeaderPx(el);
      const timeAtPointer = Math.max(0, (el.scrollLeft + pointerOffset) / pxPerSec);
      pendingZoomScrollRef.current = Math.max(0, timeAtPointer * nextPx - pointerOffset);
      onFollowChange?.(false);
      onPxPerSecChange(nextPx);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [pxPerSec, onPxPerSecChange, onFollowChange, lanesRef]);

  return (
    <div className={flush ? 'flex min-h-full min-w-0 flex-col bg-transparent' : 'flex min-w-0 flex-col overflow-hidden rounded-lg border border-port-border bg-port-card'}>
      <ContextualRangeBar
        session={session}
        timeSelection={timeSelection}
        auditionLoop={auditionLoop}
        onDuplicateSelection={onDuplicateSelection}
        onToggleAudition={onToggleAudition}
        onCommitAuditionLoop={onCommitAuditionLoop}
        onClearRange={onClearRange}
      />
      {automationMode && <AutomationGestureBar snap={snap} />}
      <div
        ref={(node) => {
          lanesRef.current = node;
          if (scrollContainerRef) scrollContainerRef.current = node;
        }}
        role="group"
        aria-label="Timeline"
        className={flush ? 'min-w-0 flex-1 overflow-x-auto bg-transparent' : 'min-w-0 overflow-x-auto'}
        data-daw-timeline
        onPointerDownCapture={beginRange}
        onPointerMoveCapture={moveRange}
        onPointerUpCapture={endRange}
        onPointerCancel={cancelRange}
        onLostPointerCapture={cancelRange}
        // The lane headers cover the left edge and the ruler covers the top: without this, focus on a clip or lyric line under them scrolls nothing.
        style={{ scrollPaddingLeft: `${HEADER_WIDTH_REM}rem`, scrollPaddingTop: '3rem' }}
        onScroll={(event) => {
          if (!follow || !onFollowChange) return;
          const left = event.currentTarget.scrollLeft;
          if (lastProgrammaticScrollRef.current !== null && Math.abs(left - lastProgrammaticScrollRef.current) <= 1) {
            lastProgrammaticScrollRef.current = null;
            return;
          }
          onFollowChange(false);
        }}
      >
        <div className="relative" style={{ width: `calc(${HEADER_WIDTH_REM}rem + ${width}px)` }}>
          <div className="sticky top-0 z-30 flex">
            <div data-daw-corner className="sticky left-0 z-30 flex shrink-0 items-center justify-between gap-1 border-b border-r border-port-border bg-port-card port-opaque-surface px-2"
              style={{ width: `${HEADER_WIDTH_REM}rem` }}>
              <span className="text-[10px] uppercase tracking-wider text-port-text-muted">Bars</span>
              <LoopControls session={session} seconds={seconds} engine={engine} onEdit={onEdit} auditionOverriding={Boolean(auditionLoop)} />
            </div>
            <Ruler session={session} seconds={seconds} pxPerSec={pxPerSec} snap={snap} engine={engine} onSeek={onSeek} auditionLoop={auditionLoop}
              onLoop={(loopRange) => onEdit((current) => ({ ...current, loopRange }))} />
          </div>
        {session.lanes.length === 0 ? (
          <p className="p-4 text-xs text-port-text-muted">No lanes yet. Add a track take, a PortOS Synth part, Tone.js, SuperCollider, or AI part to start arranging.</p>
        ) : session.lanes.map((lane, index) => {
          const canMoveUp = index > 0;
          const canMoveDown = index < session.lanes.length - 1;
          const handlers = laneHandlers.get(lane.id);
          const synthScore = lane.kind === 'synth' ? live?.[lane.id]?.validated?.engineScore : null;
          if (synthScore?.tracks?.length) {
            const synthSource = sources[synthBufferKey(lane.id)];
            const synthData = synthLaneData.get(lane.id);
            return (
              <div key={lane.id} role="group" aria-label={lane.name} data-daw-lane data-daw-lane-id={lane.id} className={`relative ${INSET_RING}`}>
                <SynthGroupHeader
                  lane={lane}
                  score={synthScore}
                  session={session}
                  width={width}
                  headerWidthRem={HEADER_WIDTH_REM}
                  selected={selection?.laneId === lane.id && !selection?.synthTrack}
                  onSelect={handlers.selectLane}
                  onOpenCode={handlers.openCode}
                  onEdit={onEdit}
                  canMoveUp={canMoveUp}
                  canMoveDown={canMoveDown}
                  onMoveUp={handlers.moveUp}
                  onMoveDown={handlers.moveDown}
                />
                {automationMode && (
                  <AutomationBusRow
                    owner={lane} ownerKind="lane" ownerName={lane.name} color={lane.color || studioColor(index)}
                    target={targetFor(`lane:${lane.id}`)} onTargetChange={handlers.setTarget}
                    session={session} seconds={seconds} width={width} pxPerSec={pxPerSec} snap={snap}
                    headerWidthRem={HEADER_WIDTH_REM} interactive={automationMode}
                    onCommitCurve={handlers.commitAutomation}
                    onToggleEnabled={(enabled) => onEdit((current) => mapLane(current, lane.id, (item) => setAutomationEnabled(item, targetFor(`lane:${lane.id}`), enabled)))}
                  />
                )}
                <TimeRangeTint range={displayedRange} laneId={lane.id} pxPerSec={pxPerSec} />
                {synthScore.tracks.map((track, trackIndex) => (
                  <DawSynthTrackRow
                    key={track.name}
                    lane={lane}
                    track={track}
                    trackIndex={trackIndex}
                    allTrackNames={synthData.allTrackNames}
                    score={synthScore}
                    peaks={synthSource?.trackPeaks?.[trackIndex] ?? null}
                    width={width}
                    pxPerSec={pxPerSec}
                    headerWidthRem={HEADER_WIDTH_REM}
                    engine={engine}
                    playing={playing}
                    selected={selection?.laneId === lane.id && selection?.synthTrack === track.name}
                    onSelect={synthData.selectTrack.get(track.name)}
                    onEdit={onEdit}
                    onSeek={onSeek}
                  />
                ))}
              </div>
            );
          }
          const laneColor = lane.color || studioColor(index);
          const laneTarget = targetFor(`lane:${lane.id}`);
          return (
            <div key={lane.id} role="group" aria-label={lane.name} data-daw-lane data-daw-lane-id={lane.id} className={`relative flex border-b border-port-border last:border-b-0 ${INSET_RING}`}>
              <div className="sticky left-0 z-10 shrink-0 border-r border-port-border bg-port-card port-opaque-surface" style={{ width: `${HEADER_WIDTH_REM}rem` }}>
                <DawLaneHeader
                  lane={lane} color={laneColor} engine={engine} playing={playing} groups={session.groups} returns={session.returns}
                  selected={selection?.laneId === lane.id} onSelect={handlers.selectLane} onEdit={onEdit}
                  canMoveUp={canMoveUp} canMoveDown={canMoveDown} onMoveUp={handlers.moveUp} onMoveDown={handlers.moveDown}
                  automationMode={automationMode} automationTarget={laneTarget}
                  onAutomationTargetChange={handlers.setTarget}
                />
              </div>
              <TimeRangeTint range={displayedRange} laneId={lane.id} pxPerSec={pxPerSec} />
              <div className="relative shrink-0" style={{ width }}>
                <DawClipTrack
                  lane={lane} color={laneColor} session={session} sources={sources} width={width}
                  pxPerSec={pxPerSec} snap={snap} selectedClipId={selection?.laneId === lane.id ? selection.clipId : null}
                  onSelect={handlers.selectClip} onEdit={onEdit} onSeek={onSeek}
                />
                <DawAutomationOverlay
                  owner={lane} ownerKind="lane" ownerName={lane.name} target={laneTarget} color={laneColor}
                  session={session} seconds={seconds} width={width} pxPerSec={pxPerSec} snap={snap}
                  interactive={automationMode} onCommit={handlers.commitAutomation}
                />
              </div>
            </div>
          );
        })}
        {automationMode && (session.groups ?? []).map((group, groupIndex) => {
          const groupTarget = targetFor(`group:${group.id}`);
          return (
            <AutomationBusRow
              key={group.id} owner={group} ownerKind="group" ownerName={group.name} color={studioColor(groupIndex + 4)}
              target={groupTarget} onTargetChange={(next) => setTargetFor(`group:${group.id}`, next)}
              session={session} seconds={seconds} width={width} pxPerSec={pxPerSec} snap={snap}
              headerWidthRem={HEADER_WIDTH_REM} interactive={automationMode}
              onCommitCurve={(nextCurve) => commitGroupAutomation(group.id, groupTarget, nextCurve)}
              onToggleEnabled={(enabled) => toggleGroupAutomation(group.id, groupTarget, enabled)}
            />
          );
        })}
        {automationMode && session.master && (
          <AutomationBusRow
            owner={session.master} ownerKind="master" ownerName="Master" color="#f59e0b"
            target={targetFor('master')} onTargetChange={(next) => setTargetFor('master', next)}
            session={session} seconds={seconds} width={width} pxPerSec={pxPerSec} snap={snap}
            headerWidthRem={HEADER_WIDTH_REM} interactive={automationMode}
            onCommitCurve={(nextCurve) => commitMasterAutomation(targetFor('master'), nextCurve)}
            onToggleEnabled={(enabled) => toggleMasterAutomation(targetFor('master'), enabled)}
          />
        )}
        {footer}
        <div className="pointer-events-none absolute inset-y-0 right-0" style={{ left: `${HEADER_WIDTH_REM}rem` }}>
          <Playhead
            engine={engine} playing={playing} pxPerSec={pxPerSec} revision={positionRevision}
            follow={follow} scrollRef={lanesRef} lastProgrammaticScrollRef={lastProgrammaticScrollRef}
          />
        </div>
      </div>
      </div>
    </div>
  );
}
