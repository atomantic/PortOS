// Keeps the settings a script edit changed in step with the script that reaches the disk.
//
// Finishing and sound save at once while the script can wait, so discarding the script has to take them back. 3D blocking
// goes the other way: the server refuses blocking for a shot its saved script does not have, or that was sent against an
// older script, so it waits until the script is saved and no other save of it is due.

import { useCallback, useEffect, useRef } from 'react';
import toast from '../../ui/Toast';
import { filmScript, stableFilmShotIds } from '../../../lib/filmScript.js';
import { pruneShotFinishing } from '../../../../../server/lib/film/shotFinishing.js';
import { moveBlocking } from './blockingSplits.js';
import { restoreChanges } from './settingChanges.js';

const shotIds = (text) => filmScript(text).scenes.map(({ sceneId }) => sceneId);
const activeVersion = (work) => work.drafts.find(({ id }) => id === work.activeDraftVersionId);

/**
 * `track(settings, redo, text)` notes that an edit was made or made again (`redo`), or undone, and left the script as
 * `text`. `finishing` and `soundtrack` are the page's slots: `editShots` and `editTracks` change their entries in one save.
 */
export default function useUnsavedSettings({ draft, activeDraftVersionId, autosaving, finishing, soundtrack, previz }) {
  const { body, savedBody, saving, switchingDraft, bodyRef } = draft;
  // Edits whose text is not saved yet, oldest first, and the texts sent since then, each with the edits it covers.
  const unsaved = useRef([]);
  const sends = useRef([]);
  const sending = useRef(false);
  // Blocking moves whose script is saved, and what each split changed once it was carried.
  const ready = useRef([]);
  const carried = useRef(new WeakMap());
  // The newest script known to be saved. After a reload it can be ahead of `savedBody`.
  const savedScript = useRef(savedBody);
  // Steps that wait for a save continue after a render, so they read the slots here.
  const slots = useRef({});
  slots.current = { finishing, soundtrack };
  // The shots that had settings when the editor last showed the saved script. A setting of any other shot that only the
  // unsaved script has was made with that script, and goes with it.
  const savedShots = useRef(finishing.shots);
  if (body === savedBody) savedShots.current = finishing.shots;

  const savedCount = (text) => Math.max(
    sends.current.findLast((sent) => sent.text === text)?.count ?? 0,
    unsaved.current.findLastIndex((edit) => edit.text === text) + 1,
  );
  const addedShots = (savedText) => {
    const saved = new Set(shotIds(savedText));
    return new Set(shotIds(bodyRef.current).filter((id) => !saved.has(id) && !Object.hasOwn(savedShots.current, id)));
  };
  // Takes back `edits`, newest first, and every setting of the shots `added`, on the open version or on `version`. Returns
  // the fields it changed by slot.
  const takeBack = (edits, added, version) => {
    const undone = (slot, entries) => edits.reduceRight((next, { settings, redo }) => restoreChanges(next, settings[slot] ?? {}, redo ? 'undo' : 'redo'), entries);
    return {
      finishing: slots.current.finishing.editShots((shots) => {
        const next = undone('finishing', shots);
        return pruneShotFinishing(next, Object.keys(next).filter((id) => !added.has(id)));
      }, version),
      soundtrack: slots.current.soundtrack.editTracks((tracks) => undone('soundtrack', tracks), version),
    };
  };
  const putBack = (taken, version) => ({
    finishing: slots.current.finishing.editShots((shots) => restoreChanges(shots, taken.finishing, 'undo'), version),
    soundtrack: slots.current.soundtrack.editTracks((tracks) => restoreChanges(tracks, taken.soundtrack, 'undo'), version),
  });
  // Whether the slots that `changes` touched are stored, once their saves end.
  const stored = async (changes) => {
    const touched = Object.keys(changes).filter((slot) => Object.keys(changes[slot]).length);
    return (await Promise.all(touched.map((slot) => slots.current[slot].whenStored()))).every(Boolean);
  };
  // Takes the first `count` edits off the list: `text` is saved and has them.
  const land = (count, text) => {
    const landed = unsaved.current.splice(0, count).filter(({ settings }) => settings.blocking);
    sends.current = [];
    if (!landed.length) return;
    const ids = stableFilmShotIds(filmScript(text).scenes);
    for (const { settings: { blocking }, redo } of landed) {
      const last = ready.current.at(-1);
      if (last?.blocking === blocking && last.redo !== redo) { ready.current.pop(); continue; }
      // `text` can lack a new shot: the split was undone, or the shot typed away, before the save. The move is listed even
      // with no split left, so that its undo cancels it here and not a later redo.
      const splits = redo ? blocking.splits.filter(({ toId }) => ids.has(toId)) : blocking.splits;
      ready.current.push({ blocking, splits, redo });
    }
  };
  const carry = () => {
    const moves = ready.current;
    if (!moves.length) return;
    ready.current = [];
    // A later save can have removed a new shot again (a merge), and the server refuses blocking for a shot it does not have.
    const ids = stableFilmShotIds(filmScript(savedScript.current).scenes);
    previz.commit((current) => moves.reduce((state, { blocking, splits: all, redo }) => {
      const splits = redo ? all.filter(({ toId }) => ids.has(toId)) : all;
      if (!splits.length) return state;
      const next = moveBlocking(state, splits, redo, carried.current.get(blocking) ?? null);
      if (next.changes) carried.current.set(blocking, next.changes);
      return next.previz;
    }, current));
  };

  useEffect(() => { savedScript.current = savedBody; }, [savedBody]);

  useEffect(() => {
    // "Keep both" sends the text too, while `switchingDraft`.
    if (saving || switchingDraft) {
      if (!sending.current) sends.current.push({ text: body, count: unsaved.current.length });
      sending.current = true;
      return;
    }
    sending.current = false;
    const count = body === savedBody ? unsaved.current.length : savedCount(savedBody);
    if (count || body === savedBody) land(count, savedBody);
    if (!autosaving) carry();
  }, [body, savedBody, saving, switchingDraft, autosaving]);

  return {
    track: useCallback((settings, redo, text) => { unsaved.current.push({ settings, redo, text }); }, []),
    /**
     * For dropping the unsaved script: takes back every change the saved one does not have. `savedText` is the saved script,
     * also one that reached the server although its answer did not reach this page. Without it only the recorded edits are
     * taken back, as another page can have added the same shot. `active` is the saved version when it is not the open one:
     * made elsewhere from this one, it has a copy of the changes.
     */
    revert: (savedText = null, active) => {
      const added = savedText === null ? new Set() : addedShots(savedText);
      if (savedText !== null) savedScript.current = savedText;
      land(savedText === null ? 0 : savedCount(savedText), savedText);
      const edits = unsaved.current.splice(0);
      const own = takeBack(edits, added);
      if (active) stored(own).then((ok) => { if (ok) takeBack(edits, added, active); });
    },
    /**
     * For keeping the unsaved script as a new version of `saved`, the work with the script that stays. Before that version is
     * copied this takes the same changes back on it, and on the open version, and waits until they are stored. Returns
     * `restore(next)`, which makes them again for the unsaved script: `next` is the work with the copy, or null when none
     * was made. Throws when a version could not be saved; the open one is then as it was.
     */
    separate: async (saved) => {
      const savedText = saved.activeDraftBody || '';
      const edits = unsaved.current.slice(savedCount(savedText));
      const added = addedShots(savedText);
      const open = saved.drafts.find(({ id }) => id === activeDraftVersionId);
      const active = activeVersion(saved);
      const nameOf = (version) => version?.label || 'this version';
      const clean = async (version) => {
        const taken = takeBack(edits, added, version);
        if (await stored(taken)) return taken;
        putBack(taken, version); // Or a second try would find nothing to take back, and go on.
        throw new Error(`The shot settings of ${nameOf(version ?? open)} could not be saved, so no version was made.`);
      };
      // The open version last: then it has nothing to get back when the other one fails.
      if (active !== open) await clean(active);
      const taken = await clean();
      return async (next) => {
        const version = next ? activeVersion(next) : undefined;
        if (await stored(putBack(taken, version))) return;
        toast.error(`The shot settings that go with your text could not be saved in ${nameOf(version ?? open)}.`);
      };
    },
  };
}
