// The 3D blocking half of a script edit that splits shots, `{ splits: [{ fromId, toId, ratio }] }`, or merges two,
// `{ merge: { keptId, removedId, side, fraction } }`.

import { joinFilmPrevizShot, splitFilmPrevizShot } from '../../../../../server/lib/film/filmPreviz.js';
import { canonicalStringify } from '../../../../../server/lib/objects.js';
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

/**
 * Make the splits or the merge of `move` in `previz` (`redo`) or take them back, as `{ previz, changes }`. `changes` is
 * what making them changed: null the first time, then what the last call returned.
 *
 * A new shot's blocking goes whole or stays whole, because part of one is not valid. One that was changed by hand stays
 * when the split is undone. Making the split again then only shortens the first half, as there is nothing to split into.
 */
export function moveBlocking(previz, { splits, merge }, redo, changes) {
  if (merge) return moveMerge(previz, merge, redo, changes);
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
