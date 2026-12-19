/** Confidence approval, stage preconditions and worktree delivery policy shared by CoS improvement task generators. */

import { existsSync } from 'fs';
import { join } from 'path';
import { PIPELINE_STAGE_BEHAVIOR_FLAGS } from '../../lib/cos/cosTaskMetadata.js';
import { emitLog } from './cosEvents.js';
import { getTaskTypeConfidence } from '../taskLearning.js';
import { classifySafetyKind, requiresSafetyApproval, NO_SIGNATURE_BASIS } from '../taskLearning/safetyKind.js';
import { observePublicActionSignal } from './cosPublicActionSignal.js';
import { resolveAppPrCompletion } from '../../lib/prDisposition.js';
import { applyStageExecution } from '../../lib/pipeline/pipelineStageExecution.js';
import { isTruthyMeta, isFalsyMeta } from '../../lib/metadataFlags.js';

export function isConfiguredApprovalRequired(metadata) {
  return metadata?.requireApproval === true;
}

/**
 * Decide whether a generated improvement task waits for the user. In order:
 *
 *   1. The operator's per-type "Require approval" toggle. Always holds.
 *   2. The safety-kind gate (#2440). By default it holds the kinds that act in
 *      public as the user: a public post, an email or message from the user's
 *      account, public media publication (ETHOS §4). Releases, federation and
 *      forge activity are not held unless the operator adds those kinds.
 *   3. The confidence gate, only when the operator turned it on. It holds a
 *      task type whose success rate is below the low threshold.
 *
 * Returns { autoApproved, approvalRequired, safetyKind, approvalReason? } ready
 * to spread into task objects. `approvalReason` says which gate held the task.
 */
export async function resolveConfidenceApproval(state, taskTypeKey, logLabel, metadata = {}) {
  const safety = classifySafetyKind({ taskTypeKey, metadata });
  const safetyConfig = state?.config?.safetyKindApproval ?? {};

  // Not second-guessed by a Run Now consent flip either (applyOnDemandConsent).
  if (isConfiguredApprovalRequired(metadata)) {
    emitLog('info', `🔒 ${logLabel} requires approval (task metadata requireApproval)`, {}, '[Approval]');
    return {
      autoApproved: false,
      approvalRequired: true,
      safetyKind: safety.kind,
      approvalReason: 'config:requireApproval'
    };
  }

  if (safety.outwardFacing && requiresSafetyApproval(safety.kind, safetyConfig)) {
    emitLog('info', `🔒 ${logLabel} requires approval (safety-kind: ${safety.kind} — ${safety.reason})`, {}, '[Safety]');
    return {
      autoApproved: false,
      approvalRequired: true,
      safetyKind: safety.kind,
      approvalReason: `safety-kind:${safety.kind}`
    };
  }

  // Measurement only: it returns nothing, so no classifier verdict can reach the
  // values below. Asked only where the keywords found no public action and the
  // gate they feed is on.
  if (safety.basis === NO_SIGNATURE_BASIS && safetyConfig.enabled !== false) {
    await observePublicActionSignal({ taskTypeKey, taskType: metadata?.analysisType });
  }

  // Off unless the stored value says on, matching DEFAULT_CONFIG: a missing or
  // partial object must not arm a gate the operator never enabled.
  const config = state?.config?.confidenceAutoApproval ?? {};
  if (config.enabled !== true) {
    return { autoApproved: true, approvalRequired: false, safetyKind: safety.kind };
  }

  const confidence = await getTaskTypeConfidence(taskTypeKey, config);
  if (!confidence.autoApprove) {
    emitLog('info', `🔒 ${logLabel} requires approval (${confidence.reason})`, {}, '[Confidence]');
  }
  return {
    autoApproved: confidence.autoApprove,
    approvalRequired: !confidence.autoApprove,
    safetyKind: safety.kind,
    ...(confidence.autoApprove ? {} : { approvalReason: `confidence:${confidence.tier}` })
  };
}

/**
 * Clicking Run (or a refill of that run) is the user's one click. The
 * safety-kind and confidence gates hold UNATTENDED queue-path work — they must
 * not re-hold a task the user just asked to run, or "Run Now" lands in
 * awaiting-approve and never auto-spawns (Priority 2 only picks AUTO tasks;
 * force-spawn refuses APPROVAL tasks).
 *
 * `metadata.requireApproval` is the escape hatch: a type the user marked
 * "always ask" (e.g. do-release when they want to review the merge)
 * keeps the hold even on Run Now.
 */
export function applyOnDemandConsent(task) {
  if (!task) return task;
  if (isConfiguredApprovalRequired(task.metadata)) return task;
  task.approvalRequired = false;
  task.autoApproved = true;
  if ('approvalReason' in task) delete task.approvalReason;
  // The hint TaskItem reads lives on metadata — COS-TASKS.md only persists
  // that bag. Clear both so a consented Run Now does not keep a stale reason.
  if (task.metadata && 'approvalReason' in task.metadata) delete task.metadata.approvalReason;
  return task;
}

export function stampApprovalReason(metadata, approval) {
  if (approval?.approvalReason) metadata.approvalReason = approval.approvalReason;
  else delete metadata.approvalReason;
}

/**
 * Check if a pipeline stage's precondition is met.
 * Supports { fileExists: 'path' } and { fileNotExists: 'path' }.
 * Paths are relative to repoPath.
 */
export function checkStagePrecondition(stage, repoPath) {
  const pre = stage?.precondition;
  if (!pre || !repoPath) return { passed: true };
  if (pre.fileExists) {
    const fullPath = join(repoPath, pre.fileExists);
    if (!existsSync(fullPath)) return { passed: false, reason: `${pre.fileExists} does not exist` };
  }
  if (pre.fileNotExists) {
    const fullPath = join(repoPath, pre.fileNotExists);
    if (existsSync(fullPath)) return { passed: false, reason: `${pre.fileNotExists} already exists` };
  }
  return { passed: true };
}

/**
 * Check stage 0 precondition after pipeline initialization.
 * Returns true if the task should be skipped (precondition failed).
 */
export function shouldSkipForPrecondition(metadata, app, analysisType) {
  const stage0 = metadata.pipeline?.stages?.[0];
  if (!stage0?.precondition) return false;
  const check = checkStagePrecondition(stage0, app.repoPath);
  if (!check.passed) {
    emitLog('info', `⏭️ Skipping ${analysisType} for ${app.name}: ${check.reason}`, { appId: app.id, analysisType });
    return true;
  }
  return false;
}

/**
 * Initialize pipeline runtime state on metadata if pipeline stages are configured.
 * Mutates the metadata object in place.
 */
export function initializePipelineMetadata(metadata) {
  if (!metadata.pipeline?.stages?.length) return;
  metadata.pipeline = {
    ...metadata.pipeline,
    id: `pipeline-${Date.now().toString(36)}`,
    currentStage: 0,
    stageResults: [],
    previousStageAgentId: null,
    status: 'running'
  };
  const stage0 = metadata.pipeline.stages[0];
  if (stage0.readOnly !== undefined) {
    metadata.readOnly = stage0.readOnly;
  }
  // Snapshot the task-level flags before stage 0's overrides land on them.
  const taskDefaults = {};
  for (const flag of PIPELINE_STAGE_BEHAVIOR_FLAGS) {
    if (metadata[flag] !== undefined) taskDefaults[flag] = metadata[flag];
  }
  metadata.pipeline.taskDefaults = taskDefaults;
  applyStageExecution(metadata, stage0, { taskDefaults });
}

// Apply app-level worktree/PR defaults only when not already set by task-type metadata.
// openPR is applied first since it implies useWorktree — this prevents defaultUseWorktree: false
// from blocking defaultOpenPR: true when both are app-level defaults.
export function applyAppWorktreeDefault(metadata, app) {
  const taskTypeDisabledWorktree = isFalsyMeta(metadata.useWorktree);

  // Apply defaultOpenPR first (since openPR implies useWorktree)
  if (metadata.openPR === undefined) {
    if (app.defaultOpenPR === true && !taskTypeDisabledWorktree) {
      metadata.openPR = true;
      metadata.useWorktree = true; // openPR implies useWorktree
    } else if (app.defaultOpenPR === false || taskTypeDisabledWorktree) {
      metadata.openPR = false;
    } else if ((app.defaultUseWorktree === true || isTruthyMeta(metadata.useWorktree)) && app.defaultOpenPR !== false) {
      metadata.openPR = true;
      metadata.useWorktree = true;
    }
  }

  // Apply defaultUseWorktree (only if not already set by task-type or openPR above)
  if (metadata.useWorktree === undefined) {
    // openPR implies useWorktree — don't let app default override explicit openPR: true
    const explicitOpenPR = isTruthyMeta(metadata.openPR);
    if (explicitOpenPR) {
      metadata.useWorktree = true;
    } else if (app.defaultUseWorktree === true) {
      metadata.useWorktree = true;
    } else if (app.defaultUseWorktree === false) {
      metadata.useWorktree = false;
    }
  }

  // Final invariant: openPR implies useWorktree (normalize in both directions)
  const finalOpenPR = isTruthyMeta(metadata.openPR);
  const finalWorktreeOff = isFalsyMeta(metadata.useWorktree);
  if (finalOpenPR && finalWorktreeOff) {
    // openPR wins — force useWorktree on
    metadata.useWorktree = true;
  } else if (finalWorktreeOff) {
    metadata.openPR = false;
  }

  // Pin the policy on new PR tasks so later app-default changes cannot change
  // a running task's authority. Stored legacy tasks are resolved separately.
  if ((finalOpenPR || isTruthyMeta(metadata.claimFlow)) && metadata.prCompletion === undefined) {
    metadata.prCompletion = resolveAppPrCompletion(app, metadata);
  }
}
