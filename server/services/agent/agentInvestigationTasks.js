/** Create and deduplicate investigations for failed agent tasks. */

import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { PR_COMPLETIONS, resolvePrCompletion } from '../../lib/prDisposition.js';
import { emitLog } from '../cos/cosEvents.js';
import { addTask, updateTask } from '../cos/cosTaskStore.js';
import {
  INVESTIGATION_CIRCUIT_MAX_CREATIONS,
  INVESTIGATION_HEADLINE_PREFIX,
  INVESTIGATION_TASK_DELIVERY,
  SUPERVISED_INVESTIGATION_DELIVERY,
  LOOP_REASON_PROSE,
  MAX_AUTO_RETRIES_PER_TASK,
  buildInvestigationFingerprint,
  isInvestigationTask,
  resolveInvestigationApproval,
} from '../../lib/investigationTasks.js';
import { investigationCircuitOpen, noteInvestigationFiled, readAllTasksFlat, recentInvestigationCreations } from '../investigationTaskProducer.js';
import { getConfig } from '../cos/cosState.js';
import { redactFailureSnippet } from '../../lib/agent/agentErrorPatterns.js';

// An investigation in any of these states means the failure cause is already
// being tracked — a repeat failure with the same fingerprint is the SAME cause,
// not new work. `completed` is the only terminal status in the task vocabulary
// (see taskParser.js TASK_STATUS_VALUES); everything else — including `challenged`,
// where a task can park for days awaiting user arbitration — stays open, so a
// fresh task is only allowed once the prior cause was actually dealt with.
const OPEN_INVESTIGATION_STATUSES = new Set(['pending', 'in_progress', 'challenged', 'blocked']);

// Find an existing investigation task (user or internal queue) still tracking
// this fingerprint in a non-terminal status. Pure.
function findOpenInvestigationIn(tasks, fingerprint) {
  return tasks.find(t =>
    OPEN_INVESTIGATION_STATUSES.has(t.status) &&
    t.metadata?.investigationFingerprint === fingerprint
  ) || null;
}

/**
 * Create an investigation task in COS-TASKS.md for a failed agent.
 *
 * Guarded two ways (#2615): a durable fingerprint dedup (one open investigation
 * per failure cause — returns the existing task when it fires) and a rolling
 * circuit breaker (returns null when open). See maybeCreateInvestigationTask
 * for the meta-cascade guard.
 *
 * Serialized on a module-level promise tail: a failure storm fires several
 * concurrent finalize chains, and without the tail two same-fingerprint creates
 * can both pass the fingerprint scan (and both read a below-cap circuit) before
 * either addTask lands — the exact TOCTOU the guards exist to close. Each
 * caller still sees its own result/rejection; the tail itself never poisons.
 */
const queueInvestigationCreation = createFileWriteQueue();

export function createInvestigationTask(agentId, originalTask, errorAnalysis, options = {}) {
  return queueInvestigationCreation(() => doCreateInvestigationTask(agentId, originalTask, errorAnalysis, options));
}

function formatProviderModelAttribution(analysis, options = {}) {
  const providerId = typeof analysis?.providerId === 'string' && analysis.providerId.trim()
    ? analysis.providerId.trim()
    : typeof options?.providerId === 'string' && options.providerId.trim()
      ? options.providerId.trim()
      : null;
  const model = typeof analysis?.affectedModel === 'string' && analysis.affectedModel.trim()
    ? analysis.affectedModel.trim()
    : typeof analysis?.configuredModel === 'string' && analysis.configuredModel.trim()
      ? analysis.configuredModel.trim()
      : typeof options?.model === 'string' && options.model.trim()
        ? options.model.trim()
        : null;
  const raw = providerId && model
    ? (model.startsWith(`${providerId}/`) ? model : `${providerId}/${model}`)
    : (model || providerId || null);
  return raw ? (redactFailureSnippet(raw) || raw) : null;
}

async function doCreateInvestigationTask(agentId, originalTask, errorAnalysis, options) {
  const analysis = errorAnalysis || {};
  const category = analysis.category || 'unknown';
  const rawMessage = analysis.message || 'Agent failed with an unrecognized error';
  const modelAttribution = formatProviderModelAttribution(analysis, options);

  // Durable-fingerprint dedup: one open investigation per failure cause.
  const fingerprint = buildInvestigationFingerprint(originalTask, analysis);
  const allTasks = await readAllTasksFlat();
  const existing = findOpenInvestigationIn(allTasks, fingerprint);
  if (existing) {
    emitLog('info', `⏭️ Skipping duplicate investigation for ${fingerprint}: ${existing.id} is still ${existing.status}`, {
      agentId, taskId: originalTask.id, fingerprint, existingTaskId: existing.id, existingStatus: existing.status
    });
    // Union this failure's task id into the surviving investigation — both in
    // metadata AND appended to the human/agent-facing body — so the record
    // names EVERY task blocked on this cause: resolving it should unblock all
    // of them, not just the first one mentioned in "What unblocks".
    const affected = Array.isArray(existing.metadata?.affectedTasks) ? existing.metadata.affectedTasks : [];
    if (originalTask.id && !affected.includes(originalTask.id)) {
      const updated = await updateTask(existing.id, {
        description: `${existing.description}\n- Also blocks task \`${originalTask.id}\` (same cause; agent \`${agentId}\`).`,
        metadata: { affectedTasks: [...affected, originalTask.id] }
      }, 'internal', ...(options.expectedSourceTask ? [{ expectedSourceTask: options.expectedSourceTask }] : []));
      if (updated?.error || updated?.statusChanged) return null;
    }
    return existing;
  }

  // Rolling circuit breaker: cap creations per window across all producers.
  const now = Date.now();
  if (investigationCircuitOpen(now)) {
    emitLog('warn', `🔌 Investigation circuit OPEN — ${INVESTIGATION_CIRCUIT_MAX_CREATIONS} investigations created within the last hour; suppressing task for ${fingerprint}`, {
      agentId, taskId: originalTask.id, fingerprint
    });
    return null;
  }

  // Auto-approved unless this failure is a LOOP (#3714) — an isolated agent
  // failure is exactly the work CoS is meant to diagnose for itself. The pure
  // policy is called directly (rather than via `resolveAutoInvestigationApproval`)
  // so the backlog already read for the dedup scan above serves both.
  let { approvalRequired, loopReason, approvalReason } = resolveInvestigationApproval({
    fingerprint, tasks: allTasks, recentCreations: recentInvestigationCreations(now), now
  });
  // The blocked-system watcher owns durable backoff; a repeat failure must not
  // allocate another blocked task asking the user to supervise machine recovery.
  const systemRecovery = analysis.blockedSystemRecovery === true;
  if (systemRecovery && approvalRequired) return null;
  if (systemRecovery) {
    // Missing configuration never grants unattended system-repair execution.
    // Circuit and repeat-failure refusals above remain independent boundaries.
    const config = await getConfig().catch(() => null);
    if (config?.autoApproveInvestigations !== true) {
      approvalRequired = true;
      approvalReason = 'system-investigation-approval-required';
    }
  }
  let targetInstanceId;
  if (systemRecovery) {
    const { getInstanceId, UNKNOWN_INSTANCE_ID } = await import('../instanceIdentity.js');
    targetInstanceId = await getInstanceId();
    if (!targetInstanceId || targetInstanceId === UNKNOWN_INSTANCE_ID) return null;
  }

  // Every interpolated free-text field is redacted before it lands in the body —
  // this task is human-facing and may sync across federated peers, so no
  // hostnames/paths/IPs/PII/secrets from the live instance may leak in. `message`
  // for the `unknown` category is a raw agent output line, so it needs the same
  // scrub as the snippet — not just the snippet/description fields.
  const message = redactFailureSnippet(rawMessage) || rawMessage;
  const snippet = redactFailureSnippet(analysis.snippet || analysis.details || rawMessage);
  const originalDesc = redactFailureSnippet((originalTask.description || '').substring(0, 160)) || '(no description)';

  // Prefer the pattern's category-specific escalation prose; fall back to the
  // generic suggestedFix so uncustomized categories still read as an action.
  const remedy = analysis.escalation
    || analysis.suggestedFix
    || 'Review the agent output, decide whether to fix the underlying config/code and retry, or close the task.';

  // The body addresses whoever will actually act on this task: an unattended
  // investigation agent in the default (auto-approved) case, the single PortOS
  // user in the held case. Same remedy prose either way — only the framing, the
  // held-reason section, and the "what unblocks" consequence differ.
  const actionBlock = approvalRequired
    ? [
        `## What to approve\n${remedy}`,
        `## Why this is held for you\n${LOOP_REASON_PROSE[loopReason] || 'Auto-approve investigations is disabled or unavailable on this instance. Approve this scoped investigation before it can run.'}`
      ].join('\n\n')
    : systemRecovery
      ? `## What to do\nResolve the affected work and investigate its root cause. Repair demonstrated code defects with regression tests, required PR review, CI and merge delivery; reuse an active fix rather than duplicate it. Record external permission or transient causes accurately without inventing a code defect. Preserve original work, approvals and retry/spawn budgets. Do not requeue or mark the original task complete by hand.\n\n${remedy}`
      : `## What to do\nNo approval needed — this investigation runs unattended. Diagnose the failure above, apply the fix, and leave the task's findings in your summary. Do NOT un-block the original task by hand; completing this one does it.\n\n${remedy}`;

  // Completing this task revives every blocked task in `affectedTasks`
  // automatically (investigationRetry.js), so nobody has to go find them.
  const unblocks = systemRecovery
    ? `This investigation does not refund or reset task \`${originalTask.id}\` budgets. Its existing delivery verifier may settle proven completion; unfinished work remains stopped under its existing limits. Report the actual remaining work or user-owned decision.`
    : `${approvalRequired ? 'Approving and applying' : 'Applying'} the fix and completing this task automatically retries the original task \`${originalTask.id}\`; it will resume: ${originalDesc}. If the same cause blocks it again after ${MAX_AUTO_RETRIES_PER_TASK} automatic retries, it stays blocked for you.`;

  // The fingerprint rides in the headline so addTask's first-line dedup —
  // which sees no `metadata.app` on investigation tasks — tracks fingerprint
  // identity exactly: identical messages from different apps OR different
  // task kinds/categories can never falsely collapse into one task, and
  // same-fingerprint repeats are already caught by the scan above. The app
  // is deliberately NOT passed as `app` to addTask, which would change
  // workspace routing for the investigation agent.
  const description = `${INVESTIGATION_HEADLINE_PREFIX} [${fingerprint}]: ${message}

## What happened
Agent \`${agentId}\` failed while working on task \`${originalTask.id}\` (${originalDesc}).
- **Classification**: ${category} — ${message}
- **Provider/model**: ${modelAttribution || 'not attributed'}
${snippet ? `- **Failure snippet (redacted)**:\n  > ${snippet}` : '- **Failure snippet**: (none captured)'}

${actionBlock}

## What unblocks
${unblocks}`;

  const investigationTask = await addTask({
    ...(systemRecovery ? SUPERVISED_INVESTIGATION_DELIVERY : INVESTIGATION_TASK_DELIVERY),
    ...(systemRecovery && { targetInstanceId, metadata: { preserveOriginalBudget: true, blockedSystemRecovery: true } }),
    description,
    priority: 'HIGH',
    context: `Auto-generated from agent ${agentId} failure`,
    approvalRequired,
    isInvestigation: true, // Meta-cascade guard marker (#2615)
    investigationFingerprint: fingerprint,
    // Durable record of WHY this stopped for a human (null when it ran
    // unattended) — readable from the queue without re-deriving the verdict.
    approvalReason,
    affectedTasks: [originalTask.id] // later same-fingerprint failures union in
  }, 'internal', ...(options.expectedSourceTask ? [{ expectedSourceTask: options.expectedSourceTask }] : []));

  if (investigationTask?.error || !investigationTask?.id) return null;

  // Count only genuine creations against the circuit — addTask's own
  // description-level dedup returning an existing task is not a new creation.
  if (!investigationTask.duplicate) noteInvestigationFiled(now);

  emitLog('info', `Created investigation task ${investigationTask.id} for failed agent ${agentId} — ${approvalRequired ? `held for approval (${loopReason || approvalReason})` : 'auto-approved'}`, {
    agentId,
    taskId: investigationTask.id,
    errorCategory: category,
    approvalRequired,
    loopReason
  });

  return investigationTask;
}

// Error categories where LLM API access is blocked or denied — spawning an
// investigation agent would fail for the same reason, so skip it.
export const API_ACCESS_ERROR_CATEGORIES = new Set([
  'auth-error',
  'forbidden',
  'usage-limit',
]);

export async function maybeCreateInvestigationTask(agentId, task, analysis) {
  // The original cleanup receipt and bounded review task already own this
  // failure. Investigation would allocate another task and fresh spawn budget.
  if (task?.metadata?.recoveryOrigin?.subsystem === 'repository-cleanup') {
    emitLog('info', 'Cleanup recovery failure retained by its existing owner', { agentId, taskId: task.id, category: analysis?.category });
    return;
  }
  if (resolvePrCompletion(task?.metadata) === PR_COMPLETIONS.LEAVE_OPEN) {
    emitLog('warn', `Review-only task ${task.id} needs attention; automatic investigation suppressed`, { agentId, taskId: task.id });
    return;
  }
  if (API_ACCESS_ERROR_CATEGORIES.has(analysis?.category)) {
    emitLog('debug', `⏭️ Skipping investigation task for ${task.id}: API access error (${analysis.category})`, { agentId, taskId: task.id, category: analysis.category });
    return;
  }
  // Meta-cascade guard (#2615): a failed investigation task must never spawn an
  // investigation of the investigation. isInvestigationTask prefers the durable
  // metadata marker (isTruthyMeta covers the markdown round-trip, where boolean
  // metadata comes back as the string 'true') and falls back to the legacy
  // headline shape for tasks persisted before the marker existed.
  if (isInvestigationTask(task)) {
    emitLog('info', `⏭️ Skipping meta-investigation for ${task.id}: failed task is itself an investigation`, { agentId, taskId: task.id, category: analysis?.category });
    return;
  }
  await createInvestigationTask(agentId, task, analysis).catch(err => {
    emitLog('warn', `Failed to create investigation task: ${err.message}`, { agentId, taskId: task.id, category: analysis?.category });
  });
}
