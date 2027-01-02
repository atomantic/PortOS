import { Redo2, Undo2 } from '../../icons';

/** Undo and Redo of the page's one list. `lastEdit` and `nextEdit` come from useFilmBodyEdits; a null one shows no button. */
export default function FilmUndoButtons({ lastEdit, nextEdit, disabled = false }) {
  return (
    <>
      {lastEdit && (
        <button type="button" className="port-btn port-btn-secondary" disabled={disabled} title={lastEdit.label}
          onClick={() => lastEdit.undo()}><Undo2 size={14} aria-hidden="true" /> Undo</button>
      )}
      {nextEdit && (
        <button type="button" className="port-btn port-btn-secondary" disabled={disabled} title={nextEdit.label}
          onClick={() => nextEdit.redo()}><Redo2 size={14} aria-hidden="true" /> Redo</button>
      )}
    </>
  );
}
