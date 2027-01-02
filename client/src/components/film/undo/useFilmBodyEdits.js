// Script edits for Film. An edit of shots or takes is undoable from the board toast and Cmd/Ctrl+Z (Shift+Z redoes), and it always
// saves the script, with what was typed before it. Typing alone waits for Save script, and so does an edit of the chapters.
// What was typed becomes a step of its own, "Script typing", before the edit that saves it.
//
// An edit can change saved settings with the text. It passes them as `settings`, and its Undo and Redo change both:
// `{ finishing, soundtrack }` are the fields it changed (settingChanges.js), and `blocking` is a split (blockingSplits.js).
// `cuts` are the cuts it moved (server/lib/film/retime/rolledCutPatch.js): a setting of their shots that changed since has to
// keep its place in film time as well when they move back.
//
// A change of a look, crop, speed, transition, effect or text has no script text, and neither has one of 3D blocking. Its
// entry is `{ visit, settings }`, in the same list and in the order the director made the changes, so Undo always reverses
// the last one. Such an entry does not look at the script: typing does not block it, and Save keeps it. It is gone when its
// version is left, which changes `visit`; "Keep both" takes the list along to the new version. `finishingRefused` and
// `blockingRefused` remove it when its settings were replaced from elsewhere.
import { useCallback, useEffect, useMemo, useRef } from 'react';
import toast from '../../ui/Toast';
import { showBoardUndoToast } from '../../ui/BoardUndoToast.jsx';
import useBoardUndoShortcut from '../../../hooks/useBoardUndoShortcut.js';
import useUndoStack from '../../../hooks/useUndoStack.js';
import { filmScript } from '../../../lib/filmScript.js';
import { withoutTakeFile } from '../useFilmTakeDelete.js';
import useUnsavedSettings from './useUnsavedSettings.js';
import { canRestoreBlocking, joinBlockingChanges } from './blockingChanges.js';
import { lengthSettings } from './blockingSplits.js';
import { cutStep } from './cutChanges.js';
import { joinChanges, swapChanges } from './settingChanges.js';
import { settingLabel } from './settingLabels.js';

// Steps of the same settings closer together than this are one: arrow keys on a slider, clicks on the speed buttons.
const JOIN_MS = 1000;
const isSettingEdit = ({ visit }) => visit !== undefined;
const fieldsKey = (changes = {}) => Object.entries(changes).map(([id, { after }]) => [id, Object.keys(after).sort()]);
// The label tells changes of 3D blocking apart: a mark, a facing and a pose are all keys of one person in one field.
const blockingKey = (previz, label) => previz && [label, Object.keys(previz.after.shots).sort(), !!previz.after.cast];
const settingsKey = ({ finishing, film, previz }, label) => JSON.stringify([fieldsKey(finishing), fieldsKey(film && { film }), blockingKey(previz, label)]);
const joinSettings = (first, second) => ({
  ...(first.finishing && { finishing: joinChanges(first.finishing, second.finishing) }),
  ...(first.film && joinChanges({ film: first.film }, { film: second.film })),
  ...(first.previz && { previz: joinBlockingChanges(first.previz, second.previz) }),
});

export default function useFilmBodyEdits({ draft, workId, activeDraftVersionId, setScriptEditReset, finishing, soundtrack, previz, scenes }) {
  const { body, savedBody, saving, switchingDraft, setBody, bodyRef, savedBodyRef, selfSave, saveQuietly } = draft;
  // `due`: the newest edit that saves itself is not sent yet. Typing after it does not stop its save, and stays unsaved.
  // After a failed save the edit counts as sent, so it waits for the Save button or the next edit instead of retrying.
  const edit = selfSave.current;
  const due = !!edit && !edit.sent && edit.text !== savedBody;
  const autosaving = body === edit?.text && (saving || due);
  // The last text sent for such an edit.
  const sent = useRef(null);
  const savesItself = useCallback((next) => { selfSave.current = { text: next, sent: false }; }, [selfSave]);
  useEffect(() => {
    if (saving || switchingDraft) return;
    if (body === savedBody) {
      sent.current = null;
      selfSave.current = null;
    } else if (due && !previz?.inFlight) { // The server refuses blocking that was sent against an older script, so that goes first.
      sent.current = selfSave.current.text;
      saveQuietly();
    }
  }, [body, savedBody, saving, switchingDraft, due, previz?.inFlight, saveQuietly, selfSave]);

  // The settings that save at once, for the step that leads to the script `text`. Blocking follows the saved script instead
  // (useUnsavedSettings.js). A setting changed since a cut moved can lose its exact place when the cut moves back, so the
  // step keeps what it changed as `last`, and the next one starts from that.
  const applySettings = (settings, redo, text) => {
    const direction = redo ? 'redo' : 'undo';
    const made = {
      finishing: settings.finishing && finishing.restoreFields(settings.finishing, direction, undefined, cutStep(settings, 'finishing', text)),
      soundtrack: settings.soundtrack && soundtrack.restoreFields(settings.soundtrack, direction, cutStep(settings, 'soundtrack', text)),
    };
    if (settings.cuts) settings.last = redo ? made : { finishing: swapChanges(made.finishing), soundtrack: swapChanges(made.soundtrack) };
  };
  const { track, blockingWaits, restoreBlocking: undoBlocking, blockingRefused: movesRefused, revert: revertUnsavedSettings, separate, whenStored: settingsStored } = useUnsavedSettings({
    draft, workId, activeDraftVersionId, saveDue: due, finishing, soundtrack, previz,
  });

  // A body rewritten outside the script editor must remount it, or the editor keeps its stale excerpt.
  const replaceBodyRaw = (next) => { setBody(next); setScriptEditReset(value => value + 1); };
  // A Save, version switch, reload or a take filed onto the buffer moves the baseline: an undo must not drop a take that
  // landed later. An edit saving itself stores only steps of the list, so its undo stays. `keptAs` is the version that
  // "Keep both" makes of the text on screen, `{ draftId, savedBody }`: moving to that one leaves nothing.
  // `listed` is the script as the last save or step left it: where the text on screen differs, that part was typed.
  const listed = useRef(savedBody);
  const baseline = useRef({ draftId: activeDraftVersionId, savedBody, moves: 0, visit: 0, keptAs: null });
  const base = baseline.current;
  if (base.draftId !== activeDraftVersionId) {
    if (base.keptAs && base.keptAs.draftId === activeDraftVersionId) base.savedBody = base.keptAs.savedBody;
    else { base.moves += 1; base.visit += 1; }
    base.keptAs = null;
  }
  if (base.savedBody !== savedBody && savedBody !== sent.current) {
    base.moves += 1;
    listed.current = edit?.text ?? savedBody; // An edit made while that text was saved or read is newer than it.
  }
  if (body === savedBody && !saving) listed.current = body;
  base.draftId = activeDraftVersionId;
  base.savedBody = savedBody;
  // The newest settings entry while the next step can still join it: `{ id, key, at }`.
  const joinable = useRef(null);
  // A change of shots that all left the script shows nowhere, so its Undo would say it did something nobody can see.
  const isOutOfFilm = ({ finishing: shots = {}, film, previz: blocking }) => !film && !blocking?.after.cast
    && !Object.keys(blocking?.after.shots ?? shots).some((id) => scenes.some(({ sceneId }) => sceneId === id));
  // Blocking goes with the saved script, whatever the one on screen says.
  const savedScenes = useMemo(() => filmScript(savedBody).scenes, [savedBody]);
  const canRestore = ({ previz: blocking, ...settings }, direction) => (blocking
    ? blockingWaits() || canRestoreBlocking(previz.previz, blocking, direction, savedScenes)
    : finishing.canRestore(settings, direction));
  // Typing after an edit would be lost by restoring the text from before it, so an edit is undone only from the text it
  // left, and redone only from the text the undo left. An edit that waits for Save (no `saves`) waits for it again when it is
  // redone, and its Undo is saved if it was. While another version is made or opens, its settings are between two states, so
  // nothing applies.
  const switching = useRef(false);
  switching.current = switchingDraft;
  const bodyUndo = useUndoStack({ baseline: base.moves,
    applies: (value) => !switchingDraft && (isSettingEdit(value) || bodyRef.current === value.after),
    passes: (value) => isSettingEdit(value) && (isOutOfFilm(value.settings) || !canRestore(value.settings, value.redo ? 'redo' : 'undo')),
    survives: (value) => isSettingEdit(value) && value.visit === base.visit,
    capture: (value) => {
      if (isSettingEdit(value)) return { ...value, redo: true };
      const { before, after, saves, settings } = value;
      return { before: after, after: before, saves, settings };
    },
    restore: (value, _label, redo = false) => {
      joinable.current = null;
      const { before, saves, settings } = value;
      if (isSettingEdit(value)) {
        if (settings.previz) undoBlocking(settings.previz, redo);
        else finishing.restoreFields(settings.finishing, redo ? 'redo' : 'undo', settings.film);
        return;
      }
      if (settings) {
        applySettings(settings, redo, before);
        if (before !== bodyRef.current) track(settings, redo, before, bodyRef.current);
      }
      const wasSaved = bodyRef.current === savedBodyRef.current || bodyRef.current === selfSave.current?.text;
      if (saves || (wasSaved && !redo)) savesItself(before);
      listed.current = before;
      replaceBodyRaw(before);
    } });
  const { record, amend, undo, newerThan, drop } = bodyUndo;
  // A toast with Undo for the entry `id`. `left` is the text a script edit left; a settings entry has none.
  const offerUndo = useCallback((id, label, left) => showBoardUndoToast(label, async () => {
    if (undo(id)) return true;
    if (switching.current) {
      toast('A version is still being made or opened. Choose Undo again in a moment.', { icon: 'ℹ️' });
      return false;
    }
    // Undoing the newer changes brings this edit within reach again, unless the script was typed in since.
    const newer = newerThan(id);
    const script = newer?.findLast((value) => !isSettingEdit(value))?.after ?? left;
    const waiting = newer?.length > 0 && (script === undefined || bodyRef.current === script);
    toast(waiting ? 'Undo your newer changes first.' : 'That edit can no longer be undone.', { icon: 'ℹ️' });
    return false;
  }), [undo, newerThan, bodyRef]);
  /**
   * Lists a change of saved settings made without the script: `{ finishing, film }` from useFilmFinishing, or `{ previz, label }`
   * from useFilmPreviz. With `announce` it also shows a toast with Undo, and no other step joins it, so that Undo takes back
   * what the toast names.
   */
  const recordSettings = ({ announce = false, label: given, ...settings }) => {
    // Without the takes of those shots, as dropDeletedTake() forgets a change that names the file.
    if (settings.previz) settings.previz = { ...settings.previz, scenes: savedScenes.map(({ sceneId, startSec, endSec }) => ({ sceneId, startSec, endSec })) };
    const label = given ?? settingLabel(settings, scenes);
    if (announce) {
      joinable.current = null;
      offerUndo(record(label, { visit: base.visit, settings }), label);
      return;
    }
    const key = settingsKey(settings, label);
    const at = Date.now();
    const last = joinable.current;
    const joins = last?.key === key && at - last.at < JOIN_MS
      && amend(last.id, (value) => ({ ...value, settings: joinSettings(value.settings, settings) }));
    joinable.current = { id: joins ? last.id : record(label, { visit: base.visit, settings }), key, at };
  };
  /** Forgets the changes of finishing, or only those of the shots `ids`. */
  const dropSettingEdits = (ids = null) => {
    drop((value) => isSettingEdit(value) && !value.settings.previz && (!ids || ids.some((id) => Object.hasOwn(value.settings.finishing ?? {}, id))));
  };
  /** For a save of 3D blocking that was refused: the stored blocking replaces the one on screen. */
  const blockingRefused = () => {
    drop((value) => isSettingEdit(value) && !!value.settings.previz);
    movesRefused();
  };
  // Every script edit up to the next refused finishing save has this one record (cutStep() in cutChanges.js).
  const shotSaves = useRef({ refused: false });
  /** For a finishing save that was refused: the stored settings replace those on screen. */
  const finishingRefused = () => {
    dropSettingEdits();
    shotSaves.current.refused = true;
    shotSaves.current = { refused: false };
  };
  // Lists the step from the script `before` to `after`, and returns its id.
  const recordStep = useCallback((label, before, after, saves, settings) => {
    if (settings && after !== before) track(settings, true, after, before);
    listed.current = after;
    return record(label, { before, after, saves, settings });
  }, [record, track]);
  // Lists what was typed since `from`, if anything. 3D blocking follows a typed length too, and its Undo gives the marks back.
  const previzRef = useRef(previz);
  previzRef.current = previz;
  const recordTyping = useCallback((from, to, saves) => {
    if (from === to) return;
    const settings = previzRef.current && lengthSettings(previzRef.current, from, to);
    if (settings) settings.blocking.typed = true;
    recordStep('Script typing', from, to, saves, settings);
  }, [recordStep]);
  // The shot editor shows its own Undo button, so its edits raise no toast (`announce: false`).
  const recordEdit = useCallback((next, label, announce, saves, settings) => {
    // An edit that changes nothing is not undoable, and leaves what can be redone.
    if (next === bodyRef.current && !settings) return;
    recordTyping(listed.current, bodyRef.current, saves);
    if (settings?.cuts) settings.shotSaves = shotSaves.current;
    const id = recordStep(label, bodyRef.current, next, saves, settings);
    if (saves) savesItself(next);
    if (announce) offerUndo(id, label, next);
  }, [recordStep, recordTyping, savesItself, offerUndo, bodyRef]);
  // Only typing passes no label. Stable, because the script editor's keystrokes go through it.
  const editBody = useCallback((next, label, { announce = true, settings } = {}) => {
    if (label) recordEdit(next, label, announce, true, settings);
    setBody(next);
  }, [recordEdit, setBody]);
  // A deleted file leaves the film for good: an earlier text, or a setting that names the file, would list it again. What was
  // typed before keeps its step, without the file.
  const dropDeletedTake = useCallback((next, filename) => {
    drop((value) => !isSettingEdit(value) || JSON.stringify(value.settings).includes(JSON.stringify(filename)));
    if (listed.current !== bodyRef.current) recordTyping(withoutTakeFile(listed.current, filename), next, true);
    listed.current = next;
    savesItself(next);
    setBody(next);
  }, [drop, recordTyping, savesItself, setBody, bodyRef]);
  const replaceBody = (next, label, { save = false, announce = true, settings } = {}) => {
    recordEdit(next, label || 'Edit script', !!label && announce, save, settings);
    replaceBodyRaw(next);
  };
  // The unsaved script becomes a new version of `saved`. Returns what to await with the work the editor moves to, for the work
  // to open. The new version has the text on screen, so what can be undone stays.
  const separateSettings = async (saved) => {
    const move = await separate(saved);
    return async (next) => {
      const opening = await move(next);
      base.keptAs = { draftId: next.activeDraftVersionId, savedBody: next.activeDraftBody || '' };
      return opening;
    };
  };
  const undoEdit = () => { bodyUndo.undo(); };
  const redoEdit = () => { bodyUndo.redo(); };
  useBoardUndoShortcut({ locked: switchingDraft || (saving && !autosaving), boardUndo: bodyUndo, undoing: false, onUndo: undoEdit, onRedo: redoEdit, fromChoices: true });
  const lastEdit = bodyUndo.top ? { label: bodyUndo.top.label, undo: undoEdit } : null;
  const nextEdit = bodyUndo.redoTop ? { label: bodyUndo.redoTop.label, redo: redoEdit } : null;
  return { editBody, replaceBody, dropDeletedTake, recordSettings, dropSettingEdits, finishingRefused, blockingRefused, revertUnsavedSettings, separateSettings, settingsStored, autosaving, lastEdit, nextEdit, announcement: bodyUndo.announcement };
}
