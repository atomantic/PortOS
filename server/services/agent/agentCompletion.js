/**
 * Agent Completion Helpers
 *
 * Post-completion tasks shared between runner mode (handleAgentCompletion)
 * and direct mode (spawnDirectly): malware scan finalization and app cooldown.
 */

import { isPrivateSecurityTask } from '../../lib/privateSecurityPolicy.js';
import { isStitchEvaluationTask } from '../../lib/stitchEvaluationTypes.js';

// agentCompletion.test.js's getConfig stub must name cosState.js: that is the
// declaring module, and a stub on any other specifier intercepts nothing (the
// suite would silently read the running install's config).
import { getConfig } from '../cos/cosState.js';
import { startAppCooldown, updateAppActivity } from '../appActivity.js';
import { emitLog } from '../cos/cosEvents.js';
import { isRecoveryTask } from '../recoveryTasks.js';
import { finalizeMalwareScan } from '../malwareScanReports.js';

/**
 * Process post-completion tasks: malware scan finalization and app cooldown.
 * Shared between handleAgentCompletion (runner mode) and spawnDirectly (direct mode).
 */
export async function processAgentCompletion(agentId, task, success) {
  if (isStitchEvaluationTask(task)) await import('../stitchBrowser/evaluationTask.js')
    .then(({ abandonStitchEvaluation }) => abandonStitchEvaluation(task))
    .catch(err => emitLog('warn', `Failed to retire Stitch evaluation preparation: ${err.message}`, { taskId: task.id }));
  // Private findings must not reach a later cloud prompt.
  if (isPrivateSecurityTask(task) || isStitchEvaluationTask(task)) {
    const { rm } = await import('node:fs/promises');
    const { privateSecurityScratchCwd } = await import('../../lib/privateSecuritySandbox.js');
    await rm(privateSecurityScratchCwd(agentId), { recursive: true, force: true });
    if (isPrivateSecurityTask(task)) return;
  }
  await finalizeMalwareScan({ agentId, task, success }).catch(err => {
    emitLog('warn', `Failed to finalize malware scan for ${task.id}: ${err.message}`, { taskId: task.id, agentId });
  });

  // Handle app cooldown
  const appId = task.metadata?.app;
  if (appId) {
    // Recovery tasks are administrative — they retry a failed merge/PR for an
    // already-reviewed agent run. Bumping the cooldown for them pushes sibling
    // improvement tasks for the same app another full window into the future,
    // which is exactly the queue-stalling we're trying to prevent.
    if (isRecoveryTask(task)) {
      emitLog('info', `Skipping cooldown bump for recovery task on app ${appId}`, { appId, taskId: task.id });
      return;
    }

    const config = await getConfig();
    const cooldownMs = config.appReviewCooldownMs;

    // Perpetual (drain-until-done) tasks intentionally re-queue back-to-back
    // until their work-detector idles and the task PARKS itself
    // (taskSchedule.parkPerpetual). Bumping the per-app review cooldown here
    // would throttle that drain to one item per cooldown window (default 30
    // min), defeating the "keep going until done" contract — the drain's own
    // park IS the throttle. Skip the cooldown bump for them. Same spirit as the recovery-task skip above.
    if (task.metadata?.perpetual) {
      emitLog('info', `Skipping cooldown bump for perpetual task on app ${appId}`, { appId, taskId: task.id });
      await updateAppActivity(appId, { activeAgentId: null }).catch(err => {
        emitLog('warn', `Failed to clear active agent: ${err.message}`, { appId });
      });
      return;
    }

    await startAppCooldown(appId, cooldownMs).catch(err => {
      emitLog('warn', `Failed to start app cooldown: ${err.message}`, { appId });
    });

    emitLog('info', `App ${appId} cooldown started (${Math.round(cooldownMs / 60000)} min)`, { appId, cooldownMs });
  }
}
