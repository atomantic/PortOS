import { useState } from 'react';
import { AlertCircle, CheckCircle, RefreshCw, ShieldCheck } from '../icons';
import ListLoadError from '../ui/ListLoadError.jsx';
import toast from '../ui/Toast.jsx';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { getCosHealth, forceHealthCheck } from '../../services/apiAgents.js';
import { formatDateTime } from '../../utils/formatters';

// The Chief of Staff daemon records a check and broadcasts it to the `cos` room.
const HEALTH_EVENTS = ['cos:health:check'];

/**
 * The Chief of Staff process supervisor's last check (PM2 state, errored
 * processes) and a Run check button. A read that failed is never shown as
 * healthy: with no prior result it is "unavailable", with one it is "stale".
 */
export default function SupervisorPanel() {
  const { data: health, loading, error, refetch } = useSocketResource(
    () => getCosHealth({ silent: true }),
    { namespace: 'cos', events: HEALTH_EVENTS },
  );
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState(null);

  // POST /cos/health/check records the result; re-read the persisted snapshot
  // so the list matches what the Issues tile and a reload show.
  const runCheck = async () => {
    if (checking) return;
    setChecking(true);
    const result = await forceHealthCheck({ silent: true }).catch(err => {
      setCheckError(err?.message || 'Health check failed');
      toast.error(err?.message || 'Health check failed');
      return null;
    });
    if (result) {
      setCheckError(null);
      await refetch();
      toast.success('Health check complete');
    }
    setChecking(false);
  };

  const issues = Array.isArray(health?.issues) ? health.issues : null;
  const failure = checkError || error;
  const observed = issues !== null && Boolean(health?.lastCheck);

  return (
    <section aria-labelledby="supervisor-panel-title" className="bg-port-card border border-port-border rounded-xl p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 id="supervisor-panel-title" className="flex items-center gap-2 text-sm font-semibold text-white">
            <ShieldCheck size={16} aria-hidden="true" />
            Process supervisor
          </h3>
          {health?.lastCheck && (
            <p className="text-xs text-gray-500">Last check: {formatDateTime(health.lastCheck)}</p>
          )}
        </div>
        <button
          type="button"
          onClick={runCheck}
          disabled={checking}
          className="pointer-coarse:min-h-11 inline-flex min-h-[32px] items-center gap-1.5 rounded-lg bg-port-border px-2.5 py-1 text-xs text-white transition-colors hover:bg-port-border/80 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw size={12} className={checking ? 'animate-spin' : ''} aria-hidden="true" />
          {checking ? 'Checking…' : 'Run check'}
        </button>
      </div>

      {failure && (
        <div role="alert" className="mb-2 rounded-lg border border-port-warning/30 bg-port-warning/10 p-3 text-sm text-port-warning">
          <p className="font-medium">{issues ? 'Supervisor results stale' : 'Supervisor health unavailable'}</p>
          <p className="mt-1 text-xs">{checkError ? 'The last check could not run.' : 'The last read failed.'} Run check to retry.</p>
        </div>
      )}

      {loading && !health ? (
        <p className="py-2 text-sm text-gray-500">Loading supervisor checks…</p>
      ) : issues === null ? (
        !failure && <ListLoadError what="supervisor checks" onRetry={refetch} />
      ) : failure && issues.length === 0 ? (
        <p className="text-sm text-gray-400">The last successful check found no issues. Current health is unknown.</p>
      ) : !observed ? (
        <p className="text-sm text-port-warning">No supervisor check has run yet. Run check to observe.</p>
      ) : issues.length === 0 ? (
        <div className="flex items-center gap-2 rounded-lg border border-port-success/30 bg-port-success/10 p-3 text-sm text-port-success">
          <CheckCircle size={16} aria-hidden="true" />
          No process issues detected
        </div>
      ) : (
        <ul className="space-y-2">
          {issues.map((issue, idx) => {
            const isError = issue.type === 'error';
            return (
              <li
                key={`${issue.category}-${idx}`}
                className={`rounded-lg border p-3 ${isError ? 'border-port-error/30 bg-port-error/10' : 'border-yellow-500/30 bg-yellow-500/10'}`}
              >
                <div className="mb-1 flex items-center gap-2">
                  <AlertCircle size={14} aria-hidden="true" className={isError ? 'text-port-error' : 'text-yellow-500'} />
                  <span className={`text-xs font-medium uppercase ${isError ? 'text-port-error' : 'text-yellow-500'}`}>{issue.category}</span>
                </div>
                <p className="text-sm text-white">{issue.message}</p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
