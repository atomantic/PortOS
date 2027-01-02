// Shared visual take grid/bin with media-type filters, hover video preview, and consistent In cut/Review badges for Film and Music Video.

import { useRef, useState } from 'react';
import { formatFilmClipRendererLabel } from '../../lib/filmClipLanes.js';
import { formatCount, formatDurationSec } from '../../lib/formatters.js';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import { Check, Clock, Film, Image as ImageIcon, Loader2 } from '../icons';
import { CaptionedVideo } from '../media/CaptionedMedia.jsx';
import MediaImage from '../MediaImage.jsx';

const GROUPS = [
  ['all', 'All'],
  ['frame', 'Frames'],
  ['clip', 'Clips'],
];

const ROLE_NAMES = { start: 'Start', end: 'End' };

const matchesGroup = (item, group) => group === 'all' || Boolean(item.video) === (group === 'clip');

function TakeThumbMedia({ item, playing }) {
  const localUrl = useFileObjectUrl(item.file);
  const src = item.thumbSrc || item.src || localUrl;
  const videoSrc = item.src || localUrl;
  const [failed, setFailed] = useState(null);
  const videoRef = useRef(null);

  if (!src) return null;
  if (failed === src) {
    return <span role="status" className="px-1 text-center text-[10px] text-port-warning">Unavailable</span>;
  }

  if (!item.video) {
    if (item.file) {
      return <img src={src} alt="" loading="lazy" className="h-full w-full object-cover" onError={() => setFailed(src)} />;
    }
    return <MediaImage thumbnail src={src} alt="" loading="lazy" className="h-full w-full object-cover" onError={() => setFailed(src)} />;
  }

  return (
    <CaptionedVideo
      ref={videoRef}
      src={videoSrc}
      muted
      loop
      playsInline
      autoPlay={playing}
      preload="metadata"
      tabIndex={-1}
      className="h-full w-full object-cover"
      onError={() => setFailed(src)}
    />
  );
}

function ShotTakeCard({ item, aspect, compact, onPreview, onUse, useDisabled, renderMeta }) {
  const [hoverPlaying, setHoverPlaying] = useState(false);
  const rejected = item.review === 'rejected' && !item.rehearsal;
  const approved = item.review === 'approved';
  const canCommit = Boolean(onUse && !useDisabled);

  return (
    <button
      type="button"
      aria-pressed={Boolean(item.previewing)}
      onClick={() => onPreview?.(item)}
      onDoubleClick={() => { if (canCommit) onUse(item); }}
      onMouseEnter={() => { if (item.video) setHoverPlaying(true); }}
      onMouseLeave={() => setHoverPlaying(false)}
      onFocus={() => { if (item.video) setHoverPlaying(true); }}
      onBlur={() => setHoverPlaying(false)}
      title={canCommit ? `${item.name} — click to preview, double-click to use in cut` : item.name}
      className={`group relative flex min-w-0 flex-col rounded-lg border p-1 text-left transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent ${
        item.previewing
          ? 'border-port-accent bg-port-accent/10 ring-1 ring-port-accent'
          : item.active
            ? 'border-port-accent/70 bg-port-bg/60 hover:bg-port-bg'
            : 'border-port-border bg-port-bg/30 hover:bg-port-bg'
      } ${rejected ? 'opacity-60' : ''}`}
    >
      <span
        style={{ aspectRatio: aspect }}
        className="pointer-events-none relative grid w-full grid-cols-1 grid-rows-1 place-items-center overflow-hidden rounded bg-black"
      >
        <TakeThumbMedia item={item} playing={hoverPlaying} />
        {item.active && (
          <span className="absolute left-1 top-1 inline-flex items-center gap-0.5 rounded bg-port-accent px-1.5 py-0.5 text-[10px] font-semibold leading-none text-port-on-accent shadow">
            <Check size={10} aria-hidden="true" /> In cut
          </span>
        )}
        {item.poster && (
          <span className="port-media-overlay-strong absolute right-1 top-1 rounded px-1 py-0.5 text-[10px] leading-none">
            Poster
          </span>
        )}
        {item.roles?.length > 0 && (
          <span className="port-media-overlay-strong absolute bottom-1 right-1 rounded px-1 py-0.5 text-[10px] leading-none">
            {item.roles.map((role) => ROLE_NAMES[role]).join(' · ')}
          </span>
        )}
        <span className="port-media-overlay-strong absolute bottom-1 left-1 inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] leading-none">
          {item.video ? <Film size={9} aria-hidden="true" /> : <ImageIcon size={9} aria-hidden="true" />}
          {item.video ? 'Clip' : 'Frame'}
          {Number.isFinite(item.durationSec) && item.durationSec > 0 ? ` · ${formatDurationSec(item.durationSec)}` : ''}
        </span>
      </span>

      <span className={`mt-1 block truncate px-0.5 font-medium text-port-text ${compact ? 'text-[11px]' : 'text-xs'}`}>
        {item.name}
      </span>

      {item.rendererLabel && <span className="truncate px-0.5 text-[10px] text-port-text-muted" title={item.rendererLabel}>{formatFilmClipRendererLabel(item.rendererLabel)}</span>}
      {renderMeta?.(item)}

      <span className={`block px-0.5 text-[10px] ${
        item.active ? 'text-port-accent' : approved ? 'text-port-success' : rejected ? 'text-port-warning' : 'text-port-text-muted'
      }`}>
        {item.video ? 'Clip' : 'Frame'}
        {item.local ? ' · Local' : ''}
        {approved ? ' · Approved' : rejected ? ' · Rejected' : item.rehearsal ? ' · Rehearsal' : ''}
        {item.newlyRendered ? ' · New render' : ''}
        {item.tierLabel ? ` · ${item.tierLabel}` : ''}
      </span>
    </button>
  );
}

/** A render has no media or selection until the saved take arrives. */
function PendingClipCard({ job, aspect, compact }) {
  const queued = job.status === 'queued';
  const Icon = queued ? Clock : Loader2;
  return (
    <div role="status" className="flex min-w-0 flex-col rounded-lg border border-dashed border-port-border bg-port-bg/30 p-1">
      <div style={{ aspectRatio: aspect }} className="flex w-full items-center justify-center rounded bg-port-bg text-port-accent">
        <Icon size={22} aria-hidden="true" className={queued ? undefined : 'motion-safe:animate-spin'} />
      </div>
      <span className={`mt-1 block px-0.5 font-medium text-port-text ${compact ? 'text-[11px]' : 'text-xs'}`}>
        {queued ? 'Clip queued' : 'Clip rendering'}
      </span>
      <span className="px-0.5 text-[10px] text-port-text-muted">{queued ? 'Waiting for renderer' : 'Waiting for clip'}</span>
    </div>
  );
}

/** A shot's frames by what they are for: start beside end, and the unused ones below, or in a third column where it is wide. */
function FrameColumns({ takes, card }) {
  const columns = [
    ['Start', takes.filter((item) => item.roles.includes('start')), 'No start frame'],
    ['End', takes.filter((item) => item.roles.includes('end')), 'No end frame'],
    ['Unused', takes.filter((item) => !item.roles.length), 'No unused frames'],
  ];
  return (
    <div className="grid grid-cols-2 gap-2 @lg:grid-cols-4">
      {columns.map(([label, items, empty], index) => (
        <section key={label} aria-label={`${label} frames`} className={`min-w-0 space-y-1 ${index === 2 ? 'col-span-2' : ''}`}>
          <h4 className="text-[11px] font-medium text-port-text-muted">{label}{index === 2 && items.length > 0 ? ` · ${formatCount(items.length)}` : ''}</h4>
          {items.length > 0
            ? <div className={index === 2 ? 'grid grid-cols-[repeat(auto-fill,minmax(min(6.75rem,100%),1fr))] gap-2' : 'grid gap-2'}>{items.map(card)}</div>
            : <p className="rounded border border-dashed border-port-border p-3 text-center text-[11px] text-port-text-muted">{empty}</p>}
        </section>
      ))}
    </div>
  );
}

/**
 * Filterable visual take bin shared across Shot Studio drawers and docked Shot Inspectors.
 * Single-click previews a take; double-click promotes it when `onUse` is provided.
 * Takes with `roles` (any of 'start' and 'end') say what they are for, and a view of frames alone puts them in columns.
 */
export default function ShotTakeBin({
  takes = [],
  pendingClips = [],
  group: controlledGroup,
  onGroupChange,
  aspect = 16 / 9,
  compact = false,
  ariaLabel = 'Shot takes',
  onPreview,
  onUse = null,
  isUseDisabled = null,
  renderMeta = null,
  emptyMessage = 'No takes linked to this shot.',
  emptyFilteredMessage = 'No takes in this view.',
}) {
  const [internalGroup, setInternalGroup] = useState('all');
  const group = controlledGroup ?? internalGroup;
  const setGroup = onGroupChange ?? setInternalGroup;
  const visible = takes.filter((item) => matchesGroup(item, group));
  const newlyRendered = takes.find(item => item.newlyRendered);
  const hasFrames = takes.some((item) => !item.video);
  const pending = [...new Map(pendingClips.map(job => [job.jobId, job])).values()];
  const visiblePending = group === 'frame' ? [] : pending;
  const total = takes.length + pending.length;
  const hasClips = pending.length > 0 || takes.some((item) => item.video);
  const columns = visiblePending.length === 0 && visible.length > 0 && visible.every((item) => !item.video && item.roles);
  const showFilters = !compact || group !== 'all' || ((pending.length > 0 || total > 2) && hasFrames && hasClips);

  const card = (item) => (
    <ShotTakeCard
      key={item.key}
      item={item}
      aspect={aspect}
      compact={compact}
      onPreview={onPreview}
      onUse={onUse}
      useDisabled={isUseDisabled ? isUseDisabled(item) : false}
      renderMeta={renderMeta}
    />
  );

  return (
    <section aria-label={ariaLabel} className="min-w-0 space-y-2">
      {newlyRendered && <p role="status" className="text-xs text-port-success">New clip ready: {newlyRendered.name}</p>}
      {total > 0 && showFilters && (
        <div role="group" aria-label="Media type" className="flex flex-wrap gap-1">
          {GROUPS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={group === id}
              className={`port-studio-btn ${group === id ? 'port-studio-btn-primary' : ''}`}
              onClick={() => setGroup(id)}
            >
              {compact && id === 'all' ? 'All takes' : label} · {formatCount(takes.filter((item) => matchesGroup(item, id)).length + (id === 'frame' ? 0 : pending.length), { fallback: '0' })}
            </button>
          ))}
        </div>
      )}

      {visible.length > 0 || visiblePending.length > 0 ? (
        <div
          className={`gap-2 overflow-y-auto p-0.5 ${columns ? `@container ${compact ? 'max-h-72' : 'max-h-96'}` : `grid ${
            compact
              ? 'max-h-56 grid-cols-[repeat(auto-fill,minmax(min(6.75rem,100%),1fr))]'
              : 'max-h-96 grid-cols-[repeat(auto-fit,minmax(min(8rem,100%),1fr))]'
          }`}`}
        >
          {columns ? <FrameColumns takes={visible} card={card} /> : <>{visiblePending.map(job => <PendingClipCard key={job.jobId} job={job} aspect={aspect} compact={compact} />)}{visible.map(card)}</>}
        </div>
      ) : (
        <p className="rounded border border-dashed border-port-border p-3 text-center text-xs text-port-text-muted">
          {total ? emptyFilteredMessage : emptyMessage}
        </p>
      )}
    </section>
  );
}
