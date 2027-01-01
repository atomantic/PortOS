// Script edits for Film. A labelled edit is undoable from the board toast and Cmd/Ctrl+Z (Shift+Z redoes); typing is not. A choice about
// a take, a split or a shot's length also saves itself, unless the script already holds edits the director has not saved.
//
// An edit can change saved settings with the text. It passes them as `settings`, and its Undo and Redo change both:
// `{ finishing, soundtrack }` are the fields it changed (settingChanges.js), and `blocking` is a split useHeldBlocking carries.
import { useCallback, useEffect, useRef } from 'react';
import toast from '../../ui/Toast';
import { showBoardUndoToast } from '../../ui/BoardUndoToast.jsx';
import useBoardUndoShortcut from '../../../hooks/useBoardUndoShortcut.js';
import useUndoStack from '../../../hooks/useUndoStack.js';
import useHeldBlocking from './useHeldBlocking.js';

export default function useFilmBodyEdits({ draft, activeDraftVersionId, setScriptEditReset, finishing, soundtrack, previz }) {
  const { body, savedBody, saving, switchingDraft, setBody, bodyRef, savedBodyRef, saveQuietly } = draft;
  // `own` is the text whose unsaved part is only choices that save themselves; `sent` is the last text sent for one.
  // After a failed save the text stays `sent`, so it waits for the Save button or the next choice instead of retrying.
  const own = useRef(null);
  const sent = useRef(null);
  const savesItself = useCallback((next) => {
    if (bodyRef.current === savedBodyRef.current || bodyRef.current === own.current) own.current = next;
  }, [bodyRef, savedBodyRef]);
  const autosaving = body === own.current && (saving || (body !== savedBody && body !== sent.current));
  useEffect(() => {
    if (saving || switchingDraft) return;
    if (body === savedBody) sent.current = null;
    else if (body === own.current && body !== sent.current) {
      sent.current = body;
      saveQuietly();
    }
  }, [body, savedBody, saving, switchingDraft, saveQuietly]);

  const holdBlocking = useHeldBlocking({ draft, draftId: activeDraftVersionId, previz });
  const applySettings = (settings, redo) => {
    const direction = redo ? 'redo' : 'undo';
    if (settings.finishing) finishing.restoreFields(settings.finishing, direction);
    if (settings.soundtrack) soundtrack.restoreFields(settings.soundtrack, direction);
    if (settings.blocking) holdBlocking(settings.blocking);
  };
  // Settings save at once while the text can wait for Save. The setting changes of text that is not saved yet, oldest
  // first, so discarding that text can take them back too. `sending` marks those the save in flight covers.
  const unsaved = useRef([]);
  const sending = useRef(null);
  useEffect(() => {
    if (saving) {
      sending.current ??= { body, count: unsaved.current.length };
      return;
    }
    const landed = sending.current?.body === savedBody ? sending.current.count : 0;
    sending.current = null;
    unsaved.current = body === savedBody ? [] : unsaved.current.slice(landed);
  }, [body, savedBody, saving]);
  const revertUnsavedSettings = () => {
    const changes = unsaved.current;
    unsaved.current = [];
    for (const { settings, redo } of [...changes].reverse()) applySettings(settings, !redo);
  };

  // A body rewritten outside the script editor must remount it, or the editor keeps its stale excerpt.
  const replaceBodyRaw = (next) => { setBody(next); setScriptEditReset(value => value + 1); };
  // A Save, version switch, reload or a take filed onto the buffer moves the baseline: an undo must not drop a take that
  // landed later. A choice saving itself only stores what is on screen, so its undo stays.
  const baseline = useRef({ draftId: activeDraftVersionId, savedBody, moves: 0 });
  const base = baseline.current;
  if (base.draftId !== activeDraftVersionId || (base.savedBody !== savedBody && savedBody !== sent.current)) base.moves += 1;
  base.draftId = activeDraftVersionId;
  base.savedBody = savedBody;
  // Typing after an edit would be lost by restoring the text from before it, so an edit is undone only from the text it
  // left, and redone only from the text the undo left. A redo of an edit that waited for Save waits for it again.
  const bodyUndo = useUndoStack({ baseline: base.moves,
    applies: ({ after }) => bodyRef.current === after,
    capture: ({ before, after, saves, settings }) => ({ before: after, after: before, waits: !saves, settings }),
    restore: ({ before, waits, settings }, _label, redo = false) => {
      if (settings) {
        applySettings(settings, redo);
        if (before !== bodyRef.current) unsaved.current.push({ settings, redo });
      }
      if (!waits) savesItself(before);
      replaceBodyRaw(before);
    } });
  const { record, undo, clear } = bodyUndo;
  // The shot editor shows its own Undo button, so its edits raise no toast (`announce: false`).
  const recordEdit = useCallback((next, label, announce, saves, settings) => {
    // An edit that changes nothing is not undoable, and leaves what can be redone.
    if (next === bodyRef.current && !settings) return;
    if (settings && next !== bodyRef.current) unsaved.current.push({ settings, redo: true });
    if (settings?.blocking) holdBlocking(settings.blocking);
    const id = record(label, { before: bodyRef.current, after: next, saves, settings });
    if (announce) showBoardUndoToast(label, async () => {
      if (undo(id)) return true;
      toast('That edit can no longer be undone.', { icon: 'ℹ️' });
      return false;
    });
  }, [record, undo, bodyRef, holdBlocking]);
  // Only typing passes no label. Stable, because the script editor's keystrokes go through it.
  const editBody = useCallback((next, label, { announce = true, settings } = {}) => {
    if (label) { recordEdit(next, label, announce, true, settings); savesItself(next); }
    setBody(next);
  }, [recordEdit, savesItself, setBody]);
  // A deleted file leaves the script for good: an earlier text would list it again.
  const dropDeletedTake = useCallback((next) => { clear(); savesItself(next); setBody(next); }, [clear, savesItself, setBody]);
  const replaceBody = (next, label, { save = false, announce = true, settings } = {}) => {
    recordEdit(next, label || 'Edit script', !!label && announce, save, settings);
    if (save) savesItself(next);
    replaceBodyRaw(next);
  };
  const undoEdit = () => { bodyUndo.undo(); };
  const redoEdit = () => { bodyUndo.redo(); };
  useBoardUndoShortcut({ locked: switchingDraft || (saving && !autosaving), boardUndo: bodyUndo, undoing: false, onUndo: undoEdit, onRedo: redoEdit });
  const lastEdit = bodyUndo.top ? { label: bodyUndo.top.label, undo: undoEdit } : null;
  const nextEdit = bodyUndo.redoTop ? { label: bodyUndo.redoTop.label, redo: redoEdit } : null;
  return { editBody, replaceBody, dropDeletedTake, revertUnsavedSettings, autosaving, lastEdit, nextEdit, announcement: bodyUndo.announcement };
}
