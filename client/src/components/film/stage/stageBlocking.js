// What the Stage's orbit view can change in a shot's 3D blocking, and why not: a person's mark and the camera, both at the playhead.

import { plural } from '../../../lib/formatters.js';
import { FILM_PREVIZ_LIMITS } from '../../../../../server/lib/film/filmPrevizVocabulary.js';
import { KEY_EPSILON, keyFilmCamera } from '../../../../../server/lib/film/filmPreviz.js';

const COORDINATE = FILM_PREVIZ_LIMITS.coordinate;
const millimeters = (n) => Math.round(n * 1000) / 1000;
const keyAt = (keys, at) => keys.find((key) => Math.abs(key.at - at) < KEY_EPSILON);

// At its limit a track takes no key at a new time (keyFilmBlocking, keyFilmCamera), so an edit there would be lost.
const full = (keys, at, limit, subject) => (keys.length >= limit && !keyAt(keys, at) ? `This shot has the most ${subject} (${limit}). Remove one first.` : null);
/** Why this person takes no mark at `at`, or null. */
export const marksFull = (track, at) => full(track?.keys ?? [], at, FILM_PREVIZ_LIMITS.keys, 'marks a person can have');
/** Why the camera takes no key at `at`, or null. */
export const cameraKeysFull = (shot, at) => full(shot.camera ?? [], at, FILM_PREVIZ_LIMITS.cameraKeys, 'camera keys it can have');

const trackOf = (shot, id) => shot?.blocking?.find((track) => track.instanceId === id);

/** Why a drag may not move a person now, or null. */
export function moveRefusal(shot, id, at, { available, playing }) {
  if (!available) return 'Save the screenplay to move people.';
  if (playing) return 'Pause to move people.';
  return marksFull(trackOf(shot, id), at);
}

/** A dragged place as a mark keeps it. */
export const markPosition = (position) => position.map((n) => millimeters(Math.max(-COORDINATE, Math.min(COORDINATE, n))));

/** What the mark at `at` means for the rest of the shot, or null when the person has none there. */
export function markNote(shot, id, at, name) {
  const keys = trackOf(shot, id)?.keys ?? [];
  if (!keyAt(keys, at)) return null;
  return keys.length > 1 ? `${name} has a mark here now and moves between ${keys.length} marks.` : `${name} stands here for the whole shot.`;
}

/**
 * The button that keeps the orbit view as the shot's camera: `{ blocked, tip, affects }`. `blocked` says why it cannot be used now, or is
 * null. `affects` is true when `tip` tells something about the rest of the shot.
 */
export function keepViewState(shot, at, { available, playing, names }) {
  const holder = names[shot?.holderId];
  const blocked = !shot ? 'Block this shot first.'
    : !available ? 'Save the screenplay to keep this view.'
      : playing ? 'Pause to keep this view.'
        : holder ? `${holder} holds the camera in this shot. Set Point of view to None to keep a view of your own.`
          : cameraKeysFull(shot, at);
  const keys = shot?.camera ?? [];
  const here = keyAt(keys, at);
  const count = keys.length + (here ? 0 : 1);
  const aim = names[shot?.aimId];
  return {
    blocked,
    affects: count > 1 || Boolean(aim),
    tip: [
      count > 1 ? `${here ? 'Changes the camera key' : 'Adds a camera key'} at the playhead. The camera then moves between its ${plural(count, 'key')}.`
        : 'The whole shot is then seen from here.',
      aim && `The camera no longer turns to keep ${aim} in frame.`,
    ].filter(Boolean).join(' '),
  };
}

// Positions are kept to the millimeter, which would turn the aim of a view that is very close to what it turns around.
const NEAREST_AIM_M = 1;

/**
 * The camera that shows the orbit view `{ position, target }` through its lens, or null when it is outside the space a shot can use. The
 * aim only gives the direction, so a near one moves farther along it.
 */
export function cameraFromView({ position, target }, focalLengthMm) {
  const offset = target.map((n, i) => n - position[i]);
  const reach = Math.max(1, NEAREST_AIM_M / Math.hypot(...offset));
  const camera = { position, target: position.map((n, i) => n + offset[i] * reach), focalLengthMm };
  return [...camera.position, ...camera.target].every((n) => Math.abs(n) <= COORDINATE) ? camera : null;
}

/** The shot with `camera` keyed at `at`. A person kept in frame would turn that camera away from the view, so nobody is kept any more. */
export function keepView(shot, at, camera) {
  const keyed = keyFilmCamera(shot, at, camera);
  return keyed !== shot && shot.aimId ? { ...keyed, aimId: null } : keyed;
}
