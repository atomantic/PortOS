/**
 * Browser-safe identity of Video Timeline placements, and the resolver that keeps attached overlays and sounds with their picture.
 *
 * Every entry of the three lanes has a `placementId`: which placement it is, not which file it plays. An overlay or an
 * audio track can carry `attachment: { parentId, offsetSec }`, the picture it belongs to and its distance from that
 * picture's start. Without one it is pinned to program time and no picture edit moves it.
 *
 * `startSec` stays the one resolved time that the preview and the render read. The resolver recomputes it when a picture
 * edit moves the parent, and `offsetSec` always follows from it, so the two cannot disagree in a saved project.
 *
 * What an attachment holds on to (its anchor) is a moment of the picture. A trim at the head, a new speed or a split
 * keeps the entry on that moment. An anchor before the clip keeps its distance from the clip's start, and one after it
 * from the clip's end. No React, no I/O.
 */

import { clipSpeedRate } from '../musicVideo/musicVideoLayers.js';
import { resolveClipSpan } from './videoTimelineSourceSpans.js';

export const PLACEMENT_ID_PATTERN = /^[\w-]{1,160}$/;

// Float slack in seconds, far below a frame.
const SLACK = 1e-6;
const differs = (a, b) => Math.abs((a || 0) - (b || 0)) > SLACK;
const rounded = (sec) => Math.round(sec * 1e6) / 1e6 + 0; // `+ 0` turns -0 into 0

export const isPlacementId = (value) => typeof value === 'string' && PLACEMENT_ID_PATTERN.test(value);
export const isAttachment = (value) => isPlacementId(value?.parentId) && Number.isFinite(value.offsetSec);

/** The valid identity fields of a stored entry. Anything else is left out. */
export const placementFields = (raw) => ({
  ...(isPlacementId(raw?.placementId) ? { placementId: raw.placementId } : {}),
  ...(isAttachment(raw?.attachment) ? { attachment: { parentId: raw.attachment.parentId, offsetSec: raw.attachment.offsetSec } } : {}),
});

/** An entry at its present time, pinned to the program. */
const detachedEntry = ({ attachment: _attachment, ...entry }) => entry;

/** An entry without what only the editor reads. Identity and links change no frame and no sample. */
export const renderedEntry = ({ placementId: _placementId, ...entry }) => detachedEntry(entry);

/** Overlays and audio tracks in one list, each with its lane. */
export const freeEntries = ({ overlays, audio } = {}) => [
  ...(overlays || []).map((entry) => ({ lane: 'overlay', entry })),
  ...(audio?.tracks || []).map((entry) => ({ lane: 'audio', entry })),
];

export const hasAttachments = (lanes) => freeEntries(lanes).some(({ entry }) => entry.attachment);

// Keeps the list, and so the memoized lanes, when no entry changed. `change` returns null to leave an entry out.
const mapEntries = (entries, change) => {
  const next = (entries || []).map(change).filter(Boolean);
  return entries && next.length === entries.length && next.every((entry, index) => entry === entries[index]) ? entries : next;
};

const mapFreeLanes = (lanes, change) => {
  const overlays = mapEntries(lanes.overlays, (entry) => change('overlay', entry));
  const tracks = mapEntries(lanes.audio?.tracks, (entry) => change('audio', entry));
  return {
    ...lanes,
    ...(overlays === lanes.overlays ? {} : { overlays }),
    ...(tracks === lanes.audio?.tracks ? {} : { audio: { ...lanes.audio, tracks } }),
  };
};

/** Pins entries whose picture is not in the video lane, at the time they have. */
export const withoutDanglingAttachments = (lanes) => {
  const pictures = new Set((lanes.segments || []).map((segment) => segment.placementId).filter(Boolean));
  return mapFreeLanes(lanes, (_lane, entry) => (entry.attachment && !pictures.has(entry.attachment.parentId) ? detachedEntry(entry) : entry));
};

/** Gives every entry of the lanes its own `placementId`. The first of several with the same one keeps it. */
export function withPlacementIds(lanes, newId) {
  const identify = () => {
    const seen = new Set();
    return (entry) => {
      const own = entry.placementId && !seen.has(entry.placementId) ? entry : { ...entry, placementId: newId() };
      seen.add(own.placementId);
      return own;
    };
  };
  const segments = mapEntries(lanes.segments, identify());
  const free = identify();
  return mapFreeLanes(segments === lanes.segments ? lanes : { ...lanes, segments }, (_lane, entry) => free(entry));
}

// The video lane as it plays: each segment's place on the program clock and how its source runs in it.
function playedPictures(segments, sourceDurationFor) {
  let start = 0;
  return (segments || []).map((segment, index) => {
    const still = segment.type === 'still';
    const span = still ? null : resolveClipSpan(segment, sourceDurationFor(segment.clipId));
    const rate = still ? 1 : clipSpeedRate(segment);
    const playedSec = still ? Math.max(0, segment.durationSec || 0) : span.duration / rate;
    const holdSec = still ? 0 : Math.max(0, segment.holdSec || 0);
    const picture = {
      id: segment.placementId, index, segment, still, rate, playedSec, holdSec, startSec: start, lengthSec: playedSec + holdSec,
      source: still ? `${segment.assetKind}/${segment.assetFile}` : segment.clipId,
      inSec: span?.inSec, outSec: span?.outSec, reverse: segment.reverse === true,
    };
    start += picture.lengthSec;
    return picture;
  });
}

// Where the moment `offsetSec` into `parent` falls in `piece`, one of the clips that the edit made of it, or null.
function momentIn(parent, offsetSec, piece, pieces) {
  const alone = pieces.length === 1;
  // Another take in the same place: nothing but the distance from the start can carry over.
  if (parent.source !== piece.source) return offsetSec;
  if (parent.still) {
    if (alone || piece === pieces[0]) return offsetSec;
    return piece === pieces.at(-1) ? offsetSec - (parent.lengthSec - piece.lengthSec) : null;
  }
  // A slip shows other source in the same place, so what is attached to that place stays.
  const slipped = alone && parent.rate === piece.rate && !differs(parent.playedSec, piece.playedSec) && !differs(parent.holdSec, piece.holdSec);
  if (slipped) return offsetSec;
  if (offsetSec >= parent.playedSec - SLACK) return piece.holdSec > 0 ? piece.playedSec + offsetSec - parent.playedSec : null;
  const sourceSec = parent.reverse ? parent.outSec - offsetSec * parent.rate : parent.inSec + offsetSec * parent.rate;
  const within = (piece.reverse ? piece.outSec - sourceSec : sourceSec - piece.inSec) / piece.rate;
  return within < piece.playedSec - SLACK ? within : null;
}

function followAnchor(parent, offsetSec, pieces) {
  if (pieces.length === 0) return null;
  if (offsetSec < -SLACK) return { picture: pieces[0], offsetSec };
  if (offsetSec >= parent.lengthSec - SLACK) {
    const last = pieces.at(-1);
    return { picture: last, offsetSec: last.lengthSec + offsetSec - parent.lengthSec };
  }
  for (const picture of pieces) {
    const within = momentIn(parent, offsetSec, picture, pieces);
    if (within !== null && within > -SLACK && within < picture.lengthSec - SLACK) return { picture, offsetSec: Math.max(0, within) };
  }
  return null;
}

const groupBy = (items, keyOf) => {
  const groups = new Map();
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return groups;
};

/**
 * Carry the attachments of `before` through an edit that gave `after`. This is the one place where a picture edit moves
 * attached entries, whatever the edit was: it compares the two video lanes.
 *
 * Segments of `after` with the same `placementId` are the pieces of one clip: a split copies its clip, and the first
 * piece keeps the id. An entry whose link or start the edit changed itself is taken as given.
 *
 * - `sourceDurationFor(clipId)`: a take's real length in seconds, or null.
 * - `newId()`: a fresh placement id.
 * - `choices`: `{ [placementId]: 'follow' | 'detach' | 'remove' }`.
 * - `given`: `{ overlay, audio }`, true for a lane whose starts are already resolved.
 * - `successorOf(segment)`: the id of the picture in `after` that takes the place of a segment, when not its own.
 *
 * Returns `{ lanes, members, unresolved, refused, totalSec }`:
 * - `members`: the entries whose own clip was trimmed, split or removed around them, `{ id, lane, entry, parentId, follow }`.
 *   `follow` is `{ index, startSec }`, the clip it can stay with, or null when its moment is gone.
 * - `unresolved`: the members without a clip to follow and without a choice.
 * - `refused`: `{ id, lane, entry, index, startSec, reason }`, entries the edit would put before the program ('before-start')
 *   or past its end ('past-end').
 * Save `lanes` only when `unresolved` and `refused` are empty.
 */
export function resolveAttachments(before, after, { newId, sourceDurationFor = () => null, choices = {}, given = {}, successorOf = null }) {
  const lanes = withPlacementIds(after, newId);
  if (!hasAttachments(lanes)) return { lanes, members: [], unresolved: [], refused: [], totalSec: null };

  const pictures = playedPictures(lanes.segments, sourceDurationFor);
  const pieces = groupBy(pictures, ({ index }) => after.segments[index].placementId);
  const pictureById = new Map(pictures.map((picture) => [picture.id, picture]));
  const picturesBefore = playedPictures(before.segments, sourceDurationFor);
  const parents = new Map(picturesBefore.map((picture) => [picture.id, picture]));
  const entriesBefore = new Map(freeEntries(before).map(({ entry }) => [entry.placementId, entry]));
  const lengthOf = (list) => list.reduce((sum, picture) => sum + picture.lengthSec, 0);
  const totalSec = lengthOf(pictures);
  const totalBefore = lengthOf(picturesBefore);
  const members = [];
  const unresolved = [];
  const refused = [];

  const resolved = mapFreeLanes(lanes, (lane, entry) => {
    if (!entry.attachment) return entry;
    const { placementId: id, attachment: { parentId, offsetSec } } = entry;
    const startSec = entry.startSec || 0;
    const prior = entriesBefore.get(id);
    const parent = parents.get(parentId);
    const asGiven = given[lane] || !parent || prior?.attachment?.parentId !== parentId
      || differs(prior.attachment.offsetSec, offsetSec) || differs(prior.startSec, startSec);
    let followed;
    let affected = false;
    if (asGiven) {
      const picture = pictureById.get(parentId);
      followed = picture ? { picture, offsetSec: startSec - picture.startSec } : null;
    } else {
      const anchorSec = startSec - parent.startSec;
      followed = followAnchor(parent, anchorSec, pieces.get(successorOf?.(parent.segment) ?? parentId) ?? []);
      affected = followed?.picture.id !== parentId || differs(followed.offsetSec, anchorSec);
    }
    const nextStart = followed && rounded(followed.picture.startSec + followed.offsetSec);
    if (affected || !followed) {
      members.push({ id, lane, entry, parentId, follow: followed && { index: followed.picture.index, startSec: nextStart } });
    }

    const choice = choices[id] ?? (followed ? 'follow' : null);
    if (choice === 'remove') return null;
    if (choice === 'detach') return detachedEntry(entry);
    if (!followed) {
      unresolved.push({ id, lane, entry, parentId });
      return entry;
    }
    if (!asGiven) {
      const reason = (nextStart < 0 && 'before-start') || (nextStart >= totalSec - SLACK && startSec < totalBefore - SLACK && 'past-end');
      if (reason) refused.push({ id, lane, entry, index: followed.picture.index, startSec: nextStart, reason });
    }
    const link = { parentId: followed.picture.id, offsetSec: rounded(followed.offsetSec) };
    const moved = differs(nextStart, startSec);
    if (!moved && link.parentId === parentId && !differs(link.offsetSec, offsetSec)) return entry;
    return { ...entry, ...(moved ? { startSec: nextStart } : {}), attachment: link };
  });
  return { lanes: resolved, members, unresolved, refused, totalSec };
}
