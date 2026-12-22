/**
 * Point saved run-order dependencies on the retired `branch-cleanup` task at
 * `branch-reconcile`.
 *
 * Migration 274 merged the two tasks but left `runAfter` and `suggestedAfter`
 * alone, and the scheduler silently skips a dependency that names no task.
 * Only the lists change; 274 owns the task configs. Idempotent.
 */

import { renameScheduledTaskDependencies } from '../lib/renameScheduledTaskType.js';

export default {
  async up({ rootDir }) {
    return renameScheduledTaskDependencies({ rootDir, from: 'branch-cleanup', to: 'branch-reconcile' });
  },
};
