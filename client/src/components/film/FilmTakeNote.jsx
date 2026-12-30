// One saved take's note for the next attempt, kept in its TAKE note. A refine of the take starts from it.

import { useRef, useState } from 'react';
import { FILM_TAKE_NOTE_MAX } from '../../lib/filmScript.js';
import TakeNote from '../shotStudio/TakeNote.jsx';

export default function FilmTakeNote({ take, onNote, disabled = false }) {
  const [open, setOpen] = useState(false);
  const button = useRef(null);
  return (
    <div className="min-w-0 basis-full space-y-1">
      {take.note && !open && <p className="break-words text-xs text-port-text-muted">Note: {take.note}</p>}
      <button ref={button} type="button" className="port-btn port-btn-secondary" aria-expanded={open} disabled={disabled}
        onClick={() => setOpen(true)}>{take.note ? 'Edit note' : 'Add note'}</button>
      {open && (
        <TakeNote note={take.note || ''} name={take.name} maxLength={FILM_TAKE_NOTE_MAX}
          onSave={({ note }) => onNote(take, note)} onEnter={() => button.current?.focus()} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}
