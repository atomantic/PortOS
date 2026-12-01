import { useEffect, useRef, useState } from 'react';
import { formatDateTime } from '../../../utils/formatters.js';
import { useConfirmDelete } from '../../../hooks/useConfirmDelete.js';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair.jsx';
import useTaskQueueActions from './useTaskQueueActions.js';

const ACTION = 'rounded border border-port-border px-2 py-1 min-h-9 pointer-coarse:min-h-11 text-xs font-medium hover:bg-port-card disabled:opacity-50';

function ImprovementQueuePause({ task, appName, onRefresh, onTaskUnblocked, onTaskDeleted }) {
  const { handleUnblock, handleDelete, unblocking } = useTaskQueueActions({
    task, taskSource: 'internal', onRefresh, onTaskUnblocked, onTaskDeleted,
  });
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const deleteButton = useRef(null);
  const title = task.description?.split('\n', 1)[0].trim() || task.id;
  const until = task.improvementQueuePauseUntil;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-port-warning/30 bg-port-warning/10 p-3 text-sm">
      <p className="min-w-0 flex-1 break-words">
        Improvement queue for {appName} is paused by {title} until <time dateTime={until}>{formatDateTime(until)}</time>.
      </p>
      <button type="button" className={ACTION} onClick={handleUnblock} disabled={unblocking}>
        {unblocking ? 'Resolving…' : 'Resolve'}
      </button>
      {isConfirming(task.id) ? (
        <ConfirmButtonPair prompt="Delete task?" onConfirm={() => confirmDelete(handleDelete)} onCancel={cancelDelete}
          returnFocusRef={deleteButton} responsiveTouchTargets />
      ) : <button type="button" ref={deleteButton} className={ACTION} onClick={() => requestDelete(task.id)} disabled={unblocking}>Delete</button>}
    </div>
  );
}

export default function ImprovementQueuePauses({ tasks, apps, ...actions }) {
  const [, refreshClock] = useState(0);
  const now = Date.now();
  const byApp = new Map();
  for (const task of tasks) {
    const until = task.improvementQueuePauseUntil;
    const appId = task.metadata?.app;
    if (!appId || !(Date.parse(until) > now)) continue;
    const current = byApp.get(appId);
    if (!current || until > current.improvementQueuePauseUntil) byApp.set(appId, task);
  }
  const nextRelease = Math.min(...Array.from(byApp.values(), task => Date.parse(task.improvementQueuePauseUntil)));
  useEffect(() => {
    if (!Number.isFinite(nextRelease)) return;
    // Update presentation at the deadline without fetching the queue.
    const expiry = setTimeout(() => refreshClock(value => value + 1), Math.max(0, nextRelease - Date.now()));
    return () => clearTimeout(expiry);
  }, [nextRelease]);

  if (!byApp.size) return null;
  return <div className="mb-3 space-y-2">
    {Array.from(byApp, ([appId, task]) => <ImprovementQueuePause key={task.id} task={task}
      appName={apps?.find(app => app.id === appId)?.name ?? appId} {...actions} />)}
  </div>;
}
