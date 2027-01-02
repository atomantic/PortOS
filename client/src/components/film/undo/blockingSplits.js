// The 3D blocking half of a script edit that splits shots, `{ splits: [{ fromId, toId, ratio }] }`, or merges two,
// `{ merge: { keptId, removedId, side, fraction } }`.

import { joinFilmPrevizShot, splitFilmPrevizShot } from '../../../../../server/lib/film/filmPreviz.js';
import { fieldChanges, restoreChanges } from './settingChanges.js';

// `changes` of a merge is `{ shots, removed }`: what joining changed, and the blocking the removed shot had then.
function moveMerge(previz, merge, redo, changes) {
  if (redo && !changes) {
    const next = joinFilmPrevizShot(previz, merge);
    return { previz: next, changes: { shots: fieldChanges(previz.shots, next.shots), removed: previz.shots[merge.removedId] } };
  }
  if (!changes) return { previz, changes };
  let shots = restoreChanges(previz.shots, changes.shots, redo ? 'redo' : 'undo');
  // The shot comes back: it never reached the disk when the merge was made while its split still saved.
  if (!redo && changes.removed && !Object.hasOwn(shots, merge.removedId)) shots = { ...shots, [merge.removedId]: changes.removed };
  return { previz: shots === previz.shots ? previz : { ...previz, shots }, changes };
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
