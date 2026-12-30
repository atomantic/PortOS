/**
 * Placement identity and attachments of a Video Timeline on their way to disk: ids for new entries, starts for attached ones, and refusal of a write that would break a link.
 *
 * Reads never come here. The first save of a project from before placement ids gives its entries theirs.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { freeEntries, hasAttachments, resolveAttachments } from '../../lib/video/videoTimelineAttachments.js';
import { historySourceDuration } from '../../lib/video/videoTimelineSourceSpans.js';
import { loadHistory } from '../videoGen/history.js';

const EMPTY_LANES = { segments: [], overlays: [], audio: { tracks: [] } };

/**
 * Refuse a caller that does not know attachments and replaces a lane that has them. Writing back what it read would drop
 * the links, or keep them with the starts of another cut. A `clips` save drops every picture's id.
 */
export function assertKeepsAttachments(project, patch) {
  if (patch.supportsAttachments) return;
  const lanes = {
    overlays: patch.clips != null || patch.overlays != null ? project.overlays : [],
    audio: patch.clips != null || patch.audio != null ? project.audio : {},
  };
  if (!hasAttachments(lanes)) return;
  throw new ServerError('This timeline has overlays or sounds attached to clips, and this page is too old to keep them attached. Nothing was saved. Reload the page, then make the edit again.', {
    status: 409,
    code: 'SCHEMA_TOO_NEW',
    context: { attachedCount: freeEntries(lanes).filter(({ entry }) => entry.attachment).length },
  });
}

const sourceDurations = async () => {
  const history = await loadHistory();
  const records = new Map((Array.isArray(history) ? history : []).map((record) => [record.id, record]));
  return (clipId) => historySourceDuration(records.get(clipId));
};

function assertDistinct(lanes) {
  const seen = new Set();
  for (const { entry: { placementId } } of freeEntries(lanes)) {
    if (placementId && seen.has(placementId)) {
      throw new ServerError(`Two overlays or audio tracks have the placementId "${placementId}"`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    seen.add(placementId);
  }
}

/**
 * The validated lanes of a write with ids on every entry and attachments that hold. A lane in `patch` comes with its
 * starts resolved. An attached entry of a lane that is not in `patch` moves with its picture here; when its picture is
 * gone or it would leave the program, the write is refused, because only the author can say what should happen to it.
 */
export async function settlePlacements(before, { segments, overlays, audio }, patch = {}) {
  const lanes = { segments, overlays, audio };
  assertDistinct(lanes);
  const given = { overlay: patch.overlays != null, audio: patch.audio != null };
  const { lanes: settled, unresolved, refused } = resolveAttachments(before ?? EMPTY_LANES, lanes, {
    newId: randomUUID,
    given,
    ...(hasAttachments(lanes) ? { sourceDurationFor: await sourceDurations() } : {}),
  });
  const dangling = unresolved.find(({ lane }) => given[lane] || !before);
  if (dangling) {
    throw new ServerError(`An attached ${dangling.lane === 'audio' ? 'audio track' : 'overlay'} names a picture that is not in this timeline. Detach it or attach it to another clip.`, {
      status: 400, code: 'VALIDATION_ERROR', context: { placementId: dangling.id, parentId: dangling.parentId },
    });
  }
  const conflicts = [...unresolved, ...refused];
  if (conflicts.length > 0) {
    throw new ServerError(`This edit would take ${conflicts.length} attached overlay${conflicts.length === 1 ? '' : 's'} or sound${conflicts.length === 1 ? '' : 's'} off the clip or out of the cut. Detach or remove ${conflicts.length === 1 ? 'it' : 'them'} first.`, {
      status: 409,
      code: 'ATTACHMENT_CONFLICT',
      context: { attached: conflicts.map(({ id, lane, reason = 'picture-gone' }) => ({ placementId: id, lane, reason })) },
    });
  }
  return settled;
}
