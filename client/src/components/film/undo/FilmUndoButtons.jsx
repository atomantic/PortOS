import { Redo2, Undo2 } from '../../icons';

/**
 * Undo and Redo of the page's one list. `lastEdit` and `nextEdit` come from useFilmBodyEdits; a null one shows no button.
 * With `iconClassName` they are the icon pair of a toolbar: both stay in place, off while there is nothing to do.
 */
export default function FilmUndoButtons({ lastEdit, nextEdit, disabled = false, iconClassName = null }) {
  const button = (edit, word, Icon, run) => (iconClassName || edit) && (
    <button type="button" className={iconClassName ?? 'port-btn port-btn-secondary'} disabled={disabled || !edit}
      title={edit?.label ?? `Nothing to ${word.toLowerCase()}`} aria-label={iconClassName ? [word, edit?.label].filter(Boolean).join(': ') : undefined}
      onClick={() => edit[run]()}><Icon size={14} aria-hidden="true" />{!iconClassName && ` ${word}`}</button>
  );
  return (
    <>
      {button(lastEdit, 'Undo', Undo2, 'undo')}
      {button(nextEdit, 'Redo', Redo2, 'redo')}
    </>
  );
}
