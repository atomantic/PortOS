/**
 * Previews and applies the source monitor's insert and overwrite on the live lanes of one Video Timeline.
 *
 * `plan` changes nothing. `apply` reads the take's record again, plans once more from the lanes as they are then, and
 * makes the one lane edit only when that is still the previewed edit.
 */
import { useCallback, useLayoutEffect, useRef } from 'react';
import { getVideoHistoryByIds } from '../../services/apiImageVideo.js';
import { attachmentImpact, insertSyncImpact, planSourceEdit, sameSourceEdit } from '../../lib/videoTimelineSourceEdit.js';

const CHANGED = 'The cut or the playhead changed after this preview, so nothing was applied. Preview the edit again.';
const OUTDATED = 'This cut was changed outside this page, so nothing was applied. Load the saved version, then preview the edit again.';

export default function useTimelineSourceEdit({ lanesRef, outdatedRef, metaFor, storedFps, entryName, updateLanes, setSelection, keepClip }) {
  // `apply` waits for the server, so it needs the lookups of the newest render.
  const latest = useRef({ metaFor, storedFps, entryName });
  useLayoutEffect(() => { latest.current = { metaFor, storedFps, entryName }; }, [metaFor, storedFps, entryName]);

  const plan = useCallback((mode, source, playheadSec) => {
    const lanes = lanesRef.current;
    const planned = planSourceEdit({ mode, segments: lanes.segments, metaFor: latest.current.metaFor, storedFps: latest.current.storedFps, playheadSec, source });
    if (planned.reason) return planned;
    const name = (segment) => latest.current.entryName('segment', segment);
    return {
      ...planned,
      source,
      lanes,
      replaced: planned.replaced.map(({ segment, sec }) => ({ name: name(segment), sec })),
      split: planned.split && name(planned.split),
      sync: mode === 'insert' ? insertSyncImpact(lanes, planned.startSec) : null,
      attached: attachmentImpact(lanes, planned.segments, latest.current.metaFor),
    };
  }, [lanesRef]);

  /**
   * Resolves to null when applied, `{ canceled }`, `{ reason, outdated }`, or `{ asked }` when the user first has to decide about
   * attached overlays and sounds; `onApplied` then runs once they applied it. `isCurrent` says whether the preview is still open.
   */
  const apply = useCallback(async (previewed, playheadSec, isCurrent, onApplied) => {
    const { source, mode } = previewed;
    const { clip } = source;
    const rows = await getVideoHistoryByIds([clip.id], { silent: true }).catch(() => null);
    if (!isCurrent()) return { canceled: true };
    if (!Array.isArray(rows)) return { reason: 'Could not check the source take, so nothing was applied. Try again.' };
    const record = rows.find((row) => row.id === clip.id);
    if (!record) return { reason: 'This take is no longer in Media History, so nothing was applied. Choose another take.' };
    if (outdatedRef.current) return { reason: OUTDATED, outdated: true };
    if (lanesRef.current !== previewed.lanes) return { reason: CHANGED };
    const fresh = plan(mode, { ...source, clip: record }, playheadSec);
    if (fresh.reason) return fresh;
    if (!sameSourceEdit(fresh, previewed)) return { reason: CHANGED };

    keepClip(record);
    const name = latest.current.entryName('segment', { type: 'clip', clipId: clip.id }, record);
    const applied = updateLanes((prev) => ({ ...prev, segments: fresh.segments }), mode === 'insert' ? `insert of ${name}` : `overwrite with ${name}`, {
      select: fresh.undoKey ? { lane: 'segment', key: fresh.undoKey, inPlace: true } : undefined,
      onApplied: () => {
        setSelection({ lane: 'segment', key: fresh.key, show: true, inPlace: true });
        onApplied?.();
      },
    });
    return applied === false ? { asked: true } : null;
  }, [plan, lanesRef, outdatedRef, keepClip, updateLanes, setSelection]);

  return { plan, apply };
}
