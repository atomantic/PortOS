import { useState } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import { AlertCircle, Check, ChevronRight, GitBranch, Play, Scale, Unlock } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import ProvenanceChip from '../../ui/ProvenanceChip';
import { INSIGHT_ICONS, INSIGHT_PRIORITY_STYLES, insightProvenance, formatBranchSummary } from '../ActionableInsightsBanner';
import PermissionRequests from '../PermissionRequests';
import useInsightActions from '../useInsightActions';
import DashboardPanel, { PanelEmpty } from './DashboardPanel';

// The queue panel already lists pending work; repeating it as a "decision"
// would make an ordinary backlog look like something waiting on the operator.
const QUEUE_ECHO_TYPES = new Set(['tasks']);
// Records listed per insight before "Show more": the card keeps its natural
// height, so a 30-branch reconcile must not bury the decisions under it.
const RECORDS_SHOWN = 4;
const ROW_BUTTON = 'inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md border px-2 text-xs font-medium transition-colors disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:px-3';

function RecordRow({ children }) {
  return <li className="flex min-w-0 items-center gap-2 rounded-md bg-port-bg/60 px-2 py-1.5">{children}</li>;
}

/**
 * Everything CoS needs from the operator, every insight at once — the Tasks
 * tab's banner shows only the top one. Approvals, unblocks and per-app
 * reconciles act in place; other insights open the surface that resolves them.
 */
export default function DecisionsPanel({
  insights,
  insightsFailed,
  onRetryInsights,
  onTaskUnblocked,
  onRefresh,
  permissionRequests = [],
  permissionRequestsLoaded = false,
  permissionRequestsError = null,
  permissionNow,
  onPermissionSettled,
  onRetryPermissions,
}) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState({});
  const { isApproving, isUnblocking, reconcileButton, recoverButton, approveTask, runReconcile, runRecovery, unblockTask } = useInsightActions({ onTaskUnblocked, onRefresh });
  const now = permissionNow ?? Date.now();
  const livePermissions = Array.isArray(permissionRequests)
    ? permissionRequests.filter(request => request.live && Date.parse(request.expiresAt) > now)
    : [];
  const decisions = Array.isArray(insights) ? insights.filter(insight => !QUEUE_ECHO_TYPES.has(insight.type)) : null;
  const permissionsLoaded = Boolean(permissionRequestsLoaded);
  const permissionsFailed = Boolean(permissionRequestsError);
  const permissionError = typeof permissionRequestsError === 'string'
    ? { message: permissionRequestsError }
    : permissionRequestsError;
  const insightsLoading = decisions === null && !insightsFailed;
  const insightsErrored = decisions === null && Boolean(insightsFailed);
  const permissionsLoading = !permissionsLoaded && !permissionsFailed;
  const bothSucceeded = decisions !== null && !insightsFailed && permissionsLoaded && !permissionsFailed;
  const openCount = (decisions?.length ?? 0) + livePermissions.length;
  const urgent = livePermissions.length > 0 || decisions?.some(insight => insight.priority === 'critical' || insight.priority === 'high');

  return (
    <DashboardPanel
      id="decisions"
      title="Decisions"
      icon={Scale}
      meta={bothSucceeded || openCount > 0 ? `${openCount} open` : undefined}
      state={urgent ? 'warn' : 'idle'}
      tone={urgent ? 'warning' : 'accent'}
      bodyClassName="p-2"
    >
      {livePermissions.length > 0 && (
        <div className={decisions?.length > 0 || permissionsFailed || insightsErrored ? 'mb-2' : undefined}>
          <PermissionRequests
            requests={livePermissions}
            now={now}
            onRefresh={onPermissionSettled || onRefresh}
            compact
            embedded
          />
        </div>
      )}
      {permissionsFailed && (
        <ListLoadError
          what="permission requests"
          error={permissionError}
          onRetry={onRetryPermissions || onPermissionSettled || onRefresh}
          className="m-1"
        />
      )}
      {insightsErrored && (
        <ListLoadError what="decisions" onRetry={onRetryInsights} className="m-1" />
      )}
      {livePermissions.length === 0 && !permissionsFailed && !insightsErrored && (insightsLoading || (decisions?.length === 0 && permissionsLoading)) && (
        <PanelEmpty>Checking what needs you…</PanelEmpty>
      )}
      {bothSucceeded && decisions.length === 0 && livePermissions.length === 0 && (
        <div className="flex items-center justify-between gap-3 px-3 py-4">
          <p className="text-sm text-port-text-muted">Nothing is waiting on you.</p>
          {(onRefresh || onRetryInsights) && (
            <button
              type="button"
              onClick={onRefresh || onRetryInsights}
              className="port-btn port-btn-secondary min-h-9 shrink-0 rounded-md px-2.5 text-xs pointer-coarse:min-h-11"
            >
              Refresh
            </button>
          )}
        </div>
      )}
      {decisions?.length > 0 && (
        <ul className="flex flex-col gap-2">
          {decisions.map(insight => {
            const styles = INSIGHT_PRIORITY_STYLES[insight.priority] || INSIGHT_PRIORITY_STYLES.info;
            const Icon = INSIGHT_ICONS[insight.icon] || AlertCircle;
            const limit = expanded[insight.type] ? Infinity : RECORDS_SHOWN;
            const allApprovals = insight.type === 'approval' ? insight.tasks || [] : [];
            const allBlocked = insight.type === 'blocked' ? insight.tasks || [] : [];
            const allLeftover = insight.type === 'leftover-branches' ? insight.apps || [] : [];
            const recordCount = allApprovals.length + allBlocked.length + allLeftover.length;
            const approvalTasks = allApprovals.slice(0, limit);
            const blockedTasks = allBlocked.slice(0, limit);
            const leftoverApps = allLeftover.slice(0, limit);
            const inPlace = recordCount > 0;
            return (
              <li key={insight.type} className={`rounded-md border p-2.5 ${styles.bg} ${styles.border}`}>
                <div className="flex flex-wrap items-start gap-2">
                  <Icon size={16} aria-hidden="true" className={`mt-0.5 shrink-0 ${styles.iconColor}`} />
                  <div className="min-w-0 flex-1 basis-40 break-words">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-sm font-medium text-port-text">{insight.title}</span>
                      {insight.priority === 'critical' && (
                        <span className="rounded bg-port-error/30 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-port-error">Urgent</span>
                      )}
                      {insight.type === 'health-unavailable'
                        ? <span className="text-xs text-port-warning">Observation failed</span>
                        : <ProvenanceChip {...insightProvenance(insight.type)} />}
                    </div>
                    {insight.description && !inPlace && (
                      <p className="mt-0.5 text-xs text-port-text-muted">{insight.description}</p>
                    )}
                  </div>
                  {insight.recovery && (
                    <button
                      type="button"
                      onClick={() => runRecovery(insight.recovery)}
                      disabled={recoverButton(insight.recovery).disabled}
                      className={`port-btn port-btn-tint ${ROW_BUTTON}`}
                    >
                      {recoverButton(insight.recovery).label}
                    </button>
                  )}
                  {!inPlace && insight.action?.route && (
                    <button
                      type="button"
                      onClick={() => navigate(insight.action.route)}
                      className={`${ROW_BUTTON} border-port-border text-port-text hover:border-port-accent hover:text-port-accent`}
                    >
                      {insight.action.label}
                      <ChevronRight size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>

                {inPlace && (
                  <ul className="mt-2 flex flex-col gap-1.5">
                    {approvalTasks.map(task => (
                      <RecordRow key={task.id}>
                        <span className="min-w-0 flex-1 line-clamp-2 break-words text-xs text-port-text" title={task.description}>{task.description}</span>
                        <button
                          type="button"
                          onClick={() => approveTask(task)}
                          disabled={isApproving(task.id)}
                          aria-label={`Approve ${task.description}`}
                          className={`${ROW_BUTTON} border-port-success/40 bg-port-success/15 text-port-success hover:bg-port-success/25`}
                        >
                          <Check size={12} aria-hidden="true" />
                          {isApproving(task.id) ? 'Approving…' : 'Approve'}
                        </button>
                      </RecordRow>
                    ))}
                    {blockedTasks.map(task => (
                      <RecordRow key={task.id}>
                        <span className="min-w-0 flex-1 line-clamp-2 break-words text-xs text-port-text" title={task.blocker || task.description}>
                          {task.description}
                          {task.blocker && <span className="text-port-text-muted"> — {task.blocker}</span>}
                        </span>
                        <button
                          type="button"
                          onClick={() => unblockTask(task.id, task.taskType)}
                          disabled={isUnblocking(task.id)}
                          aria-label={`${isUnblocking(task.id) ? 'Unblocking…' : 'Unblock'} ${task.description}`}
                          className={`${ROW_BUTTON} border-port-success/40 bg-port-success/15 text-port-success hover:bg-port-success/25`}
                          title="Unblock and move to pending"
                        >
                          <Unlock size={12} aria-hidden="true" />
                          {isUnblocking(task.id) ? 'Unblocking…' : 'Unblock'}
                        </button>
                      </RecordRow>
                    ))}
                    {leftoverApps.map(app => {
                      const button = reconcileButton(app);
                      return (
                        <RecordRow key={app.appId}>
                          <GitBranch size={12} aria-hidden="true" className="shrink-0 text-port-text-muted" />
                          <span className="min-w-0 flex-1 line-clamp-2 break-words text-xs text-port-text" title={app.branches?.join(', ')}>
                            {app.appName} <span className="text-port-text-muted">· {formatBranchSummary(app)}</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => runReconcile(app)}
                            disabled={button.disabled}
                            aria-label={`${button.label} ${app.appName}`}
                            className={`port-btn port-btn-tint ${ROW_BUTTON}`}
                            title={`Queue branch-reconcile for ${app.appName}`}
                          >
                            <Play size={12} aria-hidden="true" />
                            {button.label}
                          </button>
                        </RecordRow>
                      );
                    })}
                  </ul>
                )}
                {recordCount > RECORDS_SHOWN && (
                  <button
                    type="button"
                    aria-expanded={Boolean(expanded[insight.type])}
                    onClick={() => setExpanded(prev => ({ ...prev, [insight.type]: !prev[insight.type] }))}
                    className="mt-1.5 inline-flex min-h-8 items-center px-1 text-xs text-port-accent hover:underline pointer-coarse:min-h-11"
                  >
                    {expanded[insight.type] ? 'Show fewer' : `Show ${recordCount - RECORDS_SHOWN} more`}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </DashboardPanel>
  );
}
