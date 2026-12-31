import { getAppDataForTask } from './agentAppWorkspace.js';
import { updateAgent } from '../cos/cosAgentLifecycle.js';
import { emitLog } from '../cos/cosEvents.js';

/** A completed or verified dead run may settle only its own durable marker.
 * Never infer ownership from an assignee, the agent's output, or a task ID. */
export async function settleAgentUpstreamClaim(agent, task) {
  const receipt = agent?.metadata?.upstreamClaimReceipt;
  if (!receipt || agent.metadata.upstreamClaimSettled === true) return true;
  try {
    const resolvedApp = task && await getAppDataForTask(task);
    if (!resolvedApp) throw new Error('Managed app is unavailable');
    const inboxIssue = task.metadata?.githubIssueClaim;
    const inboxEnv = inboxIssue ? await import('../github/githubNotificationAgentAuth.js')
      .then(({ resolveNotificationAgentEnv }) => resolveNotificationAgentEnv(task)) : null;
    if (inboxIssue && !inboxEnv) throw new Error('Inbox account unavailable');
    const { releaseAppIssueClaim } = await import('../appIssues.js');
    const result = await releaseAppIssueClaim(resolvedApp, String(receipt.issueNumber), {
      upstreamReceipt: receipt, prUrl: agent.metadata.contributionPullRequest?.url || null, inboxIssue, inboxEnv,
    });
    if (!result?.released) throw new Error('Claim marker not settled');
    await updateAgent(agent.id, { metadata: { upstreamClaimSettled: true } });
    return true;
  } catch {
    emitLog('warn', 'Could not settle the upstream claim marker; check the issue before retrying', { agentId: agent.id, taskId: task?.id });
    return false;
  }
}
