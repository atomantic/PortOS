// Script edits for Film. A labelled edit is undoable from the board toast and Cmd/Ctrl+Z (Shift+Z redoes); typing is not. A choice about
// a take or a shot's length also saves itself, unless the script already holds edits the director has not saved.
import { useCallback, useEffect, useRef } from 'react';
import toast from '../../ui/Toast';
import { showBoardUndoToast } from '../../ui/BoardUndoToast.jsx';
import useBoardUndoShortcut from '../../../hooks/useBoardUndoShortcut.js';
import useUndoStack from '../../../hooks/useUndoStack.js';

export default function useFilmBodyEdits({ draft, activeDraftVersionId, setScriptEditReset, finishing }) {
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
  // Typing after an edit would be lost by restoring the text from before it, so an edit is undone only from the text it
  // left, and redone only from the text the undo left. A redo of an edit that waited for Save waits for it again.
  const bodyUndo = useUndoStack({ baseline: base.moves,
    applies: ({ after }) => bodyRef.current === after,
    capture: ({ before, after, saves, clipStart }) => ({ before: after, after: before, waits: !saves, clipStart }),
    restore: ({ before, waits, clipStart }, _label, redo) => {
      // The script chooses the take, but finishing owns the offset. Preserve a later manual reframe.
      if (clipStart && (finishing.shots[clipStart.sceneId]?.clipStartSec ?? 0) === (redo ? clipStart.seconds : 0)) {
        finishing.patchShot(clipStart.sceneId, { clipStartSec: redo ? 0 : clipStart.seconds });
      }
      if (!waits) savesItself(before);
      replaceBodyRaw(before);
    } });
  const { record, undo, clear } = bodyUndo;
  // The shot editor shows its own Undo button, so its edits raise no toast (`announce: false`).
  const recordEdit = useCallback((next, label, announce, saves, clipStart) => {
    // An edit that changes nothing is not undoable, and leaves what can be redone.
    if (next === bodyRef.current) return;
    const id = record(label, { before: bodyRef.current, after: next, saves, clipStart });
    if (announce) showBoardUndoToast(label, async () => {
      if (undo(id)) return true;
      toast('That edit can no longer be undone.', { icon: 'ℹ️' });
      return false;
    });
  }, [record, undo, bodyRef]);
  // Only typing passes no label. Stable, because the script editor's keystrokes go through it.
  const editBody = useCallback((next, label, { announce = true, clipStart } = {}) => {
    if (label) { recordEdit(next, label, announce, true, clipStart); savesItself(next); }
    setBody(next);
  }, [recordEdit, savesItself, setBody]);
  // A deleted file leaves the script for good: an earlier text would list it again.
  const dropDeletedTake = useCallback((next) => { clear(); savesItself(next); setBody(next); }, [clear, savesItself, setBody]);
  const replaceBody = (next, label, { save = false, announce = true } = {}) => {
    recordEdit(next, label || 'Edit script', !!label && announce, save);
    if (save) savesItself(next);
    replaceBodyRaw(next);
  };
  const undoEdit = () => { bodyUndo.undo(); };
  const redoEdit = () => { bodyUndo.redo(); };
  useBoardUndoShortcut({ locked: switchingDraft || (saving && !autosaving), boardUndo: bodyUndo, undoing: false, onUndo: undoEdit, onRedo: redoEdit });
  const lastEdit = bodyUndo.top ? { label: bodyUndo.top.label, undo: undoEdit } : null;
  const nextEdit = bodyUndo.redoTop ? { label: bodyUndo.redoTop.label, redo: redoEdit } : null;
  return { editBody, replaceBody, dropDeletedTake, autosaving, lastEdit, nextEdit, announcement: bodyUndo.announcement };
}
