// Keeps the settings a script edit changed in step with the script that reaches the disk.
//
// Finishing and sound save at once while the script can wait, so discarding the script has to take them back. 3D blocking
// goes the other way: the server refuses blocking for a shot its saved script does not have, or that was sent against an
// older script, so it waits until the script is saved and no other save of it is due.

import { useCallback, useEffect, useRef } from 'react';
import toast from '../../ui/Toast';
import { getWritersRoomWork } from '../../../services/apiWritersRoom';
import { filmScript, stableFilmShotIds } from '../../../lib/filmScript.js';
import { pruneShotFinishing } from '../../../../../server/lib/film/shotFinishing.js';
import { moveBlocking } from './blockingSplits.js';
import { fieldChanges, hasEdit, joinChanges, restoreChanges } from './settingChanges.js';

const SLOTS = ['finishing', 'soundtrack'];
const bySlot = (valueOf) => Object.fromEntries(SLOTS.map((slot) => [slot, valueOf(slot)]));
const shotIds = (text) => filmScript(text).scenes.map(({ sceneId }) => sceneId);
/** The shots whose settings an edit changed or made. */
const shotsOf = ({ settings }) => [...Object.keys(settings.finishing ?? {}), ...(settings.blocking?.splits ?? []).map(({ toId }) => toId)];
const versionOf = (work, id) => work.drafts?.find((item) => item.id === id) ?? {};
const labelOf = (version) => version.label || 'The older version';
const withoutShots = (shots, dropped) => pruneShotFinishing(shots, Object.keys(shots).filter((id) => !dropped.has(id)));

/**
 * `entries` of one version's `slot` without what its script does not have: `edits`, newest first, and every setting of the
 * shots `added`. `own` are the entries of the version the edits were made on. Another version has an edit only if it was
 * copied after it, so an edit that is not there whole stays as it is, with its shots.
 */
function takeBack(entries, { edits, added }, slot, own = entries) {
  let next = entries;
  let mine = own;
  const dropped = new Set(slot === 'finishing' ? added : []);
  for (const { settings, redo } of edits) {
    const changes = settings[slot] ?? {};
    const direction = redo ? 'undo' : 'redo';
    if (hasEdit(next, mine, changes, direction)) next = restoreChanges(next, changes, direction);
    else for (const id of Object.keys(changes)) dropped.delete(id);
    mine = restoreChanges(mine, changes, direction);
  }
  return withoutShots(next, dropped);
}

/**
 * `track(settings, redo, text)` notes that an edit was made or made again (`redo`), or undone, and left the script as
 * `text`. `finishing` and `soundtrack` are the page's slots, which edit any version of the work through `versions`.
 */
export default function useUnsavedSettings({ draft, workId, activeDraftVersionId, autosaving, finishing, soundtrack, previz }) {
  const { body, savedBody, saving, switchingDraft, bodyRef, savedBodyRef } = draft;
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
  slots.current = { finishing, soundtrack, previz };
  const versionsIn = (slot) => slots.current[slot].versions;
  // The shots that had settings when the editor last showed the saved script. A setting of any other shot that only the
  // unsaved script has was made with that script, and goes with it.
  const savedShots = useRef(finishing.shots);
  if (body === savedBody) savedShots.current = finishing.shots;
  // `{ draftId, changes }`: the settings that "Keep both" could not save in the version it made.
  const owed = useRef(null);

  const savedCount = (text) => Math.max(
    sends.current.findLast((sent) => sent.text === text)?.count ?? 0,
    unsaved.current.findLastIndex((edit) => edit.text === text) + 1,
  );
  // What a version with the script `text` has to give back, for takeBack(). An edit that made a shot which `text` has too,
  // and the script the editor started from has not, was made there as well.
  const notIn = (text) => {
    const has = new Set(shotIds(text));
    const before = new Set(shotIds(savedBodyRef.current));
    const edits = unsaved.current.slice(savedCount(text)).filter((edit) => !shotsOf(edit).some((id) => has.has(id) && !before.has(id)));
    const mine = [...shotIds(bodyRef.current), ...unsaved.current.flatMap(shotsOf)];
    return { edits: edits.reverse(), added: new Set(mine.filter((id) => !has.has(id) && !Object.hasOwn(savedShots.current, id))) };
  };
  const whenStored = (names) => Promise.all(names.map((name) => versionsIn(name).whenStored()));
  // Edits a version that is not on screen with `edit(entries, slot)`, and resolves to the slots that could not be saved. A
  // save that failed can have been stored, or have met another change, so this reads the version and tries once more.
  const editStored = async (version, edit) => {
    if (!version.id) return []; // The work no longer has it.
    const stored = await Promise.all(SLOTS.map(async (slot) => {
      const run = (target) => versionsIn(slot).editStored(target, (entries) => edit(entries, slot));
      if (await run(version)) return true;
      const again = versionOf(await getWritersRoomWork(workId, { silent: true }).catch(() => null) ?? {}, version.id);
      return again.id ? run(again) : false;
    }));
    return SLOTS.filter((_slot, index) => !stored[index]);
  };
  const editOpening = (version, edit, names = SLOTS) => { for (const slot of names) versionsIn(slot).edit((entries) => edit(entries, slot), version); };
  // Takes `extra` back on a version that is left. One that cannot be saved has settings too many, and lacks none.
  const clean = async (version, extra, own = {}) => {
    const failed = await editStored(version, (entries, slot) => takeBack(entries, extra, slot, own[slot]));
    if (failed.length) toast.error(`${labelOf(version)} could not be saved. It may still have the shot settings that go with your own text.`);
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
    whenStored: () => whenStored(SLOTS),
    /**
     * For dropping the unsaved script: takes back every change that the script of `saved` does not have. `saved` is the work
     * the page returns to. Its text can be one that reached the server although the answer did not reach this page. When
     * another version is active there, that one can have a copy of the changes, and both are cleaned. Without `saved`, when
     * the script could not be read, only the recorded edits are taken back.
     */
    revert: (saved = null) => {
      owed.current = null;
      if (!saved) {
        const all = { edits: unsaved.current.splice(0).reverse(), added: [] };
        land(0);
        editOpening(undefined, (entries, slot) => takeBack(entries, all, slot));
        return;
      }
      const text = saved.activeDraftBody || '';
      const opening = versionOf(saved, saved.activeDraftVersionId);
      const older = opening.id === activeDraftVersionId ? {} : versionOf(saved, activeDraftVersionId);
      const extra = notIn(text);
      const olderExtra = notIn(savedBodyRef.current);
      const own = older.id ? bySlot((slot) => versionsIn(slot).entriesOf(older)) : {};
      savedScript.current = text;
      land(savedCount(text), text);
      unsaved.current = [];
      // Begun first, as it takes along a setting of that version whose save failed.
      clean(older, olderExtra);
      editOpening(opening, (entries, slot) => takeBack(entries, extra, slot, own[slot]));
    },
    /**
     * For keeping the unsaved script as a new version, while `saved`, the work just read, keeps its own. Throws when a setting
     * waits for Retry, as the new version would not have it. Returns `move(next)`, to call with the work the editor moves to
     * before it does. That resolves once the new version has the settings of the unsaved script, or shows them as not saved.
     * Only then are they taken back on the version on screen and on the active one of `saved`, so a failure on the way
     * leaves settings too many on those and none too few.
     */
    separate: async (saved) => {
      if ((await whenStored([...SLOTS, 'previz'])).includes('failed')) {
        throw new Error('a setting of this film is not saved yet. Choose Retry on it, then keep both again.');
      }
      return async (next) => {
        const text = saved.activeDraftBody || '';
        const target = versionOf(next, next.activeDraftVersionId);
        const open = versionOf(next, activeDraftVersionId);
        const active = versionOf(next, saved.activeDraftVersionId);
        const extra = notIn(text);
        const openExtra = open.id === active.id ? extra : notIn(savedBodyRef.current);
        const own = bySlot((slot) => versionsIn(slot).entriesOf(open));
        const waited = owed.current?.draftId === activeDraftVersionId ? owed.current.changes : {};
        const changes = bySlot((slot) => joinChanges(fieldChanges(own[slot], takeBack(own[slot], openExtra, slot)), waited[slot]));
        const give = (entries, slot) => restoreChanges(slot === 'finishing' ? withoutShots(entries, openExtra.added) : entries, changes[slot], 'undo');

        const left = await editStored(target, give);
        // Now an edit of the version that opens, which shows it and has its Retry.
        editOpening(target, give, left);
        const finish = async () => {
          const outcomes = await whenStored(left);
          const dropped = left.filter((_slot, index) => outcomes[index] === 'conflict');
          owed.current = dropped.length ? { draftId: target.id, changes: Object.fromEntries(dropped.map((slot) => [slot, changes[slot]])) } : null;
          if (outcomes.some((outcome) => outcome !== 'saved')) {
            toast.error(`Your shot settings could not be saved in ${labelOf(target)}. ${labelOf(open)} still has them.`);
            return;
          }
          await clean(open, openExtra);
          if (active.id !== open.id && active.id !== target.id) await clean(active, extra, own);
        };
        finish();
      };
    },
  };
}
