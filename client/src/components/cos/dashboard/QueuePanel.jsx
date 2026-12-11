import { useMemo } from 'react';
import { Link } from '../../../lib/router/index.js';
import { ListTodo, Plus } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import { createTaskQueueContext, pendingSectionTasks } from '../tabs/taskQueueSection';
import TaskItem from '../tabs/TaskItem';
import DashboardPanel, { PanelEmpty } from './DashboardPanel';

// Enough rows to read what is next without turning the panel into the Tasks
// tab; the rest is one click away with the full editor and reordering.
const ROWS_PER_QUEUE = 4;

function QueueGroup({ label, tasks, total, isSystem, rowProps }) {
  if (!total) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="px-1 font-mono text-[11px] uppercase tracking-[0.12em] text-port-text-muted">
        {label} <span className="tabular-nums">({total})</span>
      </h3>
      {tasks.map(task => <TaskItem key={task.id} task={task} isSystem={isSystem} {...rowProps} />)}
      {total > tasks.length && (
        <Link to="/cos/tasks" className="inline-flex min-h-9 items-center px-1 text-xs text-port-accent hover:underline pointer-coarse:min-h-11">
          +{total - tasks.length} more in Tasks
        </Link>
      )}
    </div>
  );
}

/**
 * What CoS will start next: the pending user and system queues, settled against
 * the live agent list the same way the stat tiles are, so a task mid-spawn is
 * shown once, as a running agent, not also as queued.
 */
export default function QueuePanel({ tasks, tasksError, onRetryTasks, agents, agentsLoaded = true, agentsError = null, identity = null, onRefresh, onTaskUnblocked, onTaskDeleted, providers, providersLoaded, apps, durations }) {
  const queueCtx = useMemo(() => createTaskQueueContext({ agents, agentsLoaded, agentsError, identity }), [agents, agentsLoaded, agentsError, identity]);
  const userPending = useMemo(() => pendingSectionTasks(tasks.user?.tasks, queueCtx), [tasks.user?.tasks, queueCtx]);
  const systemPending = useMemo(() => pendingSectionTasks(tasks.cos?.tasks, queueCtx), [tasks.cos?.tasks, queueCtx]);
  const loading = tasks.user == null || tasks.cos == null;
  const total = userPending.length + systemPending.length;
  const rowProps = { onRefresh, onTaskUnblocked, onTaskDeleted, providers, providersLoaded, durations, apps };

  return (
    <DashboardPanel
      id="queue"
      code="Q2"
      title="Queue"
      icon={ListTodo}
      meta={loading ? undefined : `${total} queued`}
      to="/cos/tasks"
      toLabel="All tasks"
      bodyClassName="p-2"
    >
      {tasksError && <ListLoadError what="the task queue" error={tasksError} onRetry={onRetryTasks} className="mb-2" />}
      {loading && !tasksError && <PanelEmpty>Loading the queue…</PanelEmpty>}
      {!loading && total === 0 && <PanelEmpty>The queue is empty.</PanelEmpty>}
      {!loading && total > 0 && (
        <div className="flex flex-col gap-3">
          <QueueGroup label="Your tasks" tasks={userPending.slice(0, ROWS_PER_QUEUE)} total={userPending.length} rowProps={rowProps} />
          <QueueGroup label="System tasks" tasks={systemPending.slice(0, ROWS_PER_QUEUE)} total={systemPending.length} isSystem rowProps={rowProps} />
        </div>
      )}
      {!loading && (
        <Link
          to="/cos/tasks?new=task"
          className="mt-2 inline-flex min-h-9 items-center gap-1 rounded-md px-1 text-xs text-port-accent hover:underline pointer-coarse:min-h-11"
        >
          <Plus size={13} aria-hidden="true" />
          Add a task
        </Link>
      )}
    </DashboardPanel>
  );
}
