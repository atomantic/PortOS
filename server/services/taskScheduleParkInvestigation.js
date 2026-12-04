/**
 * Failure-park investigation: when a scheduled task type auto-parks on an
 * install with Auto-approve investigations on, file an investigation for the
 * repeated failure, and unpark that exact park once the investigation completes
 * so the schedule resumes on the fix.
 *
 * The park itself stays the brake. Only a verified, running repair releases
 * it. The investigation's own run must report a delivered change
 * (`taskOutcome.status` `completed`); a diagnosis, a no-change result or a
 * hand-ticked task leaves the park and its notification for the user's Unpark.
 * The fix is identified by forge evidence, never by branch position: the
 * investigating run's own branch must have a PR merged into this install's
 * repository default branch during the run, integrated in the fetched default
 * branch. That merge commit is recorded on the park, and the park is released
 * once the running process's boot commit contains it. Missing or foreign
 * evidence leaves the park for the user.
 * A release covers only the park the investigation was filed for; a re-park
 * files a same-fingerprint investigation, which the shared approval policy holds.
 */

import { emitLog } from './cos/cosEvents.js';
import { execGit } from '../lib/execGit.js';
import { PATHS } from '../lib/fileUtils.js';
import { getBootCommit } from './installState.js';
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
A delivered fix unparks \`${taskType}\` (${appId || 'global'}) once this install runs it, so it resumes on its schedule. A finding without a change leaves it parked for the user. If it parks again for the same cause, the next investigation waits for the user.`;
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
 * The investigation's latest completed run when it delivered a verified change,
 * else null. A no-change or blocked outcome is a diagnosis, not a repair. Pure.
 */
export function investigationDeliveredFix(task, agents) {
  const runs = Object.values(agents || {}).filter(agent => agent?.taskId === task?.id && agent.status === 'completed');
  const latest = runs.sort((a, b) => String(a.completedAt || '').localeCompare(String(b.completedAt || ''))).at(-1);
  return latest?.result?.success === true && latest.result.taskOutcome?.status === 'completed' ? latest : null;
}

const SHA = /^[a-f0-9]{40}$/;

async function containsCommit(ancestor, descendant) {
  if (!SHA.test(ancestor || '') || !SHA.test(descendant || '')) return false;
  const result = await execGit(['merge-base', '--is-ancestor', ancestor, descendant], PATHS.root, { ignoreExitCode: true });
  return result.exitCode === 0;
}

/**
 * The merge commit of the PR the investigating run delivered, verified on the
 * forge for this install's repository and default branch and integrated in the
 * fetched default branch; null when any of that cannot be shown.
 */
export async function verifiedFixMergeCommit(agent) {
  const meta = agent?.metadata || {};
  const branch = meta.worktreeBranch;
  const startedAt = Date.parse(agent?.startedAt);
  if (typeof branch !== 'string' || !/^[\w./-]+$/.test(branch) || branch.includes('..') || !Number.isFinite(startedAt)) return null;
  const { getOriginInfo } = await import('../lib/gitRemote.js');
  const origin = await getOriginInfo(PATHS.root);
  if (!origin?.isGithub || !origin.fullName || !origin.owner) return null;
  // The run must have worked in this install's repository, not a managed app or fork.
  if (String(meta.repoIssueUrl || '').toLowerCase() !== `https://${origin.host}/${origin.fullName}/issues`.toLowerCase()) return null;
  const { execGh } = await import('./github/github.js');
  const read = async (endpoint) => JSON.parse(await execGh(['api', '--hostname', origin.host, '--method', 'GET', endpoint], 15000, { cwd: PATHS.root }));
  const [repo, pulls] = await Promise.all([
    read(`repos/${origin.fullName}`),
    read(`repos/${origin.fullName}/pulls?state=closed&per_page=20&head=${encodeURIComponent(`${origin.owner}:${branch}`)}`),
  ]);
  const base = repo?.default_branch;
  if (typeof base !== 'string' || !base || !Array.isArray(pulls)) return null;
  const merged = pulls.filter(pr => pr?.merged_at && Date.parse(pr.merged_at) >= startedAt
    && pr.head?.ref === branch && pr.base?.ref === base
    && String(pr.base?.repo?.full_name || '').toLowerCase() === origin.fullName.toLowerCase()
    && SHA.test(pr.merge_commit_sha || ''));
  // One delivery per run; more than one merged PR from the branch is ambiguous.
  if (merged.length !== 1) return null;
  const mergeCommit = merged[0].merge_commit_sha;
  await execGit(['fetch', '--', 'origin', base], PATHS.root);
  const target = await execGit(['rev-parse', '--verify', `refs/remotes/origin/${base}^{commit}`], PATHS.root);
  return await containsCommit(mergeCommit, target.stdout.trim()) ? mergeCommit : null;
}

/** Release a fix-pending park once the running boot commit contains its fix. */
async function releaseIfRunning(park, fixCommit) {
  if (!await containsCommit(fixCommit, getBootCommit())) return false;
  const { clearTaskTypeFailurePark } = await import('./taskScheduleBackoff.js');
  const cleared = await clearTaskTypeFailurePark(park.taskType, park.appId, { expectedParkedAt: park.parkedAt });
  if (cleared) {
    emitLog('info', `▶️ Unparked ${park.taskType}${park.appId ? ` (app ${park.appId})` : ''} — its investigated fix is running`,
      { taskType: park.taskType, appId: park.appId }, '📅 TaskSchedule');
  }
  return cleared;
}

/**
 * Record the fix for the park a just-completed failure-park investigation was
 * filed for, when its run delivered one, and release the park if this process
 * already runs it. Never throws.
 */
export async function unparkAfterFailureParkInvestigation(task) {
  try {
    const park = failureParkOf(task);
    if (!park || task.status !== 'completed' || !isInvestigationTask(task)
      || task.metadata?.resolution === 'auto-expired') return false;
    const { readAgentsStateForSafetyCheck } = await import('./cos/cosState.js');
    const state = await readAgentsStateForSafetyCheck().catch(() => null);
    const deliveringRun = state?.trusted ? investigationDeliveredFix(task, state.agents) : null;
    if (!deliveringRun) {
      emitLog('info', `⏸️ Investigation ${task.id} completed without a delivered fix — ${park.taskType} stays parked for the user`,
        { taskType: park.taskType, appId: park.appId, taskId: task.id }, '📅 TaskSchedule');
      return false;
    }
    const fixCommit = await verifiedFixMergeCommit(deliveringRun).catch(() => null);
    if (!fixCommit) {
      emitLog('info', `⏸️ Investigation ${task.id} delivered a change without a verified merge into this install's default branch — ${park.taskType} stays parked for the user`,
        { taskType: park.taskType, appId: park.appId, taskId: task.id }, '📅 TaskSchedule');
      return false;
    }
    const { recordTaskTypeFailureParkFix } = await import('./taskScheduleBackoff.js');
    if (!await recordTaskTypeFailureParkFix(park.taskType, park.appId, { parkedAt: park.parkedAt, fixCommit })) return false;
    if (await releaseIfRunning(park, fixCommit)) return true;
    emitLog('info', `⏸️ Investigation ${task.id} delivered a fix — ${park.taskType} unparks after this install updates`,
      { taskType: park.taskType, appId: park.appId, taskId: task.id }, '📅 TaskSchedule');
    return false;
  } catch (err) {
    emitLog('warn', `Unpark after investigation ${task?.id} failed: ${err.message}`, { taskId: task?.id }, '📅 TaskSchedule');
    return false;
  }
}

/**
 * Release every fix-pending park whose fix the running process now contains.
 * The boot commit changes only on restart, so this is a local ancestry check.
 */
export async function sweepFixedFailureParks() {
  const { loadSchedule } = await import('./taskScheduleStore.js');
  const schedule = await loadSchedule();
  const released = [];
  for (const [key, top] of Object.entries(schedule.executions || {})) {
    if (!key.startsWith('task:')) continue;
    const taskType = key.slice('task:'.length);
    for (const [appId, record] of [[null, top], ...Object.entries(top?.perApp || {})]) {
      if (!record?.failureParkedAt || !record.failureParkFixCommit) continue;
      const park = { taskType, appId, parkedAt: record.failureParkedAt };
      if (await releaseIfRunning(park, record.failureParkFixCommit).catch(() => false)) released.push(park);
    }
  }
  return released;
}
