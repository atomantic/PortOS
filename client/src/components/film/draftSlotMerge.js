// Makes an unsaved edit of a Film slot again on the settings that another page saved meanwhile (useDraftSlotSave.js).
//
// A save sends the whole slot, so an edit that waits after a failed save still holds every other setting as it was then.
// Only what the edit changed goes onto the newer slot. Two changes clash when they give one field different values, or
// fields that count on each other. Then no merge keeps both, and the answer is null.

import { fieldChanges, same } from './undo/settingChanges.js';
import { effectiveShotCamera } from '../../../../server/lib/film/camera/filmCameraSetups.js';
import { normalizeFrame } from '../../../../server/lib/film/filmFrame.js';
import { soundtrackTrackKey } from '../../../../server/lib/film/soundtrack/cues.js';
import { TAKE_FIELDS } from '../../../../server/lib/film/soundtrack/takes.js';

const EMPTY_SHOTS = {};
// A cut has a glitch or a wipe: choosing one clears the other.
const CUT_FIELDS = [['transitionIn', 'transitionInPlacement', 'wipeIn'], ['transitionOut', 'transitionOutPlacement', 'wipeOut']];
// A cue's offset counts from its anchor shot, and a sound that follows shots has no anchor. The take fields describe one audio
// file, and `fullEndSec` is the length that was set while a short take holds `endSec` below it.
const TRACK_FIELDS = [['anchorShotId', 'offsetSec', 'followShots'], [...TAKE_FIELDS, 'takes'], ['endSec', 'fullEndSec']];
// Positions count on the set they are in, and only one of the framing fields draws the picture.
const BLOCKING_FIELDS = [['set', 'viewShotId', 'holderId', 'camera'], ['set', 'blocking']];

/** A version's stored finishing as its edits take it. */
export const finishingState = (stored) => ({
  filmLook: stored?.filmLook ?? null,
  frame: normalizeFrame(stored?.frame),
  shots: stored?.shots && typeof stored.shots === 'object' ? stored.shots : EMPTY_SHOTS,
  cameras: stored?.cameras ?? null,
});

const keyed = (list, keyOf) => Object.fromEntries((list ?? []).map((item) => [keyOf(item), item]));

/**
 * `stored` with what `mine` changed in `before`, or null when that clashes with what `stored` changed in it. All are settings
 * maps (undo/settingChanges.js). `together` lists the fields that count on each other. A `whole` entry is a record that one
 * side cannot remove while the other changes it. `counted(entries)` leaves out differences that are no change of their own.
 */
function mergeEntries(before, mine, stored, { together = [], whole = false, counted = (entries) => entries } = {}) {
  const own = fieldChanges(before, counted(mine));
  const other = fieldChanges(before, counted(stored));
  const next = { ...stored };
  for (const [id, { after }] of Object.entries(own)) {
    const theirs = other[id]?.after;
    if (theirs) {
      const clash = [...Object.keys(after).map((field) => [field]), ...together].some((fields) => (
        [after, theirs].every((side) => fields.some((field) => Object.hasOwn(side, field)))
        && fields.some((field) => !same(mine[id]?.[field], stored[id]?.[field]))
      ));
      if (clash || (whole && Object.hasOwn(mine, id) !== Object.hasOwn(stored, id))) return null;
    }
    const entry = Object.fromEntries(Object.entries({ ...stored[id], ...after }).filter(([, value]) => value !== undefined));
    if (Object.keys(entry).length) next[id] = entry;
    else delete next[id];
  }
  return next;
}

const filmFields = ({ filmLook, frame, cameras }) => ({ film: { filmLook, frame, cameras } });
const withoutSetup = ({ cameras, shots }) => Object.keys(shots).filter((id) => effectiveShotCamera(cameras, shots[id].camera).missing);

function mergeFinishing(before, mine, stored) {
  const from = finishingState(before);
  const to = finishingState(stored);
  const film = mergeEntries(filmFields(from), filmFields(mine), filmFields(to));
  const shots = mergeEntries(from.shots, mine.shots, to.shots, { together: CUT_FIELDS });
  if (!film || !shots) return null;
  const merged = { ...mine, ...film.film, shots };
  // One side can remove the camera setup that the other one gave a shot.
  const known = new Set([...withoutSetup(mine), ...withoutSetup(to)]);
  return withoutSetup(merged).every((id) => known.has(id)) ? merged : null;
}

function mergeSoundtrack(before, mine, stored) {
  const from = keyed(before?.tracks, soundtrackTrackKey);
  // Any edit stamps every cue with the second its shot starts at. That counts only when the cue itself moved.
  const counted = (tracks) => Object.fromEntries(Object.entries(tracks).map(([key, track]) => [key,
    from[key] && ['anchorShotId', 'offsetSec'].every((field) => from[key][field] === track[field]) ? { ...track, anchorAtSec: from[key].anchorAtSec } : track]));
  const tracks = mergeEntries(from, keyed(mine.tracks, soundtrackTrackKey), keyed(stored?.tracks, soundtrackTrackKey), { together: TRACK_FIELDS, whole: true, counted });
  // A body has voices only once they were edited.
  const speakers = (voices) => ({ speakers: voices ?? {} });
  const voices = mine.voices ? mergeEntries(speakers(before?.voices), speakers(mine.voices), speakers(stored?.voices)) : {};
  if (!tracks || !voices) return null;
  // A master replaces score and effects, so the server takes no slot with both.
  const roles = new Set(Object.values(tracks).map((track) => track.role));
  if (roles.has('master') && (roles.has('score') || roles.has('effects'))) return null;
  return { ...mine, tracks: Object.values(tracks), ...(mine.voices ? { voices: voices.speakers ?? {} } : {}) };
}

function mergePreviz(before, mine, stored) {
  const castOf = (previz) => keyed(previz?.cast, (instance) => instance.id);
  const cast = mergeEntries(castOf(before), castOf(mine), castOf(stored), { whole: true });
  const shots = mergeEntries(before?.shots ?? {}, mine.shots, stored?.shots ?? {}, { together: BLOCKING_FIELDS, whole: true });
  if (!cast || !shots) return null;
  // One side can remove a person that the other one put in a shot.
  const named = Object.values(shots).flatMap(({ holderId, aimId, visibleIds, blocking }) => [
    holderId, aimId, ...(visibleIds ?? []), ...(blocking ?? []).map((track) => track.instanceId)]);
  return named.every((id) => !id || Object.hasOwn(cast, id)) ? { cast: Object.values(cast), shots } : null;
}

const MERGE = { finishing: mergeFinishing, soundtrack: mergeSoundtrack, previz: mergePreviz };

/**
 * The body `mine`, an edit made on the stored `slot` `before`, made again on `stored`, a newer state of that slot. Null when
 * the two changes clash.
 */
export const mergeSlotEdit = (slot, before, mine, stored) => MERGE[slot](before, mine, stored);
