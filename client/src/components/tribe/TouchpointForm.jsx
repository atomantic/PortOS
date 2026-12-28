// Note-and-date form for logging or editing one Tribe touchpoint; dates are browser-local days.

import { useId, useState } from 'react';
import { localDateKey } from '../../lib/formatters.js';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';

const NOTE_LIMIT = 2000; // mirrors the server's touchpoint summary cap

/** The instant and local day to store for a picked day, keeping the time of day of `from`, never later than now. */
export function touchpointInstant(day, from = new Date()) {
  const [year, month, date] = day.split('-').map(Number);
  const instant = new Date(from);
  instant.setFullYear(year, month - 1, date);
  return { happenedAt: new Date(Math.min(instant.getTime(), Date.now())).toISOString(), localDate: day };
}

export default function TouchpointForm({ initialNote = '', initialDate, submitLabel, saving, onSubmit, onCancel }) {
  const id = useId();
  const today = localDateKey();
  const [note, setNote] = useState(initialNote);
  const [date, setDate] = useState(initialDate || today);

  // A synced summary can exceed the cap; it only blocks saving once it is changed.
  const tooLong = note !== initialNote && isTextOverLimit(note, NOTE_LIMIT);

  const submit = async (event) => {
    event.preventDefault();
    if (!date || tooLong) return;
    if (await onSubmit({ note: note.trim(), date }) && !onCancel) {
      setNote('');
      setDate(localDateKey());
    }
  };

  return (
    <form onSubmit={submit} className="grid gap-2">
      <label htmlFor={`${id}-note`} className="text-xs text-port-text-muted">Note (optional)</label>
      <LimitedTextarea
        id={`${id}-note`}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        limit={NOTE_LIMIT}
        rows={2}
        className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text outline-hidden focus:border-port-accent"
      />
      <div className="flex flex-wrap items-end gap-2">
        <div className="grid gap-1">
          <label htmlFor={`${id}-date`} className="text-xs text-port-text-muted">Date</label>
          <input
            id={`${id}-date`}
            type="date"
            required
            value={date}
            // An already-stored later day must not block a note-only save.
            max={initialDate > today ? initialDate : today}
            onChange={(event) => setDate(event.target.value)}
            className="rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text outline-hidden focus:border-port-accent"
          />
        </div>
        <button type="submit" disabled={saving || !date || tooLong} className="port-btn port-btn-secondary">
          {saving ? 'Saving…' : submitLabel}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} disabled={saving} className="port-btn port-btn-secondary">
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
