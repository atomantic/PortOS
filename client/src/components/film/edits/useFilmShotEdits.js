// The edits that change which shots a film has, their order and their cuts. filmScript.js rewrites the script and the slot hooks carry
// the settings along (server/lib/film); these call both, save them as one undoable edit, and say why when one cannot be made.

import { useCallback, useRef } from 'react';
import { filmScript, insertFilmShotAfter, lengthenFilmShot, mergeFilmShot, moveFilmShotCut, planFilmShotMove, removeFilmShot, setFilmLineStart, splitFilmShot } from '../../../lib/filmScript.js';
import toast from '../../ui/Toast';
import { joinChanges } from '../undo/settingChanges.js';
import { blockingRetimes, filmRollLosses, rolledCuts } from '../../../../../server/lib/film/retime/rolledCutPatch.js';
import { filmShotRefusal } from '../../../../../server/lib/film/shotEditRefusal.js';
import { filmMergeLosses, filmShotMerge, mergedSound } from '../../../../../server/lib/film/shotMergeCarry.js';
import { filmShotSplit } from '../../../../../server/lib/film/shotSplitCarry.js';
import { filmCoverageApply } from '../../../../../server/lib/video/coveragePlanApply.js';

/**
 * The shot edits of the script in `bodyRef`, whose parse is `plan`. `addShot`, `mergeShot` and `removeShot` go to memoized panels,
 * so they keep their identity while the film plays. `coverageInput` and `coverageRevision` are how the page plans coverage.
 */
export default function useFilmShotEdits({
  bodyRef, plan, finishing, soundtrack, previz, takeSeconds, clipStarts, reservedShotIds, onReplaceBody, select, editShot,
  showRecoveryError, recoveryActionFor, coverageInput, coverageRevision,
}) {
  // Says why the shot edit `edit` (server/lib/film/shotEditRefusal.js) could not be made in the script as it is now.
  const showRefusal = (edit) => {
    const { shotId: target, message } = filmShotRefusal(filmScript(bodyRef.current).scenes, edit);
    showRecoveryError(message, recoveryActionFor(target));
  };
  // The editor as it is now, for the edits that are memoized or run later than the render that made them.
  const liveRef = useRef(null);
  liveRef.current = { finishing, soundtrack, previz, reservedShotIds, onReplaceBody, carrySplits, rollCuts, showRefusal };
  // Rewrites the shot's length in the script buffer through the same path as other script rewrites, so an open shot editor follows it.
  const lengthenShot = (sceneId, addSec) => {
    const next = lengthenFilmShot(bodyRef.current, sceneId, addSec);
    if (next === null) {
      const current = filmScript(bodyRef.current).scenes.find((item) => item.sceneId === sceneId);
      showRecoveryError(
        current?.estimated
          ? `Shot ${sceneId} needs a name before you can change its length.`
          : `Could not change shot ${sceneId}'s length. Check it in Script.`,
        recoveryActionFor(sceneId),
      );
      return;
    }
    onReplaceBody(next, 'Lengthen shot', { save: true, settings: lengthSettings(bodyRef.current, next) });
    soundtrack.clearOverrun(sceneId);
  };

  // `index` is the line's place among its shot's spoken lines and `sec` counts from the shot's start. Null takes its own start away.
  const setLineStart = (sceneId, index, sec) => {
    const next = setFilmLineStart(bodyRef.current, sceneId, index, sec);
    if (next === null) showRecoveryError(`Could not change when this line starts. Check shot ${sceneId} in Script.`, recoveryActionFor(sceneId));
    else if (next !== bodyRef.current) onReplaceBody(next, 'Change line start', { save: true });
  };

  // The 3D blocking keeps its film time too. It follows once the script is saved (undo/useUnsavedSettings.js).
  // These are all the `settings` of a script edit that gave one shot another length.
  const lengthSettings = (from, to) => {
    if (!previz.available || !Object.keys(previz.previz.shots).length) return undefined;
    const retimes = blockingRetimes(filmScript(from).scenes, filmScript(to).scenes);
    return retimes.length ? { blocking: { retimes } } : undefined;
  };
  // `from` and `to` are the script around an edit that only moves cuts. The pictures, text, glitches, cues and 3D blocking of the
  // shots beside them stay where they are in film time. Returns the `settings` of the script edit (undo/useFilmBodyEdits.js).
  // `clipStarts` are the clip starts the edit sets next, by shot, so nothing is lost where those clips cannot keep their place.
  function rollCuts(from, to, clipStarts = {}) {
    const blocking = lengthSettings(from, to);
    if (!finishing.available) return blocking;
    const { scenes } = filmScript(to);
    const cuts = rolledCuts(filmScript(from).scenes, scenes, takeSeconds);
    // The end of the film has no shot after it.
    if (!cuts.length) return blocking;
    const shots = finishing.rollCuts(cuts);
    const sound = soundtrack.rollCuts?.(cuts, scenes);
    const lost = filmRollLosses([...shots.lost, ...(sound?.lost ?? [])].filter(({ shotId, kind }) => kind !== 'clip' || !Object.hasOwn(clipStarts, shotId)));
    if (lost.length) toast.warning(`${lost.join(' ')} Undo brings it back.`);
    return { finishing: shots.changes, soundtrack: sound?.changes, cuts, ...blocking };
  }
  // A moved cut is a script edit that saves itself; a provisional shot or an out-of-range length cannot be edited this way.
  const moveCut = (sceneId, edge, t) => {
    const next = moveFilmShotCut(bodyRef.current, sceneId, edge, t);
    if (next === null) {
      showRefusal({ op: 'move-cut', shotId: sceneId, edge });
      return;
    }
    onReplaceBody(next, 'Move cut', { save: true, settings: rollCuts(bodyRef.current, next) });
  };
  const splitShot = (sceneId, atSec) => {
    const before = filmScript(bodyRef.current).scenes.find((item) => item.sceneId === sceneId);
    const split = splitFilmShot(bodyRef.current, sceneId, atSec, { reserved: reservedShotIds() });
    if (split === null) {
      showRefusal({ op: 'split', shotId: sceneId });
      return;
    }
    onReplaceBody(split.body, 'Split shot', { save: true, settings: carrySplits([filmShotSplit(before, split)]) });
  };
  // The picture is carried by the script; what belonged to the whole shot or its end moves with the split. Finishing and sound
  // save now and blocking once the script is saved. Returns the `settings` of the script edit (undo/useFilmBodyEdits.js), which
  // start from those of the cuts the same edit `rolled` before.
  function carrySplits(splits, rolled = {}) {
    const settings = { finishing: {}, soundtrack: {}, ...rolled };
    for (const { fromId, toId, firstSec, lengthSec, video } of splits) {
      const moved = settings.finishing[fromId]?.after;
      const entry = moved ? { ...finishing.shots?.[fromId], ...moved } : finishing.shots?.[fromId];
      if (finishing.available) settings.finishing = joinChanges(settings.finishing, finishing.splitShot(fromId, toId, firstSec, { video, lengthSec }));
      const source = plan.scenes.find((item) => item.sceneId === fromId);
      if (source) settings.soundtrack = joinChanges(settings.soundtrack, soundtrack.splitShot?.({ ...source, startSec: 0, endSec: lengthSec }, entry, { toId, firstSec }));
    }
    // A shot that an earlier split just made has no blocking yet, so its own split is held as well.
    if (previz.available && Object.keys(previz.previz.shots).length) {
      settings.blocking = { ...settings.blocking, splits: splits.map(({ fromId, toId, firstSec, lengthSec }) => ({ fromId, toId, ratio: firstSec / lengthSec })) };
    }
    return settings;
  }
  // A checked plan becomes one undoable script edit (Split, the cut handles, Use in cut) plus the clip starts and
  // finishing a split carries; nothing renders. `run` refuses if the script changed after the edits were listed.
  const prepareCoverageApply = (coveragePlan) => {
    const text = bodyRef.current;
    const applied = filmCoverageApply(text, coveragePlan, coverageInput(text, { window: coveragePlan.window }), { clipStarts, reserved: reservedShotIds() });
    return {
      edits: applied.edits,
      skipped: applied.skipped,
      run: () => {
        if (bodyRef.current !== text || coverageRevision(text) !== coveragePlan.revision) throw new Error('The script changed. Plan coverage again before applying.');
        // Settings can have changed while the director read the list, so they are edited as they are now.
        const live = liveRef.current;
        const settings = live.carrySplits(applied.splits, live.rollCuts(text, applied.rolledBody, applied.clipStarts));
        // The plan maps its takes at 1x forward, so a shot it gives a start or a new take drops its old retime.
        if (live.finishing.available) {
          for (const [sceneId, clipStartSec] of Object.entries(applied.clipStarts)) {
            settings.finishing = joinChanges(settings.finishing, live.finishing.patchShotWithScript(sceneId, { clipStartSec, speedFps: null, reverse: false }));
          }
        }
        live.onReplaceBody(applied.body, 'Apply coverage plan', { save: true, settings });
      },
    };
  };
  // Reordering moves a whole explicit shot block, across scenes with its own heading; the open shot keeps its ID, so it stays selected.
  const reorderShot = (fromIndex, toIndex) => {
    const moved = planFilmShotMove(bodyRef.current, fromIndex, toIndex);
    const sceneId = filmScript(bodyRef.current).scenes[fromIndex]?.sceneId;
    if (moved === null) {
      showRefusal({ op: 'move', shotId: sceneId, from: fromIndex, to: toIndex });
      return;
    }
    onReplaceBody(moved.body, 'Reorder shot');
    if (moved.repeated) {
      toast.success(`Shot ${sceneId} moved. ${moved.repeated === 'above' ? 'Its scene heading was repeated above it.' : 'The scene heading was repeated below it.'}`);
    }
  };
  // A new explicit 5s shot follows the open one, then opens in Script for editing.
  const addShot = useCallback((afterSceneId) => {
    const added = insertFilmShotAfter(bodyRef.current, afterSceneId, { id: `shot-${plan.scenes.length + 1}`, reserved: liveRef.current.reservedShotIds() });
    if (added === null) {
      toast.error(filmShotRefusal(filmScript(bodyRef.current).scenes, { op: 'insert', afterShotId: afterSceneId }).message);
      return;
    }
    onReplaceBody(added.body, 'Add shot');
    editShot(added.sceneId);
  }, [plan.scenes.length, onReplaceBody, editShot]);
  // Merging removes the other shot's SHOT note: its script text joins this shot and its takes become this shot's
  // alternate takes, so the default take and every later shot's time hold. Its effects join too, and it saves as a split does.
  const mergeShot = useCallback((sceneId, side) => {
    const made = mergeFilmShot(bodyRef.current, sceneId, side);
    if (made === null) {
      liveRef.current.showRefusal({ op: 'merge', shotId: sceneId, side });
      return;
    }
    const { finishing: liveFinishing, soundtrack: liveSoundtrack, previz: livePreviz } = liveRef.current;
    const merge = filmShotMerge(filmScript(bodyRef.current).scenes, made, sceneId, side);
    const result = liveFinishing.available ? liveFinishing.mergeShot(merge) : null;
    const mergedEntry = { ...liveFinishing.shots?.[sceneId], ...result?.changes[sceneId]?.after };
    const sound = liveSoundtrack.mergeShot?.(mergedSound(merge, liveFinishing.shots, mergedEntry));
    const blocking = livePreviz.available && Object.keys(livePreviz.previz.shots).length
      ? { merge: { keptId: sceneId, removedId: merge.removedId, side, fraction: merge.fraction } } : undefined;
    const settings = result || sound || blocking ? { finishing: result?.changes, soundtrack: sound?.changes, blocking } : undefined;
    onReplaceBody(made.body, side === 'next' ? 'Merge with next shot' : 'Merge with previous shot', { save: true, settings });
    toast.success([`Shot ${merge.removedId} merged into ${sceneId}.`, ...filmMergeLosses({ ...result, silenced: sound?.silenced }),
      ...(sound?.silenced ? ['Undo brings it back.'] : [])].join(' '));
  }, [onReplaceBody]);
  // Removing deletes the shot's note, takes and text (the files stay in the gallery); later shots move up. Undoable.
  const removeShot = useCallback((sceneId) => {
    const at = plan.scenes.findIndex((item) => item.sceneId === sceneId);
    const next = removeFilmShot(bodyRef.current, sceneId);
    if (next === null) {
      liveRef.current.showRefusal({ op: 'remove', shotId: sceneId });
      return;
    }
    onReplaceBody(next, 'Remove shot');
    const remaining = filmScript(next).scenes;
    const neighbour = remaining[Math.min(at, remaining.length - 1)];
    if (neighbour) select(neighbour);
  }, [plan.scenes, onReplaceBody, select]);
  return { lengthenShot, setLineStart, lengthSettings, rollCuts, moveCut, splitShot, prepareCoverageApply, reorderShot, addShot, mergeShot, removeShot };
}
