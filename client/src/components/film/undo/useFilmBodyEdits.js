// Script edits for Film: a labelled edit is undoable from the board toast and Cmd/Ctrl+Z; typing is not.
import { useCallback } from 'react';
import toast from '../../ui/Toast';
import { showBoardUndoToast } from '../../ui/BoardUndoToast.jsx';
import useBoardUndoShortcut from '../../../hooks/useBoardUndoShortcut.js';
import useUndoStack from '../../../hooks/useUndoStack.js';

export default function useFilmBodyEdits({ draft, activeDraftVersionId, setScriptEditReset }) {
  // A body rewritten outside the script editor must remount it, or the editor keeps its stale excerpt.
  const replaceBodyRaw = (body) => { draft.setBody(body); setScriptEditReset(value => value + 1); };
  // A save, version switch, reload or a take filed onto the buffer moves the baseline: an undo must not drop a take that landed later.
  const bodyUndo = useUndoStack({ baseline: `${activeDraftVersionId}\n${draft.savedBody}`, restore: replaceBodyRaw });
  const { record, undo } = bodyUndo;
  const { setBody, bodyRef } = draft;
  const recordEdit = useCallback((label) => {
    const id = record(label, bodyRef.current);
    showBoardUndoToast(label, async () => {
      if (undo(id)) return true;
      toast('That edit can no longer be undone.', { icon: 'ℹ️' });
      return false;
    });
  }, [record, undo, bodyRef]);
  // A labelled edit is undoable; typing passes no label. Stable, because the script editor's keystrokes go through it.
  const editBody = useCallback((body, label) => { if (label) recordEdit(label); setBody(body); }, [recordEdit, setBody]);
  const replaceBody = (body, label) => { if (label) recordEdit(label); else record('Edit script', bodyRef.current); replaceBodyRaw(body); };
  const undoEdit = () => { bodyUndo.undo(); };
  useBoardUndoShortcut({ locked: draft.switchingDraft || draft.saving, boardUndo: bodyUndo, undoing: false, onUndo: undoEdit });
  return { editBody, replaceBody };
}
