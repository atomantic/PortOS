/**
 * The start and end handles of a selected timeline block: drag one, or step it with the arrow keys, to trim the entry.
 *
 * `useEdgeTrim` keeps the moving value inside the one block being trimmed and calls `trim.onTrim` once, on release.
 * `trim` must keep its identity, so blocks stay memoized: `{ snap(sec, pxPerSec), frameSec(), limits(lane, entry),
 * onTrim(lane, key, values, options) }`.
 */

import { useRef, useState } from 'react';
import usePointerDrag from '../../hooks/usePointerDrag.js';
import { entryDuration, maxTrimDuration, trimEdges, trimPatch, trimValues } from '../../lib/videoTimelineTrim.js';

// Narrower than this, two handles would leave nothing in the middle to move the block by. A finger's are wider.
const TRIM_MIN_PX = 56;
const TOUCH_TRIM_MIN_PX = 80;
const ARROWS = { ArrowLeft: -1, ArrowRight: 1 };

export function useEdgeTrim({ lane, entry, startSec, pxPerSec, trim, enabled }) {
  const edge = useRef('end');
  const [focused, setFocused] = useState(false);
  const duration = entryDuration(lane, entry);
  const { value, handlers } = usePointerDrag({
    // The lane: the block's own box moves with the drag.
    frameOf: (handle) => handle.parentElement.parentElement,
    canStart: (event) => {
      edge.current = event.currentTarget.dataset.edge;
      return true;
    },
    resolve: ({ dx }) => {
      const from = edge.current === 'start' ? startSec : startSec + duration;
      const to = from + dx / pxPerSec;
      const frame = trim.frameSec();
      // A clip's start edge can be dragged left of 0:00: the clip ripples, so that is more of its head, not a time.
      const snapped = to < 0 ? Math.round(to / frame) * frame : trim.snap(to, pxPerSec);
      return trimValues(lane, entry, edge.current, snapped - from, trim.limits(lane, entry));
    },
    onDrop: (values) => trim.onTrim(lane, entry._key, values),
  });
  const shown = value ? { ...entry, ...trimPatch(lane, entry, value, trim.limits(lane, entry)) } : entry;
  const shownDuration = entryDuration(lane, shown);
  return {
    // The entry as the drag would leave it, its length, and how far its left edge has moved.
    shown,
    duration: shownDuration,
    shiftSec: value && edge.current === 'start' ? duration - shownDuration : 0,
    dragging: value ? edge.current : null,
    // A block that a key press made too narrow keeps its handles while one has focus.
    visible: Boolean(enabled && trim && (duration * pxPerSec >= TRIM_MIN_PX || focused)),
    // From the saved length: hiding a handle under a finger would end its drag.
    narrowForTouch: duration * pxPerSec < TOUCH_TRIM_MIN_PX,
    handleProps: (side) => ({
      ...handlers,
      'data-edge': side,
      onFocus: () => setFocused(true),
      // Tabbing to the other handle keeps them both.
      onBlur: (event) => { if (!event.relatedTarget?.dataset.edge) setFocused(false); },
      onKeyDown: (event) => {
        const direction = ARROWS[event.key];
        if (!direction || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault();
        event.stopPropagation();
        const delta = direction * trim.frameSec() * (event.shiftKey ? 10 : 1);
        trim.onTrim(lane, entry._key, trimValues(lane, entry, side, delta, trim.limits(lane, entry)), { held: event.repeat });
      },
    }),
    maxDuration: () => maxTrimDuration(lane, entry, trim.limits(lane, entry)),
  };
}

export function TrimHandles({ lane, name, edit, className = '' }) {
  if (!edit.visible) return null;
  const length = `${edit.duration.toFixed(2)}s`;
  return trimEdges(lane, edit.shown).map((side) => (
    <div
      key={side}
      role="slider"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label={`Trim ${side} of ${name}`}
      aria-valuemin={0}
      aria-valuemax={Number(edit.maxDuration().toFixed(2))}
      aria-valuenow={Number(edit.duration.toFixed(2))}
      aria-valuetext={`${length} long`}
      {...edit.handleProps(side)}
      className={`absolute inset-y-0 z-[5] flex w-5 pointer-coarse:w-7 items-center justify-center touch-none select-none cursor-ew-resize focus:outline-hidden focus-visible:ring-2 focus-visible:ring-port-text ${side === 'start' ? 'left-0' : 'right-0'} ${edit.narrowForTouch ? 'pointer-coarse:hidden' : ''} ${className}`}
    >
      <span aria-hidden="true" className="h-full max-h-8 w-1.5 rounded bg-port-accent" />
      {edit.dragging === side && (
        <span data-testid="trim-length" className={`absolute top-1/2 -translate-y-1/2 whitespace-nowrap rounded px-1 text-[10px] tabular-nums port-media-overlay pointer-events-none ${side === 'start' ? 'left-full' : 'right-full'}`}>
          {length}
        </span>
      )}
    </div>
  ));
}
