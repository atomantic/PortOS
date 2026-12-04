import { useMemo } from 'react';
import { Link } from '../../../lib/router/index.js';
import { ListTodo, Plus } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import { runningAgentsByTaskId, withoutSpawningTasks } from '../../../lib/cosSpawnWindow';
import TaskItem from '../tabs/TaskItem';
import DashboardPanel, { PanelEmpty } from './DashboardPanel';

// Enough rows to read what is next without turning the panel into the Tasks
// tab; the rest is one click away with the full editor and reordering.
const ROWS_PER_QUEUE = 6;

function QueueGroup({ label, tasks, total, isSystem, rowProps }) {
  if (!total) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="px-1 font-mono text-[11px] uppercase tracking-[0.12em] text-port-text-muted">
        {label} <span className="tabular-nums">({total})</span>
      </h3>
      {tasks.map(task => <TaskItem key={task.id} task={task} isSystem={isSystem} {...rowProps} />)}
      {total > tasks.length && (
        <Link to="/cos/tasks" className="px-1 text-xs text-port-accent hover:underline">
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
export default function QueuePanel({ tasks, tasksError, onRetryTasks, agents, onRefresh, onTaskUnblocked, onTaskDeleted, providers, providersLoaded, apps, durations }) {
  const runningByTaskId = useMemo(() => runningAgentsByTaskId(agents), [agents]);
  const userPending = useMemo(() => withoutSpawningTasks(tasks.user?.grouped?.pending, runningByTaskId), [tasks.user?.grouped?.pending, runningByTaskId]);
  const systemPending = useMemo(() => withoutSpawningTasks(tasks.cos?.grouped?.pending, runningByTaskId), [tasks.cos?.grouped?.pending, runningByTaskId]);
  const loading = tasks.user == null || tasks.cos == null;
  const total = userPending.length + systemPending.length;
  const rowProps = { onRefresh, onTaskUnblocked, onTaskDeleted, providers, providersLoaded, durations, apps };

  return (
    <DashboardPanel
      id="queue"
      code="Q2"
      title="Task queue"
      icon={ListTodo}
      meta={loading ? undefined : `${total} queued`}
      to="/cos/tasks"
      toLabel="All tasks"
      actions={(
        <Link
          to="/cos/tasks?new=task"
          aria-label="Add a task"
          title="Add a task"
          className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-md text-port-text-muted transition-colors hover:bg-port-accent/10 hover:text-port-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        >
          <Plus size={15} aria-hidden="true" />
        </Link>
      )}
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
    </DashboardPanel>
  );
}
