/** Match only a run PortOS marked at launch, then let native Codex archive it. */
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { hasClaimFlowContract } from '../../lib/claimFlowTaskTypes.js';
import { isReleaseTask } from '../../lib/agent/agentOutcome.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { leavesPrForHuman } from '../../lib/prDisposition.js';
import { codexRunMarker, isCodexCommand } from '../../lib/codex.js';
import { sameCheckoutPath } from '../../lib/pathContainment.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TIME_SLOP_MS = 5_000;
const THREAD_PAGE_SIZE = 25;
// 40 pages x 25 rows keeps the 1,000-thread scan depth of the previous 10 x 100.
const MAX_THREAD_PAGES = 40;

export async function prepareCodexChatBinding({ enabled, provider, workspacePath, headless }) {
  if (!enabled || !['cli', 'tui'].includes(provider?.type) || !isCodexCommand(provider.command) || !isAbsolute(workspacePath || '')
    || (provider.envVars?.CODEX_HOME !== undefined && provider.envVars.CODEX_HOME !== process.env.CODEX_HOME)
    || provider.args?.some(arg => ['resume', 'fork', '--remote', '--cloud', '--ephemeral'].includes(arg) || /^--(?:remote|cloud)=/.test(arg))) return null;
  const cwd = await realpath(workspacePath).catch(() => null);
  return cwd ? { token: randomUUID(), cwd, sourceKind: headless ? 'exec' : 'cli' } : null;
}

export function codexArchivePrompt(binding, prompt) {
  if (!binding) return prompt;
  return `${codexRunMarker(binding.token)}\n\n${prompt}`;
}

// Native preview is usually the first user message. A missing/truncated preview,
// a second match, or an incomplete scan is not authority to archive anything.
export async function archiveMarkedCodexThread({ request, binding, startedAt, completedAt, stillAllowed }) {
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (!UUID.test(binding?.token) || !isAbsolute(binding.cwd || '') || !['cli', 'exec'].includes(binding.sourceKind)
    || !Number.isFinite(start) || !Number.isFinite(end) || start > end) return null;
  let cursor;
  let match = null;
  for (let page = 0; page < MAX_THREAD_PAGES; page++) {
    // Indexed lookup only: without it Codex rescans every session file on disk, which outlasts the request deadline on a busy install.
    const found = await request('thread/list', { cwd: binding.cwd, sourceKinds: [binding.sourceKind], limit: THREAD_PAGE_SIZE, useStateDbOnly: true, ...(cursor && { cursor }) });
    if (!Array.isArray(found?.data)) return null;
    for (const row of found.data) {
      if (typeof row.preview !== 'string' || row.preview.split(/\s/, 1)[0] !== codexRunMarker(binding.token)) continue;
      if (match) return null;
      match = row;
    }
    if (!found.nextCursor) break;
    if (found.nextCursor === cursor || page + 1 === MAX_THREAD_PAGES) return null;
    cursor = found.nextCursor;
  }
  if (!match) return null;
  if (!UUID.test(match.id) || match.parentThreadId || match.forkedFromId || match.ephemeral || match.source !== binding.sourceKind
    || !sameCheckoutPath(match.cwd, binding.cwd) || !Number.isSafeInteger(match.createdAt)
    || match.createdAt < Math.floor(start / 1000) || match.createdAt * 1000 > end + TIME_SLOP_MS) return null;
  const { thread } = await request('thread/read', { threadId: match.id, includeTurns: false }) || {};
  if (thread?.id !== match.id || !sameCheckoutPath(thread.cwd, binding.cwd) || !Number.isSafeInteger(thread.updatedAt)
    || thread.updatedAt !== match.updatedAt || thread.preview !== match.preview
    || !['notLoaded', 'idle'].includes(thread.status?.type) || !(thread.updatedAt * 1000 <= end + TIME_SLOP_MS)
    || !await stillAllowed()) return null;
  const receipt = await request('thread/archive', { threadId: match.id });
  return receipt && typeof receipt === 'object' && !Array.isArray(receipt) && Object.keys(receipt).length === 0 ? match.id : null;
}

export function hasVerifiedCodexMerge(agent, repoResult) {
  const meta = agent.metadata || {};
  const branches = [...new Set([...(meta.claimBranches || []), ...(meta.worktreeBranch ? [meta.worktreeBranch] : [])])];
  if (!branches.length) return false;
  const recorded = Object.values(meta.cleanupOutcomes || {}).filter(row => row.status === 'verified'
    && row.committedIntegrationVerified === true && row.prUrl && ['retirement-receipt-verified', 'already-absent-merged'].includes(row.reason));
  const observations = repoResult?.branches || (branches.length === 1 && repoResult ? [{ ...repoResult, branch: branches[0] }] : []);
  return branches.every(branch => recorded.some(row => row.branch === branch)
    || observations.some(row => row.branch === branch && row.verified === true && row.observed?.prState === 'MERGED'
      && row.observed.prUrl && !row.observed.unreadable?.includes('pull-request')));
}

export function reportedReleaseTag(summary, origin) {
  if (!origin?.isGithub || !origin.fullName || typeof summary !== 'string') return null;
  const found = new Set();
  for (const match of summary.matchAll(/https:\/\/([\w.-]+)\/([\w.-]+\/[\w.-]+)\/releases\/tag\/(v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?=[\s)\]>`]|$)/gi)) {
    if (match[1] === origin.host && match[2].toLowerCase() === origin.fullName.toLowerCase()) found.add(match[3]);
  }
  return found.size === 1 ? [...found][0] : null;
}

async function releaseWasPublished(agent, task) {
  const cwd = agent.metadata.sourceWorkspace || agent.metadata.workspacePath;
  if (!cwd) return false;
  const origin = await getOriginInfo(cwd);
  const tag = reportedReleaseTag(agent.metadata.taskSummary, origin);
  if (!tag) return false;
  const [{ execGh }, { resolveForgeExecOptions }] = await Promise.all([import('../github/github.js'), import('../forgeExecOptions.js')]);
  const options = await resolveForgeExecOptions(cwd, { forgeAccount: task.metadata?.forgeAccount });
  const release = JSON.parse(await execGh(['api', '--hostname', origin.host,
    `repos/${origin.fullName}/releases/tags/${encodeURIComponent(tag)}`], 10_000, options));
  return isPublishedReleaseReceipt(release, tag, agent);
}

export function isPublishedReleaseReceipt(release, tag, { startedAt, completedAt }) {
  const published = Date.parse(release?.published_at);
  return release?.tag_name === tag && release.draft === false && published >= Date.parse(startedAt) - TIME_SLOP_MS
    && published <= Date.parse(completedAt) + TIME_SLOP_MS;
}

export function canArchiveCompletedCodexAgent({ agent, task, instanceId, active, enabled }) {
  const metadata = agent?.metadata;
  return enabled === true && active === false && !!instanceId && metadata?.instanceId === instanceId
    && !!metadata.codexArchiveBinding && !metadata.codexArchivedAt && agent.status === 'completed'
    && agent.result?.executionSuccess === true && agent.result.validationPassed !== false && !agent.result.resumed
    && !agent.result.executionInterruption && !metadata.executionInterruption && !metadata.blocker
    && task?.id === agent.taskId && task.status === 'completed'
    && (!task.metadata?.taskOutcome || ['completed', 'no-action-needed'].includes(task.metadata.taskOutcome.status));
}

export async function archiveCompletedCodexAgent(initial, repoResult) {
  const [{ getConfig }, { getAgentRecord, updateAgent }, { getTaskById }, { getActiveAgentIds }, { getInstanceId, UNKNOWN_INSTANCE_ID }] = await Promise.all([
    import('../cos/cosState.js'), import('../cos/cosAgentLifecycle.js'), import('../cos/cosTaskStore.js'),
    import('./agentState.js'), import('../instanceIdentity.js'),
  ]);
  const agentId = initial.id;
  const read = async () => {
    const [agent, task, instanceId, config] = await Promise.all([getAgentRecord(agentId), getTaskById(initial.taskId), getInstanceId(), getConfig()]);
    return { agent, task, instanceId: instanceId === UNKNOWN_INSTANCE_ID ? null : instanceId,
      active: getActiveAgentIds().includes(agentId), enabled: config.archiveCompletedCodexChats };
  };
  const snapshot = await read();
  if (!canArchiveCompletedCodexAgent(snapshot)) return;
  const { agent, task } = snapshot;
  if (isReleaseTask(task)) {
    if (!await releaseWasPublished(agent, task)) return;
  } else if (hasClaimFlowContract(task) || leavesPrForHuman(task) || agent.metadata.prDeliveryTarget
    || agent.metadata.mergesOwnPr || agent.metadata.prOpenedBy?.startsWith('agent-') || task.metadata?.openPR) {
    if (!hasVerifiedCodexMerge(agent, repoResult)) return;
  } else if (agent.result.success !== true) return;
  const { archivePortosCodexChat } = await import('../codexAppServer.js');
  const threadId = await archivePortosCodexChat({
    binding: agent.metadata.codexArchiveBinding, startedAt: agent.startedAt, completedAt: agent.completedAt,
    stillAllowed: async () => {
      const latest = await read();
      return canArchiveCompletedCodexAgent(latest) && latest.agent.startedAt === agent.startedAt
        && latest.agent.metadata.codexArchiveBinding.token === agent.metadata.codexArchiveBinding.token;
    },
  });
  if (!threadId) return;
  await updateAgent(agentId, { metadata: { codexArchivedAt: new Date().toISOString(), codexArchivedThreadId: threadId } });
  console.log(`🗄️ Codex chat archived for ${agentId} (thread ${threadId})`);
}
