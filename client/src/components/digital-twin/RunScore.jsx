import toast from '../ui/Toast';
import { pluralize } from '../../lib/textUtils';
import { scoreToColor } from './constants';

/** One model's total in a test results table. A run with no scored test has no score. */
export default function RunScore({ run, countField }) {
  const reasons = new Set((run.results || []).filter(r => r.result === 'unscored').map(r => r.reasoning));
  return (
    <>
      {run.score == null ? (
        <span className="text-sm font-medium text-port-text-muted">No score</span>
      ) : (
        <>
          <span className={`text-lg font-bold ${scoreToColor(run.score)}`}>{Math.round(run.score * 100)}%</span>
          <span className="text-sm text-port-text-muted ml-2">({run[countField] || 0}/{run.total || 0})</span>
        </>
      )}
      {run.notScored > 0 && (
        <p className="mt-1 text-xs text-port-warning wrap-anywhere">
          {run.notScored} not scored. {[...reasons].join(' ')}
        </p>
      )}
    </>
  );
}

/** A run that left tests unscored is not announced as a plain success. */
export function toastRunDone(runs, message) {
  const notScored = runs.reduce((sum, run) => sum + (run.notScored || 0), 0);
  if (notScored > 0) toast.warning(`${message}: ${pluralize(notScored, 'test')} not scored`);
  else toast.success(message);
}
