// Shows a full-area load failure with title, hint, and onRetry.

import { AlertTriangle } from '../icons';
import useKeepFocusPlace from '../../hooks/useKeepFocusPlace.js';

/**
 * A failed read is not an empty list. Render this in place of the
 * "nothing here" sentence when the load rejected, with a retry control.
 * Leave `onRetry` out for a record that no longer exists.
 */
export default function LoadFailedState({ title, hint, onRetry, retrying = false }) {
  const ref = useKeepFocusPlace();
  return (
    <div ref={ref} role="alert" className="flex flex-col items-center text-center py-12 px-4 text-gray-400">
      <AlertTriangle size={40} className="mb-3 text-port-error opacity-70" />
      <p className="text-sm font-medium text-port-error">{title}</p>
      {hint && <p className="text-xs mt-1 text-gray-500">{hint}</p>}
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          aria-busy={retrying}
          className="mt-3 min-h-[40px] rounded bg-port-card border border-port-border px-3 text-xs text-port-accent hover:text-white disabled:opacity-50"
        >
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
      )}
    </div>
  );
}
