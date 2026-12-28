/**
 * Clock slots that a `runAfter` dependency blocked.
 *
 * A cron slot is due only during its own minute and a missed one is never
 * replayed. A slot refused by a running dependency is an exception:
 * `heldSlotAt` on that scope's execution record keeps it due until the
 * dependencies finish or the task's next slot replaces it. A clock drain whose
 * next hop is refused holds the slot that started it the same way. Provisional
 * scheduled claim preflight also uses the held slot so a late CPU hold or an
 * interrupted process during preflight cannot consume the occurrence. Once the
 * planner commits the clock, a failed task save misses the occurrence rather
 * than replaying an issued claim.
 */

import { shouldContinuePerpetualDrain, shouldRunTask } from '../taskScheduleEvaluator.js';
import { ensureExecutionRecord, resolveExecutionRecord, updateSchedule } from '../taskScheduleStore.js';

/**
 * Hold the refused slot of each `{ taskType, appId }` scope. Readiness is
 * checked again inside the write, so a slot is not held for a schedule that was
 * edited after the caller read it.
 */
export async function holdBlockedSlots(scopes, { now, hasActiveTask }) {
  return updateSchedule(async (schedule) => {
    let changed = false;
    for (const { taskType, appId, continuing } of scopes) {
      const evaluate = continuing ? shouldContinuePerpetualDrain : shouldRunTask;
      const { blockedSlotAt } = await evaluate(taskType, appId, { schedule, now, hasActiveTask });
      if (!blockedSlotAt) continue;
      ensureExecutionRecord(schedule, taskType, appId).heldSlotAt = blockedSlotAt;
      changed = true;
    }
    return { result: changed, changed };
  });
}

/**
 * Close the slots one queueing pass has spent. `released` slots had their turn,
 * so they are not tried again. A `skipped` dispatch found nothing to run or was
 * refused, which finishes the slot for the tasks that depend on it.
 */
export async function settleCheckedSlots({ released, skipped }, now) {
  return updateSchedule(async (schedule) => {
    let changed = false;
    for (const { taskType, appId, heldSlotAt } of released) {
      const record = resolveExecutionRecord(schedule, taskType, appId);
      if (record?.heldSlotAt !== heldSlotAt) continue;
      delete record.heldSlotAt;
      changed = true;
    }
    for (const { taskType, appId } of skipped) {
      ensureExecutionRecord(schedule, taskType, appId).lastSkipAt = new Date(now).toISOString();
      changed = true;
    }
    return { result: changed, changed };
  });
}
