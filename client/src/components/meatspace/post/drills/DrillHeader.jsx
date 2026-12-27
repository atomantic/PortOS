import { Brain } from '../../../icons';
import { DRILL_LABELS } from '../constants';

// Shared header: drill label, optional mid-drill early-save action, and session position.
export default function DrillHeader({ type, isTraining, drillIndex, drillCount, onFinishEarly = null }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-port-text-muted">
      <span className="flex items-center gap-1.5 text-rose-400">
        <Brain size={14} />
        {DRILL_LABELS[type] || type}
        {isTraining && ' — Training'}
      </span>
      <div className="flex items-center gap-3">
        {onFinishEarly && (
          <button
            type="button"
            onClick={onFinishEarly}
            className="port-btn port-btn-secondary px-2.5 py-1 text-xs"
          >
            Finish &amp; save
          </button>
        )}
        <span>Drill {drillIndex + 1} of {drillCount}</span>
      </div>
    </div>
  );
}
