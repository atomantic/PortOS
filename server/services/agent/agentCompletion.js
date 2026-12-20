/**
 * Agent Completion Helpers
 *
 * Post-completion tasks shared between runner mode (handleAgentCompletion)
 * and direct mode (spawnDirectly): memory extraction and app cooldown.
 */

import { isPrivateSecurityTask } from '../../lib/privateSecurityPolicy.js';
import { hasClaimFlowContract } from '../../lib/claimFlowTaskTypes.js';

import { updateAgent } from '../cos/cosAgentLifecycle.js';
import { getAgentRecord } from '../cos/cosAgentRecord.js';
// agentCompletion.test.js's getConfig stub must name cosState.js: that is the
// declaring module, and a stub on any other specifier intercepts nothing (the
// suite would silently read the running install's config).
import { getConfig } from '../cos/cosState.js';
import { startAppCooldown, updateAppActivity } from '../appActivity.js';
import { emitLog } from '../cos/cosEvents.js';
import { extractAndStoreMemories } from '../memory/memoryExtractor.js';
import { isTruthyMeta } from '../../lib/metadataFlags.js';
import { isRecoveryTask } from '../recoveryTasks.js';
import { finalizeMalwareScan } from '../malwareScanReports.js';

/**
 * The agent's own closing report, when finalization recorded one from its done
 * sentinel or terminal result. Never a heuristic cut of the transcript.
 */
function reportedSummary(metadata) {
  const { taskSummary, taskSummarySource } = metadata || {};
  return ['sentinel', 'terminal-result'].includes(taskSummarySource) && typeof taskSummary === 'string' ? taskSummary : null;
}

async function extractRunMemories(agentId, task, outputBuffer) {
  const metadata = (await getAgentRecord(agentId))?.metadata;
  // Privacy Vault facts reached this run's provider prompt; its output must not become a federatable default-RAG memory.
  if (isTruthyMeta(metadata?.privacyVaultInjected) || isTruthyMeta(task.metadata?.privacyVaultInjected)) {
    console.log(`🔒 Skipping memory extraction for ${agentId}: Privacy Vault facts were injected`);
    return;
  }
  const summary = () => reportedSummary(metadata);
  const memoryResult = await extractAndStoreMemories(agentId, task.id, outputBuffer, task, { summary }).catch(err => {
    console.log(`⚠️ Memory extraction failed: ${err.message}`);
    return { created: 0, pendingApproval: 0 };
  });
  if (memoryResult.created > 0 || memoryResult.pendingApproval > 0) {
    await updateAgent(agentId, {
      memoryExtraction: {
        created: memoryResult.created,
        pendingApproval: memoryResult.pendingApproval,
        extractedAt: new Date().toISOString()
      }
    });
  }
}

/**
 * Process post-completion tasks: memory extraction and app cooldown.
 * Shared between handleAgentCompletion (runner mode) and spawnDirectly (direct mode).
 */
export async function processAgentCompletion(agentId, task, success, outputBuffer) {
  // Private findings must not enter memory extraction or a later cloud prompt.
  if (isPrivateSecurityTask(task)) {
    const { rm } = await import('node:fs/promises');
    const { privateSecurityScratchCwd } = await import('../../lib/privateSecuritySandbox.js');
    await rm(privateSecurityScratchCwd(agentId), { recursive: true, force: true });
    return;
  }
  await finalizeMalwareScan({ agentId, task, success }).catch(err => {
    emitLog('warn', `Failed to finalize malware scan for ${task.id}: ${err.message}`, { taskId: task.id, agentId });
  });

  // Claim transcripts are issue/PR work logs, not a source of durable preferences.
  if (success && outputBuffer.length > 100 && !hasClaimFlowContract(task)) {
    await extractRunMemories(agentId, task, outputBuffer);
  }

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
