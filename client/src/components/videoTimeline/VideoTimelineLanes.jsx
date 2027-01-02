/**
 * Presentational blocks for the layered video timeline editor.
 *
 * Every lane shares one time scale: a block starts at `start × pxPerSec` and is
 * `duration × pxPerSec` long, so a clip and the sound under it line up at any
 * zoom. The video lane is dnd-sortable; the overlay and audio lanes are
 * free-floating. All blocks are memoized — the editor's playhead advances once
 * per animation frame during playback, so an unmemoized block would re-render
 * (and, in the video lane, re-run `useSortable`) 60×/s.
 */

import { memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useSortable } from '../../lib/dnd/index.js';
import MediaImage from '../MediaImage';
import { X, Film, Link2, Plus, Pause, Play, Zap } from '../icons';
import SourceWaveform from '../media/waveform/SourceWaveform.jsx';
import { TrimHandles, useEdgeTrim } from './VideoTimelineTrimHandles.jsx';
import { clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { releaseMediaLevel } from '../../lib/mediaLevel.js';
import usePointerDrag from '../../hooks/usePointerDrag.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { formatDateTime, formatDurationSec, libraryAudioName } from '../../lib/formatters';
import { dndTransformToCss } from '../../lib/dndTransform';
import { segmentEffectLabels } from '../../lib/timelineClipEffects.js';
import { assetUrl, historySourceDuration, imageLabel, laneRows, segmentDuration, segmentLabel, segmentName, shortName } from '../../lib/videoTimelineModel';
import { AUDIO_ASSET_KINDS } from '../../../../server/lib/video/videoTimelineConstraints.js';

// Below this width a block has no room for its text and buttons: it only selects, and the inspector holds the actions.
const CONTROLS_MIN_PX = 56;
const LANE_ROW_PX = 32;
// A finger needs 44px to select the block beside the 44px button.
const TOUCH_CONTROLS_MIN_PX = 100;
const touchControls = (width) => (width < TOUCH_CONTROLS_MIN_PX ? 'pointer-coarse:hidden' : '');
// Two 28px handles, the 44px remove button and a little of the block to move it by.
const TRIMMED_REMOVE_MIN_PX = 110;

// Black wedge over the head or tail of a block, sized to the fade's share of
// the segment — the cut reads at a glance without opening the inspector.
function FadeRamp({ side, fadeSec, duration }) {
  if (!(fadeSec > 0)) return null;
  return (
    <span
      data-testid={`fade-${side}-ramp`}
      aria-hidden="true"
      style={{ width: `${Math.min(100, (fadeSec / duration) * 100)}%` }}
      className={`absolute inset-y-0 pointer-events-none ${
        side === 'in'
          ? 'left-0 rounded-l-md bg-linear-to-r from-black/80 to-transparent'
          : 'right-0 rounded-r-md bg-linear-to-l from-black/80 to-transparent'
      }`}
    />
  );
}

// Hatched tail over the last `holdSec` of a block: the clip's final frame is held there (Film's Hold last frame).
function HoldTail({ holdSec, duration }) {
  if (!(holdSec > 0)) return null;
  return (
    <span
      data-testid="hold-tail"
      aria-hidden="true"
      title={`Last frame held for ${holdSec.toFixed(2)}s`}
      style={{
        width: `${Math.min(100, (holdSec / duration) * 100)}%`,
        backgroundImage: 'repeating-linear-gradient(135deg, rgba(255,255,255,0.28) 0 3px, transparent 3px 7px)',
      }}
      className="absolute inset-y-0 right-0 rounded-r-md border-l border-dashed border-white/60 pointer-events-none"
    />
  );
}

// Draggable+sortable video-lane block. Its border is drawn by a layer inside it: a border of its own would keep a
// clip of a few pixels wider than its length.
export const TimelineBlock = memo(function TimelineBlock({
  clip: saved, clipMeta, image, startSec, index, isSelected, isMissing, clipVolume = 1, pxPerSec, trim, onSelect, onRemove, reorderControls,
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: saved._key });
  const edit = useEdgeTrim({ lane: 'segment', entry: saved, startSec, pxPerSec, trim, enabled: isSelected && !isMissing });
  // While an edge is dragged, the block shows the clip as the drag would leave it.
  const clip = edit.shown;
  const isStill = clip.type === 'still';
  const dur = segmentDuration(clip);
  const width = dur * pxPerSec;
  const roomy = width >= CONTROLS_MIN_PX;
  // The buttons at the right edge make way for the end handle.
  const rightEdge = edit.visible ? 'right-5 pointer-coarse:right-7' : 'right-0';
  // The full name: CSS cuts the caption where the block ends, and the tooltip keeps all of it.
  const label = segmentLabel(clip, clipMeta, image);
  const caption = isMissing ? '(missing)' : label;
  const length = isStill ? `still · ${dur.toFixed(2)}s` : `${dur.toFixed(2)}s${clip.holdSec > 0 ? ' · hold' : ''}`;
  const effects = segmentEffectLabels(clip).join(', ');
  const corners = width >= 16 ? 'rounded-md' : '';
  const thumbSrc = isStill
    ? assetUrl(clip.assetKind, clip.assetFile)
    : (clipMeta?.thumbnail ? assetUrl('video-thumbnails', clipMeta.thumbnail) : null);
  const style = {
    transform: dndTransformToCss(transform),
    transition,
    left: `${(startSec + edit.shiftSec) * pxPerSec}px`,
    width: `${width}px`,
    opacity: isDragging ? 0.4 : 1,
  };
  return (
    <div
      ref={setNodeRef}
      data-entry-key={clip._key}
      style={style}
      className={`always-dark absolute inset-y-0 select-none group focus-within:z-10 ${corners} ${isDragging || edit.dragging ? 'z-10' : ''} ${isMissing ? 'bg-port-error/20' : 'bg-port-card'}`}
    >
      {/* Enter clicks the native button; the keyboard sensor owns Space. */}
      <button
        type="button"
        aria-pressed={isSelected}
        className={`absolute inset-0 h-full w-full text-left ${corners}`}
        title={`${caption} · ${length}${isStill && caption !== clip.assetFile ? ` · ${clip.assetFile}` : ''}${effects ? ` · effects: ${effects}` : ''}`}
        onClick={() => onSelect(clip._key)}
        {...attributes}
        {...listeners}
      >
        {thumbSrc && (
          <MediaImage thumbnail src={thumbSrc} alt="" draggable={false} className={`w-full h-full object-cover opacity-80 ${corners}`} />
        )}
        <FadeRamp side="in" fadeSec={clip.fadeInSec} duration={dur} />
        <HoldTail holdSec={clip.holdSec} duration={dur} />
        <FadeRamp side="out" fadeSec={clip.fadeOutSec} duration={dur} />
        <span className={`absolute inset-0 pointer-events-none transition-colors ${corners} ${
          isMissing
            ? 'border-2 border-port-error'
            : isSelected
              ? 'border-2 border-port-accent bg-port-accent/30'
              : `${roomy ? 'border-2' : 'border'} border-port-border group-hover:border-port-accent/50`
        }`}
        />
        {/* The name brings its own dark strip: a picture can be white, and the hold tail and the selection tint lie over it. */}
        <span className={roomy ? 'absolute inset-x-0.5 bottom-0.5 rounded-b px-1 pb-0.5 pt-3 bg-linear-to-t from-black/80 via-black/65 via-60% to-transparent text-[10px] text-white truncate font-medium' : 'sr-only'}>
          {caption}
        </span>
        <span className={roomy ? 'absolute top-1 left-1.5 flex items-center gap-0.5 text-[9px] port-media-overlay px-1 rounded' : 'sr-only'}>
          {length}
          {effects && (
            <>
              {roomy && <Zap className="h-2.5 w-2.5 shrink-0" aria-hidden="true" data-testid="effects-mark" />}
              <span className="sr-only">{` · effects: ${effects}`}</span>
            </>
          )}
        </span>
        {/* A narrow block has no room for the badge. */}
        {effects && !roomy && <span aria-hidden="true" data-testid="effects-mark" className="absolute inset-x-0 top-0 h-1 bg-port-accent pointer-events-none" />}
      </button>
      {/* The clip's own sound, between the length badge and the name. */}
      {!isStill && !isMissing && (
        <SourceWaveform
          kind="video" asset={clip.clipId} sourceStart={clip.inSec} sourceEnd={clip.outSec} rate={clipSpeedRate(clip)}
          reverse={clip.reverse === true} blockSec={dur} widthPx={width} muted={(clip.volume ?? 1) * clipVolume === 0}
          className="absolute inset-x-0 top-5 bottom-6"
        />
      )}
      {roomy && (
        <button
          type="button"
          onClick={() => onRemove(clip._key)}
          className={`absolute top-0 ${rightEdge} inline-flex min-w-[44px] min-h-[44px] pointer-fine:min-w-6 pointer-fine:min-h-6 items-start justify-end p-1 rounded opacity-40 [@media(hover:hover)]:lg:opacity-0 lg:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity text-white group/remove ${touchControls(width)}`}
          title="Remove from timeline"
          aria-label={`Remove ${isMissing ? 'missing clip' : segmentName(clip, clipMeta, image)} from timeline`}
        >
          <span className="inline-flex items-center justify-center p-0.5 bg-black/60 group-hover/remove:bg-port-error rounded transition-colors" aria-hidden="true">
            <X className="w-3 h-3" />
          </span>
        </button>
      )}
      {roomy && reorderControls(clip._key, index, `absolute bottom-0 ${rightEdge} z-10 ${touchControls(width)}`)}
      <TrimHandles lane="segment" name={isMissing ? 'missing clip' : segmentName(clip, clipMeta, image)} edit={edit} />
    </div>
  );
});

// Narrower than this, a free-lane block keeps a target this wide around a bar of its true length.
const MIN_TARGET_PX = 28;

// A free-floating lane block (overlay or audio bed). Unlike the video lane
// these are positioned by absolute project time, so they carry no sort order:
// a sideways drag changes that time. A finger drags the selected block only, so
// a swipe over any other still scrolls the lanes. `snap` gives the start to use
// for a dragged one.
export const LaneBlock = memo(function LaneBlock({
  entry: saved, lane, label, tone, isSelected, isMissing, pxPerSec, row = 0, snap, trim, onSelect, onMove, onRemove,
}) {
  const edit = useEdgeTrim({ lane, entry: saved, startSec: saved.startSec || 0, pxPerSec, trim, enabled: isSelected && !isMissing });
  const entry = edit.shown;
  const { value: draggedSec, handlers } = usePointerDrag({
    // The lane: the block's own box moves with the drag.
    frameOf: (button) => button.parentElement.parentElement,
    canStart: (event) => event.pointerType !== 'touch' || isSelected,
    resolve: ({ dx }) => snap((entry.startSec || 0) + dx / pxPerSec, pxPerSec),
    onDrop: (startSec) => onMove(entry._key, startSec),
  });
  const barWidth = (entry.durationSec || 0) * pxPerSec;
  const width = Math.max(MIN_TARGET_PX, barWidth);
  // With handles at both ends, the button needs a wider block to leave something to hold.
  const showRemove = width >= (edit.visible ? TRIMMED_REMOVE_MIN_PX : CONTROLS_MIN_PX);
  const waveStyle = useMemo(() => ({ width: `${barWidth}px` }), [barWidth]);
  const style = {
    left: `${(draggedSec ?? entry.startSec ?? 0) * pxPerSec}px`,
    width: `${width}px`,
    top: `${row * LANE_ROW_PX + 4}px`,
  };
  return (
    <div data-entry-key={entry._key} style={style} className={`absolute h-6 group focus-within:z-10 ${isSelected || draggedSec !== null || edit.dragging ? 'z-10' : ''}`}>
      {/* Under the button, whose tint and name are drawn over it. Overlays are pictures. */}
      {AUDIO_ASSET_KINDS.includes(entry.assetKind) && !isMissing && (
        <SourceWaveform
          kind={entry.assetKind} asset={entry.assetFile} sourceStart={entry.offsetSec || 0}
          sourceEnd={(entry.offsetSec || 0) + (entry.durationSec || 0)} blockSec={entry.durationSec || 0}
          widthPx={barWidth} muted={entry.volume === 0} className="absolute inset-y-0 left-0" style={waveStyle}
        />
      )}
      <button
        type="button"
        aria-pressed={isSelected}
        className={`absolute inset-0 h-full w-full rounded text-left cursor-grab active:cursor-grabbing select-none ${isSelected ? 'touch-none' : ''}`}
        title={`${entry.assetKind === 'images' && label !== entry.assetFile ? `${label} · ` : ''}${entry.assetFile}${entry.attachment ? ' · attached to a clip' : ''}`}
        onClick={() => onSelect(entry._key)}
        {...handlers}
      >
        <span
          style={{ width: `${Math.max(1, barWidth)}px` }}
          className={`absolute inset-y-0 left-0 rounded border ${
            isMissing
              ? 'bg-port-error/20 border-port-error'
              : isSelected
                ? 'border-port-accent bg-port-accent/20'
                : `${tone} group-hover:border-port-accent/50`
          }`}
        />
        {/* In normal flow, so a long block's name stays in view while the lanes scroll. */}
        <span className={`sticky left-1 inline-block max-w-full truncate px-1 text-[9px] leading-6 text-white ${showRemove ? 'pr-8' : ''}`}>
          {entry.attachment && <Link2 data-testid="attached-mark" className="mr-0.5 inline h-2.5 w-2.5" aria-hidden="true" />}
          {isMissing ? '(missing)' : label}
        </span>
      </button>
      {showRemove && (
        <button
          type="button"
          onClick={() => onRemove(entry._key)}
          className={`absolute top-1/2 ${edit.visible ? 'right-5 pointer-coarse:right-7' : 'right-0'} -translate-y-1/2 inline-flex min-w-[44px] min-h-[44px] items-center justify-center p-1 text-white/70 hover:text-port-error`}
          title="Remove"
          aria-label={`Remove ${shortName(label)} from timeline`}
        >
          <X className="w-3 h-3" aria-hidden="true" />
        </button>
      )}
      {/* 24px tall, so a finger gets handles that reach past the block. */}
      <TrimHandles lane={lane} name={isMissing ? 'missing entry' : shortName(label)} edit={edit} className="pointer-coarse:-inset-y-2.5" />
    </div>
  );
});

/** A lane's name, which stays in view while the lanes scroll sideways. */
export const LaneTitle = ({ children }) => (
  <div className="sticky left-0 w-fit text-[9px] uppercase tracking-wide text-gray-600 px-0.5 pt-1">{children}</div>
);

/** One free-floating lane (overlays or audio). Entries that would cover each other get a row each. */
export const FloatingLane = memo(function FloatingLane({
  title, lane, entries, emptyHint, tone, labelOf, isMissing, selectedKey, pxPerSec, snap, trim, onSelect, onMove, onRemove,
}) {
  const { rows, count } = useMemo(() => laneRows(entries, MIN_TARGET_PX / pxPerSec), [entries, pxPerSec]);
  return (
    <>
      <LaneTitle>{title}</LaneTitle>
      <div className="relative bg-port-bg/40 rounded" style={{ height: `${count * LANE_ROW_PX}px` }}>
        {entries.length === 0 && (
          <span className="sticky left-2 inline-block text-[10px] leading-8 text-gray-600">{emptyHint}</span>
        )}
        {entries.map((entry, index) => (
          <LaneBlock
            key={entry._key}
            entry={entry}
            lane={lane}
            trim={trim}
            label={labelOf(entry)}
            tone={tone}
            isSelected={entry._key === selectedKey}
            isMissing={isMissing(entry)}
            pxPerSec={pxPerSec}
            row={rows[index]}
            snap={snap}
            onSelect={onSelect}
            onMove={onMove}
            onRemove={onRemove}
          />
        ))}
      </div>
    </>
  );
});

const ADD_CLIP_HINT = 'Adds after the selected clip, or at the end';

// Library tile — a clip from history: its picture, or the clip itself while it plays, and "Add to timeline".
export const LibraryTile = memo(function LibraryTile({ clip, isPlaying, onPlay, onPlayError, onAdd, onOpenSource }) {
  const dur = historySourceDuration(clip);
  const label = clip.prompt || clip.title || '';
  const made = formatDateTime(clip.createdAt);
  const src = clip.filename ? `/data/videos/${encodeURIComponent(clip.filename)}` : null;
  const swapRef = useSwapFocus(isPlaying);
  // Before paint, so the browser still counts the press on Play and allows sound.
  useLayoutEffect(() => {
    if (!isPlaying) return undefined;
    const video = swapRef.current;
    // A file that does not load reports through `onError`.
    video.play().catch(() => {});
    // A removed element would play on.
    return () => video.pause();
  }, [isPlaying]);
  return (
    <div className="bg-port-card border border-port-border rounded-md overflow-hidden hover:border-port-accent/50 transition-colors">
      <div className="aspect-video bg-port-bg relative">
        {isPlaying ? (
          <video
            ref={swapRef}
            src={src}
            controls
            playsInline
            tabIndex={0}
            aria-label={label || 'Clip'}
            onError={onPlayError}
            className="w-full h-full object-contain bg-black"
          />
        ) : clip.thumbnail ? (
          <MediaImage thumbnail src={assetUrl('video-thumbnails', clip.thumbnail)} alt={label} className="w-full h-full object-cover" loading="lazy" />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-gray-600">
            <Film className="w-6 h-6" />
          </div>
        )}
        {!isPlaying && src && (
          <button
            ref={swapRef}
            type="button"
            onClick={() => onPlay(clip)}
            aria-label={`Play ${label || 'clip'}, ${made}`}
            className="group absolute inset-0 flex min-h-[44px] min-w-[44px] items-center justify-center focus-visible:-outline-offset-2!"
          >
            <span className="flex size-9 items-center justify-center rounded-full border border-port-border port-media-overlay-strong group-hover:border-port-accent">
              <Play className="size-4" aria-hidden="true" />
            </span>
          </button>
        )}
        {!isPlaying && dur != null && (
          <span className="absolute bottom-1 right-1 text-[9px] px-1 py-0.5 port-media-overlay-strong rounded pointer-events-none">
            {dur.toFixed(1)}s
          </span>
        )}
      </div>
      <div className="p-1.5 space-y-1">
        <p className="text-[10px] text-port-text line-clamp-2" title={label}>{label}</p>
        <p className="text-[10px] text-port-text-muted tabular-nums">{made}</p>
        <button
          type="button"
          onClick={() => onAdd(clip)}
          title={ADD_CLIP_HINT}
          className="port-studio-btn port-btn-tint w-full flex items-center justify-center gap-1 px-1.5 py-1 text-[10px] pointer-coarse:min-h-11 rounded"
        >
          <Plus className="w-3 h-3" /> Add to timeline
        </button>
        {src && onOpenSource && (
          <button
            type="button"
            onClick={() => onOpenSource(clip)}
            title="Opens the take in the source monitor, to mark the part you need"
            aria-label={`Mark a range of ${label || 'clip'}, ${made}`}
            className="port-studio-btn w-full px-1.5 py-1 text-[10px] pointer-coarse:min-h-11 rounded"
          >
            Mark a range
          </button>
        )}
      </div>
    </div>
  );
});

// Gallery tile — one image, two destinations. A still joins the video lane as
// its own held segment; an overlay floats above whatever is playing at the
// current playhead.
export const StillTile = memo(function StillTile({ image, onAddStill, onAddOverlay }) {
  const src = assetUrl('images', image.filename);
  const name = imageLabel(image);
  return (
    <div className="bg-port-card border border-port-border rounded-md overflow-hidden hover:border-port-accent/50 transition-colors">
      <div className="aspect-video bg-port-bg">
        {src && <img src={src} alt={name} className="w-full h-full object-cover" loading="lazy" />}
      </div>
      <div className="p-1.5 space-y-1">
        <p className="text-[10px] text-gray-300 truncate" title={`${name} · ${image.filename}`}>{name}</p>
        <div className="flex gap-1">
          <button
            type="button"
            onClick={() => onAddStill(image)}
            title={ADD_CLIP_HINT}
            className="port-studio-btn port-btn-tint flex-1 px-1 py-1 text-[10px] pointer-coarse:min-h-11 rounded"
          >
            Still
          </button>
          <button
            type="button"
            onClick={() => onAddOverlay(image)}
            className="flex-1 px-1 py-1 bg-port-card border border-port-border hover:border-port-accent text-gray-300 text-[10px] pointer-coarse:min-h-11 rounded"
          >
            Overlay
          </button>
        </div>
      </div>
    </div>
  );
});

export const AudioRow = memo(function AudioRow({ track, isPlaying, onToggleAudition, onAdd }) {
  const name = libraryAudioName(track);
  const auditionLabel = `${isPlaying ? 'Pause' : 'Play'} ${name}`;
  const AuditionIcon = isPlaying ? Pause : Play;
  return (
    <div className="flex items-center gap-2 bg-port-card border border-port-border rounded-md px-2 py-1.5 hover:border-port-accent/50 transition-colors">
      <button
        type="button"
        onClick={() => onToggleAudition(track)}
        aria-label={auditionLabel}
        className="inline-flex size-7 pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 items-center justify-center rounded border border-port-border text-port-accent hover:border-port-accent"
      >
        <AuditionIcon className="size-3.5" aria-hidden="true" />
      </button>
      {/* Versions of one soundtrack differ only at the end of the name, so it wraps instead of being cut. */}
      <span className="min-w-0 flex-1 text-[10px] text-port-text" title={`${name}\n${track.filename}`}>
        <span className="line-clamp-4 break-words">{name}</span>
        {track.artist && <span className="block truncate text-port-text-muted">{track.artist}</span>}
        {Number.isFinite(track.durationSec) && track.durationSec >= 0 && (
          <span className="block tabular-nums text-port-text-muted">{formatDurationSec(track.durationSec)}</span>
        )}
      </span>
      <button
        type="button"
        onClick={() => onAdd(track)}
        className="port-studio-btn port-btn-tint px-1.5 py-1 text-[10px] pointer-coarse:min-h-11 rounded shrink-0"
      >
        Add
      </button>
    </div>
  );
});

/**
 * One hidden `<audio>` element for a bed track, registered in the editor's
 * playback registry for as long as it is mounted.
 *
 * A component rather than an inline `ref` callback so the registration is tied
 * to the element's LIFETIME, not to render identity: an inline
 * `ref={(el) => ...}` is a fresh function every render, so React detaches and
 * re-attaches it on each frame of playback — and its `el === null` call, which
 * is also how a genuine removal arrives, can't tell the two apart. Unmount is
 * unambiguous, so this is where a removed bed gets paused; a detached but still
 * playing `<audio>` keeps producing sound in some browsers.
 */
export function BedAudio({ trackKey, assetId, src, registry, onDuration }) {
  const elRef = useRef(null);
  useEffect(() => {
    const el = elRef.current;
    if (!el) return undefined;
    registry.set(trackKey, el);
    return () => {
      el.pause();
      releaseMediaLevel(el);
      registry.delete(trackKey);
    };
  }, [trackKey, registry, src]);

  // Report the file's real length so the preview can resolve this placement the
  // way the export's probe does (see `resolvePlaybackLanes`). Only a finite,
  // positive duration counts — a stream reports Infinity and a failed load
  // never fires `loadedmetadata`, and both must leave the authored span alone.
  // The listener belongs to this effect run: a changed asset or an unmount
  // disarms it, so a late load can't attribute its length to another file.
  useEffect(() => {
    const el = elRef.current;
    if (!el || !onDuration) return undefined;
    let current = true;
    const report = () => {
      if (current && Number.isFinite(el.duration) && el.duration > 0) onDuration(assetId, el.duration);
    };
    if (el.readyState >= 1) report();
    el.addEventListener('loadedmetadata', report);
    return () => {
      current = false;
      el.removeEventListener('loadedmetadata', report);
    };
  }, [assetId, src, onDuration]);

  if (!src) return null;
  // Keyed by `src` so a different file always mounts a fresh element: its
  // readyState/duration can never be read back as the previous file's.
  return <audio key={src} ref={elRef} src={src} preload="auto" className="hidden" />;
}
