/**
 * Presentational blocks for the layered video timeline editor.
 *
 * The video lane is dnd-sortable and lays its blocks out sequentially; the
 * overlay and audio lanes are free-floating and position every block by
 * absolute project time. All of them are memoized — the editor's playhead
 * advances once per animation frame during playback, so an unmemoized block
 * would re-render (and, in the video lane, re-run `useSortable`) 60×/s.
 */

import { memo, useEffect, useMemo, useRef } from 'react';
import { useSortable } from '../../lib/dnd/index.js';
import MediaImage from '../MediaImage';
import { X, Film, Plus, Pause, Play } from '../icons';
import { formatDurationSec } from '../../lib/formatters';
import { dndTransformToCss } from '../../lib/dndTransform';
import { assetUrl, historySourceDuration, segmentDuration } from '../../lib/videoTimelineModel';

const segmentLabel = (segment, meta) => {
  if (!segment) return 'clip';
  if (segment.type === 'still') return segment.assetFile || 'still';
  return meta?.prompt?.trim().slice(0, 40) || meta?.title?.trim().slice(0, 40) || 'clip';
};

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
          ? 'left-0 rounded-l-md bg-gradient-to-r from-black/80 to-transparent'
          : 'right-0 rounded-r-md bg-gradient-to-l from-black/80 to-transparent'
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

// Draggable+sortable video-lane block. Snaps the segment's project-time length
// to a width derived from `pxPerSec` so longer segments visibly take more
// horizontal space.
export const TimelineBlock = memo(function TimelineBlock({
  clip, clipMeta, isSelected, isMissing, pxPerSec, onSelect, onRemove, reorderControls,
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: clip._key });
  const isStill = clip.type === 'still';
  const dur = Math.max(0.05, segmentDuration(clip));
  const label = segmentLabel(clip, clipMeta);
  const removeLabel = isMissing ? 'missing clip' : label;
  const thumbSrc = isStill
    ? assetUrl(clip.assetKind, clip.assetFile)
    : (clipMeta?.thumbnail ? assetUrl('video-thumbnails', clipMeta.thumbnail) : null);
  const style = {
    transform: dndTransformToCss(transform),
    transition,
    width: `${Math.max(60, dur * pxPerSec)}px`,
    opacity: isDragging ? 0.4 : 1,
  };
  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`relative shrink-0 h-20 rounded-md border-2 select-none transition-colors group ${
        isMissing
          ? 'bg-port-error/20 border-port-error'
          : isSelected
            ? 'border-port-accent bg-port-accent/10'
            : 'bg-port-card border-port-border hover:border-port-accent/50'
      }`}
    >
      {/* Enter clicks the native button; the keyboard sensor owns Space. */}
      <button
        type="button"
        className="absolute inset-0 h-full w-full rounded-md text-left"
        onClick={() => onSelect(clip._key)}
        {...attributes}
        {...listeners}
      >
        {thumbSrc && (
          <MediaImage thumbnail src={thumbSrc} alt="" draggable={false} className="w-full h-full object-cover rounded-md opacity-80" />
        )}
        <span className="absolute inset-0 rounded-md bg-gradient-to-t from-black/70 via-transparent to-transparent pointer-events-none" />
        <FadeRamp side="in" fadeSec={clip.fadeInSec} duration={dur} />
        <HoldTail holdSec={clip.holdSec} duration={dur} />
        <FadeRamp side="out" fadeSec={clip.fadeOutSec} duration={dur} />
        <span className="absolute bottom-1 left-1.5 right-1.5 text-[10px] text-white truncate font-medium">
          {isMissing ? '(missing)' : label}
        </span>
        <span className="absolute top-1 left-1.5 text-[9px] port-media-overlay px-1 rounded">
          {isStill ? `still · ${dur.toFixed(2)}s` : `${dur.toFixed(2)}s${clip.holdSec > 0 ? ' · hold' : ''}`}
        </span>
      </button>
      <button
        type="button"
        onClick={() => onRemove(clip._key)}
        className="absolute top-0 right-0 inline-flex min-w-[44px] min-h-[44px] items-start justify-end p-1 rounded opacity-40 [@media(hover:hover)]:lg:opacity-0 lg:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity text-white group/remove"
        title="Remove from timeline"
        aria-label={`Remove ${removeLabel} from timeline`}
      >
        <span className="inline-flex items-center justify-center p-0.5 bg-black/60 group-hover/remove:bg-port-error rounded transition-colors" aria-hidden="true">
          <X className="w-3 h-3" />
        </span>
      </button>
      {reorderControls}
    </div>
  );
});

// A free-floating lane block (overlay or audio bed). Unlike the video lane
// these are positioned by absolute project time, so they carry no sort order —
// the inspector's start field is what moves them.
export const LaneBlock = memo(function LaneBlock({
  entry, label, tone, isSelected, isMissing, pxPerSec, onSelect, onRemove,
}) {
  const dur = Math.max(0.05, entry.durationSec || 0);
  const width = Math.max(28, dur * pxPerSec);
  const showRemove = width >= 56;
  const style = {
    left: `${(entry.startSec || 0) * pxPerSec}px`,
    width: `${width}px`,
  };
  return (
    <div
      style={style}
      className={`absolute top-1 bottom-1 rounded border ${
        isMissing
          ? 'bg-port-error/20 border-port-error'
          : isSelected
            ? 'z-10 border-port-accent bg-port-accent/20'
            : `${tone} hover:border-port-accent/50`
      }`}
    >
      <button
        type="button"
        className="absolute inset-0 h-full w-full rounded text-left"
        onClick={() => onSelect(entry._key)}
      >
        <span className={`absolute top-0.5 text-[9px] text-white truncate ${showRemove ? 'left-1 right-7' : 'inset-x-1'}`}>
          {isMissing ? '(missing)' : label}
        </span>
      </button>
      {showRemove && (
        <button
          type="button"
          onClick={() => onRemove(entry._key)}
          className="absolute top-1/2 right-0 -translate-y-1/2 inline-flex min-w-[44px] min-h-[44px] items-center justify-center p-1 text-white/70 hover:text-port-error"
          title="Remove"
          aria-label={`Remove ${label} from timeline`}
        >
          <X className="w-3 h-3" aria-hidden="true" />
        </button>
      )}
    </div>
  );
});

/**
 * One free-floating lane (overlays or audio), with its own playhead marker.
 * Both lanes are in true project-time coordinates; the video lane is not (it
 * lays blocks out sequentially with a gap and a minimum width), which is why
 * the marker lives here rather than spanning all three.
 */
export const FloatingLane = memo(function FloatingLane({
  title, entries, emptyHint, tone, labelOf, isMissing, selectedKey, pxPerSec, width, playheadSec, onSelect, onRemove,
}) {
  // Only the marker moves with the playhead. Keep the blocks' element list
  // stable during playback so selection and source checks run on actual edits.
  const blocks = useMemo(() => entries.map((entry) => (
    <LaneBlock
      key={entry._key}
      entry={entry}
      label={labelOf(entry)}
      tone={tone}
      isSelected={entry._key === selectedKey}
      isMissing={isMissing(entry)}
      pxPerSec={pxPerSec}
      onSelect={onSelect}
      onRemove={onRemove}
    />
  )), [entries, labelOf, tone, selectedKey, isMissing, pxPerSec, onSelect, onRemove]);

  return (
    <>
      <div className="text-[9px] uppercase tracking-wide text-gray-600 px-0.5 pt-1">{title}</div>
      <div className="relative h-8 bg-port-bg/40 rounded" style={{ width: `${width}px` }}>
        {entries.length === 0 && (
          <span className="absolute inset-0 flex items-center pl-2 text-[10px] text-gray-600">{emptyHint}</span>
        )}
        {blocks}
        <div
          data-testid={`${title.toLowerCase()}-playhead`}
          aria-hidden="true"
          style={{ left: `${playheadSec * pxPerSec}px` }}
          className="absolute inset-y-0 w-px bg-port-accent pointer-events-none"
        />
      </div>
    </>
  );
});

// Library tile — renders a clip from history with an "Add to timeline" button.
// Click-to-add-at-end is simpler than DnD here and equally functional;
// reordering on the timeline itself uses sortable.
export const LibraryTile = memo(function LibraryTile({ clip, onAdd }) {
  const dur = historySourceDuration(clip);
  const label = clip.prompt || clip.title || '';
  return (
    <div className="bg-port-card border border-port-border rounded-md overflow-hidden hover:border-port-accent/50 transition-colors">
      <div className="aspect-video bg-port-bg relative">
        {clip.thumbnail ? (
          <MediaImage thumbnail src={assetUrl('video-thumbnails', clip.thumbnail)} alt={label} className="w-full h-full object-cover" loading="lazy" />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-gray-600">
            <Film className="w-6 h-6" />
          </div>
        )}
        {dur != null && (
          <span className="absolute bottom-1 right-1 text-[9px] px-1 py-0.5 port-media-overlay-strong rounded">
            {dur.toFixed(1)}s
          </span>
        )}
      </div>
      <div className="p-1.5 space-y-1">
        <p className="text-[10px] text-gray-300 line-clamp-2" title={label}>{label}</p>
        <button
          type="button"
          onClick={() => onAdd(clip)}
          className="w-full flex items-center justify-center gap-1 px-1.5 py-1 bg-port-accent/20 hover:bg-port-accent/40 text-port-accent text-[10px] pointer-coarse:min-h-11 rounded"
        >
          <Plus className="w-3 h-3" /> Add to timeline
        </button>
      </div>
    </div>
  );
});

// Gallery tile — one image, two destinations. A still joins the video lane as
// its own held segment; an overlay floats above whatever is playing at the
// current playhead.
export const StillTile = memo(function StillTile({ image, onAddStill, onAddOverlay }) {
  const src = assetUrl('images', image.filename);
  return (
    <div className="bg-port-card border border-port-border rounded-md overflow-hidden hover:border-port-accent/50 transition-colors">
      <div className="aspect-video bg-port-bg">
        {src && <img src={src} alt={image.filename} className="w-full h-full object-cover" loading="lazy" />}
      </div>
      <div className="p-1.5 space-y-1">
        <p className="text-[10px] text-gray-300 truncate" title={image.filename}>{image.filename}</p>
        <div className="flex gap-1">
          <button
            type="button"
            onClick={() => onAddStill(image)}
            className="flex-1 px-1 py-1 bg-port-accent/20 hover:bg-port-accent/40 text-port-accent text-[10px] pointer-coarse:min-h-11 rounded"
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
  const name = track.title || track.label || track.filename;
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
      <span className="min-w-0 flex-1 text-[10px] text-gray-300" title={track.filename}>
        <span className="block truncate">{name}</span>
        {track.artist && <span className="block truncate text-gray-400">{track.artist}</span>}
      </span>
      {Number.isFinite(track.durationSec) && track.durationSec >= 0 && (
        <span className="shrink-0 text-[10px] tabular-nums text-gray-400">{formatDurationSec(track.durationSec)}</span>
      )}
      <button
        type="button"
        onClick={() => onAdd(track)}
        className="px-1.5 py-1 bg-port-accent/20 hover:bg-port-accent/40 text-port-accent text-[10px] pointer-coarse:min-h-11 rounded shrink-0"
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
