/** Why an edit of a Film shot cannot be made, in the words that the Film page and the shot-edits API both use. */

import { FILM_SHOT_ID_PATTERN } from './filmPrevizVocabulary.js';
import { FILM_MAX_SHOT_SEC, FILM_MIN_SHOT_SEC, filmShotMergeBlock, filmShotMoveBlock } from './filmScript.js';

/** What to tell a caller that named shot `id`, which is not one of the script's `ids`. */
export function unknownShotMessage(ids, id) {
  // A number is most likely the shot number the owner said, so name the id it stands for.
  const named = /^\d+$/.test(id) ? ids[Number(id) - 1] : undefined;
  return `There is no shot \`${id}\`.${named ? ` Shot number ${Number(id)} is \`${named}\`.` : ''}`;
}

const placeOf = (scenes, id) => scenes.findIndex(({ sceneId }) => sceneId === id);
// A shot without a [[SHOT]] note has no id of its own to edit it by, so it is the one to look at.
const unnamedOf = (shots) => shots.find((shot) => shot?.estimated);

const REFUSALS = {
  length: ({ shotId }, shot) => (shot?.estimated ? `Name shot ${shotId} before changing its length.`
    : `Could not change shot ${shotId}'s length. Open it in Script to check its timing.`),
  split: ({ shotId }, shot) => (shot?.estimated ? `Name shot ${shotId} before splitting it.`
    : shot?.creditsCard ? 'Edit the credits card as its own shot.'
      : !FILM_SHOT_ID_PATTERN.test(`${shotId}-2`) ? `The id of shot ${shotId} is too long to split it. Give it a shorter one in Script.`
      : `Could not split shot ${shotId}. Each half must be at least ${FILM_MIN_SHOT_SEC} seconds.`),
  remove: ({ shotId }, shot) => (shot?.estimated ? `Name shot ${shotId} first before removing it here, or edit it in Script.`
    : `Could not remove shot ${shotId}. The film must keep at least one shot.`),
  insert: ({ afterShotId }) => `Could not add a shot after ${afterShotId}. Check that the Script has one shot with that ID.`,
  'use-take': ({ shotId, filename }) => `Shot ${shotId} has no take ${filename}.`,
  'move-cut': ({ shotId, edge }, shot, scenes) => {
    const at = placeOf(scenes, shotId);
    const sides = edge === 'start' ? [scenes[at - 1], shot] : [shot, scenes[at + 1]];
    const unnamed = unnamedOf(sides);
    if (unnamed) return { shotId: unnamed.sceneId, message: sides.every(Boolean) ? 'Name both shots on this cut before moving it.' : `Name shot ${unnamed.sceneId} before resizing it.` };
    return shot && !sides[0] ? `Shot ${shotId} is the first shot, so there is no cut at its start.`
      : `That cut could not be moved. Both shots must stay between ${FILM_MIN_SHOT_SEC} and ${FILM_MAX_SHOT_SEC} seconds.`;
  },
  merge: ({ shotId, side }, shot, scenes) => ({
    shotId: unnamedOf([shot, scenes[placeOf(scenes, shotId) + (side === 'next' ? 1 : -1)]])?.sceneId ?? shotId,
    message: filmShotMergeBlock(scenes, shotId, side) ?? `Could not merge shot ${shotId}. Check it in Script.`,
  }),
  move: ({ shotId, from, to }, _shot, scenes) => ({
    shotId: unnamedOf(scenes.slice(Math.max(0, Math.min(from, to)), Math.max(from, to) + 1))?.sceneId ?? shotId,
    message: filmShotMoveBlock(scenes, from, to) ?? `Could not move shot ${shotId}. Check it in Script.`,
  }),
};

/**
 * Why `edit`, which its function in filmScript.js refused, cannot be made in the script with the shots `scenes`: `{ shotId, message }`,
 * with the shot to look at in Script. `edit` is one of the shot-edits API (shotEditsValidation.js). A `move` has `from` and `to` as
 * `planFilmShotMove` takes them.
 */
export function filmShotRefusal(scenes, edit) {
  const refusal = REFUSALS[edit.op](edit, scenes[placeOf(scenes, edit.shotId)], scenes);
  return typeof refusal === 'string' ? { shotId: edit.shotId ?? edit.afterShotId, message: refusal } : refusal;
}
