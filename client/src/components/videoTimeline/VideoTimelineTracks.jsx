import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext, KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors,
  closestCenter, SortableContext, horizontalListSortingStrategy, sortableKeyboardCoordinates,
} from '../../lib/dnd/index.js';
import { historySourceDuration, imageLabel, segmentStarts, snapStart, timelineDuration } from '../../lib/videoTimelineModel';
import { trimPatch } from '../../lib/videoTimelineTrim.js';
import { rulerStepSec, rulerTicks } from '../../lib/musicVideoTimeline.js';
import { clamp, formatTimecode } from '../../lib/formatters';
import ReorderControls, { ReorderLiveRegion, useReorderFeedback } from '../ui/ReorderControls.jsx';
import { FloatingLane, LaneTitle, TimelineBlock } from './VideoTimelineLanes';

// A timeline block is both the drag handle and the click-to-select target, and
// dnd-kit's default keyboard codes claim Enter as well as Space. Narrowing the
// drag to Space leaves Enter free to select the block, so the two activations
// can't fight over one keystroke (see `TimelineBlock` in
// components/videoTimeline/VideoTimelineLanes.jsx). Tab stays an end key so tabbing
// away can't strand a drag in flight.
const TIMELINE_KEYBOARD_CODES = {
  start: ['Space'],
  cancel: ['Escape'],
  end: ['Space', 'Tab'],
};

const SortableVideoLane = memo(function SortableVideoLane({
  playSegments, metaFor, imageFor, selectedKey, isSegmentMissing, clipVolume, pxPerSec, trim, selectSegment, removeSegment, moveSegment,
}) {
  // Reordering segments by dragging is the only clip-reorder path on this page,
  // so the KeyboardSensor is what makes the timeline orderable without a mouse.
  // A segment block is its own drag source inside the horizontally scrolling
  // lane, so it cannot take `touch-action: none` without losing touch panning;
  // touch instead picks a block up on a long press, and a swipe still scrolls.
  const laneSensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: TIMELINE_KEYBOARD_CODES,
    }),
  );
  // One list for the life of the lane: a new one re-renders every clip.
  const [sensors] = useState(laneSensors);

  const { announcement, registerControl, announceMove } = useReorderFeedback();

  const count = playSegments.length;
  const moveAndAnnounce = useCallback((oldIdx, newIdx, focusKey = null) => {
    if (oldIdx < 0 || newIdx < 0 || oldIdx === newIdx) return;
    // False: the move waits for a decision about what is attached to the clip.
    if (moveSegment(oldIdx, newIdx) === false) return;
    announceMove(`Moved clip to position ${newIdx + 1} of ${count}.`, focusKey);
  }, [moveSegment, count, announceMove]);

  const onDragEnd = useCallback(({ active, over }) => {
    if (!over || active.id === over.id) return;
    const oldIdx = playSegments.findIndex((s) => s._key === active.id);
    const newIdx = playSegments.findIndex((s) => s._key === over.id);
    moveAndAnnounce(oldIdx, newIdx);
  }, [playSegments, moveAndAnnounce]);

  const reorderControls = useCallback((key, index, className) => (count > 1 ? (
    <ReorderControls
      itemLabel={`clip ${index + 1}`}
      orientation="horizontal"
      canMoveUp={index > 0}
      canMoveDown={index < count - 1}
      onMoveUp={() => moveAndAnnounce(index, index - 1, key)}
      onMoveDown={() => moveAndAnnounce(index, index + 1, key)}
      controlRef={registerControl(key)}
      stopPropagation
      className={className}
      triggerClassName="min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-6 pointer-fine:sm:min-w-6 inline-flex items-center justify-center rounded port-media-overlay hover:bg-port-accent/80 opacity-60 [@media(hover:hover)]:lg:opacity-0 lg:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity focus:outline-hidden focus:ring-2 focus:ring-port-accent"
    />
  ) : null), [count, moveAndAnnounce, registerControl]);

  const segmentKeys = useMemo(() => playSegments.map((s) => s._key), [playSegments]);
  const starts = useMemo(() => segmentStarts(playSegments), [playSegments]);

  // A segment's _key is a generated id, so dnd-kit's stock "draggable item N"
  // announcements say nothing a listener can act on. Positions are what the
  // user is actually rearranging, so announce those.
  const timelineAccessibility = useMemo(() => {
    const positionOf = (id) => segmentKeys.indexOf(id) + 1;
    const total = segmentKeys.length;
    return {
      announcements: {
        onDragStart: ({ active }) => `Picked up clip ${positionOf(active.id)} of ${total}. Use the left and right arrow keys to move it, Space to drop it, or Escape to cancel.`,
        onDragOver: ({ active, over }) => (over
          ? `Clip ${positionOf(active.id)} is over position ${positionOf(over.id)} of ${total}.`
          : `Clip ${positionOf(active.id)} is outside the timeline.`),
        onDragEnd: ({ active, over }) => (over
          ? `Dropped clip in position ${positionOf(over.id)} of ${total}.`
          : `Clip ${positionOf(active.id)} was dropped outside the timeline and did not move.`),
        onDragCancel: ({ active }) => `Cancelled moving clip ${positionOf(active.id)}. It returned to its original position.`,
      },
      screenReaderInstructions: {
        draggable: 'To reorder this clip, press Space. While moving, use the left and right arrow keys to change its position, then press Space to drop it, or Escape to cancel. Press Enter to select the clip and edit it in the inspector.',
      },
    };
  }, [segmentKeys]);

  return (
    <DndContext
      sensors={sensors}
      accessibility={timelineAccessibility}
      collisionDetection={closestCenter}
      onDragEnd={onDragEnd}
    >
      <SortableContext items={segmentKeys} strategy={horizontalListSortingStrategy}>
        {playSegments.map((segment, index) => (
          <TimelineBlock
            key={segment._key}
            clip={segment}
            clipMeta={segment.type === 'clip' ? metaFor(segment.clipId) : null}
            image={segment.type === 'still' ? imageFor(segment.assetFile) : null}
            startSec={starts[index]}
            index={index}
            isSelected={segment._key === selectedKey}
            isMissing={isSegmentMissing(segment)}
            clipVolume={clipVolume}
            pxPerSec={pxPerSec}
            trim={trim}
            onSelect={selectSegment}
            onRemove={removeSegment}
            reorderControls={reorderControls}
          />
        ))}
      </SortableContext>
      <ReorderLiveRegion announcement={announcement} />
    </DndContext>
  );
});

// The lanes' padding: where project time 0 is drawn inside the scroll area.
const LANES_PAD_PX = 8;

// How close a dragged overlay or audio track has to come to the playhead, a clip's start or 0 to stick to it.
const SNAP_PX = 6;

// Memoized apart from the ruler, which renders on every move of the playhead.
const RulerLabels = memo(function RulerLabels({ total, pxPerSec }) {
  const step = rulerStepSec(pxPerSec);
  return rulerTicks(total, step).map((at) => (
    <span key={at} aria-hidden="true" style={{ left: `${at * pxPerSec}px` }} className="absolute inset-y-0 border-l border-port-border pl-1 font-mono text-[10px] leading-4 tabular-nums text-port-text-muted">
      {formatTimecode(at, step < 1 ? 1 : 0)}
    </span>
  ));
});

/** The time scale over the lanes: a press or drag moves the playhead, as do the arrow keys (a frame; a second with Shift), Home and End. */
function TimeRuler({ total, pxPerSec, playheadSec, playheadRef, rulerRef, fps, seek, scrubRef }) {
  const seekTo = (seconds) => seek(clamp(seconds, 0, total));
  // The ruler starts where the lanes draw time 0, and its rectangle moves with their scrolling.
  const seekToPointer = (event) => seekTo((event.clientX - event.currentTarget.getBoundingClientRect().left) / pxPerSec);
  return (
    <div
      ref={rulerRef}
      role="slider" tabIndex={0} aria-label="Timeline ruler" aria-valuemin={0} aria-valuemax={total}
      aria-valuenow={playheadSec} aria-valuetext={formatTimecode(playheadSec)}
      className="relative h-7 pointer-coarse:h-11 overflow-hidden cursor-pointer select-none touch-none border-b border-port-border bg-port-bg focus-visible:-outline-offset-2!"
      onPointerDown={(event) => {
        if (event.button > 0) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        scrubRef.current = event.pointerId;
        seekToPointer(event);
      }}
      onPointerMove={(event) => { if (scrubRef.current === event.pointerId) seekToPointer(event); }}
      // Follows both a release and a cancel.
      onLostPointerCapture={() => { scrubRef.current = null; }}
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const step = event.shiftKey ? 1 : 1 / fps;
        const current = Math.min(playheadRef ? playheadRef.current : playheadSec, total);
        const target = { Home: 0, End: total, ArrowLeft: current - step, ArrowRight: current + step }[event.key];
        if (target === undefined) return;
        event.preventDefault();
        seekTo(target);
      }}
    >
      <RulerLabels total={total} pxPerSec={pxPerSec} />
    </div>
  );
}

/**
 * Keeps the playhead line in view while it moves, and what the user looks at in place while the zoom changes.
 * Scrolling by hand while paused moves neither, so the lanes stay where the user put them.
 * While the playhead is dragged (`scrubRef` holds the pointer) the lanes stay still under the pointer.
 * During active playback, auto-scroll runs inside the rAF tick via `scrollFollowRef` instead of `useLayoutEffect`.
 */
function useLaneScroll({ laneRef, scrubRef, scrollFollowRef, playheadRef, total, playheadSec, playing, pxPerSec, activeStartSec, activeDurationSec }) {
  // Zooming out shrinks the lanes, and the browser cuts the position down before an effect can read it.
  const viewRef = useRef({ left: 0, pxPerSec });
  const scrollTo = useCallback((left) => {
    laneRef.current.scrollLeft = left;
    viewRef.current.left = laneRef.current.scrollLeft;
  }, [laneRef]);

  useLayoutEffect(() => {
    if (!scrollFollowRef) return undefined;
    scrollFollowRef.current = (sec) => {
      if (scrubRef.current !== null || !laneRef.current) return;
      const { clientWidth, scrollLeft } = laneRef.current;
      const line = sec * viewRef.current.pxPerSec + LANES_PAD_PX;
      if (line >= scrollLeft && line <= scrollLeft + clientWidth) return;
      scrollTo(line - clientWidth * 0.1);
    };
    return () => { scrollFollowRef.current = null; };
  }, [scrollFollowRef, laneRef, scrubRef, scrollTo]);

  useLayoutEffect(() => {
    const { left, pxPerSec: before } = viewRef.current;
    if (before === pxPerSec) return;
    viewRef.current.pxPerSec = pxPerSec;
    const width = laneRef.current.clientWidth;
    const currentSec = playheadRef ? Math.min(playheadRef.current, total) : playheadSec;
    const line = currentSec * before + LANES_PAD_PX - left;
    const anchor = line >= 0 && line <= width ? line : width / 2;
    scrollTo(((left + anchor - LANES_PAD_PX) / before) * pxPerSec + LANES_PAD_PX - anchor);
  }, [pxPerSec]);

  useLayoutEffect(() => {
    if (playing || scrubRef.current !== null) return;
    const { clientWidth, scrollLeft } = laneRef.current;
    const line = playheadSec * pxPerSec + LANES_PAD_PX;
    // A clip picked or added at the right edge has to show more than its first pixels.
    const room = playheadSec === activeStartSec ? Math.min(activeDurationSec * pxPerSec, clientWidth / 2) : 0;
    if (line >= scrollLeft && line + room <= scrollLeft + clientWidth) return;
    scrollTo(line - clientWidth * 0.5);
  }, [playheadSec, playing]);

  const onScroll = (event) => { viewRef.current.left = event.currentTarget.scrollLeft; };
  return { ref: laneRef, onScroll };
}

const VideoTimelineTracks = memo(function VideoTimelineTracks({
  playSegments, overlays, playTracks, selection, setSelection, patchLane, removeFromLane, moveSegment,
  playheadRef, playheadLineRef, rulerRef, scrollFollowRef, scrubRef: externalScrubRef, clipVolume,
  metaFor, imageFor, isSegmentMissing, isOverlayMissing, isBedMissing, bedName, bedDurationFor, total, pxPerSec, playheadSec, playing, activeStartSec, activeDurationSec, laneRef, fps, seek,
}) {
  // Stable, so the overlay blocks do not re-render while the playhead moves.
  const overlayName = useCallback((overlay) => imageLabel(imageFor(overlay.assetFile), overlay.assetFile), [imageFor]);
  // `show`: the user picked this clip, so a paused preview goes to it.
  const selectSegment = useCallback((key) => setSelection({ lane: 'segment', key, show: true }), [setSelection]);
  const removeSegment = useCallback((key) => removeFromLane('segment', key), [removeFromLane]);
  const selectOverlay = useCallback((key) => setSelection({ lane: 'overlay', key }), [setSelection]);
  const removeOverlay = useCallback((key) => removeFromLane('overlay', key), [removeFromLane]);
  const selectBed = useCallback((key) => setSelection({ lane: 'audio', key }), [setSelection]);
  const removeBed = useCallback((key) => removeFromLane('audio', key), [removeFromLane]);

  // `inPlace`: the page stays where the drag ended.
  const moveEntry = useCallback((lane, key, startSec) => {
    patchLane(lane, key, () => ({ startSec }), 'start change');
    setSelection({ lane, key, inPlace: true });
  }, [patchLane, setSelection]);
  const moveOverlay = useCallback((key, startSec) => moveEntry('overlay', key, startSec), [moveEntry]);
  const moveBed = useCallback((key, startSec) => moveEntry('audio', key, startSec), [moveEntry]);
  const snap = useCallback(
    (sec, scale) => snapStart(sec, [0, playheadRef.current, ...segmentStarts(playSegments)], SNAP_PX / scale, fps),
    [playSegments, playheadRef, fps],
  );

  // What a dragged edge needs. The blocks keep one object for good and it reads the latest render, so an edit or a
  // measured file length re-renders none of them on this account.
  const trimRef = useRef(null);
  trimRef.current = { playSegments, fps, metaFor, bedDurationFor, patchLane };
  const [trim] = useState(() => ({
    frameSec: () => 1 / trimRef.current.fps,
    // The cut's own end is a cut too: a sound is often trimmed to it.
    snap: (sec, scale) => {
      const { playSegments: segments, fps: rate } = trimRef.current;
      return snapStart(sec, [0, playheadRef.current, ...segmentStarts(segments), timelineDuration(segments)], SNAP_PX / scale, rate);
    },
    limits: (lane, entry) => {
      if (lane === 'audio') return { sourceDur: trimRef.current.bedDurationFor?.(entry) ?? null };
      if (lane !== 'segment' || entry.type === 'still') return {};
      const meta = trimRef.current.metaFor(entry.clipId);
      return { sourceDur: historySourceDuration(meta), sourceFps: meta?.fps };
    },
    onTrim: (lane, key, values, options) => {
      const what = lane === 'segment' && values.durationSec === undefined ? 'trim' : 'length change';
      trimRef.current.patchLane(lane, key, (entry) => trimPatch(lane, entry, values, trim.limits(lane, entry)), what, options);
    },
  }));

  const fallbackScrubRef = useRef(null);
  const scrubRef = externalScrubRef ?? fallbackScrubRef;
  const laneScroll = useLaneScroll({
    laneRef, scrubRef, scrollFollowRef, playheadRef, total, playheadSec, playing, pxPerSec, activeStartSec, activeDurationSec,
  });

  return (
    <div {...laneScroll} id="timeline-lanes" role="group" aria-label="Timeline lanes" className="bg-port-card/30 border border-port-border rounded-lg p-2 overflow-x-auto">
      {playSegments.length === 0 && overlays.length === 0 && playTracks.length === 0 ? (
        <div className="text-xs text-gray-500 py-6 text-center">
          Drag-drop reorder once you've added clips. Add clips, stills, overlays and audio from the library.
        </div>
      ) : (
        /* Every lane renders whenever ANY lane has content. Gating the
           free lanes on the video lane would strand an overlay or bed
           added to an empty project — unselectable and unremovable until
           a video segment happened to be added. */
        <div className="relative min-w-60 space-y-1" style={{ width: `${total * pxPerSec}px` }}>
          {playSegments.length > 0 && (
            <TimeRuler total={total} pxPerSec={pxPerSec} playheadSec={playheadSec} playheadRef={playheadRef} rulerRef={rulerRef} fps={fps} seek={seek} scrubRef={scrubRef} />
          )}
          <LaneTitle>Video</LaneTitle>
          <div className="relative h-20">
            {playSegments.length === 0 ? (
              <div className="text-[10px] text-gray-600 pl-2 py-2">Add a clip or a still from the library</div>
            ) : (
              <>
                <SortableVideoLane
                  playSegments={playSegments}
                  metaFor={metaFor}
                  imageFor={imageFor}
                  selectedKey={selection?.lane === 'segment' ? selection.key : null}
                  isSegmentMissing={isSegmentMissing}
                  clipVolume={clipVolume}
                  pxPerSec={pxPerSec}
                  trim={trim}
                  selectSegment={selectSegment}
                  removeSegment={removeSegment}
                  moveSegment={moveSegment}
                />
                {/* Marks the clip in the preview. Drawn over the lane, so no clip re-renders while the film plays. */}
                <div
                  data-testid="playing-clip"
                  aria-hidden="true"
                  style={{ left: `${activeStartSec * pxPerSec}px`, width: `${activeDurationSec * pxPerSec}px` }}
                  className="absolute inset-y-0 z-20 border-2 border-port-accent rounded-md pointer-events-none"
                />
              </>
            )}
          </div>
          <FloatingLane
            title="Overlays"
            lane="overlay"
            trim={trim}
            entries={overlays}
            emptyHint="Add an overlay from the Stills tab"
            tone="bg-port-accent/15 border-port-accent/40"
            labelOf={overlayName}
            isMissing={isOverlayMissing}
            selectedKey={selection?.lane === 'overlay' ? selection.key : null}
            pxPerSec={pxPerSec}
            snap={snap}
            onSelect={selectOverlay}
            onMove={moveOverlay}
            onRemove={removeOverlay}
          />

          <FloatingLane
            title="Audio"
            lane="audio"
            trim={trim}
            entries={playTracks}
            emptyHint="Add an audio track from the Audio tab"
            tone="bg-port-success/15 border-port-success/40"
            labelOf={bedName}
            isMissing={isBedMissing}
            selectedKey={selection?.lane === 'audio' ? selection.key : null}
            pxPerSec={pxPerSec}
            snap={snap}
            onSelect={selectBed}
            onMove={moveBed}
            onRemove={removeBed}
          />
          <div
            ref={playheadLineRef}
            data-testid="playhead"
            aria-hidden="true"
            style={{ transform: `translateX(${playheadSec * pxPerSec}px)` }}
            className="absolute inset-y-0 left-0 z-20 w-px bg-port-accent pointer-events-none"
          />
        </div>
      )}
    </div>
  );
});

export default VideoTimelineTracks;
