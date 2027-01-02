// A change of 3D blocking made by hand, as its undo entry keeps it: `{ before: { shots, cast }, after: { shots, cast } }`. Both sides
// list the same shots, only those that changed, and `undefined` means that the shot had no blocking. `cast` is the whole list, or
// undefined when the change left it alone.

import { fieldChanges, restoreChanges, same } from './settingChanges.js';

/** What a commit changed between two blockings, or null when it changed nothing. */
export function blockingChanges(before, after) {
  const ids = Object.keys(fieldChanges(before.shots, after.shots));
  const castChanged = !same(before.cast, after.cast);
  if (!ids.length && !castChanged) return null;
  const side = ({ shots, cast }) => ({ shots: Object.fromEntries(ids.map((id) => [id, shots[id]])), cast: castChanged ? cast : undefined });
  return { before: side(before), after: side(after) };
}

/** Whether the blocking move of an undo entry is such a change, and not one that goes with a script edit (blockingSplits.js). */
export const isByHand = (move) => Object.hasOwn(move, 'before');

/** Two changes made one after the other, as one. */
export const joinBlockingChanges = (first, second) => ({
  before: { shots: { ...second.before.shots, ...first.before.shots }, cast: first.before.cast ?? second.before.cast },
  after: { shots: { ...first.after.shots, ...second.after.shots }, cast: second.after.cast ?? first.after.cast },
});

/** Whether everyone that a shot names is in the cast. The server refuses blocking that names anyone else. */
export function isCastComplete({ cast, shots }) {
  const ids = new Set(cast.map(({ id }) => id));
  return Object.values(shots).every(({ holderId, aimId, visibleIds, blocking }) => (
    [holderId, aimId, ...(visibleIds ?? []), ...(blocking ?? []).map(({ instanceId }) => instanceId)].every((id) => !id || ids.has(id))
  ));
}

// A shot or a person that one side does not have comes or goes whole, because part of one is not valid. Otherwise each field that is
// still as `from` has it becomes the one of `to`. Returns `current` itself when it stays as it is.
function restoredRecord(current, from, to) {
  if (!current || !from || !to) return same(current, from) ? to : current;
  return restoreChanges({ record: current }, fieldChanges({ record: from }, { record: to }), 'redo').record;
}

function restoredCast(cast, from, to) {
  const find = (list, id) => list.find((instance) => instance.id === id);
  const next = cast.map((instance) => restoredRecord(instance, find(from, instance.id), find(to, instance.id))).filter(Boolean);
  // A person who was removed comes back at their old place, which also gives a repeated name its old number.
  to.forEach((instance, index) => {
    if (!find(from, instance.id) && !find(cast, instance.id)) next.splice(index, 0, instance);
  });
  return next.length === cast.length && next.every((instance, index) => instance === cast[index]) ? cast : next;
}

/**
 * `previz` with the change taken back ('undo') or made again ('redo'). What something else changed since stays. Returns the same object
 * when nothing of the change is left to restore, or when a shot would then name someone who is not in the cast.
 */
export function restoreBlocking(previz, { before, after }, direction) {
  const [from, to] = direction === 'redo' ? [before, after] : [after, before];
  const cast = to.cast ? restoredCast(previz.cast, from.cast, to.cast) : previz.cast;
  let { shots } = previz;
  for (const id of Object.keys(to.shots)) {
    const shot = restoredRecord(shots[id], from.shots[id], to.shots[id]);
    if (shot === shots[id]) continue;
    const { [id]: _replaced, ...others } = shots;
    shots = shot ? { ...shots, [id]: shot } : others;
  }
  if (cast === previz.cast && shots === previz.shots) return previz;
  return isCastComplete({ cast, shots }) ? { cast, shots } : previz;
}
