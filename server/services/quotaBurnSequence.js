/** Strict sequence barriers; ordinary burn rotations keep their existing semantics. */
import { STEP_UNAVAILABLE } from '../lib/onDemandEligibility.js';
import { burnPlanOwnsAgent, burnPlanOwnsTask, stepProvenance } from '../lib/scheduledStepOrigin.js';
import { jobIsSpent, quotaBurnJobKey } from '../lib/quota/quotaBurnConfig.js';
import { recordQuotaBurnJobCompletion } from './quotaBurnCompletions.js';
import { ACTIVE_TASK_STATUSES, probeSequenceDrain, sequenceStepShapeReason } from './scheduledStepDrain.js';
import { deepAuditProof, isLegacyDeepAudit } from '../lib/auditWorkflow.js';

async function sequenceStepNotApplicable(job, catalog) {
  const { resolveScheduledStep } = await import('./scheduledStepInvoke.js');
  const resolved = await resolveScheduledStep(job, catalog);
  return resolved.unavailable?.code === STEP_UNAVAILABLE.NOT_APPLICABLE;
}

export async function nextQuotaBurnSequenceJob(family, { completions, reservations, catalog, ignoreTaskId = null }) {
  const { getAllTasks } = await import('./cos/cosTaskStore.js');
  const { user, cos } = await getAllTasks();
  const active = [...(user?.tasks || []), ...(cos?.tasks || [])].find(task => task.id !== ignoreTaskId
    && burnPlanOwnsTask(task.metadata) && stepProvenance(task.metadata).family === family.id
    && ACTIVE_TASK_STATUSES.has(task.status));
  if (active) return { reason: 'sequence waiting for its queued, running, or blocked task' };
  if (Object.values(reservations).some(record => record.familyId === family.id)) {
    return { reason: 'sequence waiting for acceptance' };
  }
  for (const job of family.jobs) {
    if (jobIsSpent(job, family.id, completions)) continue;
    // Disabled or unavailable predecessors are barriers, never permission to skip ahead.
    if (job.enabled === false) return { reason: 'sequence step is disabled' };
    const shape = sequenceStepShapeReason(job);
    if (shape) return { reason: shape };
    if (!job.drain) {
      // An audit this app's repository cannot have findings for will never
      // become ready, so as a barrier it would stop the whole sequence for good.
      // Record it done, as a maintenance run does, and move on.
      if (!await sequenceStepNotApplicable(job, catalog)) return { job };
      const written = await recordQuotaBurnJobCompletion(family.id, job.id);
      if (!written) return { reason: 'could not record skipped sequence step' };
      completions[quotaBurnJobKey(family.id, job.id)] = written[quotaBurnJobKey(family.id, job.id)];
      console.log(`⏭️ Quota-burn sequence ${family.id}: skipped ${job.taskRef?.taskType} (${job.id}) — not applicable`);
      continue;
    }
    const probe = await probeSequenceDrain(job, { catalog, ignoreTaskId });
    if (!probe.drained) return probe;
    const written = await recordQuotaBurnJobCompletion(family.id, job.id);
    if (!written) return { reason: 'could not record drained sequence step' };
    completions[quotaBurnJobKey(family.id, job.id)] = written[quotaBurnJobKey(family.id, job.id)];
  }
  return { reason: 'maintenance sequence complete' };
}

/**
 * Only a historical multi-pass Deep certification waits on a ledger proof. An
 * extended Deep audit is one agent run, so its completion advances the plan
 * like any other audit instead of being re-dispatched.
 */
export function heldForDeepCheckpoint(agent) {
  const proof = deepAuditProof(agent);
  if (!proof && !isLegacyDeepAudit({ auditDepth: agent?.metadata?.taskAuditDepth, auditWorkflow: agent?.metadata?.auditWorkflow })) return null;
  return proof?.complete === true ? null : { reason: proof?.reason || 'Deep checkpoint missing' };
}

export async function completeQuotaBurnSequenceStep(agent) {
  if (!burnPlanOwnsAgent(agent)) return;
  if (heldForDeepCheckpoint(agent)) return;
  const familyId = agent.metadata.taskQuotaBurnFamily;
  const jobId = agent.metadata.taskQuotaBurnStepId;
  if (!jobId) return;
  const { getQuotaBurnConfig } = await import('./quotaBurnStore.js');
  const family = (await getQuotaBurnConfig()).families[familyId];
  if (!family?.sequence || !agent?.result?.success) return;
  const job = family.jobs.find(entry => entry.id === jobId);
  if (job && !job.drain && job.runOnce) {
    if (!await recordQuotaBurnJobCompletion(familyId, jobId)) throw new Error('could not record completed sequence step');
  }
}
