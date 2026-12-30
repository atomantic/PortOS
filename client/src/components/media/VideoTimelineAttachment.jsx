// Shows whether the selected overlay or sound is pinned to program time or attached to a clip, and attaches or detaches it.

import { useId, useState } from 'react';
import { Link2, Pin } from '../icons';
import { findSegmentAt, segmentStarts } from '../../lib/videoTimelineModel';

const distance = (sec) => {
  if (Math.abs(sec) < 0.005) return 'It starts with the clip.';
  return `It starts ${Math.abs(sec).toFixed(2)} s ${sec < 0 ? 'before' : 'after'} the clip begins.`;
};

/** `segments` are the clips as they play. Give it the entry's `_key` as `key`, so the chosen clip belongs to one entry. */
export default function VideoTimelineAttachment({ lane, entry, segments, playheadRef, entryName, patchLane }) {
  const selectId = useId();
  const { attachment, startSec } = entry;
  const parentIndex = attachment ? segments.findIndex((segment) => segment.placementId === attachment.parentId) : -1;
  const [picked, setPicked] = useState(null);
  const pickedIndex = segments.findIndex((segment) => segment.placementId === picked);
  const chosen = segments[[pickedIndex, parentIndex, findSegmentAt(segments, startSec || 0).index].find((index) => index >= 0)];

  // The entry stays where it is: only what moves it changes.
  const attach = (index) => {
    const parent = segments[index];
    if (!parent) return;
    const offsetSec = (startSec || 0) - segmentStarts(segments)[index];
    patchLane(lane, entry._key, () => ({ attachment: { parentId: parent.placementId, offsetSec } }), 'attachment');
  };
  const button = 'port-btn port-btn-secondary w-full justify-center text-xs aria-disabled:opacity-40 aria-disabled:cursor-not-allowed';

  return (
    <div role="group" aria-label="Attachment" className="space-y-2 rounded border border-port-border p-2 text-xs text-port-text">
      <p role="status" className="flex items-start gap-1.5">
        {parentIndex >= 0
          ? <Link2 className="mt-0.5 h-3 w-3 shrink-0 text-port-accent" aria-hidden="true" />
          : <Pin className="mt-0.5 h-3 w-3 shrink-0 text-port-text-muted" aria-hidden="true" />}
        <span className="min-w-0 break-words">
          {parentIndex >= 0
            ? `Attached to clip ${parentIndex + 1}, ${entryName('segment', segments[parentIndex])}. ${distance(attachment.offsetSec)}`
            : 'Pinned to program time. Edits to clips do not move it.'}
        </span>
      </p>
      {segments.length === 0 ? (
        <p className="text-port-text-muted">Add a clip to attach it to.</p>
      ) : (
        <>
          <button type="button" className={button} onClick={() => attach(findSegmentAt(segments, playheadRef.current).index)}>
            Attach to clip at playhead
          </button>
          <label htmlFor={selectId} className="block text-port-text-muted">Clip</label>
          <select
            id={selectId}
            value={chosen?.placementId ?? ''}
            onChange={(event) => setPicked(event.target.value)}
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text focus:border-port-accent focus:outline-hidden pointer-coarse:min-h-11"
          >
            {segments.map((segment, index) => (
              <option key={segment._key} value={segment.placementId}>{index + 1}. {entryName('segment', segment)}</option>
            ))}
          </select>
          <button type="button" className={button} onClick={() => attach(segments.indexOf(chosen))}>Attach to this clip</button>
        </>
      )}
      <button
        type="button"
        className={button}
        aria-disabled={!attachment || undefined}
        onClick={() => { if (attachment) patchLane(lane, entry._key, () => ({ attachment: undefined }), 'detachment'); }}
      >
        Detach and keep this time
      </button>
    </div>
  );
}
