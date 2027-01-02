// Keeps the settings a script edit changed in step with the script that reaches the disk.
//
// Finishing and sound save at once, and the save of the script can fail or be refused, so discarding the script has to take
// them back. 3D blocking goes the other way: the server refuses blocking for a shot its saved script does not have, or that
// was sent against an older script, so it waits until the script is saved and no other save of it is due. A typed length that
// Save script saves has no edit here, so the blocking follows it by comparing the scripts that this page saved.

import { useCallback, useEffect, useRef } from 'react';
import toast from '../../ui/Toast';
import { getWritersRoomWork } from '../../../services/apiWritersRoom';
import { filmScript, stableFilmShotIds } from '../../../lib/filmScript.js';
import { pruneShotFinishing } from '../../../../../server/lib/film/shotFinishing.js';
import { blockingRetimes } from '../../../../../server/lib/film/retime/rolledCutPatch.js';
import { restoreSound, soundChanges } from '../useFilmSoundtrack.js';
import { isByHand, isCastComplete } from './blockingChanges.js';
import { marksCutMessage, moveBlocking, shotsLosingMarks } from './blockingSplits.js';
import { cutStep, restoreShots } from './cutChanges.js';
import { fieldChanges, hasEdit } from './settingChanges.js';

const SLOTS = ['finishing', 'soundtrack'];
// A cue's anchor and offset move together, so sound has its own pair.
const CHANGES = { finishing: fieldChanges, soundtrack: soundChanges };
const RESTORE = { finishing: restoreShots, soundtrack: restoreSound };
const bySlot = (read) => Object.fromEntries(SLOTS.map((slot) => [slot, read(slot)]));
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
  for (const { settings, redo, from } of edits) {
    const changes = settings[slot] ?? {};
    const direction = redo ? 'undo' : 'redo';
    const step = cutStep(settings, slot, from);
    if (hasEdit(next, mine, changes, direction)) next = RESTORE[slot](next, changes, direction, { ...step, own: mine });
    else for (const id of Object.keys(changes)) dropped.delete(id);
    mine = RESTORE[slot](mine, changes, direction, step);
  }
  return withoutShots(next, dropped);
}

// The server refuses changed blocking for a shot its saved script does not have: such a shot stays as it is stored, or goes.
function asAccepted(next, stored, ids) {
  const shots = Object.entries(next.shots).flatMap(([id, shot]) => {
    if (ids.has(id)) return [[id, shot]];
    return Object.hasOwn(stored.shots, id) ? [[id, stored.shots[id]]] : [];
  });
  return { ...next, shots: Object.fromEntries(shots) };
}

/** Adds the blocking moves of `edits` to `moves`. Making a move and taking it back right after leaves neither. */
function addMoves(moves, edits) {
  for (const { settings: { blocking }, redo } of edits) {
    if (!blocking) continue;
    const last = moves.at(-1);
    if (last?.blocking === blocking && last.redo !== redo) moves.pop();
    else moves.push({ blocking, redo });
  }
  return moves;
}

/**
 * `track(settings, redo, text, from)` notes that an edit was made or made again (`redo`), or undone, and took the script
 * from `from` to `text`. `saveDue` is true while such an edit still has to be sent. `finishing` and `soundtrack` are the page's
 * slots, which edit any version of the work through `versions`.
 */
export default function useUnsavedSettings({ draft, workId, activeDraftVersionId, saveDue, finishing, soundtrack, previz }) {
  const { body, savedBody, saving, switchingDraft, bodyRef, savedBodyRef, sentBodyRef } = draft;
  // Edits whose text is not saved yet, oldest first, and the texts sent since then, each with the edits it covers.
  const unsaved = useRef([]);
  const sends = useRef([]);
  const sending = useRef(false);
  // Blocking moves whose script is saved, and what each one changed once it was carried, with the record `saves` that all moves up to
  // the next refused save share.
  const ready = useRef([]);
  const carried = useRef(new WeakMap());
  const saves = useRef({ refused: false });
  // The newest script known to be saved. After a reload it can be ahead of `savedBody`.
  const savedScript = useRef(savedBody);
  // The saved script that the edits on the list started from.
  const followed = useRef(savedBody);
  // Steps that wait for a save continue after a render, so they read the slots here.
  const slots = useRef({});
  slots.current = { finishing, soundtrack, previz };
  const versionsIn = (slot) => slots.current[slot].versions;
  // The shots that had settings when the editor last showed the saved script. A setting of any other shot that only the
  // unsaved script has was made with that script, and goes with it.
  const savedShots = useRef(finishing.shots);
  if (body === savedBody) savedShots.current = finishing.shots;

  const savedCount = (text) => Math.max(
    sends.current.findLast((sent) => sent.text === text)?.count ?? 0,
    unsaved.current.findLastIndex((edit) => edit.text === text) + 1,
  );
  // What a version with the script `text` has to give back, for takeBack(). An edit that made a shot which `text` has too,
  // and the script the editor started from has not, was made there as well. A moved cut makes no shot.
  const notIn = (text) => {
    const has = new Set(shotIds(text));
    const before = new Set(shotIds(savedBodyRef.current));
    const madeThere = (edit) => shotsOf(edit).some((id) => has.has(id) && !before.has(id)
      && !edit.settings.cuts?.some((cut) => cut.shotId === id || cut.previous.shotId === id));
    const edits = unsaved.current.slice(savedCount(text)).filter((edit) => !madeThere(edit));
    const mine = [...shotIds(bodyRef.current), ...unsaved.current.flatMap(shotsOf)];
    return { edits: edits.reverse(), added: new Set(mine.filter((id) => !has.has(id) && !Object.hasOwn(savedShots.current, id))) };
  };
  const whenStored = (names) => Promise.all(names.map((name) => versionsIn(name).whenStored()));
  // Edits a version that is not on screen with `edit(entries, slot)`. Resolves to `{ stored, left }`: the version as it is
  // stored now, and the slots that could not be saved. A save that failed can have been stored, or have met another change,
  // so this reads the version and tries once more.
  const editStored = async (version, edit) => {
    if (!version.id) return { stored: version, left: [] }; // The work no longer has it.
    const results = await Promise.all(SLOTS.map(async (slot) => {
      const run = (target) => versionsIn(slot).editStored(target, (entries) => edit(entries, slot));
      const first = await run(version);
      if (first) return first;
      const again = versionOf(await getWritersRoomWork(workId, { silent: true }).catch(() => null) ?? {}, version.id);
      return again.id ? run(again) : null;
    }));
    const stored = { ...version, ...bySlot((slot) => (results[SLOTS.indexOf(slot)] ?? version)[slot]) };
    return { stored, left: SLOTS.filter((_slot, index) => !results[index]) };
  };
  const editOpening = (version, edit, names = SLOTS) => { for (const slot of names) versionsIn(slot).edit((entries) => edit(entries, slot), version); };
  // Takes `extra` back on a version that is left. One that cannot be saved has settings too many, and lacks none.
  const clean = async (version, extra, own = {}) => {
    const { left } = await editStored(version, (entries, slot) => takeBack(entries, extra, slot, own[slot]));
    if (left.length) toast.error(`${labelOf(version)} could not be saved. It may still have the shot settings that go with your own text.`);
  };

  /** Whether `text` is a newly saved script that this page sent. Another's save has its blocking already. */
  const isOwnSave = (text) => text !== followed.current && sends.current.some((sent) => sent.text === text);
  // Takes the first `count` edits off the list: they are saved, as the script `saved`. Where the script changed before,
  // between or after them, that part was typed, and the blocking keeps its film time over it too.
  const land = (count, saved) => {
    const own = isOwnSave(saved);
    const landed = unsaved.current.splice(0, count);
    sends.current = [];
    let from = followed.current;
    const follow = (to) => {
      const retimes = own && to !== from ? blockingRetimes(filmScript(from).scenes, filmScript(to).scenes) : [];
      if (retimes.length) ready.current.push({ blocking: { retimes, typed: true }, redo: true });
    };
    for (const edit of landed) {
      follow(edit.from);
      addMoves(ready.current, [edit]);
      from = edit.text;
    }
    follow(saved);
  };
  // Drops the edits that are not saved, for a discarded script, and returns them. An Undo or Redo of blocking made by hand
  // is no part of the script. It only waited behind them (restoreBlocking), so it is still made.
  const forget = () => {
    const dropped = unsaved.current.splice(0);
    addMoves(ready.current, dropped.filter(({ settings: { blocking } }) => blocking && isByHand(blocking)));
    return dropped;
  };
  const carry = () => {
    const moves = ready.current;
    if (!moves.length) return;
    ready.current = [];
    const { scenes } = filmScript(savedScript.current);
    const ids = stableFilmShotIds(scenes);
    let cutOff = [];
    previz.commit((current) => {
      cutOff = [];
      const moved = moves.reduce((state, { blocking, redo }, index) => {
        let move = blocking;
        // Typing shows no message of its own, so the director is told what it took.
        if (blocking.typed && redo) cutOff.push(...shotsLosingMarks(state, blocking.retimes));
        if (blocking.splits && redo) {
          // The saved script can lack a new shot: the split was undone, or the shot typed away, before the save. A shot a
          // later merge took is still split, so the merge joins both halves and its undo has the second one to bring back.
          const splits = blocking.splits.filter(({ toId }) => ids.has(toId)
            || moves.slice(index + 1).some((later) => later.redo && later.blocking.merge?.removedId === toId));
          move = { ...blocking, splits: splits.length ? splits : undefined };
        }
        const last = carried.current.get(blocking);
        const next = moveBlocking(state, move, redo, { changes: last?.changes, exact: last?.saves.refused, scenes });
        if (next.changes) carried.current.set(blocking, { changes: next.changes, saves: saves.current });
        return next.previz;
      }, current);
      if (moved === current) return current;
      const accepted = asAccepted(moved, current, ids);
      return isCastComplete(accepted) ? accepted : current;
    });
    if (cutOff.length) toast(marksCutMessage(cutOff), { icon: 'ℹ️' });
  };
  // Blocking moves of script edits that are not saved yet, without those that were undone since.
  const waitingMoves = () => addMoves([], unsaved.current);

  useEffect(() => { savedScript.current = savedBody; }, [savedBody]);

  useEffect(() => {
    // "Keep both" sends the text too, while `switchingDraft`.
    if (saving || switchingDraft) {
      if (!sending.current) sends.current.push({ text: saving ? sentBodyRef.current : body, count: unsaved.current.length });
      sending.current = true;
      return;
    }
    sending.current = false;
    const count = body === savedBody ? unsaved.current.length : savedCount(savedBody);
    if (count || body === savedBody || isOwnSave(savedBody)) land(count, savedBody);
    followed.current = savedBody;
    if (!saveDue) carry();
  }, [body, savedBody, saving, switchingDraft, saveDue]);

  return {
    track: useCallback((settings, redo, text, from) => { unsaved.current.push({ settings, redo, text, from }); }, []),
    /** Whether the blocking of script edits still has to follow the script, so that the blocking on screen is not the final one. */
    blockingWaits: () => ready.current.length > 0 || waitingMoves().length > 0,
    /**
     * Takes back a change of blocking made by hand (blockingChanges.js), or makes it again (`redo`). It is made after the blocking
     * of the script edits undone or redone before it, because it fits only the blocking those leave.
     */
    restoreBlocking: (changes, redo) => {
      if (waitingMoves().length) {
        const { text } = unsaved.current.at(-1);
        unsaved.current.push({ settings: { blocking: changes }, redo, text, from: text });
        return;
      }
      addMoves(ready.current, [{ settings: { blocking: changes }, redo }]);
      if (!saving && !switchingDraft && !saveDue) carry();
    },
    /** For a save of 3D blocking that was refused: nobody knows whether the stored blocking has the moves made before it. */
    blockingRefused: () => {
      saves.current.refused = true;
      saves.current = { refused: false };
    },
    whenStored: () => whenStored(SLOTS),
    /**
     * For dropping the unsaved script: takes back every change that the script of `saved` does not have. `saved` is the work
     * the page returns to. Its text can be one that reached the server although the answer did not reach this page. When
     * another version is active there, that one can have a copy of the changes, and both are cleaned. Without `saved`, when
     * the script could not be read, only the recorded edits are taken back.
     */
    revert: (saved = null) => {
      if (!saved) {
        const all = { edits: forget().reverse(), added: [] };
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
      followed.current = text;
      forget();
      clean(older, olderExtra);
      editOpening(opening, (entries, slot) => takeBack(entries, extra, slot, own[slot]));
    },
    /**
     * For keeping the unsaved script as a new version, while `saved`, the work just read, keeps its own. Throws when a setting
     * waits for Retry, as the new version would not have it. Returns `move(next)`, to call with the work the editor moves to
     * before it does. That resolves once the new version has the settings of the unsaved script, or shows them as not saved,
     * to the work to open: `next` with the settings just stored. An edit made from older ones would overwrite them. Only
     * then are they taken back on the version on screen and on the active one of `saved`, so a failure on the way leaves
     * settings too many on those and none too few.
     */
    separate: async (saved) => {
      if ((await whenStored([...SLOTS, 'previz'])).includes('failed')) {
        throw new Error('a setting of this film is not saved yet. Choose Retry on it, then keep both again.');
      }
      // The new version starts with the blocking of the saved script, not of the one the editor started from.
      followed.current = saved.activeDraftBody || '';
      return async (next) => {
        const text = saved.activeDraftBody || '';
        const target = versionOf(next, next.activeDraftVersionId);
        const open = versionOf(next, activeDraftVersionId);
        const active = versionOf(next, saved.activeDraftVersionId);
        const extra = notIn(text);
        const openExtra = open.id === active.id ? extra : notIn(savedBodyRef.current);
        const own = bySlot((slot) => versionsIn(slot).entriesOf(open));
        const changes = bySlot((slot) => CHANGES[slot](own[slot], takeBack(own[slot], openExtra, slot)));
        const give = (entries, slot) => RESTORE[slot](slot === 'finishing' ? withoutShots(entries, openExtra.added) : entries, changes[slot], 'undo');

        const { stored, left } = await editStored(target, give);
        // Now an edit of the version that opens, which shows it and has its Retry.
        editOpening(stored, give, left);
        const finish = async () => {
          const outcomes = await whenStored(left);
          if (outcomes.some((outcome) => outcome !== 'saved')) {
            toast.error(`Your shot settings could not be saved in ${labelOf(target)}. ${labelOf(open)} still has them.`);
            return;
          }
          await clean(open, openExtra);
          if (active.id !== open.id && active.id !== target.id) await clean(active, extra, own);
        };
        finish();
        return { ...next, drafts: next.drafts.map((draft) => (draft.id === target.id ? stored : draft)) };
      };
    },
  };
}
