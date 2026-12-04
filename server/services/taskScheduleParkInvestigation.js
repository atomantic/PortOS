/**
 * Failure-park investigation: when a scheduled task type auto-parks on an
 * install with Auto-approve investigations on, file an investigation for the
 * repeated failure, and unpark that exact park once the investigation completes
 * so the schedule resumes on the fix.
 *
 * The park itself stays the brake. Only a verified repair releases it: the
 * investigation's own run must report a delivered change (`taskOutcome.status`
 * `completed`). A diagnosis, a no-change result or a hand-ticked task leaves the
 * park and its notification for the user's Unpark. A release covers only the
 * park the investigation was filed for; a re-park after that files a
 * same-fingerprint investigation, which the shared approval policy holds.
 */

import { emitLog } from './cos/cosEvents.js';
import { investigationFingerprint, isInvestigationTask } from '../lib/investigationTasks.js';

export const FAILURE_PARK_INVESTIGATION_CATEGORY = 'schedule-failure-park';

// An investigation for these stalls on the same missing access as the task.
const NOT_INVESTIGABLE_CATEGORIES = new Set(['auth-error', 'forbidden', 'usage-limit']);
const OPEN_STATUSES = new Set(['pending', 'in_progress', 'challenged', 'blocked']);

/** The dedup key for one task type + scope park. Pure. */
export function failureParkFingerprint(taskType, appId = null) {
  return investigationFingerprint({ category: FAILURE_PARK_INVESTIGATION_CATEGORY, kind: taskType, scope: appId || 'global' });
}

/** The park an investigation task was filed for, or null. Pure. */
export function failureParkOf(task) {
  const park = task?.metadata?.scheduleFailurePark;
  if (!park || typeof park.taskType !== 'string' || !park.taskType || typeof park.parkedAt !== 'string') return null;
  return { taskType: park.taskType, appId: typeof park.appId === 'string' && park.appId ? park.appId : null, parkedAt: park.parkedAt };
}

function describePark(taskType, appId, record) {
  const scope = appId ? `app \`${appId}\`` : 'global scope';
  const category = record.failureParkReason || record.lastErrorCategory || 'unknown';
  return `[Auto] Investigate scheduled task park: ${taskType} (${appId || 'global'})

## What happened
The \`${taskType}\` scheduled task (${scope}) failed ${record.consecutiveFailures} times in a row and auto-parked at ${record.failureParkedAt} (last error category: ${category}). It will not run again until it is unparked.

## What to do
No approval needed — this investigation runs unattended. Read this task type's recent agent runs and their recorded outcomes to find why they kept failing. Fix a demonstrated code defect with a regression test through the normal PR gate. If the cause is configuration, external state or transient, finish without a change and say in your summary what the user must do. Do NOT unpark the task by hand.

## What unblocks
A delivered fix unparks \`${taskType}\` (${appId || 'global'}) so it resumes on its schedule. A finding without a change leaves it parked for the user. If it parks again for the same cause, the next investigation waits for the user.`;
}

/**
 * File the investigation for a park that just happened. No-op unless the
 * install opted into unattended investigations. Never throws.
 */
export async function fileFailureParkInvestigation(taskType, appId, record) {
  try {
    if (!record?.failureParkedAt) return null;
    const category = record.failureParkReason || record.lastErrorCategory;
    if (NOT_INVESTIGABLE_CATEGORIES.has(category)) return null;
    const { getConfig } = await import('./cos/cosState.js');
    const config = await getConfig().catch(() => null);
    if (config?.autoApproveInvestigations !== true) return null;

    const { fileInvestigationTask, readAllTasksFlat } = await import('./investigationTaskProducer.js');
    const fingerprint = failureParkFingerprint(taskType, appId);
    const open = (await readAllTasksFlat()).find(task => OPEN_STATUSES.has(task.status)
      && task.metadata?.investigationFingerprint === fingerprint);
    if (open) return open;

    const { task, approvalRequired, loopReason } = await fileInvestigationTask({
      fingerprint,
      description: describePark(taskType, appId, record),
      priority: 'HIGH',
      context: `Auto-generated from the ${taskType} failure park`,
      metadata: { scheduleFailurePark: { taskType, appId: appId || null, parkedAt: record.failureParkedAt } },
    });
    if (task?.id) {
      emitLog('info', `🔎 Filed investigation ${task.id} for parked ${taskType}${appId ? ` (app ${appId})` : ''}${approvalRequired ? ` — held (${loopReason})` : ''}`,
        { taskType, appId, taskId: task.id }, '📅 TaskSchedule');
    }
    return task || null;
  } catch (err) {
    emitLog('warn', `Failure-park investigation not filed for ${taskType}: ${err.message}`, { taskType, appId }, '📅 TaskSchedule');
    return null;
  }
}

/**
 * Did the investigation's latest completed run deliver a verified change? A
 * no-change or blocked outcome is a diagnosis, not a repair. Pure.
 */
export function investigationDeliveredFix(task, agents) {
  const runs = Object.values(agents || {}).filter(agent => agent?.taskId === task?.id && agent.status === 'completed');
  const latest = runs.sort((a, b) => String(a.completedAt || '').localeCompare(String(b.completedAt || ''))).at(-1);
  return latest?.result?.success === true && latest.result.taskOutcome?.status === 'completed';
}

/**
 * Unpark the scheduled task a just-completed failure-park investigation was
 * filed for, when its run delivered a fix. Releases only that park: a newer
 * park is left alone. Never throws.
 */
export async function unparkAfterFailureParkInvestigation(task) {
  try {
    const park = failureParkOf(task);
    if (!park || task.status !== 'completed' || !isInvestigationTask(task)
      || task.metadata?.resolution === 'auto-expired') return false;
    const { readAgentsStateForSafetyCheck } = await import('./cos/cosState.js');
    const state = await readAgentsStateForSafetyCheck().catch(() => null);
    if (!state?.trusted || !investigationDeliveredFix(task, state.agents)) {
      emitLog('info', `⏸️ Investigation ${task.id} completed without a delivered fix — ${park.taskType} stays parked for the user`,
        { taskType: park.taskType, appId: park.appId, taskId: task.id }, '📅 TaskSchedule');
      return false;
    }
    const { clearTaskTypeFailurePark } = await import('./taskScheduleBackoff.js');
    const cleared = await clearTaskTypeFailurePark(park.taskType, park.appId, { expectedParkedAt: park.parkedAt });
    if (cleared) {
      emitLog('info', `▶️ Investigation ${task.id} completed — unparked ${park.taskType}${park.appId ? ` (app ${park.appId})` : ''}`,
        { taskType: park.taskType, appId: park.appId, taskId: task.id }, '📅 TaskSchedule');
    }
    return cleared;
  } catch (err) {
    emitLog('warn', `Unpark after investigation ${task?.id} failed: ${err.message}`, { taskId: task?.id }, '📅 TaskSchedule');
    return false;
  }
}
