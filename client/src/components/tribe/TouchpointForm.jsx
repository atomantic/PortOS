// Note-and-date form for logging or editing one Tribe touchpoint; dates are browser-local days.

import { useId, useState } from 'react';
import { localDateKey } from '../../lib/formatters.js';

/** The instant and local day to store for a picked day, keeping the time of day of `from`. */
export function touchpointInstant(day, from = new Date()) {
  const [year, month, date] = day.split('-').map(Number);
  const instant = new Date(from);
  instant.setFullYear(year, month - 1, date);
  return { happenedAt: instant.toISOString(), localDate: day };
}

export default function TouchpointForm({ initialNote = '', initialDate, submitLabel, saving, onSubmit, onCancel }) {
  const id = useId();
  const today = localDateKey();
  const [note, setNote] = useState(initialNote);
  const [date, setDate] = useState(initialDate || today);

  const submit = async (event) => {
    event.preventDefault();
    if (!date) return;
    if (await onSubmit({ note: note.trim(), date }) && !onCancel) {
      setNote('');
      setDate(localDateKey());
    }
  };

  return (
    <form onSubmit={submit} className="grid gap-2">
      <label htmlFor={`${id}-note`} className="text-xs text-port-text-muted">Note (optional)</label>
      <textarea
        id={`${id}-note`}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        maxLength={2000}
        rows={2}
        className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text outline-none focus:border-port-accent"
      />
      <div className="flex flex-wrap items-end gap-2">
        <div className="grid gap-1">
          <label htmlFor={`${id}-date`} className="text-xs text-port-text-muted">Date</label>
          <input
            id={`${id}-date`}
            type="date"
            required
            value={date}
            max={today}
            onChange={(event) => setDate(event.target.value)}
            className="rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text outline-none focus:border-port-accent"
          />
        </div>
        <button type="submit" disabled={saving || !date} className="port-btn port-btn-secondary">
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
