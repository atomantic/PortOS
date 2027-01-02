/**
 * `useAttachmentEdits({ lanesRef, lanes, sourceDurationFor, commit })` carries attached overlays and sounds through every edit of the timeline lanes, and holds an edit back while the user has to decide about them.
 *
 * `updateLanes(updater, label, options)` returns what `commit` returned, or `false` when nothing was applied yet. A caller
 * that does more after its edit, such as selecting a clip, passes that as `options.onApplied(id)`: it runs at once, or
 * later when the user applies the held edit, and never when they cancel it.
 */

import { useCallback, useEffect, useState } from 'react';
import { uuidv4 } from '../../lib/uuid.js';
import { resolveAttachments } from '../../../../server/lib/video/videoTimelineAttachments.js';

export default function useAttachmentEdits({ lanesRef, lanes, sourceDurationFor, commit }) {
  const [pending, setPending] = useState(null);
  // An undo, a reload or another edit made the held one stale.
  useEffect(() => { setPending((held) => (held && held.before !== lanes ? null : held)); }, [lanes]);

  const finish = useCallback((next, label, { onApplied, ...options }) => {
    const before = lanesRef.current;
    const id = commit(() => next, label, options);
    setPending(null);
    if (lanesRef.current !== before) onApplied?.(id);
    return id;
  }, [commit, lanesRef]);

  const updateLanes = useCallback((updater, label, options = {}) => {
    const before = lanesRef.current;
    const after = updater(before);
    const { lanes: next, members, refused } = resolveAttachments(before, after, { newId: uuidv4, sourceDurationFor });
    if (members.length === 0 && refused.length === 0) return finish(next, label, options);
    const refusals = new Map(refused.map((entry) => [entry.id, entry]));
    const memberIds = new Set(members.map(({ id }) => id));
    const rows = [
      ...members.map((member) => ({ ...member, refusal: refusals.get(member.id) ?? null })),
      ...refused.filter(({ id }) => !memberIds.has(id)).map(({ id, lane, entry, index, startSec, reason }) => (
        { id, lane, entry, follow: { index, startSec }, refusal: { startSec, reason } })),
    ];
    setPending({ before, after, label, options, rows, segments: next.segments });
    return false;
  }, [lanesRef, sourceDurationFor, finish]);

  const applyPending = useCallback((choices) => {
    if (!pending || pending.before !== lanesRef.current) return;
    const { before, after, label, options } = pending;
    const { lanes: next, unresolved, refused } = resolveAttachments(before, after, { newId: uuidv4, sourceDurationFor, choices });
    if (unresolved.length > 0 || refused.length > 0) return;
    finish(next, label, options);
  }, [pending, lanesRef, sourceDurationFor, finish]);

  const cancelPending = useCallback(() => setPending(null), []);
  return { updateLanes, pending, applyPending, cancelPending };
}
