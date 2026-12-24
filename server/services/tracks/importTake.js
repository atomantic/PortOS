/**
 * Landing an imported song on the library: as a new take of an existing track,
 * or (after a new track) as a suggestion that it belongs to an idea already there.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { RENDERS_MAX } from '../../lib/trackLimits.js';
import * as tracks from './index.js';
import { findTakeCandidate } from './takeCandidate.js';

/**
 * Append `take` to a track and leave its playing take alone. A track with no
 * audio yet has none to keep, so the new take plays. Returns `{ track, renderId }`.
 */
export async function appendImportedTake(trackId, take) {
  let renderId = null;
  const track = await tracks.mutateTrackRenders(trackId, (current) => {
    // Appending past the cap would silently drop the oldest take.
    if ((current.renders || []).length >= RENDERS_MAX) {
      throw new ServerError(`"${current.title}" already has ${RENDERS_MAX} takes. Delete one and import again.`, { status: 409, code: 'TRACK_TAKES_FULL' });
    }
    const { render, renders } = tracks.buildRenderAppend(current, take);
    renderId = render.id;
    const activate = current.audioFilename ? {} : { audioFilename: render.audioFilename, durationSec: render.durationSec };
    return { renders, patch: activate };
  });
  if (!track) throw new ServerError('The track this take was for no longer exists', { status: 404, code: 'NOT_FOUND' });
  return { track, renderId };
}

/** `{ id, title }` of the track a newly imported one looks like a take of, or null. Never merges. */
export async function suggestTakeTarget(track) {
  return findTakeCandidate(await tracks.listTracks(), track);
}
