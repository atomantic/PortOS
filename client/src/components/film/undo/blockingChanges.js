// A change of 3D blocking made by hand, as its undo entry keeps it: `{ before: { shots, cast }, after: { shots, cast }, scenes }`. Both
// sides list the same shots, only those that changed, and `undefined` means that the shot had no blocking. `cast` is the whole list, or
// undefined when the change left it alone. `scenes` are the shots of the saved script then, which say when its keys play.

import { retimeFilmPreviz, sameSample } from '../../../../../server/lib/film/filmPreviz.js';
import { blockingRetimes } from '../../../../../server/lib/film/retime/rolledCutPatch.js';
import { fieldChanges, restoreChanges, same } from './settingChanges.js';

/** The fields of a shot that count on each other: positions count on the set they are in, and only one of the framing fields draws the picture. */
export const BLOCKING_FIELDS = [['set', 'viewShotId', 'holderId', 'camera'], ['set', 'blocking']];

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

/** Two changes made one after the other on one script, as one. */
export const joinBlockingChanges = (first, second) => ({
  ...first,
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

const changesOf = (from, to) => fieldChanges({ record: from }, { record: to });

// Whether `shot` still has all that the step changed from `to` to `from`, and the fields that count on it. Part of a step is no shot that
// anyone made, so a shot goes back whole or stays. Cuts that moved since leave keys within a rounding of `from`.
function isAsLeft(shot, from, to) {
  if (!shot || !from || !to) return sameSample(shot, from);
  const changed = Object.keys(changesOf(from, to).record?.after ?? {});
  const counted = BLOCKING_FIELDS.filter((group) => group.some((field) => changed.includes(field))).flat();
  // Nothing is left to restore when a cut took all of the change out of the shot.
  return changed.length > 0 && [...changed, ...counted].every((field) => sameSample(shot[field], from[field]));
}

// A person whom one side does not have comes or goes whole. Otherwise each field that is still as `from` has it becomes the one of `to`.
function restoredPerson(current, from, to) {
  if (!current || !from || !to) return same(current, from) ? to : current;
  return restoreChanges({ record: current }, changesOf(from, to), 'redo').record;
}

function restoredCast(cast, from, to) {
  const find = (list, id) => list.find((instance) => instance.id === id);
  const next = cast.map((instance) => restoredPerson(instance, find(from, instance.id), find(to, instance.id))).filter(Boolean);
  // A person who was removed comes back at their old place, which also gives a repeated name its old number.
  to.forEach((instance, index) => {
    if (!find(from, instance.id) && !find(cast, instance.id)) next.splice(index, 0, instance);
  });
  return next.length === cast.length && next.every((instance, index) => instance === cast[index]) ? cast : next;
}

/**
 * `previz`, the blocking for the script with the shots `scenes`, with the change taken back ('undo') or made again ('redo'). Where cuts
 * moved since the change, its keys come back at their film time. What something else changed since stays. Returns the same object when
 * nothing of the change is left to restore, or when a shot would then name someone who is not in the cast.
 */
export function restoreBlocking(previz, { before, after, scenes: then }, direction, scenes) {
  const [from, to] = direction === 'redo' ? [before, after] : [after, before];
  const cast = to.cast ? restoredCast(previz.cast, from.cast, to.cast) : previz.cast;
  const retimes = blockingRetimes(then, scenes);
  // A length typed in the script stretches the blocking, so a shot can also have the keys where they were.
  const places = [[from, to].map((side) => retimeFilmPreviz(side, retimes)), [from, to]];
  let { shots } = previz;
  for (const id of Object.keys(to.shots)) {
    const [left, wanted] = places.map((place) => place.map((side) => side.shots[id])).find((place) => isAsLeft(shots[id], ...place)) ?? [];
    if (!left && !wanted) continue;
    const { [id]: shot, ...others } = shots;
    const restored = shot && wanted ? { ...shot, ...changesOf(left, wanted).record?.after } : wanted;
    shots = restored ? { ...shots, [id]: Object.fromEntries(Object.entries(restored).filter(([, value]) => value !== undefined)) } : others;
  }
  if (cast === previz.cast && shots === previz.shots) return previz;
  return isCastComplete({ cast, shots }) ? { cast, shots } : previz;
}

const answers = new WeakMap();
/** Whether `restoreBlocking` changes anything. Every render asks this for the steps of the undo list, so the last answer is kept. */
export function canRestoreBlocking(previz, change, direction, scenes) {
  const asked = [previz.cast, previz.shots, direction, scenes];
  let answer = answers.get(change);
  if (!answer?.asked.every((value, index) => value === asked[index])) {
    answer = { asked, can: restoreBlocking(previz, change, direction, scenes) !== previz };
    answers.set(change, answer);
  }
  return answer.can;
}
