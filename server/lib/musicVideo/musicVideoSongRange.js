/**
 * A range cut out of a Music Video's song: `songRangeCut` maps the old song's times to the shorter one, `songMomentNow` follows a lip-sync take through ranges already removed.
 */
import { round3 } from '../primitives/roundNumber.js';

// A range edge this close to the song's start or end means the start or end itself.
const SONG_EDGE_SEC = 0.05;
export const MIN_REMOVED_SEC = 0.1;
// Half a 24 fps frame: a shot's Offset moves its clip in whole frames.
const HALF_FRAME_SEC = 0.5 / 24;

/**
 * The cut `{ startSec, endSec, lengthSec, durationSec, tail, contains(t), map(t) }` of a song `songSec` long.
 * `map` leaves times before the range, puts times in it at the join and moves later times earlier by its length.
 */
export function songRangeCut({ startSec, endSec }, songSec) {
  const start = startSec <= SONG_EDGE_SEC ? 0 : round3(startSec);
  const tail = endSec >= songSec - SONG_EDGE_SEC;
  const end = tail ? songSec : round3(endSec);
  const lengthSec = round3(end - start);
  return {
    startSec: start, endSec: end, lengthSec, durationSec: round3(songSec - lengthSec), tail,
    contains: (t) => t >= start && (tail || t < end),
    map: (t) => (t <= start ? t : tail || t <= end ? start : round3(t - lengthSec)),
  };
}

/**
 * Where a song moment is after the ranges removed since `sha256` was the project's song (its `audioTimingRevisions`):
 * `{ sha256, atSec }` on the latest of those songs. Null when some of the `spanSec` played from it was removed,
 * so footage made to it no longer matches what is heard.
 */
export function songMomentNow(revisions, { sha256, atSec, spanSec }) {
  let moment = { sha256, atSec };
  for (const { removed } of revisions || []) {
    if (!removed || removed.fromSha256 !== moment.sha256) continue;
    if (moment.atSec >= removed.endSec - HALF_FRAME_SEC) moment = { sha256: removed.toSha256, atSec: moment.atSec - (removed.endSec - removed.startSec) };
    else if (moment.atSec + spanSec > removed.startSec + HALF_FRAME_SEC) return null;
    else moment = { ...moment, sha256: removed.toSha256 };
  }
  return moment;
}
