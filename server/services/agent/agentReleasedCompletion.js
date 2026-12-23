/** Finish what a completed run still owes once no process holds its checkout. */

import { createSingleFlight } from '../../lib/singleFlight.js';
import { outsideGitMutationLifetime } from '../../lib/gitMutationLifetime.js';
import { isTruthyMeta } from '../../lib/metadataFlags.js';
import { emitLog } from '../cos/cosEvents.js';

const releases = createSingleFlight();

const cleanupPending = agent => agent?.status === 'completed' && agent.metadata?.completionCleanup?.status === 'pending';

/** The branches a run worked on, claimed or its own. */
export const deliveredBranches = ({ claimBranches, worktreeBranch } = {}) =>
  [...new Set([...(claimBranches || []), worktreeBranch].filter(Boolean))];

/** Ask the forge which of the run's pull requests merged, and keep the answer on its record. True when one has. */
async function recordMergedPullRequests(agent) {
  const { metadata: meta, startedAt } = agent;
  const repo = meta.sourceWorkspace || meta.workspacePath;
  if (agent.result?.executionSuccess !== true || !repo) return false;
  const known = meta.mergedPullRequests || [];
  const { probePrForBranch } = await import('../prProbe.js');
  const merged = [];
  for (const branch of deliveredBranches(meta)) {
    if (known.some(pr => pr.branch === branch)) continue;
    const pr = await probePrForBranch(repo, branch).catch(() => null);
    // A reused branch still names the pull request of an earlier delivery.
    if (pr?.prState === 'MERGED' && pr.prUrl && Date.parse(pr.mergedAt) >= Date.parse(startedAt)) {
      merged.push({ branch, url: pr.prUrl, head: pr.prHead, mergedAt: pr.mergedAt });
    }
  }
  if (!merged.length) return known.length > 0;
  const { updateCompletionReceipt } = await import('../cos/cosCompletionReceipts.js');
  await updateCompletionReceipt(agent.id, (metadata, current) => (current.startedAt === startedAt
    ? { ...metadata, mergedPullRequests: [...known, ...merged] } : metadata));
  return true;
}

/**
 * Replay cleanup that was held while the run was alive, note which of its pull
 * requests merged, and archive its finished Codex chat. One attempt per call.
 */
export function finishReleasedCompletion(agentId) {
  // The caller can inherit the finished spawn's closed Git lifetime.
  return releases.run(agentId, () => outsideGitMutationLifetime(async () => {
    const [{ getAgentRecord }, { getTaskById }] = await Promise.all([
      import('../cos/cosAgentLifecycle.js'), import('../cos/cosTaskStore.js'),
    ]);
    const completed = await getAgentRecord(agentId);
    if (completed?.status !== 'completed') return;
    if (cleanupPending(completed) && await getTaskById(completed.taskId)) {
      const { replayAgentCompletionCleanup } = await import('./agentCompletionCleanup.js');
      await replayAgentCompletionCleanup(completed);
    }
    await recordMergedPullRequests(await getAgentRecord(agentId))
      .catch(error => emitLog('info', `Pull request state not recorded for ${agentId}: ${error.message}`, { agentId }));
    if (!completed.metadata.codexArchiveBinding || completed.metadata.codexArchivedAt) return;
    // Native archive is optional and never changes the delivery verdict.
    await import('./codexCompletedChat.js').then(({ archiveCompletedCodexAgent }) => archiveCompletedCodexAgent(completed))
      .catch(error => emitLog('info', `Codex chat left open for ${agentId}: ${error.message}`, { agentId }));
  }));
}

/** A finished review or merge follow-up can have landed the pull request of the run that opened it. */
export async function finishFollowUpSource(task) {
  const { reviewLoopFollowUp, sourceAgentId } = task?.metadata || {};
  if (isTruthyMeta(reviewLoopFollowUp) && sourceAgentId) await finishReleasedCompletion(sourceAgentId);
}

/** Give each pending cleanup in the live history one replay. After a restart no process
 * holds those runs. `mergedOnly` is for the periodic pass: it replays only a run whose
 * pull request has merged, so nothing else is attempted again and again.
 */
export async function finishPendingCompletions(blockedReason, { mergedOnly = false } = {}) {
  const { loadState } = await import('../cos/cosState.js');
  const pending = Object.values((await loadState()).agents).filter(cleanupPending);
  let checked = 0;
  for (const agent of pending) {
    const { id } = agent;
    const skipReason = await blockedReason();
    if (skipReason) return { checked, skipReason };
    if (mergedOnly && !await recordMergedPullRequests(agent).catch(() => false)) continue;
    await finishReleasedCompletion(id)
      .catch(error => emitLog('warn', `Completion cleanup deferred for ${id}: ${error.message}`, { agentId: id }));
    checked++;
  }
  return { checked };
}
