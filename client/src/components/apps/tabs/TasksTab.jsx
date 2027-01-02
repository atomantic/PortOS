import { useCallback, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { RefreshCw, Clock, Activity } from '../../icons';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import TaskAddForm from '../../cos/TaskAddForm';
import { getProviders } from '../../../services/apiProviders.js';
import { getApps, getAppAgents } from '../../../services/apiApps.js';
import { agentPath, queuedTaskPath } from '../../cos/crossLinks.js';
import { isAgentHandoff, isAwaitingGithubCi } from '../../../lib/agentOutcome.js';
import { formatDurationMs, formatTime } from '../../../lib/formatters';
import { taskResultLine, taskTopicLabel } from '../../../lib/agentTaskLabel';

const STATUS_CONFIG = {
  running: { color: 'bg-port-accent', text: 'Running' },
  spawning: { color: 'bg-port-warning', text: 'Spawning' },
  completed: { color: 'bg-port-success', text: 'Completed' },
  failed: { color: 'bg-port-error', text: 'Failed' },
  error: { color: 'bg-port-error', text: 'Error' },
  cancelled: { color: 'bg-gray-500', text: 'Cancelled' }
};


// `completed` only means the process ended; the verdict lives in `result.success`.
function statusFor(agent) {
  if (agent.status === 'completed') {
    if (isAgentHandoff(agent)) return { color: 'bg-gray-500', text: 'Handed off' };
    if (isAwaitingGithubCi(agent)) return { color: 'bg-gray-500', text: 'Waiting for GitHub' };
    if (agent.result?.success === false) return STATUS_CONFIG.failed;
  }
  return STATUS_CONFIG[agent.status] || { color: 'bg-gray-600', text: agent.status };
}

// `cos:agent:updated` is left out: it fires on every output batch and changes nothing this table shows.
const APP_AGENT_EVENTS = ['cos:agent:spawned', 'cos:agent:completed', 'cos:agents:changed'];

const fetchProviders = () => getProviders({ silent: true }).then(d => d?.providers ?? []);
const fetchApps = () => getApps({ silent: true, view: 'picker', includeGit: true }).then(a => (a ?? []).filter(app => app.id !== 'portos-autofixer'));

// Server task-type ids that read as plain words in the Type column; others print as stored.
const TASK_TYPE_LABELS = new Map([['internal', 'System'], ['user', 'Yours']]);

export default function TasksTab({ appId }) {
  // The tab owns its error UI, so the request is silent (no auto-toast).
  const fetchAppAgents = useCallback(
    () => getAppAgents(appId, undefined, { silent: true }).then((result) => ({
      agents: result?.agents ?? [],
      summary: result?.summary ?? {},
    })),
    [appId],
  );
  // Same app rule as GET /api/apps/:id/agents: a run belongs here when its metadata names this app.
  // The changed event has no app, so it always re-reads.
  const matchesEvent = (payload, event) => event === 'cos:agents:changed'
    || payload?.metadata?.app === appId || payload?.metadata?.taskApp === appId;
  const { data, error, refetch } = useSocketResource(fetchAppAgents, {
    namespace: 'cos',
    events: APP_AGENT_EVENTS,
    resourceKey: appId,
    matchesEvent,
    coalesceMs: 400,
  });
  // Only a manual Refresh or Retry disables its button; a background socket read keeps the last rows in place.
  const [reloadingApp, setReloadingApp] = useState(null);
  const reloading = reloadingApp === appId;
  const reload = () => {
    setReloadingApp(appId);
    Promise.resolve(refetch()).finally(() => setReloadingApp(current => (current === appId ? null : current)));
  };
  // The status line after an add, tied to the app it was added for.
  const [added, setAdded] = useState(null);
  const addedLine = added?.appId === appId ? added : null;

  // Pickers for the add-task form: a failed read shows a retry row instead of a
  // form that silently offers no providers or apps.
  const providersResource = useListResource(fetchProviders);
  const appsResource = useListResource(fetchApps);

  if (!data && !error) {
    return <StackedCardsSkeleton label="Loading agent history" cards={2} />;
  }

  const agents = data?.agents ?? [];
  const failed = Boolean(error);
  const summary = data?.summary ?? {};
  const decided = (summary.succeeded || 0) + (summary.failed || 0);
  const successRate = decided > 0 ? `${Math.round(((summary.succeeded || 0) / decided) * 100)}%` : '-';

  return (
    <div className="w-full min-w-0 space-y-4">
      {/* Add Task Form */}
      {providersResource.state === 'error' && (
        <ListLoadError what="providers for the task form" error={providersResource.error} onRetry={providersResource.retry} />
      )}
      {appsResource.state === 'error' && (
        <ListLoadError what="apps for the task form" error={appsResource.error} onRetry={appsResource.retry} />
      )}
      <TaskAddForm
        providers={providersResource.items}
        apps={appsResource.items}
        onTaskAdded={(result) => setAdded({
          appId,
          path: queuedTaskPath(result?.id),
          linkText: result?.id ? 'View task' : 'View tasks',
        })}
        compact
        defaultApp={appId}
      />

      {/* The live region stays mounted so the status is announced when it fills. */}
      <p role="status" className="text-xs text-port-text-muted">
        {addedLine && <>Task added. <Link to={addedLine.path} className="text-port-accent hover:underline pointer-coarse:inline-block pointer-coarse:py-3.5 pointer-coarse:-my-3.5">{addedLine.linkText}</Link></>}
      </p>

      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-white">Recent Agent Tasks</h2>
        <button
          onClick={reload}
          disabled={reloading}
          aria-busy={reloading}
          className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1 disabled:opacity-50"
        >
          <RefreshCw size={14} aria-hidden="true" className={reloading ? 'animate-spin' : ''} /> Refresh
        </button>
      </div>

      {failed && <ListLoadError what="agent history" error={error} onRetry={reload} retrying={reloading} />}
      {(!failed || agents.length > 0) && (<>
      {/* Summary Stats. `available` is absent from older servers, so the scope line needs a number check. */}
      {typeof summary.available === 'number' && (
        <p className="text-xs text-port-text-muted">
          {summary.available > summary.total
            ? `These figures cover the latest ${summary.total} of ${summary.available} runs from the last 14 days`
            : 'Runs from the last 14 days'}
        </p>
      )}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <div className="bg-port-card border border-port-border rounded-lg p-3 text-center">
          <div className="text-2xl font-bold text-white">{summary.total || 0}</div>
          <div className="text-xs text-gray-500">Shown</div>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-3 text-center">
          <div className="text-2xl font-bold text-port-accent">{summary.running || 0}</div>
          <div className="text-xs text-gray-500">Running</div>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-3 text-center">
          <div className="text-2xl font-bold text-port-success">{summary.succeeded || 0}</div>
          <div className="text-xs text-gray-500">Succeeded</div>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-3 text-center">
          <div className="text-2xl font-bold text-port-error">{summary.failed || 0}</div>
          <div className="text-xs text-gray-500">Failed</div>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-3 text-center">
          <div className="text-2xl font-bold text-white">{successRate}</div>
          <div className="text-xs text-gray-500">Success Rate</div>
        </div>
      </div>

      {/* Agent List */}
      {agents.length === 0 ? (
        <div className="bg-port-card border border-port-border rounded-lg p-8 text-center">
          <Activity size={32} className="text-gray-600 mx-auto mb-3" />
          <p className="text-gray-400">No agent tasks found for this app in the last 14 days</p>
        </div>
      ) : (
        <div className="bg-port-card border border-port-border rounded-lg overflow-x-auto">
          <table className="w-full min-w-[40rem] table-fixed text-sm" aria-label="Agent tasks">
            <thead>
              <tr className="border-b border-port-border">
                <th scope="col" className="text-left px-4 py-3 text-xs text-gray-400 uppercase tracking-wide font-medium">Description</th>
                <th scope="col" className="w-28 text-left px-4 py-3 text-xs text-gray-400 uppercase tracking-wide font-medium whitespace-nowrap">Type</th>
                <th scope="col" className="w-32 text-center px-4 py-3 text-xs text-gray-400 uppercase tracking-wide font-medium whitespace-nowrap">Status</th>
                <th scope="col" className="w-28 text-right px-4 py-3 text-xs text-gray-400 uppercase tracking-wide font-medium whitespace-nowrap">Duration</th>
                <th scope="col" className="w-28 text-right px-4 py-3 text-xs text-gray-400 uppercase tracking-wide font-medium whitespace-nowrap">When</th>
              </tr>
            </thead>
            <tbody>
              {agents.map(agent => {
                const statusCfg = statusFor(agent);
                const duration = agent.completedAt && agent.startedAt
                  ? new Date(agent.completedAt) - new Date(agent.startedAt)
                  : null;
                const taskType = agent.metadata?.taskType || agent.metadata?.type || '-';
                const description = taskTopicLabel(agent.metadata?.taskDescription || agent.metadata?.description) || agent.taskId || agent.id;
                const resultLine = taskResultLine(agent.metadata?.taskSummary);

                return (
                  <tr key={agent.id} className="border-b border-port-border/50 hover:bg-white/5">
                    <td className="px-4 py-3 min-w-0">
                      <Link
                        to={agentPath(agent.id)}
                        className="text-gray-300 hover:text-port-accent text-xs line-clamp-2 break-words"
                      >
                        {description}
                      </Link>
                      {resultLine && <div className="text-xs text-gray-500 line-clamp-2 break-words mt-0.5">{resultLine}</div>}
                    </td>
                    <td className="px-4 py-3">
                      <span className="text-xs text-gray-400 font-mono truncate block">{TASK_TYPE_LABELS.get(taskType) ?? taskType}</span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs text-white ${statusCfg.color}`}>
                        {statusCfg.text}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <span className="text-xs text-gray-400 inline-flex items-center justify-end gap-1">
                        <Clock size={12} />
                        {formatDurationMs(duration)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <span className="text-xs text-gray-500">
                        {formatTime(agent.completedAt || agent.startedAt)}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      </>)}
    </div>
  );
}
