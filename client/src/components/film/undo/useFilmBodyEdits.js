// Script edits for Film. A labelled edit is undoable from the board toast and Cmd/Ctrl+Z; typing is not. A choice about
// a take or a shot's length also saves itself, unless the script already holds edits the director has not saved.
import { useCallback, useEffect, useRef } from 'react';
import toast from '../../ui/Toast';
import { showBoardUndoToast } from '../../ui/BoardUndoToast.jsx';
import useBoardUndoShortcut from '../../../hooks/useBoardUndoShortcut.js';
import useUndoStack from '../../../hooks/useUndoStack.js';

export default function useFilmBodyEdits({ draft, activeDraftVersionId, setScriptEditReset }) {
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

  // A body rewritten outside the script editor must remount it, or the editor keeps its stale excerpt.
  const replaceBodyRaw = (next) => { setBody(next); setScriptEditReset(value => value + 1); };
  // A Save, version switch, reload or a take filed onto the buffer moves the baseline: an undo must not drop a take that
  // landed later. A choice saving itself only stores what is on screen, so its undo stays.
  const baseline = useRef({ draftId: activeDraftVersionId, savedBody, moves: 0 });
  const base = baseline.current;
  if (base.draftId !== activeDraftVersionId || (base.savedBody !== savedBody && savedBody !== sent.current)) base.moves += 1;
  base.draftId = activeDraftVersionId;
  base.savedBody = savedBody;
  // The text the newest listed edit left. Typing after it would be lost by an undo, so the shot editor's button leaves then.
  const result = useRef(null);
  const bodyUndo = useUndoStack({ baseline: base.moves, restore: (value) => { result.current = value; savesItself(value); replaceBodyRaw(value); } });
  const { record, undo, clear } = bodyUndo;
  // The shot editor shows its own Undo button, so its edits raise no toast (`announce: false`).
  const recordEdit = useCallback((next, label, announce) => {
    const id = record(label, bodyRef.current);
    result.current = next;
    if (announce) showBoardUndoToast(label, async () => {
      if (undo(id)) return true;
      toast('That edit can no longer be undone.', { icon: 'ℹ️' });
      return false;
    });
  }, [record, undo, bodyRef]);
  // Only typing passes no label. Stable, because the script editor's keystrokes go through it.
  const editBody = useCallback((next, label, { announce = true } = {}) => {
    if (label) { recordEdit(next, label, announce); savesItself(next); }
    setBody(next);
  }, [recordEdit, savesItself, setBody]);
  // A deleted file leaves the script for good: an earlier text would list it again.
  const dropDeletedTake = useCallback((next) => { clear(); savesItself(next); setBody(next); }, [clear, savesItself, setBody]);
  const replaceBody = (next, label, { save = false, announce = true } = {}) => {
    if (label) recordEdit(next, label, announce);
    else { record('Edit script', bodyRef.current); result.current = next; }
    if (save) savesItself(next);
    replaceBodyRaw(next);
  };
  const undoEdit = () => { bodyUndo.undo(); };
  useBoardUndoShortcut({ locked: switchingDraft || (saving && !autosaving), boardUndo: bodyUndo, undoing: false, onUndo: undoEdit });
  const lastEdit = bodyUndo.count && body === result.current ? { label: bodyUndo.label, undo: undoEdit } : null;
  return { editBody, replaceBody, dropDeletedTake, autosaving, lastEdit };
}
