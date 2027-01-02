// The 3D blocking half of a script edit that moves cuts or changes a shot's length, `{ retimes }` (`blockingRetimes` in
// server/lib/film/retime/rolledCutPatch.js), splits shots, `{ splits: [{ fromId, toId, ratio }] }`, or merges two,
// `{ merge: { keptId, removedId, side, fraction } }`. A coverage plan moves cuts first and then splits, `{ retimes, splits }`.

import { joinFilmPrevizShot, retimeFilmPreviz, splitFilmPrevizShot } from '../../../../../server/lib/film/filmPreviz.js';
import { canonicalStringify } from '../../../../../server/lib/objects.js';
import { isByHand, restoreBlocking } from './blockingChanges.js';
import { fieldChanges, restoreChanges } from './settingChanges.js';

// `changes` of a merge is `{ shots, removed, edited }`: what joining changed, the blocking the removed shot had then, and
// whether the Undo found the joined blocking changed by hand.
function moveMerge(previz, merge, redo, changes) {
  // Redo joins again from what is there, so a mark added after the Undo is joined too. Blocking edited before the Undo was
  // kept by it and is still joined, so joining again would add the other shot twice.
  if (redo && !changes?.edited) {
    const next = joinFilmPrevizShot(previz, merge);
    return { previz: next, changes: { shots: fieldChanges(previz.shots, next.shots), removed: previz.shots[merge.removedId] } };
  }
  if (!changes) return { previz, changes };
  let shots = restoreChanges(previz.shots, changes.shots, redo ? 'redo' : 'undo');
  if (redo) return { previz: shots === previz.shots ? previz : { ...previz, shots }, changes };
  const edited = Object.entries(changes.shots[merge.keptId]?.after ?? {})
    .some(([field, value]) => canonicalStringify(previz.shots[merge.keptId]?.[field]) !== canonicalStringify(value));
  // The removed shot gets the blocking it had at the merge back. What is stored for it can be older, or nothing, when the
  // merge reached the disk in one save with the edit that made that blocking.
  if (changes.removed && shots[merge.removedId] !== changes.removed) shots = { ...shots, [merge.removedId]: changes.removed };
  return { previz: shots === previz.shots ? previz : { ...previz, shots }, changes: { ...changes, edited } };
}

// A new shot's blocking goes whole or stays whole, because part of one is not valid. One that was changed by hand stays
// when the split is undone. Making the split again then only shortens the first half, as there is nothing to split into.
function moveSplits(previz, splits, redo, changes) {
  const { shots } = previz;
  if (redo && (!changes || !splits.some(({ toId }) => Object.hasOwn(shots, toId)))) {
    const next = splits.reduce((state, { fromId, toId, ratio }) => splitFilmPrevizShot(state, fromId, toId, ratio), previz);
    return { previz: next, changes: fieldChanges(shots, next.shots) };
  }
  if (!changes) return { previz, changes };
  const next = restoreChanges(shots, changes, redo ? 'redo' : 'undo');
  if (next === shots) return { previz, changes };
  for (const { toId } of splits) if (Object.hasOwn(shots, toId) && Object.hasOwn(next, toId)) next[toId] = shots[toId];
  return { previz: { ...previz, shots: next }, changes };
}

// Moving the cut back would not bring back the keys it dropped at an edge, so an Undo puts back the recorded ones.
function moveRetimes(previz, retimes, redo, changes) {
  if (redo && !changes) {
    const next = retimeFilmPreviz(previz, retimes);
    return { previz: next, changes: fieldChanges(previz.shots, next.shots) };
  }
  const shots = changes ? restoreChanges(previz.shots, changes, redo ? 'redo' : 'undo') : previz.shots;
  return { previz: shots === previz.shots ? previz : { ...previz, shots }, changes };
}

const MOVES = { retimes: moveRetimes, splits: moveSplits, merge: moveMerge };

/**
 * Make the parts of `move` in `previz` (`redo`) or take them back, last one first, as `{ previz, changes }`. `changes` is
 * what making them changed, by part: null the first time, then what the last call returned. A `move` with `before` is a
 * change made by hand (blockingChanges.js), which knows that itself.
 */
export function moveBlocking(previz, move, redo, changes) {
  if (isByHand(move)) return { previz: restoreBlocking(previz, move, redo ? 'redo' : 'undo'), changes: null };
  const parts = Object.keys(MOVES).filter((part) => move[part]);
  let state = previz;
  const made = { ...changes };
  for (const part of redo ? parts : parts.reverse()) {
    const step = MOVES[part](state, move[part], redo, changes?.[part] ?? null);
    state = step.previz;
    if (step.changes) made[part] = step.changes;
  }
  return { previz: state, changes: Object.keys(made).length ? made : null };
}
