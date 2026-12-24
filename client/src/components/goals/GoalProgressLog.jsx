import { useId } from 'react';
import { NotebookPen, Pencil, Plus, Clock, Trash2 } from '../icons';
import { formatDurationMin, formatDateNumeric } from '../../lib/formatters';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import useFormDraft from './useFormDraft';

const NOTE_MAX = 1000;
const MINUTES_MAX = 1440;
const FIELD = 'w-full bg-port-card border border-port-border rounded px-2 py-1 text-xs text-port-text';
const ICON_BUTTON = 'min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 text-port-text-muted opacity-40 [@media(hover:hover)]:sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 shrink-0';

function EntryForm({ entry, saving, noteRef, onDirty, onSave, onCancel }) {
  const id = useId();
  const [draft, change] = useFormDraft({ date: entry.date, note: entry.note, minutes: String(entry.durationMinutes || '') }, onDirty);
  const invalid = !draft.date || !draft.note.trim() || isTextOverLimit(draft.note, NOTE_MAX);
  return (
    <form
      aria-label={`Edit progress entry from ${formatDateNumeric(entry.date)}`}
      className="space-y-1.5 p-2 rounded bg-port-bg border border-port-border"
      onSubmit={(event) => {
        event.preventDefault();
        if (invalid || saving) return;
        onSave({ date: draft.date, note: draft.note.trim(), durationMinutes: draft.minutes ? Number(draft.minutes) : null });
      }}
    >
      <label htmlFor={`${id}-note`} className="block text-xs text-port-text-muted">Note</label>
      <LimitedTextarea ref={noteRef} id={`${id}-note`} rows={2} limit={NOTE_MAX} value={draft.note} onChange={e => change({ note: e.target.value })} className={`${FIELD} resize-y`} />
      <label htmlFor={`${id}-date`} className="block text-xs text-port-text-muted">Date</label>
      <input id={`${id}-date`} type="date" value={draft.date} onChange={e => change({ date: e.target.value })} className={FIELD} />
      <label htmlFor={`${id}-minutes`} className="block text-xs text-port-text-muted">Minutes</label>
      <input id={`${id}-minutes`} type="number" min="1" max={MINUTES_MAX} step="1" value={draft.minutes} onChange={e => change({ minutes: e.target.value })} className={FIELD} />
      <div className="flex gap-1 pt-1">
        <button type="submit" disabled={saving || invalid} className="port-studio-btn port-studio-btn-primary">{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" onClick={onCancel} disabled={saving} className="port-studio-btn">Cancel</button>
      </div>
    </form>
  );
}

export default function GoalProgressLog({
  goal, forms, pendingActions, showProgressForm, setShowProgressForm, progressForm, setProgressForm, progressSubmitting,
  handleAddProgress, resetProgressForm, handleUpdateProgress, handleDeleteProgress
}) {
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const toggleRef = useSwapFocus(`${showProgressForm} ${goal.progressLog?.length ?? 0}`);
  const editRef = useSwapFocus(forms.open?.startsWith('progress:') ? forms.open : null);
  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-1">
          <NotebookPen className="w-3.5 h-3.5 text-gray-500" />
          <span className="text-xs font-medium text-gray-400">
            Progress ({goal.progressLog?.length || 0})
          </span>
          {goal.progressLog?.length > 0 && (
            <span className="text-xs text-gray-600 ml-1">
              {formatDurationMin(goal.progressLog.reduce((sum, e) => sum + (e.durationMinutes || 0), 0))} total
            </span>
          )}
        </div>
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={showProgressForm}
          onClick={() => setShowProgressForm(!showProgressForm)}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 text-gray-500 hover:text-port-accent"
          title="Log progress" aria-label="Log progress"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>
      {showProgressForm && (
        <div className="space-y-1.5 mb-2 p-2 rounded bg-port-bg border border-port-border">
          <input
            type="date"
            value={progressForm.date}
            onChange={e => setProgressForm({ ...progressForm, date: e.target.value })}
            aria-label="Progress date"
            className="w-full bg-port-card border border-port-border rounded px-2 py-1 text-xs text-white"
          />
          <textarea
            value={progressForm.note}
            onChange={e => setProgressForm({ ...progressForm, note: e.target.value })}
            placeholder="What did you work on?"
            aria-label="Progress note"
            rows={2}
            className="w-full bg-port-card border border-port-border rounded px-2 py-1 text-xs text-white resize-none"
          />
          <div className="flex items-center gap-1">
            <Clock className="w-3 h-3 text-gray-500" />
            <input
              type="number"
              value={progressForm.durationMinutes}
              onChange={e => setProgressForm({ ...progressForm, durationMinutes: e.target.value })}
              placeholder="Minutes (optional)"
              aria-label="Duration in minutes (optional)"
              min="1"
              max="1440"
              className="flex-1 bg-port-card border border-port-border rounded px-2 py-1 text-xs text-white"
            />
          </div>
          <div className="flex gap-1">
            <button
              onClick={handleAddProgress}
              disabled={progressSubmitting || !progressForm.note.trim()}
              className="port-studio-btn port-studio-btn-primary"
            >
              Log
            </button>
            <button
              onClick={resetProgressForm}
              className="px-2 py-1 text-xs rounded bg-port-border text-gray-300"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {goal.progressLog?.length > 0 && (
        <div className={`space-y-1.5 overflow-y-auto ${forms.open?.startsWith('progress:') ? '' : 'max-h-40'}`}>
          {[...goal.progressLog].reverse().map((entry, index) => (
            <div key={entry.id}>
            {forms.open === `progress:${entry.id}` ? (
              <EntryForm
                entry={entry}
                noteRef={editRef}
                saving={pendingActions.has(`edit-progress:${entry.id}`)}
                onDirty={forms.onDirty}
                onSave={async (data) => { if (await handleUpdateProgress(entry.id, data)) forms.close(); }}
                onCancel={forms.close}
              />
            ) : (
            <div className="flex items-start gap-2 text-xs group">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5 text-gray-500">
                  <span>{formatDateNumeric(entry.date)}</span>
                  {entry.durationMinutes && (
                    <span className="flex items-center gap-0.5">
                      <Clock className="w-3 h-3" />
                      {formatDurationMin(entry.durationMinutes)}
                    </span>
                  )}
                </div>
                <p className="text-gray-300 mt-0.5">{entry.note}</p>
              </div>
              <button
                ref={forms.last === `progress:${entry.id}` ? editRef : undefined}
                type="button"
                onClick={() => { cancelDelete(); forms.show(`progress:${entry.id}`); }}
                className={`${ICON_BUTTON} hover:text-port-text`}
                title="Edit" aria-label={`Edit progress entry ${index + 1} from ${formatDateNumeric(entry.date)}`}
              >
                <Pencil className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => requestDelete(entry.id)}
                className={`${ICON_BUTTON} hover:text-port-error`}
                title="Delete" aria-label={`Delete progress entry ${index + 1} from ${formatDateNumeric(entry.date)}`}
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
            )}
            {isConfirming(entry.id) && (
              <InlineConfirmRow
                className="mt-2"
                question="Delete this progress entry? This cannot be undone."
                confirmTitle="Confirm delete"
                cancelTitle="Cancel delete"
                onConfirm={() => confirmDelete(() => handleDeleteProgress(entry.id))}
                onCancel={cancelDelete}
              />
            )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
