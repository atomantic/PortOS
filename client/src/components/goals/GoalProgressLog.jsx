import { NotebookPen, Plus, Clock, Trash2 } from '../icons';
import { formatDurationMin, formatDateNumeric } from '../../lib/formatters';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useSwapFocus from '../../hooks/useSwapFocus.js';

export default function GoalProgressLog({
  goal, showProgressForm, setShowProgressForm, progressForm, setProgressForm, progressSubmitting,
  handleAddProgress, resetProgressForm, handleDeleteProgress
}) {
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const toggleRef = useSwapFocus(`${showProgressForm} ${goal.progressLog?.length ?? 0}`);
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
        <div className="space-y-1.5 max-h-40 overflow-y-auto">
          {[...goal.progressLog].reverse().map((entry, index) => (
            <div key={entry.id}>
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
                onClick={() => requestDelete(entry.id)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 text-gray-700 hover:text-red-400 opacity-40 [@media(hover:hover)]:sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 shrink-0"
                title="Delete" aria-label={`Delete progress entry ${index + 1} from ${formatDateNumeric(entry.date)}`}
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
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
