// Script edits for Film: a labelled edit is undoable from the board toast and Cmd/Ctrl+Z; typing is not.
import { useCallback } from 'react';
import toast from '../../ui/Toast';
import { showBoardUndoToast } from '../../ui/BoardUndoToast.jsx';
import useBoardUndoShortcut from '../../../hooks/useBoardUndoShortcut.js';
import useFilmBodyUndo from './useFilmBodyUndo.js';

export default function useFilmBodyEdits({ draft, activeDraftVersionId, setScriptEditReset }) {
  // A body rewritten outside the script editor must remount it, or the editor keeps its stale excerpt.
  const replaceBodyRaw = (body) => { draft.setBody(body); setScriptEditReset(value => value + 1); };
  const bodyUndo = useFilmBodyUndo({ bodyRef: draft.bodyRef, baseline: `${activeDraftVersionId}\n${draft.savedBody}`, restore: replaceBodyRaw });
  const { record, undo } = bodyUndo;
  const recordEdit = useCallback((label) => {
    const id = record(label);
    showBoardUndoToast(label, async () => {
      if (undo(id)) return true;
      toast('That edit can no longer be undone.', { icon: 'ℹ️' });
      return false;
    });
  }, [record, undo]);
  // A labelled edit is undoable; typing passes no label. Stable, because the script editor's keystrokes go through it.
  const { setBody } = draft;
  const editBody = useCallback((body, label) => { if (label) recordEdit(label); setBody(body); }, [recordEdit, setBody]);
  const replaceBody = (body, label) => { if (label) recordEdit(label); else bodyUndo.record('Edit script'); replaceBodyRaw(body); };
  const undoEdit = () => { bodyUndo.undo(); };
  useBoardUndoShortcut({ locked: draft.switchingDraft || draft.saving, boardUndo: bodyUndo, undoing: false, onUndo: undoEdit });
  return { editBody, replaceBody };
}
