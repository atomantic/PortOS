/** Film soundtrack takes (#25167): the audio alternatives one track keeps, and switching between them without moving the track. */

// Pure and shared by the editor and the server, so a switch keeps the same placement wherever it is made.
// A track's own audio fields describe the take that plays. `takes` holds the others.

/** Most alternatives one track keeps beside the take that plays. */
export const FILM_TAKES_MAX = 24;
/** Where a take came from. Provider and model live on the take's `generation`. */
export const FILM_AUDIO_ORIGINS = ['microphone', 'file', 'library', 'generated', 'synth', 'supercollider'];

// Everything that belongs to the audio itself: Follow shots maps this one file onto the shots. The rest of a track (role, id, anchor, offset, length, gain, mute) is its place in the mix.
export const TAKE_FIELDS = ['filename', 'label', 'origin', 'durationSec', 'source', 'lines', 'runwayCue', 'generation', 'followShots'];
const LENGTH_SLACK_SEC = 0.05;

const takeOf = (value) => Object.fromEntries(TAKE_FIELDS.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
const placementOf = (track) => Object.fromEntries(Object.entries(track)
  .filter(([key]) => !TAKE_FIELDS.includes(key) && !['takes', 'endSec', 'fullEndSec'].includes(key)));

/** Every audio file a track needs: the take that plays, then its alternatives. */
export const trackFilenames = (track) => [track.filename, ...(track.takes ?? []).map((take) => take.filename)];

/** The length the user asked for, which a shorter take holds down only while it plays. */
const wantedLength = (track) => (track.fullEndSec !== undefined && track.endSec === track.durationSec ? track.fullEndSec : track.endSec);

/** Why a new take cannot be added, or ''. A take the track already has never counts twice. */
export function takeLimitReason(track, filename) {
  if (trackFilenames(track).includes(filename) || (track.takes?.length ?? 0) < FILM_TAKES_MAX) return '';
  return `This track already keeps ${FILM_TAKES_MAX} alternatives. Remove one first.`;
}

/** Whether audio made for `role` fits this track. A spoken line also fits the film-wide Dialogue track. */
export const trackTakesRole = (track, role) => track.role === role || (role === 'voiceover' && track.role === 'dialogue');

/** Keep `take` as an alternative. The take that plays does not change. */
export function keepTrackTake(track, take) {
  if (trackFilenames(track).includes(take.filename) || takeLimitReason(track, take.filename)) return track;
  return { ...track, takes: [...(track.takes ?? []), takeOf(take)] };
}

/**
 * Play `take` on this track and keep the one it replaces. Anchor, offset, gain and mute stay. A length that runs past the new
 * take stops where its audio does, and comes back with a take long enough for it.
 */
export function selectTrackTake(track, take) {
  if (take.filename === track.filename || takeLimitReason(track, take.filename)) return track;
  const kept = track.takes ?? [];
  const known = kept.find((item) => item.filename === take.filename);
  // Picking a kept take again from the library must not forget how it was made.
  const next = take.origin === 'library' ? { ...takeOf(take), ...known } : { ...known, ...takeOf(take) };
  const wanted = wantedLength(track);
  const short = wanted !== undefined && next.durationSec !== undefined && next.durationSec < wanted;
  return {
    ...placementOf(track), ...takeOf(next),
    ...(wanted !== undefined ? { endSec: short ? next.durationSec : wanted } : {}),
    ...(short ? { fullEndSec: wanted } : {}),
    takes: [takeOf(track), ...kept.filter((item) => item.filename !== take.filename)],
  };
}

/** Forget one alternative. Its file stays in the audio library. */
export function removeTrackTake(track, filename) {
  const { takes = [], ...rest } = track;
  const left = takes.filter((take) => take.filename !== filename);
  return left.length ? { ...rest, takes: left } : rest;
}

/** What switching to `take` changes about how long the track plays, as a sentence, or '' when nothing does. */
export function takeLengthNote(track, take) {
  const seconds = (value) => `${Math.round(value * 10) / 10} s`;
  if (take.durationSec === undefined) return 'The length of this take is not known yet.';
  const wanted = wantedLength(track);
  if (wanted !== undefined) {
    return take.durationSec + LENGTH_SLACK_SEC < wanted
      ? `This take is ${seconds(take.durationSec)}, shorter than the ${seconds(wanted)} set for this cue. It will stop when the take ends.` : '';
  }
  if (track.durationSec === undefined || Math.abs(track.durationSec - take.durationSec) <= LENGTH_SLACK_SEC) return '';
  return `This take plays for ${seconds(take.durationSec)}; the current one plays for ${seconds(track.durationSec)}.`;
}
