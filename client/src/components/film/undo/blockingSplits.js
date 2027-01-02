// The 3D blocking half of a script edit that moves cuts or changes a shot's length, `{ retimes }` (`blockingRetimes` in
// server/lib/film/retime/rolledCutPatch.js), splits shots, `{ splits: [{ fromId, toId, ratio }] }`, or merges two,
// `{ merge: { keptId, removedId, side, fraction } }`. A coverage plan moves cuts first and then splits, `{ retimes, splits }`.

import { filmScript } from '../../../lib/filmScript.js';
import { joinFilmPrevizShot, retimeFilmPreviz, splitFilmPrevizShot } from '../../../../../server/lib/film/filmPreviz.js';
import { blockingRetimes } from '../../../../../server/lib/film/retime/rolledCutPatch.js';
import { isByHand, restoreBlocking } from './blockingChanges.js';
import { fieldChanges, restoreChanges, same, swapChanges } from './settingChanges.js';

/** All the `settings` of a step from the script `from` to `to` that gave a shot of the slot `previz` another length, or undefined. */
export function lengthSettings({ available, previz }, from, to) {
  if (!available || !Object.keys(previz.shots).length) return undefined;
  const retimes = blockingRetimes(filmScript(from).scenes, filmScript(to).scenes);
  return retimes.length ? { blocking: { retimes } } : undefined;
}

/** The shots of `previz` that `retimes` moves a mark or camera key out of, so that it ends at an edge. */
export const shotsLosingMarks = (previz, retimes) => retimes.filter(({ shotId, startDelta, oldLengthSec, newLengthSec }) => {
  const shot = previz.shots[shotId];
  // Key times are saved rounded, hence the margin. One key alone holds for the whole shot.
  return [...(shot?.blocking ?? []).map(({ keys }) => keys), shot?.camera ?? []].some((keys) => keys.length > 1 && keys.some(({ at }) => {
    const sec = at * oldLengthSec - startDelta;
    return sec < -0.01 || sec > newLengthSec + 0.01;
  }));
}).map(({ shotId }) => shotId);

export const marksCutMessage = (ids) => `Shot ${[...new Set(ids)].join(', ')} had 3D marks outside its new length. They are now at its edge.`;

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
    .some(([field, value]) => !same(previz.shots[merge.keptId]?.[field], value));
  // The removed shot gets the blocking it had at the merge back. What is stored for it can be older, or nothing, when the
  // merge reached the disk in one save with the edit that made that blocking.
  if (changes.removed && shots[merge.removedId] !== changes.removed) shots = { ...shots, [merge.removedId]: changes.removed };
  return { previz: shots === previz.shots ? previz : { ...previz, shots }, changes: { ...changes, edited } };
}

const backwards = ({ shotId, startDelta, oldLengthSec, newLengthSec }) => (
  { shotId, startDelta: -startDelta, oldLengthSec: newLengthSec, newLengthSec: oldLengthSec }
);
const trackIn = ({ blocking }, { instanceId }) => blocking.find((track) => track.instanceId === instanceId);

// A cut that moves back is a moved cut too, so the rule that moved the keys moves them back. A person, or the camera, that is still as
// the last step left it goes back exactly instead, with the keys that it lost at an edge. Each step returns what it changed, for the
// next one to start from. `exact`: a save was refused since, so the other keys may never have moved, and they stay.
function moveRetimes(previz, retimes, redo, changes, exact) {
  if (!redo && !changes) return { previz, changes };
  const [left, wanted] = redo ? ['before', 'after'] : ['after', 'before'];
  const shots = { ...(exact ? previz : retimeFilmPreviz(previz, redo ? retimes : retimes.map(backwards))).shots };
  for (const { shotId } of retimes) {
    const shot = previz.shots[shotId];
    const { [left]: from, [wanted]: to } = changes?.[shotId] ?? {};
    if (!shot || !from) continue;
    const moved = shots[shotId];
    const blocking = from.blocking && moved.blocking?.map((track, index) => (same(shot.blocking[index], trackIn(from, track)) ? trackIn(to, track) : track));
    const camera = from.camera && same(shot.camera, from.camera) && to.camera;
    shots[shotId] = { ...moved, ...(blocking && { blocking }), ...(camera && { camera }) };
  }
  const made = fieldChanges(previz.shots, shots);
  return { previz: Object.keys(made).length ? { ...previz, shots } : previz, changes: redo ? made : swapChanges(made) };
}

// A new shot's blocking goes whole or stays whole, because part of one is not valid. One that was changed by hand stays
// when the split is undone. Making the split again then only shortens the first half, as there is nothing to split into.
function moveSplits(previz, splits, redo, changes, exact) {
  const { shots } = previz;
  if (redo && (!changes || !splits.some(({ toId }) => Object.hasOwn(shots, toId)))) {
    const next = splits.reduce((state, { fromId, toId, ratio }) => splitFilmPrevizShot(state, fromId, toId, ratio), previz);
    return { previz: next, changes: fieldChanges(shots, next.shots) };
  }
  if (!changes) return { previz, changes };
  // For the shot that was split, its end is a cut that moved.
  const isNew = (id) => splits.some(({ toId }) => toId === id);
  const ratios = {};
  for (const { fromId, ratio } of splits) if (!isNew(fromId)) ratios[fromId] = (ratios[fromId] ?? 1) * ratio;
  const retimes = Object.entries(ratios).map(([shotId, ratio]) => ({ shotId, startDelta: 0, oldLengthSec: 1, newLengthSec: ratio }));
  const halves = moveRetimes(previz, retimes, redo, changes, exact);
  const made = Object.fromEntries(Object.entries(changes).filter(([id]) => isNew(id)));
  const next = { ...restoreChanges(halves.previz.shots, made, redo ? 'redo' : 'undo') };
  for (const { toId } of splits) if (Object.hasOwn(shots, toId) && Object.hasOwn(next, toId)) next[toId] = shots[toId];
  return { previz: { ...previz, shots: next }, changes: { ...made, ...halves.changes } };
}

const MOVES = { retimes: moveRetimes, splits: moveSplits, merge: moveMerge };

/**
 * Make the parts of `move` in `previz` (`redo`) or take them back, last one first, as `{ previz, changes }`. `changes` is
 * what making them changed, by part: null the first time, then what the last call returned. A `move` with `before` is a
 * change made by hand (blockingChanges.js), which knows that itself. `scenes` are the shots of the script that `previz` is for, and
 * `exact` says that a save was refused since the last call.
 */
export function moveBlocking(previz, move, redo, { changes = null, exact = false, scenes }) {
  if (isByHand(move)) return { previz: restoreBlocking(previz, move, redo ? 'redo' : 'undo', scenes), changes: null };
  const parts = Object.keys(MOVES).filter((part) => move[part]);
  let state = previz;
  const made = { ...changes };
  for (const part of redo ? parts : parts.reverse()) {
    const step = MOVES[part](state, move[part], redo, changes?.[part] ?? null, exact);
    state = step.previz;
    if (step.changes) made[part] = step.changes;
  }
  return { previz: state, changes: Object.keys(made).length ? made : null };
}
