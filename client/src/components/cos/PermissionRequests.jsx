import { useEffect, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatDateTime } from '../../lib/formatters.js';
import { decidePermissionRequest, getPermissionRequests } from '../../services/apiPermissionRequests.js';
import ListLoadError from '../ui/ListLoadError';
import toast from '../ui/Toast';
import { agentPath, taskPath } from './crossLinks.js';

const EVENTS = ['cos:permission-requests:changed', 'cos:agent:completed', 'cos:tasks:changed'];
const HELD_REASONS = {
  denied: 'You denied this. The operation was not run.',
  expired: 'Nobody answered in time. The operation was not run.',
  lapsed: 'The run ended before it used this permission. The operation was not run.',
};

function PermissionRequest({ request, now, onSettled, compact = false }) {
  const [saving, setSaving] = useState(null);
  const live = request.live && Date.parse(request.expiresAt) > now;
  const { advice } = request;
  const appLabel = request.appName || request.app || null;

  const decide = async (decision) => {
    if (saving) return;
    setSaving(decision);
    try {
      await decidePermissionRequest(request, decision, { silent: true });
      toast.success(decision === 'allow-once' ? 'Allowed once' : 'Denied');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(null);
      // Also after a refusal: the request the server rejected is no longer the one shown.
      onSettled?.();
    }
  };

  return <li className={`${compact ? 'space-y-1.5 rounded-md p-2.5' : 'space-y-2 rounded-lg p-3'} border border-port-warning/40 bg-port-card text-sm text-port-text`}>
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <h3 className="font-medium">{live ? 'An agent is waiting for permission' : 'Task held for a permission'}: {request.toolName}</h3>
      {appLabel && (
        <span className="rounded bg-port-warning/20 px-1.5 py-0.5 text-xs font-medium text-port-warning">
          {appLabel}
        </span>
      )}
    </div>
    {(request.taskTitle || request.agentId || request.worktreePath) && (
      <div className="space-y-0.5 text-xs text-port-text-muted">
        {request.taskTitle && (
          <p className="text-port-text">
            <span className="font-medium text-port-text-muted">Task:</span> {request.taskTitle}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {request.agentId && (
            <span>
              <span className="font-medium">Agent:</span>{' '}
              <Link className="font-mono text-port-accent underline" to={agentPath(request.agentId)}>
                {request.agentId}
              </Link>
            </span>
          )}
          {request.worktreePath && (
            <span className="break-all">
              <span className="font-medium">Checkout:</span> {request.worktreePath}
            </span>
          )}
        </div>
      </div>
    )}
    <pre className={`${compact ? 'max-h-32' : 'max-h-48'} overflow-auto whitespace-pre-wrap break-all rounded border border-port-border bg-port-bg p-2 text-xs`}>{request.operation}</pre>
    {request.redacted && <p className="text-port-text-muted">Parts that look like secrets are hidden.</p>}
    <p><span className="font-medium">Recommendation:</span> {advice.recommendation}</p>
    {advice.risks.length > 0 && <p><span className="font-medium">Risks:</span> {advice.risks.map(risk => risk.label).join(', ')}</p>}
    <details>
      <summary className="min-h-9 cursor-pointer py-2 pointer-coarse:min-h-11">Impact, need and alternatives</summary>
      <div className="space-y-1 text-port-text-muted">
        <p>{advice.impact}</p>
        <p>{advice.necessity}</p>
        <p>{advice.alternatives}</p>
      </div>
    </details>
    {live ? <>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="port-btn port-btn-secondary min-h-11" disabled={Boolean(saving)} onClick={() => decide('deny')}>
          {saving === 'deny' ? 'Denying…' : 'Deny'}
        </button>
        <button type="button" className="port-btn port-btn-tint min-h-11" disabled={Boolean(saving) || !request.operatorCanAllow} onClick={() => decide('allow-once')}>
          {saving === 'allow-once' ? 'Allowing…' : 'Allow once'}
        </button>
        {request.taskId && <Link className="text-port-accent underline" to={taskPath(request.taskId)}>View task</Link>}
      </div>
      <p className="text-xs text-port-text-muted">{request.operatorCanAllow ? 'Allow once covers only this operation in this run.' : 'This cannot be allowed because it is too long to show in full.'} Without an answer it is declined at <time dateTime={request.expiresAt}>{formatDateTime(request.expiresAt)}</time>.</p>
    </> : <p className="text-port-text-muted">
      {HELD_REASONS[request.status] ?? 'This request is no longer waiting for an answer.'}{' '}
      {request.taskId
        ? <>Unblock <Link className="text-port-accent underline" to={taskPath(request.taskId)}>the task</Link> to continue from its kept work.</>
        : 'Unblock the task to continue from its kept work.'}
      {request.status !== 'denied' && ' If it still needs this, it will ask again.'}
    </p>}
  </li>;
}

/** Permission requests the operator can answer now, and the ones that still hold a task. */
export default function PermissionRequests({
  requests: controlledRequests,
  error: controlledError = null,
  onRefresh,
  now: controlledNow,
  compact = false,
  embedded = false,
} = {}) {
  const controlled = controlledRequests !== undefined;
  const resource = useSocketResource(
    ({ signal }) => getPermissionRequests({ silent: true, signal }),
    { namespace: 'cos', events: EVENTS, enabled: !controlled },
  );
  const requests = controlled ? controlledRequests : (resource.data?.requests ?? []);
  const error = controlled ? controlledError : resource.error;
  const refetch = controlled ? onRefresh : resource.refetch;

  const [localNow, setLocalNow] = useState(() => Date.now());
  const now = controlledNow ?? localNow;
  const nextExpiry = controlledNow !== undefined
    ? Infinity
    : Math.min(...requests.filter(request => request.live).map(request => Date.parse(request.expiresAt)).filter(at => at > now));
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    // Withdraw the buttons at the deadline without reading the list again.
    const expiry = setTimeout(() => setLocalNow(Date.now()), Math.max(0, nextExpiry - Date.now()) + 1);
    return () => clearTimeout(expiry);
  }, [nextExpiry]);

  if (error && !requests.length) return <ListLoadError what="permission requests" error={error} onRetry={refetch} className="mb-3" />;
  if (!requests.length) return null;
  const list = (
    <ul className={compact ? 'space-y-2' : 'space-y-3'}>
      {requests.map(request => (
        <PermissionRequest key={request.id} request={request} now={now} onSettled={refetch} compact={compact} />
      ))}
    </ul>
  );
  if (embedded) return list;
  return <section aria-label="Permission requests" className="mb-4">{list}</section>;
}
