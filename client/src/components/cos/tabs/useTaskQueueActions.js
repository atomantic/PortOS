import { useState } from 'react';
import toast from '../../ui/Toast';
import { deleteCosTask, updateCosTask } from '../../../services/apiAgents.js';

export default function useTaskQueueActions({ task, taskSource, onRefresh, onTaskUnblocked, onTaskDeleted }) {
  const [unblocking, setUnblocking] = useState(false);

  const handleStatusChange = async (newStatus, blockedReason = '', successMessage = `Task marked as ${newStatus}`) => {
    const updates = { status: newStatus, type: taskSource };
    if (newStatus === 'blocked' && blockedReason) updates.blockedReason = blockedReason;
    const result = await updateCosTask(task.id, updates, { silent: true }).catch(err => { toast.error(err.message); return null; });
    if (!result) return false;
    toast.success(successMessage);
    if (task.status === 'blocked' && newStatus === 'pending') onTaskUnblocked?.(task.id);
    onRefresh();
    return true;
  };

  const handleUnblock = async () => {
    setUnblocking(true);
    await handleStatusChange('pending', '', 'Task unblocked and moved to pending');
    setUnblocking(false);
  };

  // The tasks:changed event refreshes a successful optimistic deletion. On
  // failure refresh immediately to restore the row.
  const handleDelete = async () => {
    onTaskDeleted?.(task.id, taskSource);
    const result = await deleteCosTask(task.id, taskSource, { silent: true }).catch(err => { toast.error(err.message); return null; });
    if (!result) {
      onRefresh();
      return;
    }
    toast.success('Task deleted');
  };

  return { handleStatusChange, handleUnblock, handleDelete, unblocking };
}
