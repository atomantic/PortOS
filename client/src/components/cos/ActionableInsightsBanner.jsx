import { useState } from 'react';
import { Link, useNavigate } from '../../lib/router/index.js';
import {
  AlertCircle,
  AlertTriangle,
  XCircle,
  Brain,
  ListTodo,
  MessageSquare,
  HardDrive,
  ChevronRight,
  ChevronDown,
  X,
  Zap,
  Unlock,
  GitBranch,
  Play
} from '../icons';
import useInsightActions from './useInsightActions';
import ProvenanceChip from '../ui/ProvenanceChip';
import { timeAgo } from '../../lib/formatters';

// One app's leftover branches as a single line — "4 branches · 3 NEEDS_PR · 1
// MERGED". Busiest state first so the row reads the same across refreshes.
export const formatBranchSummary = ({ leftoverCount, states }) => [
  `${leftoverCount} branch${leftoverCount === 1 ? '' : 'es'}`,
  ...Object.entries(states || {})
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([state, count]) => `${count} ${state}`),
].join(' · ');

// The chip answers "why am I seeing this?" the same way the health
// surfaces do — but the honesty distinction the feature exists to enforce
// means the level must match how each insight was actually derived. Most insight
// types are direct counts read off records (N tasks awaiting approval, N blocked,
// N health issues) → data-backed. Only auto-skipped task types lean on
// success-rate statistics → inferred.
const INFERRED_INSIGHT_TYPES = new Set(['learning']);

const DATA_BACKED_PROVENANCE = {
  level: 'data-backed',
  explainer:
    'Surfaced by your Chief of Staff from a live count of your own records — pending approvals, blocked tasks, health issues, your queue — then prioritized. The underlying number is read straight off your data, not modeled.',
  whatWouldChange:
    'Clearing the underlying items — approving, unblocking, resolving — updates or removes this on the next evaluation.',
};

const INFERRED_PROVENANCE = {
  level: 'inferred',
  explainer:
    'Surfaced by your Chief of Staff from statistical patterns in your task history — success rates by task type — not a value you set or a direct count.',
  whatWouldChange:
    'As more task runs accumulate and those success rates shift, this recommendation is recomputed or drops away.',
};

export const insightProvenance = (type) =>
  INFERRED_INSIGHT_TYPES.has(type) ? INFERRED_PROVENANCE : DATA_BACKED_PROVENANCE;

export const INSIGHT_ICONS = {
  AlertCircle,
  AlertTriangle,
  XCircle,
  Brain,
  ListTodo,
  MessageSquare,
  HardDrive
};

export const INSIGHT_PRIORITY_STYLES = {
  critical: {
    bg: 'bg-linear-to-r from-port-error/20 to-port-error/5',
    border: 'border-port-error/50',
    iconColor: 'text-port-error',
    pulse: true
  },
  high: {
    bg: 'bg-linear-to-r from-port-warning/20 to-port-warning/5',
    border: 'border-port-warning/50',
    iconColor: 'text-port-warning',
    pulse: false
  },
  medium: {
    bg: 'bg-linear-to-r from-port-accent/15 to-port-accent/5',
    border: 'border-port-accent/30',
    iconColor: 'text-port-accent',
    pulse: false
  },
  low: {
    bg: 'bg-port-card',
    border: 'border-port-border',
    iconColor: 'text-port-text-muted',
    pulse: false
  },
  info: {
    bg: 'bg-port-card/50',
    border: 'border-port-border/50',
    iconColor: 'text-port-text-subtle',
    pulse: false
  }
};

// `ChiefOfStaff.fetchData` now owns the actionable-insights fetch and passes the
// result down as `insights`, so this banner is presentational — it holds only
// dismiss/expand UI state. Every parent trigger that refetches CoS data (task
// mutations, socket-driven changes, health checks, the 30s poll) refreshes the
// banner for free, and the unblock path calls `onRefresh` up instead of owning
// its own poll. `insights` is null until the first parent fetch resolves; the
// parent preserves the last-good array across transient fetch failures.
export default function ActionableInsightsBanner({ insights, onTaskUnblocked, onRefresh }) {
  const [dismissed, setDismissed] = useState([]);
  const [expanded, setExpanded] = useState({});
  const navigate = useNavigate();
  const { isApproving, isUnblocking, reconcileButton, recoverButton, runRecovery, approveTask: handleApproveTask, runReconcile: handleRunReconcile, unblockTask: handleUnblockTask } = useInsightActions({ onTaskUnblocked, onRefresh });

  const handleDismiss = (type) => {
    setDismissed(prev => [...prev, type]);
  };

  const handleAction = (insight) => {
    if (insight.type === 'approval' && insight.tasks?.[0]) {
      handleApproveTask(insight.tasks[0]);
      return;
    }
    if (insight.recovery) {
      runRecovery(insight.recovery);
      return;
    }
    // For blocked insights, toggle expand to show individual tasks
    if (insight.type === 'blocked' && insight.tasks?.length > 0) {
      setExpanded(prev => ({ ...prev, [insight.type]: !prev[insight.type] }));
      return;
    }
    // Leftover branches: one app can be reconciled straight from the banner;
    // several have to be named first, because "Run Now" is per-app and the
    // operator can't pick one they were never shown.
    if (insight.type === 'leftover-branches' && insight.apps?.length > 0) {
      if (insight.apps.length === 1) {
        handleRunReconcile(insight.apps[0]);
        return;
      }
      setExpanded(prev => ({ ...prev, [insight.type]: !prev[insight.type] }));
      return;
    }
    if (insight.action?.route) {
      navigate(insight.action.route);
    }
  };

  if (!insights) {
    return null;
  }

  const visibleInsights = insights.filter(i => !dismissed.includes(i.type));

  if (visibleInsights.length === 0) {
    return null;
  }

  const primaryInsight = visibleInsights[0];
  const remainingCount = visibleInsights.length - 1;

  const styles = INSIGHT_PRIORITY_STYLES[primaryInsight.priority] || INSIGHT_PRIORITY_STYLES.info;
  const Icon = INSIGHT_ICONS[primaryInsight.icon] || AlertCircle;
  const isExpanded = expanded[primaryInsight.type];
  const hasBlockedTasks = primaryInsight.type === 'blocked' && primaryInsight.tasks?.length > 0;
  const approvalTask = primaryInsight.type === 'approval' ? primaryInsight.tasks?.[0] : null;
  const leftoverApps = primaryInsight.type === 'leftover-branches' ? (primaryInsight.apps || []) : [];
  // One app is actionable from the card itself; several have to be listed first.
  const singleLeftoverApp = leftoverApps.length === 1 ? leftoverApps[0] : null;
  const expandsLeftoverApps = leftoverApps.length > 1;
  const expandsInPlace = hasBlockedTasks || expandsLeftoverApps;
  const primaryButton = approvalTask && isApproving(approvalTask.id)
    ? { label: 'Approving…', disabled: true }
    : primaryInsight.recovery ? recoverButton(primaryInsight.recovery)
    : singleLeftoverApp ? reconcileButton(singleLeftoverApp)
      : expandsLeftoverApps ? { label: isExpanded ? 'Collapse' : `View ${leftoverApps.length} Apps`, disabled: false }
        : hasBlockedTasks ? { label: isExpanded ? 'Collapse' : 'View Tasks', disabled: false }
          : { label: primaryInsight.action?.label, disabled: false };

  return (
    <div className={`${styles.bg} border ${styles.border} rounded-lg p-3 mb-4 transition-all`}>
      <div className="flex flex-wrap items-start gap-3">
        {/* Icon */}
        <div className={`shrink-0 mt-0.5 ${styles.iconColor} ${styles.pulse ? 'animate-pulse' : ''}`}>
          <Icon size={18} />
        </div>

        {/* Content */}
        <div className="min-w-0 flex-1 basis-40 break-words">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-medium text-port-text text-sm">
              {primaryInsight.title}
            </span>
            {primaryInsight.priority === 'critical' && (
              <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-port-error/30 text-port-error rounded uppercase">
                Urgent
              </span>
            )}
            {primaryInsight.type === 'health-unavailable' ? (
              <span className="text-xs text-port-warning">Observation failed</span>
            ) : <ProvenanceChip {...insightProvenance(primaryInsight.type)} />}
          </div>
          {primaryInsight.description && !isExpanded && (
            <p className="text-xs text-port-text-muted mt-0.5 line-clamp-1">
              {primaryInsight.description}
            </p>
          )}

          {primaryInsight.recovery && (
            <button
              type="button"
              onClick={() => navigate(primaryInsight.action.route)}
              className="mt-1 text-xs text-port-accent underline underline-offset-2 hover:no-underline pointer-coarse:min-h-11"
            >
              {primaryInsight.action.label}
            </button>
          )}

          {/* Expanded blocked tasks list */}
          {hasBlockedTasks && isExpanded && (
            <div className="mt-2 space-y-1.5">
              {primaryInsight.tasks.map(task => (
                <div key={task.id} className="flex items-center gap-2 bg-port-bg/20 rounded px-2 py-1.5">
                  <span className="flex-1 text-xs text-port-text truncate" title={task.description}>
                    {task.description}
                  </span>
                  <button
                    onClick={() => handleUnblockTask(task.id, task.taskType)}
                    disabled={isUnblocking(task.id)}
                    className="flex items-center gap-1 px-2 py-1 text-xs font-medium bg-port-success/20 hover:bg-port-success/30 text-port-success rounded transition-colors shrink-0 min-h-[28px] pointer-coarse:min-h-11 pointer-coarse:px-3 disabled:opacity-50"
                    title="Unblock and move to pending"
                  >
                    <Unlock size={11} />
                    {isUnblocking(task.id) ? 'Unblocking…' : 'Unblock'}
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Expanded per-app leftover branches — names the app, what kind of
              leftovers it holds, and runs branch-reconcile for that app alone. */}
          {expandsLeftoverApps && isExpanded && (
            <div className="mt-2 space-y-1.5">
              {leftoverApps.map(app => (
                <div
                  key={app.appId}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 bg-port-bg/20 rounded px-2 py-1.5"
                  title={app.branches?.length ? `Leftover branches: ${app.branches.join(', ')}` : undefined}
                >
                  <GitBranch size={11} className="shrink-0 text-port-text-subtle" />
                  <span className="text-xs text-port-text truncate">{app.appName}</span>
                  <span className="text-xs text-port-text-subtle shrink-0">{formatBranchSummary(app)}</span>
                  <span className="flex-1 text-xs text-port-text-subtle truncate text-right">
                    last run {timeAgo(app.lastUserReconcileAt)}
                  </span>
                  <button
                    onClick={() => handleRunReconcile(app)}
                    disabled={reconcileButton(app).disabled}
                    className="port-studio-btn port-btn-tint flex items-center gap-1 px-2 py-1 text-xs font-medium rounded shrink-0 min-h-[28px] pointer-coarse:min-h-11 pointer-coarse:px-3 disabled:opacity-50"
                    title={`Queue branch-reconcile for ${app.appName}`}
                  >
                    <Play size={11} />
                    {reconcileButton(app).label}
                  </button>
                </div>
              ))}
              {primaryInsight.action?.route && (
                <button
                  onClick={() => navigate(primaryInsight.action.route)}
                  className="text-xs text-port-text-subtle hover:text-port-text underline"
                >
                  Open the branch-reconcile schedule
                </button>
              )}
            </div>
          )}

          {/* Additional insights indicator */}
          {remainingCount > 0 && (
            <Link to="/cos/dashboard" className="mt-1.5 inline-flex items-center gap-1 text-xs text-port-accent hover:underline pointer-coarse:min-h-11">
              <Zap size={10} aria-hidden="true" className="shrink-0" />
              <span>+{remainingCount} more action{remainingCount > 1 ? 's' : ''} available</span>
            </Link>
          )}
        </div>

        {/* Actions */}
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {primaryInsight.action && (
            <button
              type="button"
              onClick={() => handleAction(primaryInsight)}
              aria-expanded={expandsInPlace ? Boolean(isExpanded) : undefined}
              disabled={primaryButton.disabled}
              className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-port-text/10 hover:bg-port-text/20 text-port-text rounded transition-colors min-h-[32px] pointer-coarse:min-h-11 pointer-coarse:px-3 disabled:opacity-50"
            >
              {primaryButton.label}
              {expandsInPlace
                ? (isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />)
                : !approvalTask && <ChevronRight size={12} />
              }
            </button>
          )}
          <button
            onClick={() => handleDismiss(primaryInsight.type)}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 text-port-text-subtle hover:text-port-text hover:bg-port-text/5 rounded transition-colors"
            title="Dismiss" aria-label="Dismiss"
          >
            <X size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
