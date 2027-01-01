// The 3D blocking half of a script edit that splits shots: `{ splits: [{ fromId, toId, ratio }] }`.

import { splitFilmPrevizShot } from '../../../../../server/lib/film/filmPreviz.js';
import { fieldChanges, restoreChanges } from './settingChanges.js';

/**
 * Make the splits in `previz` (`redo`) or take them back, as `{ previz, changes }`. `changes` is what making them changed:
 * null the first time, then what the last call returned.
 *
 * A new shot's blocking goes whole or stays whole, because part of one is not valid. One that was changed by hand stays
 * when the split is undone. Making the split again then only shortens the first half, as there is nothing to split into.
 */
export function moveBlocking(previz, splits, redo, changes) {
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
