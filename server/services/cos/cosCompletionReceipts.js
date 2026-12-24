/** Persist completion and cleanup receipts on live or archived CoS completion records. */
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { tryReadFile } from '../../lib/fileUtils.js';
import { COMPLETION_RECEIPT_VERSION } from '../../lib/agent/agentCompletionStages.js';
import { cosEvents } from './cosEvents.js';
import { loadState, saveState, withStateLock } from './cosState.js';
import { loadAgentIndex, getAgentDir, writeArchivedAgentMetadata } from './cosAgentIndex.js';

/** Reserve a cognitive recovery once per exact observation on its original run.
 * Persist before dispatch: an interrupted publication stays held, never launches
 * another agent just because the old task completed or the server restarted.
 */
export async function reserveRepoCleanupRecovery(agentId, branch, observation) {
  let reservation = null;
  const saved = await updateCompletionReceipt(agentId, async metadata => {
    const prior = metadata.repoCleanupRecoveries?.[branch];
    const history = prior?.observations || (prior?.observation ? [prior.observation] : []);
    const refuse = reason => { reservation = { ...prior, admitted: false, reason }; return metadata; };
    // A changed observation never steals an active/uncertain successor's work.
    if (prior?.phase === 'reserved' && !prior.taskId) return refuse('cleanup-publication-unverified');
    if (prior?.taskId) {
      const { getTaskById } = await import('./cosTaskStore.js');
      const task = await getTaskById(prior.taskId).catch(() => null);
      if (!task || task.status !== 'completed') return refuse('cleanup-successor-owned');
    }
    if (history.includes(observation)) return refuse('cleanup-observation-already-attempted');
    // Three meaningful observations on the same original run/branch are enough
    // to establish a persistent issue. Further scans retain the evidence gap.
    if ((prior?.attempt || 0) >= 3) return refuse('cleanup-cognitive-budget-exhausted');
    const attempt = (prior?.attempt || 0) + 1;
    const entry = { observation, observations: [...history, observation], attempt, phase: 'reserved', at: new Date().toISOString() };
    reservation = { admitted: true, ...entry };
    return { ...metadata, repoCleanupRecoveries: { ...metadata.repoCleanupRecoveries, [branch]: entry } };
  });
  return saved ? reservation : null;
}

export async function recordRepoCleanupRecovery(agentId, branch, observation, patch) {
  return updateCompletionReceipt(agentId, metadata => {
    const prior = metadata.repoCleanupRecoveries?.[branch];
    if (prior?.observation !== observation) return metadata;
    // A definitive refusal before publication did not spend cognitive work.
    // Release only this reserved observation, retaining every actual attempt.
    const deferred = prior.phase === 'reserved' && !prior.taskId
      && patch.phase === 'blocked-before-dispatch' && patch.taskId === null;
    const entry = { ...prior, ...patch, observation, attempt: deferred ? Math.max(0, prior.attempt - 1) : prior.attempt,
      ...(deferred ? { observations: (prior.observations || []).filter(value => value !== observation) } : {}) };
    return { ...metadata, repoCleanupRecoveries: { ...metadata.repoCleanupRecoveries, [branch]: entry } };
  });
}

/** Domain outcome is independent of whether the provider process exited cleanly. */
export function recordCleanupOutcome(agentId, outcome) {
  return updateCompletionReceipt(agentId, metadata => metadataWithCleanupOutcome(metadata, outcome));
}

function metadataWithCleanupOutcome(metadata, outcome) {
  const key = JSON.stringify([outcome.branch || null, outcome.path || null]);
  const prior = { ...metadata.cleanupOutcomes };
  // A branch-only hold is provisional, not a separate checkout. Resolving
  // its original path replaces that placeholder, never another known path.
  if (outcome.branch && outcome.path) delete prior[JSON.stringify([outcome.branch, null])];
  const cleanupOutcomes = { ...prior, [key]: { ...outcome, observedAt: new Date().toISOString() } };
  const rows = Object.values(cleanupOutcomes);
  const incomplete = rows.filter(row => row.status !== 'verified');
  const aggregate = incomplete.find(row => row.status === 'blocked') || incomplete[0] || rows[0];
  return { ...metadata, cleanupOutcomes, cleanupOutcome: { ...aggregate,
    status: incomplete.length ? aggregate.status : 'verified', total: rows.length, unresolved: incomplete.length } };
}

/** Update a completed run's metadata on its live or archived record. The state lock
 * serializes live updates and archive rewrites; no transcript is loaded.
 */
export function updateCompletionReceipt(agentId, update) {
  return withBackupAssetPublication(() => withStateLock(async () => {
    const state = await loadState();
    let agent = state.agents[agentId];
    const date = agent?.completedAt?.slice(0, 10) || (await loadAgentIndex()).get(agentId);
    if (!agent && date) {
      const content = await tryReadFile(join(getAgentDir(agentId, date), 'metadata.json'));
      if (!content) return false;
      agent = JSON.parse(content);
    }
    if (!agent || (agent.id || agent.agentId) !== agentId || agent.status !== 'completed') return false;
    const metadata = agent.metadata || {};
    const nextMetadata = await update(metadata, agent);
    if (nextMetadata === metadata) return true;
    const updated = { ...agent, metadata: nextMetadata };
    // Never synthesize a bucket before archiveCompletedAgent moved the flat
    // directory: its retry treats an existing bucket as the completed move.
    if (date && (!state.agents[agentId] || await tryReadFile(join(getAgentDir(agentId, date), 'metadata.json')))) {
      const { output: _output, ...record } = updated;
      await writeArchivedAgentMetadata(getAgentDir(agentId, date), record);
    }
    if (state.agents[agentId]) { state.agents[agentId] = updated; await saveState(state, { changedAgentIds: [agentId] }); }
    cosEvents.emit('agent:updated', updated);
    return true;
  }, 'updateCompletionReceipt'));
}

/** An archived completed run's audit receipt; the execution verdict is unchanged. */
export async function recordAuditFindingsReceipt(agentId, startedAt, auditFindings) {
  let matched = false;
  const saved = await updateCompletionReceipt(agentId, (metadata, agent) => {
    if (agent.startedAt !== startedAt) return metadata;
    matched = true;
    return { ...metadata, auditFindings };
  });
  return saved && matched;
}

/** A terminal run keeps independent post-ingestion obligations in its existing
 * durable record, including after the record moved to its archive bucket.
 */
export async function recordCompletionCleanup(agentId, startedAt, patch) {
  let matched = false;
  const saved = await updateCompletionReceipt(agentId, (metadata, agent) => {
    if (agent.startedAt !== startedAt) return metadata;
    matched = true;
    const prior = metadata.completionCleanup || { version: COMPLETION_RECEIPT_VERSION, stages: {} };
    const completionCleanup = { ...prior, ...patch,
      stages: { ...prior.stages, ...patch.stages }, updatedAt: new Date().toISOString() };
    if (['completed', 'failed', 'abandoned'].includes(completionCleanup.status)) {
      delete completionCleanup.context;
      delete completionCleanup.replay;
    }
    return { ...metadata, completionCleanup };
  });
  return saved && matched;
}
