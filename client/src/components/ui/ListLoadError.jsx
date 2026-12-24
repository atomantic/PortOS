// Shows an inline fetch error with what, verb (default load), error, onRetry, and retrying.

import { AlertTriangle } from '../icons';
import useKeepFocusPlace from '../../hooks/useKeepFocusPlace.js';

/**
 * Inline "this list failed to load" row with a Retry action, for a picker or
 * a list section where a failed read must not render as "you have none".
 * Pair with `useListResource`: render it on `state === 'error'` and the
 * empty-list copy only on `state === 'ready'`. `LoadFailedState` is the
 * page-sized version of the same contract.
 */
export default function ListLoadError({ what, verb = 'load', error = null, onRetry, retrying = false, className = '' }) {
  const ref = useKeepFocusPlace();
  return (
    <div ref={ref} role="alert" className={`flex flex-wrap items-center gap-2 rounded-lg border border-port-error/30 bg-port-error/5 px-3 py-2 text-xs text-port-error ${className}`}>
      <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0">
        Could not {verb} {what}{error?.message ? ` — ${error.message}` : ''}
      </span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          aria-busy={retrying}
          className="ml-auto min-h-[40px] pointer-coarse:min-h-11 rounded border border-port-border bg-port-card px-2 text-port-accent hover:text-white disabled:opacity-50"
        >
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
      )}
    </div>
  );
}
