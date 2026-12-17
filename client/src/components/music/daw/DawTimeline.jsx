/**
 * DawTimeline — the zoomable multi-track arrangement.
 *
 * A bar ruler (click or arrow keys to seek, drag to set the loop range) over one row per
 * lane: a sticky header with the lane's mute/solo, level and pan, and a track
 * of clips (`DawClipTrack`). Every drag previews locally and commits one edit
 * on release, so each gesture is one undo step.
 */

import { useEffect, useRef, useState } from 'react';
import { X } from '../../icons';
import { studioColor } from '../studio/studioCode';
import { barSeconds, snapSeconds } from './dawArrangement.js';
import DawClipTrack from './DawClipTrack';
import DawLaneHeader from './DawLaneHeader';

export const HEADER_WIDTH_REM = 14;
const DRAG_SLOP_PX = 3;

function Ruler({ session, seconds, pxPerSec, snap, position, onSeek, onLoop }) {
  const [drag, setDrag] = useState(null); // { from, to, moved }
  const bar = barSeconds(session);
  const bars = Math.ceil(seconds / bar);
  const labelEvery = [1, 2, 4, 8, 16, 32, 64].find((step) => step * bar * pxPerSec >= 36) ?? 128;
  const timeAt = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(seconds, (event.clientX - rect.left) / pxPerSec));
  };
  const loop = drag?.moved ? { startSec: Math.min(drag.from, drag.to), endSec: Math.max(drag.from, drag.to) } : session.loopRange;
  return (
    <div
      role="slider" tabIndex={0} aria-label="Timeline ruler" aria-valuemin={0} aria-valuemax={Math.round(seconds)}
      aria-valuenow={Math.round(position)} aria-valuetext={`Bar ${Math.floor(position / bar) + 1}`}
      className="relative h-7 cursor-pointer touch-none border-b border-port-border bg-port-bg"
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
      onKeyDown={(event) => {
        if (event.key === 'Home') {
          event.preventDefault();
          onSeek(0);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          const step = event.key === 'ArrowRight' ? 1 : -1;
          onSeek(Math.min(seconds, Math.max(0, (Math.floor(position / bar + 1e-9) + step) * bar)));
        }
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

export default function DawTimeline({
  session, seconds, sources, engine, playing, positionRevision, pxPerSec, snap,
  selection, onSelect, onEdit, onSeek, footer = null, flush = false,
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
            {session.loopRange && (
              <button type="button" className="inline-flex min-h-7 items-center gap-1 rounded border border-port-border px-1.5 text-[10px] text-gray-300 hover:border-port-accent pointer-coarse:min-h-11"
                onClick={() => onEdit((current) => ({ ...current, loopRange: null }))}>
                <X className="h-3 w-3" /> Loop
              </button>
            )}
          </div>
          <Ruler session={session} seconds={seconds} pxPerSec={pxPerSec} snap={snap} position={engine?.position() ?? 0} onSeek={onSeek}
            onLoop={(loopRange) => onEdit((current) => ({ ...current, loopRange }))} />
        </div>
        {session.lanes.length === 0 ? (
          <p className="p-4 text-xs text-gray-500">No lanes yet. Add a track take, a PortOS Synth part or a SuperCollider part to start arranging.</p>
        ) : session.lanes.map((lane, index) => (
          <div key={lane.id} className="flex border-b border-port-border last:border-b-0" data-lane-id={lane.id}>
            <div className="sticky left-0 z-10 shrink-0 border-r border-port-border bg-port-card" style={{ width: `${HEADER_WIDTH_REM}rem` }}>
              <DawLaneHeader lane={lane} color={lane.color || studioColor(index)} engine={engine} playing={playing} groups={session.groups}
                selected={selection?.laneId === lane.id} onSelect={() => onSelect({ laneId: lane.id, clipId: null })} onEdit={onEdit} />
            </div>
            <DawClipTrack
              lane={lane} color={lane.color || studioColor(index)} session={session} sources={sources} width={width}
              pxPerSec={pxPerSec} snap={snap} selectedClipId={selection?.laneId === lane.id ? selection.clipId : null}
              onSelect={(clipId) => onSelect({ laneId: lane.id, clipId })} onEdit={onEdit} onSeek={onSeek}
            />
          </div>
        ))}
        {footer}
        <div className="pointer-events-none absolute inset-y-0 right-0" style={{ left: `${HEADER_WIDTH_REM}rem` }}>
          <Playhead engine={engine} playing={playing} pxPerSec={pxPerSec} revision={positionRevision} />
        </div>
      </div>
    </div>
  );
}
