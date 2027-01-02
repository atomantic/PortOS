// What an insert or overwrite of the source monitor will change: the span, the length of the cut, sync and the pictures at each cut.
import { useEffect } from 'react';
import { formatTimecode, plural } from '../../lib/formatters';
import { sourceFps } from '../../lib/videoTimelineSource.js';
import VideoTimelineEdgePicture from './VideoTimelineEdgePicture';

/** `picture` is null where the cut starts or ends. */
function EdgePicture({ picture, clip, label, empty }) {
  const fps = sourceFps(clip);
  const sourceSec = picture?.sourceSec == null ? null : picture.sourceSec + (fps ? 0.5 / fps : 0);
  return <VideoTimelineEdgePicture segment={picture?.segment} clip={clip} sourceSec={sourceSec} progress={picture?.progress} label={label} empty={empty} />;
}

function EdgeRow({ title, pairs, clipFor }) {
  return (
    <div className="space-y-1">
      <p className="text-[10px] font-medium text-port-text-muted">{title}</p>
      {pairs.map(([left, right], index) => (
        // The pairs are the cuts of one plan in order, and never move.
        <div key={index} className="grid grid-cols-2 gap-1">
          <EdgePicture picture={left} clip={clipFor(left)} label={`${title}, last picture before cut ${index + 1}`} empty="Start of the cut" />
          <EdgePicture picture={right} clip={clipFor(right)} label={`${title}, first picture after cut ${index + 1}`} empty="End of the cut" />
        </div>
      ))}
    </div>
  );
}

const listed = (items) => new Intl.ListFormat('en').format(items);

function changeText({ mode, startSec, endSec, totalSec, durationChange, replaced, split }) {
  if (mode === 'insert') {
    return `Adds ${durationChange.toFixed(2)}s at ${formatTimecode(startSec)}${split ? `, inside “${split}”` : ''}. The cut goes from ${formatTimecode(totalSec)} to ${formatTimecode(totalSec + durationChange)}.`;
  }
  return `Replaces ${formatTimecode(startSec)} to ${formatTimecode(endSec)}: ${listed(replaced.map(({ name, sec }) => `${sec.toFixed(2)}s of “${name}”`))}. The cut stays ${formatTimecode(totalSec)} long.`;
}

const entries = (count) => (count === 1 ? '1 overlay or sound' : `${count} overlays and sounds`);

function attachedText({ moved, asked }) {
  return [
    moved > 0 && `${entries(moved)} attached to later clips ${moved === 1 ? 'moves' : 'move'} with the picture.`,
    asked > 0 && `${entries(asked)} attached to the picture this edit changes: you choose what happens before anything is applied.`,
  ].filter(Boolean).join(' ');
}

// Only about entries that are attached to no clip.
function syncText({ mode, startSec, durationChange, sync }) {
  if (mode !== 'insert') return 'Overlays and audio tracks at program time stay as they are.';
  const left = [sync.overlays && plural(sync.overlays, 'overlay'), sync.tracks && plural(sync.tracks, 'audio track')].filter(Boolean);
  if (left.length === 0) return 'No overlays or audio tracks at program time play after this point.';
  return `Sync: ${listed(left)} after ${formatTimecode(startSec)} will not move. The picture there moves ${durationChange.toFixed(2)}s later.`;
}

export default function VideoTimelineSourcePreview({ plan, metaFor, busy, onApply, onCancel, panelRef }) {
  const insert = plan.mode === 'insert';
  const attached = attachedText(plan.attached);
  // The library scrolls in a short column, where the pictures and the buttons would open out of view.
  useEffect(() => { panelRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [plan, panelRef]);
  const clipFor = (picture) => {
    const id = picture?.segment.clipId;
    return id === plan.clip.id ? plan.clip : metaFor(id);
  };
  return (
    <div
      ref={panelRef}
      role="group"
      tabIndex={-1}
      aria-label={insert ? 'Insert preview' : 'Overwrite preview'}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || busy) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      className="space-y-2 rounded border border-port-border bg-port-bg p-2"
    >
      <p className="text-xs text-port-text">{changeText(plan)}</p>
      <p className="text-xs text-port-text-muted">{syncText(plan)}</p>
      {attached && <p className="text-xs text-port-text">{attached}</p>}
      {plan.shortened && <p className="text-xs text-port-text-muted">Out moves back by less than a frame, so no clip is left shorter than one.</p>}
      <EdgeRow title="Before" pairs={plan.edges.before} clipFor={clipFor} />
      <EdgeRow title="After" pairs={plan.edges.after} clipFor={clipFor} />
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={onApply} disabled={busy} className="port-btn port-btn-primary min-h-9 pointer-coarse:min-h-11 flex-1 text-xs">
          {busy ? 'Checking…' : insert ? 'Insert picture' : 'Overwrite picture'}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className="port-btn port-btn-secondary min-h-9 pointer-coarse:min-h-11 text-xs">
          Cancel
        </button>
      </div>
    </div>
  );
}
