// What Undo and Redo of an edit that moved cuts make of the captions and glitches of the later shots.
//
// A cut that moves back is a moved cut too, so the rule that moved these things places them again
// (server/lib/film/retime/rolledCutPatch.js). What is still as the edit left it goes back exactly. In what changed since, only
// the times go back: its words, look or strength stay. What was added since keeps its film time.

import { earlierGlitch, earlierText, reversedCuts } from '../../../../../server/lib/film/retime/rolledCutPatch.js';
import { applyShotPatch } from '../../../../../server/lib/film/shotFinishing.js';
import { isWholeShotSignal, MUSIC_VIDEO_SHOT_GLITCH_LIMIT } from '../../../../../server/lib/musicVideo/signalTuning.js';
import { filmScript } from '../../../lib/filmScript.js';
import { fieldChanges, restoreChanges, same } from './settingChanges.js';

const TEXT_TIMES = ['startSec', 'endSec', 'hidden'];
const GLITCH_TIMES = ['atSec', 'lengthSec', 'count', 'everySec'];

const withFields = (entry, fields, read) => {
  const next = { ...entry, ...Object.fromEntries(fields.map((field) => [field, read(field)])) };
  return Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined));
};

// Each time of caption `text` that is still the one of `from` becomes the one of `to`. The others move with the shot, unless
// that would hide a caption that shows now.
function restoredText(text, from, to, delta) {
  if (!text) return text;
  const moved = earlierText(text, delta);
  const since = moved.hidden && !text.hidden ? text : moved;
  return withFields(text, TEXT_TIMES, (field) => (from && to && same(text[field], from[field]) ? to : since)[field]);
}

/** Removes the first item of `list` that passes `test`, and returns it. */
const take = (list, test) => {
  const index = list.findIndex(test);
  return index < 0 ? undefined : list.splice(index, 1)[0];
};

// Glitches have no ID. One that is exactly as in `from` is that one. Otherwise it is the one with the same times, if no other
// glitch on either side has those. All others count as added since: they move with the shot, and one that would fall before its
// start stays where it is. A glitch that only `to` has was removed by the edit, so it comes back while there is room.
function restoredGlitches(glitches = [], from = [], to = [], delta) {
  const returned = [...to];
  const open = from.map((glitch) => ({ glitch, to: take(returned, (item) => same(earlierGlitch(glitch, delta), item) || same(earlierGlitch(item, -delta), glitch)) }));
  for (const item of open) item.to ??= take(returned, (other) => same(other, item.glitch));
  const timesOf = (glitch) => JSON.stringify([isWholeShotSignal(glitch), ...GLITCH_TIMES.map((field) => glitch[field] ?? null)]);
  const found = glitches.map((glitch) => take(open, (item) => same(item.glitch, glitch)));
  const changed = glitches.filter((_glitch, index) => !found[index]).map(timesOf);
  const kept = glitches.flatMap((glitch, index) => {
    const times = timesOf(glitch);
    const alike = open.filter((item) => timesOf(item.glitch) === times);
    const single = alike.length === 1 && changed.filter((other) => other === times).length === 1;
    const match = found[index] ?? (single ? alike[0] : null);
    if (!match) return [earlierGlitch(glitch, delta) ?? glitch];
    return match.to ? [withFields(glitch, GLITCH_TIMES, (field) => match.to[field])] : [];
  });
  return [...returned.slice(0, Math.max(0, MUSIC_VIDEO_SHOT_GLITCH_LIMIT - kept.length)), ...kept];
}

const TIMED = { textEffect: restoredText, glitches: restoredGlitches };

/**
 * `fieldChanges` of an edit that moved `cuts`. The caption and glitches of each later shot are on record even when they did
 * not change, so a later step can tell whether they have changed since.
 */
export function shotChanges(before, after, cuts = []) {
  const changes = fieldChanges(before, after);
  for (const { shotId } of cuts) {
    const timed = (shots) => Object.fromEntries(Object.keys(TIMED).map((field) => [field, shots[shotId]?.[field]]));
    changes[shotId] = { before: { ...changes[shotId]?.before, ...timed(before) }, after: { ...changes[shotId]?.after, ...timed(after) } };
  }
  return changes;
}

/**
 * What restoreShots() and restoreSound() need to know of the script edit `settings` for a step to the script `text`. After a
 * refused finishing save, the stored shots are on screen and the cuts may never have moved in them (`shotSaves.refused`).
 * Then a caption that is not as the edit left it need not have changed since, so nothing of it moves with the cut.
 */
export const cutStep = ({ cuts, last, shotSaves }, slot, text) => ({
  cuts: slot === 'finishing' && shotSaves?.refused ? [] : cuts, scenes: filmScript(text).scenes, last: last?.[slot],
});

/**
 * `restoreChanges` for the shots of a script edit. When it moved `cuts`, a caption or glitch that changed since keeps its film
 * time as well. `last` are the changes that the newest Undo or Redo of the edit made, which go back exactly. `own` are the
 * shots of the version the edit was made on: only what is the same there was set while the cut was where the edit left it.
 */
export function restoreShots(shots, changes, direction, { cuts = [], last = {}, own = shots } = {}) {
  const [left, wanted] = direction === 'redo' ? ['before', 'after'] : ['after', 'before'];
  const records = { ...changes };
  const since = [];
  for (const { shotId, delta } of direction === 'redo' ? cuts : reversedCuts(cuts)) {
    for (const [field, restored] of Object.entries(TIMED)) {
      const value = shots[shotId]?.[field];
      const known = [last[shotId], changes[shotId]].filter((record) => record && field in record.after);
      const exact = known.find((record) => same(value, record[left][field]));
      if (exact) {
        const { before, after } = records[shotId] ?? {};
        records[shotId] = { before: { ...before, [field]: exact.before[field] }, after: { ...after, [field]: exact.after[field] } };
      } else if (same(value, own[shotId]?.[field])) {
        const next = restored(value, known[0]?.[left][field], known[0]?.[wanted][field], delta);
        if (!same(next, value)) since.push([shotId, { [field]: next }]);
      }
    }
  }
  return since.reduce((next, [shotId, patch]) => applyShotPatch(next, shotId, patch), restoreChanges(shots, records, direction));
}
