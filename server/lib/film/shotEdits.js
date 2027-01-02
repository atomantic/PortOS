/** Apply a list of shot edits to one Film version as the Film page makes them by hand: its script, finishing, soundtrack and 3D blocking together. */

// Each edit is the page's own function (filmScript.js) plus what the page carries along with it (shotSplitCarry.js, shotMergeCarry.js,
// retime/rolledCutPatch.js, filmPreviz.js). client/src/pages/Film.shotEdits.test.jsx plays the same lists through the page.

import {
  approveFilmTake, filmScript, insertFilmShotAfter, mergeFilmShot, moveFilmShotCut, planFilmShotMove, removeFilmShot, setFilmShotLength, splitFilmShot,
} from './filmScript.js';
import { joinFilmPrevizShot, retimeFilmPreviz, splitFilmPrevizShot } from './filmPreviz.js';
import { blockingRetimes, filmRollLosses, rolledCuts, rollShotFinishing, rollShotTracks } from './retime/rolledCutPatch.js';
import { filmShotRefusal, unknownShotMessage } from './shotEditRefusal.js';
import { filmMergeLosses, filmShotMerge, mergedSound, mergeShotFinishing, mergeShotTrack } from './shotMergeCarry.js';
import { filmShotSplit, splitShotFinishing, splitShotTrack } from './shotSplitCarry.js';

/**
 * Every shot id named by what is saved beside one Film version's script, also of shots that left it: its settings, its audio candidate
 * (`audioCue`) and the edits that reviews of the work suggest (`directorReviews`). A new shot that took one would get what was meant for the other.
 */
export const filmSettingShotIds = ({ shots, tracks, previz, audioCue, directorReviews }) => [
  ...Object.keys(shots ?? {}), ...Object.keys(previz?.shots ?? {}),
  ...(tracks ?? []).flatMap((track) => [
    ...(track.anchorShotId ? [track.anchorShotId] : []),
    ...[track, ...(track.takes ?? [])].flatMap((audio) => audio.followShots?.pieces?.map(({ shotId }) => shotId) ?? []),
  ]),
  ...(audioCue?.picture ?? []).map(({ shotId }) => shotId),
  ...(directorReviews ?? []).flatMap(({ findings }) => (findings ?? []).flatMap(({ edit }) => edit?.shotId ?? [])),
];

const scriptOnly = (body) => (body === null ? null : { body });

// `at` is `{ scenes, index, shot }` of the edit's shot. Each answers the parts it changed, with `newShotId` and `notes`, or null when refused.
const EDITS = {
  length: (version, { shotId, seconds }, { scenes }) => {
    const body = setFilmShotLength(version.body, shotId, seconds);
    return body === null ? null : { body, previz: retimeFilmPreviz(version.previz, blockingRetimes(scenes, filmScript(body).scenes, { whole: true })) };
  },

  'move-cut': (version, { shotId, edge, atSec }, { scenes }, { takeSeconds }) => {
    const body = moveFilmShotCut(version.body, shotId, edge, atSec);
    if (body === null) return null;
    const after = filmScript(body).scenes;
    const cuts = rolledCuts(scenes, after, takeSeconds);
    const finishing = rollShotFinishing(version.shots, cuts);
    const sound = rollShotTracks(version.tracks, cuts, after);
    return {
      body, shots: finishing.shots, tracks: sound.tracks, previz: retimeFilmPreviz(version.previz, blockingRetimes(scenes, after)),
      notes: filmRollLosses([...finishing.lost, ...sound.lost]),
    };
  },

  split: (version, { shotId, atSec }, { shot }, { reserved }) => {
    const made = splitFilmShot(version.body, shotId, shot.startSec + atSec, { reserved: [...reserved, ...filmSettingShotIds(version)] });
    if (made === null) return null;
    const split = filmShotSplit(shot, made);
    return {
      body: made.body,
      shots: splitShotFinishing(version.shots, split),
      tracks: version.tracks.map((track) => splitShotTrack(track, shot, version.shots[shotId], split)),
      previz: splitFilmPrevizShot(version.previz, shotId, split.toId, split.firstSec / split.lengthSec),
      newShotId: split.toId,
    };
  },

  merge: (version, { shotId, side }, { scenes }) => {
    const made = mergeFilmShot(version.body, shotId, side);
    if (made === null) return null;
    const merge = filmShotMerge(scenes, made, shotId, side);
    const finishing = mergeShotFinishing(version.shots, merge);
    const sound = mergedSound(merge, version.shots, finishing.shots[shotId]);
    const joined = version.tracks.map((track) => mergeShotTrack(track, sound));
    return {
      body: made.body,
      shots: finishing.shots,
      tracks: joined.map(({ track }) => track),
      previz: joinFilmPrevizShot(version.previz, merge),
      notes: filmMergeLosses({ ...finishing, silenced: joined.some(({ silenced }) => silenced) }),
    };
  },

  remove: ({ body }, { shotId }) => scriptOnly(removeFilmShot(body, shotId)),

  insert: (version, { afterShotId, seconds, direction }, { scenes }, { reserved }) => {
    const added = insertFilmShotAfter(version.body, afterShotId, {
      id: `shot-${scenes.length + 1}`, seconds, direction, reserved: [...reserved, ...filmSettingShotIds(version)],
    });
    return added && { body: added.body, newShotId: added.sceneId };
  },

  move: ({ body }, { from, to }) => scriptOnly(planFilmShotMove(body, from, to)?.body ?? null),

  'use-take': ({ body }, { filename }, { shot }) => {
    const take = shot.takes.find((item) => item.filename === filename);
    return take ? scriptOnly(approveFilmTake(body, shot, take)) : null;
  },
};

// What can be wrong before an edit's function sees it: a script the page refuses to edit too, and a shot that is not there.
function problemWith({ op, shotId, afterShotId }, { scenes, issues }) {
  if (issues.length) return issues[0];
  const ids = scenes.map(({ sceneId }) => sceneId);
  const unknown = [shotId, afterShotId].find((id) => id != null && !ids.includes(id));
  if (unknown !== undefined) return unknownShotMessage(ids, unknown);
  return op === 'move' && shotId === afterShotId ? `Shot ${shotId} cannot follow itself.` : null;
}

// Where the shot goes in the list without it: first, or right after `afterShotId`.
function withPlaces(edit, scenes, index) {
  if (edit.op !== 'move') return edit;
  const after = scenes.findIndex(({ sceneId }) => sceneId === edit.afterShotId);
  return { ...edit, from: index, to: after < index ? after + 1 : after };
}

/**
 * `version` (`{ body, shots, tracks, previz }`: the script, the finishing map, the soundtrack's tracks and the 3D blocking) after `edits`,
 * made in order: `{ version, edits }`, or `{ refused: { index, message } }` for the first one that cannot be made. In the answer an edit
 * has its `op`, its `shotId` (of an insert, the shot before it), `newShotId` when it made a shot, and `notes` when something could not
 * be kept.
 *
 * `reserved` are ids no new shot can take beside those of `filmSettingShotIds`, and `takeSeconds` maps clip files to their length.
 * `limit(part, value, before)` says why a changed part cannot be stored, or null.
 */
export function applyFilmShotEdits(version, edits, { reserved = [], takeSeconds, limit = () => null } = {}) {
  let current = version;
  const made = [];
  for (const [index, sent] of edits.entries()) {
    const script = filmScript(current.body);
    const place = script.scenes.findIndex(({ sceneId }) => sceneId === sent.shotId);
    const shot = script.scenes[place];
    const problem = problemWith(sent, script);
    if (problem) return { refused: { index, message: problem } };
    const edit = withPlaces(sent, script.scenes, place);
    const changed = EDITS[edit.op](current, edit, { scenes: script.scenes, shot }, { reserved, takeSeconds });
    if (!changed) return { refused: { index, message: filmShotRefusal(script.scenes, edit).message } };
    const { newShotId, notes = [], ...parts } = changed;
    for (const [part, value] of Object.entries(parts)) {
      const over = value === current[part] ? null : limit(part, value, current[part]);
      if (over) return { refused: { index, message: over } };
    }
    current = { ...current, ...parts };
    made.push({ op: sent.op, shotId: sent.shotId ?? sent.afterShotId, ...(newShotId ? { newShotId } : {}), ...(notes.length ? { notes } : {}) });
  }
  return { version: current, edits: made };
}
