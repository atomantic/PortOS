/**
 * Keeps Video Timeline attachments through a Film cut update: matches the old pictures and Film's own sounds to the re-prepared ones, and names every attachment that could not be kept.
 */

import { randomUUID } from 'node:crypto';
import { isProvisionalFilmShotId } from '../../lib/film/filmScript.js';
import { hasAttachments, isPlacementId, resolveAttachments, withPlacementIds } from '../../lib/video/videoTimelineAttachments.js';
import { historySourceDuration } from '../../lib/video/videoTimelineSourceSpans.js';

/**
 * Gives a cut's pictures the id of their shot, so the same shot is the same placement in the next version of the cut. A
 * numbered shot without an id of its own gets none here: its number moves on when a shot is added before it.
 */
export const withShotPlacements = (segments, shotIds) => segments.map((segment, index) => {
  const placementId = `shot-${shotIds[index]}`;
  return isProvisionalFilmShotId(shotIds[index]) || !isPlacementId(placementId) ? segment : { ...segment, placementId };
});

/**
 * Whether Film placed a saved track and may replace it: a music track with one of `filmFiles`. Another placement of the
 * same file, beside the one Film made, was added in the timeline and is not Film's.
 */
export function isFilmPlacedTrack(track, { audio, source }, filmFiles) {
  if (track.assetKind !== 'music' || !filmFiles.has(track.assetFile)) return false;
  const placedByFilm = ({ placementId }) => (source.audioPlacements ?? []).includes(placementId);
  return placedByFilm(track) || !audio.tracks.some((other) => other.assetFile === track.assetFile && placedByFilm(other));
}

const sourceOf = (segment) => (segment.type === 'still' ? `${segment.assetKind}/${segment.assetFile}` : segment.clipId);

// The one element of `items` with the key, or undefined when there is none or more than one.
const only = (items, keyOf, key) => {
  const found = items.filter((item) => keyOf(item) === key);
  return found.length === 1 ? found[0] : undefined;
};

// Which saved track each of Film's new tracks replaces: the next one with its file, else the only one with its name.
function matchFilmTracks(filmTracks, savedTracks) {
  const left = [...savedTracks];
  const take = (track) => { if (track) left.splice(left.indexOf(track), 1); return track; };
  const byFile = filmTracks.map((track) => take(left.find((saved) => saved.assetFile === track.assetFile)));
  const unmatched = filmTracks.filter((_, index) => !byFile[index]);
  const labelOf = (track) => track.label;
  const matches = filmTracks.map((track, index) => byFile[index]
    ?? (track.label && only(unmatched, labelOf, track.label) ? take(only(left, labelOf, track.label)) : undefined));
  return { matches, dropped: left };
}

/**
 * The lanes of an updated cut. `existing` is the saved project, `segments` Film's new pictures, `filmTracks` its new
 * sounds, `savedFilmTracks` the ones they replace and `extraTracks` those added in the timeline.
 * Film's tracks come first in `lanes`, in their own order.
 *
 * An attached entry stays with its picture: by shot id, else by a take that the new cut uses once. That goes for a sound
 * of Film too, whose link was made by hand. One whose picture is gone, or that would leave the cut, is pinned: at its time,
 * or a sound of Film at the time Film gives it. Returns `{ lanes, detached }`, where `detached` lists those, and with
 * `reason: 'removed'` the attached sounds that the film no longer has.
 */
export function keepFilmCutAttachments(existing, { segments, filmTracks, savedFilmTracks, extraTracks }, history) {
  const { matches, dropped } = matchFilmTracks(filmTracks, savedFilmTracks);
  const filmStarts = new Map();
  const placed = filmTracks.map((track, index) => {
    const { placementId, attachment, startSec } = matches[index] ?? {};
    if (!placementId) return track;
    if (!attachment) return { ...track, placementId };
    filmStarts.set(placementId, track.startSec);
    return { ...track, placementId, attachment, startSec };
  });
  const next = withPlacementIds({
    segments, overlays: existing.overlays, audio: { clipVolume: existing.audio.clipVolume, tracks: [...placed, ...extraTracks] },
  }, randomUUID);
  const describe = (lane, { assetKind, assetFile, label, startSec, durationSec }, reason) => ({
    lane, assetKind, assetFile, ...(label ? { label } : {}), startSec, durationSec, reason,
  });
  const gone = dropped.filter((track) => track.attachment).map((track) => describe('audio', track, 'removed'));
  if (!hasAttachments(next)) return { lanes: next, detached: gone };

  const records = new Map(history.map((record) => [record.id, record]));
  const options = {
    newId: randomUUID,
    sourceDurationFor: (clipId) => historySourceDuration(records.get(clipId)),
    successorOf: (picture) => next.segments.find((segment) => segment.placementId === picture.placementId)?.placementId
      ?? only(next.segments, sourceOf, sourceOf(picture))?.placementId,
  };
  const { unresolved, refused } = resolveAttachments(existing, next, options);
  const lost = [...unresolved, ...refused];
  const { lanes } = resolveAttachments(existing, next, { ...options, choices: Object.fromEntries(lost.map(({ id }) => [id, 'detach'])) });
  const lostIds = new Set(lost.map(({ id }) => id));
  const tracks = lanes.audio.tracks.map((track) => (lostIds.has(track.placementId) && filmStarts.has(track.placementId)
    ? { ...track, startSec: filmStarts.get(track.placementId) } : track));
  return {
    lanes: { ...lanes, audio: { ...lanes.audio, tracks } },
    detached: [...lost.map(({ id, lane, entry, reason = 'picture-gone' }) => describe(lane, { ...entry, startSec: filmStarts.get(id) ?? entry.startSec }, reason)), ...gone],
  };
}
