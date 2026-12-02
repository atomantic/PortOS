/**
 * A published claim awaiting GitHub is not a failed agent attempt. Keep the
 * original task, poll its pinned PRs read-only, then release only delivery.
 */
import { githubCiCheckpoint } from '../lib/agent/agentOutcome.js';
import { hasClaimFlowContract } from '../lib/claimFlowTaskTypes.js';
import { ownsClaimBranch } from '../lib/claimContinuation.js';
import { execGit } from '../lib/execGit.js';
import { parsePullRequestUrl } from '../lib/gitForge.js';
import { getOriginInfo } from '../lib/gitRemote.js';
import { expandHome } from '../lib/paths.js';
import { awaitsRequiredHumanReview, checkName, classifyChecks } from '../lib/pullRequestReadiness.js';
import { TASK_BLOCKED_WAIT_CATEGORY } from '../lib/taskBlockCategories.js';
import { clearedRetryHoldMetadata } from '../lib/taskRetryHold.js';
import { githubRepoSpec } from '../lib/workTracker.js';
import { getAgentRecord } from './cos/cosAgentRecord.js';
import { updateTask } from './cos/cosTaskStore.js';
import { ensureInstanceId } from './instanceIdentity.js';
import { readPullRequest, readRequiredCheckNames } from './prView.js';

const POLL_MS = 5 * 60_000;
const MAX_WAIT_MS = 6 * 60 * 60_000;
const iso = time => new Date(time).toISOString();

function belongsToRepo(target, repoSpec) {
  const pr = parsePullRequestUrl(target.prUrl);
  return pr && `${pr.host}/${pr.owner}/${pr.repo}`.toLowerCase() === repoSpec?.toLowerCase();
}

async function ownedLocalHead(sourceWorkspace, agent, { branch, head }) {
  if (!ownsClaimBranch(agent, branch)) return false;
  const local = await execGit(['rev-parse', '--verify', `refs/heads/${branch}`], sourceWorkspace).catch(() => null);
  return local?.exitCode === 0 && local.stdout?.trim().toLowerCase() === head;
}

/**
 * Only an exact locally registered branch may enter this wait. An unreadable
 * forge may delay a read but can never establish delivery or merge authority.
 */
export async function prepareGithubCiWait(task, outcome, agentId, now = Date.now()) {
  const checkpoint = githubCiCheckpoint(outcome?.recovery);
  if (!checkpoint || outcome.status !== 'blocked' || !hasClaimFlowContract(task)) return null;
  const agent = await getAgentRecord(agentId).catch(() => null);
  const sourceWorkspace = agent?.metadata?.sourceWorkspace || agent?.metadata?.workspacePath;
  if (agent?.taskId !== task.id || !agent.startedAt || !sourceWorkspace) return null;
  const repoSpec = githubRepoSpec(await getOriginInfo(sourceWorkspace).catch(() => null));
  if (!repoSpec || checkpoint.targets.some(target => !belongsToRepo(target, repoSpec))) return null;
  for (const target of checkpoint.targets) {
    if (!await ownedLocalHead(sourceWorkspace, agent, target)) return null;
  }
  const instanceId = await ensureInstanceId().catch(() => null);
  if (!instanceId) return null;
  const prior = task.metadata?.githubCiWait;
  // Renewing a report is not a new budget. A real fix can produce a new head,
  // but the same task cannot loop on repeated outage signals indefinitely.
  const expiresAt = Number.isFinite(Date.parse(prior?.expiresAt)) ? prior.expiresAt : iso(now + MAX_WAIT_MS);
  return { status: 'blocked', metadata: {
    ...task.metadata, ...clearedRetryHoldMetadata(),
    deliveryDecisionAgentId: agentId, deliveryRecovery: undefined, deliveryRecoveryAgentId: undefined,
    taskOutcome: { ...outcome, recovery: checkpoint },
    githubCiWait: { sourceAgentId: agentId, sourceStartedAt: agent.startedAt, instanceId, expiresAt },
    blockedCategory: TASK_BLOCKED_WAIT_CATEGORY, blockedAt: iso(now),
    blockedReason: 'Waiting for GitHub checks on published PRs. No agent retries are spent while waiting.',
    cooldownUntil: iso(now + POLL_MS),
  } };
}

/** A result only wakes delivery; the normal claim merge and cleanup gates still apply. */
async function observeDelivery({ prUrl, head, branch }, { repoPath, repoSpec, forgeAccount }) {
  const opts = { repoPath, repoSpec, forgeAccount, timeoutMs: 8000 };
  const view = await readPullRequest(prUrl,
    'number,state,headRefOid,headRefName,isCrossRepository,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup',
    opts).catch(() => null);
  if (!view || view.isCrossRepository !== false || view.headRefName !== branch) return 'waiting';
  if (!['OPEN', 'MERGED', 'CLOSED'].includes(view.state) || !/^[a-f0-9]{40}$/i.test(view.headRefOid || '')) return 'waiting';
  if (view.headRefOid.toLowerCase() !== head || view.state !== 'OPEN') return 'settled';
  if (view.isDraft !== false) return 'waiting';
  if (view.mergeable === 'CONFLICTING' || view.reviewDecision === 'CHANGES_REQUESTED') return 'actionable';
  // GitHub can finish a check with STARTUP_FAILURE before reaching any job.
  // Do not wake a coding retry for that infrastructure-only verdict.
  const rollup = Array.isArray(view.statusCheckRollup) ? view.statusCheckRollup : [];
  const observed = rollup.map(check => ['STARTUP_FAILURE', 'STALE'].includes(check?.conclusion) ? { ...check, conclusion: 'PENDING' } : check);
  const checks = classifyChecks(observed);
  const clean = view.mergeStateStatus === 'CLEAN';
  // An advisory run can finish before required CI attaches. Require a
  // forge-identified required check even when the merge state is CLEAN.
  if (rollup.length === 0 || (checks !== 'failed' && !clean && view.reviewDecision !== 'REVIEW_REQUIRED')) return 'waiting';
  const required = await readRequiredCheckNames(view.number, head, opts).catch(() => null);
  if (!required?.size) return 'waiting';
  const requiredChecks = observed.filter(check => required.has(checkName(check)));
  const requiredVerdict = classifyChecks(requiredChecks);
  if (requiredVerdict === 'failed') return 'actionable';
  if (new Set(requiredChecks.map(checkName)).size !== required.size || requiredVerdict !== 'green') return 'waiting';
  return clean || awaitsRequiredHumanReview({ ...view, statusCheckRollup: requiredChecks }) ? 'settled' : 'waiting';
}

async function shouldResumeDelivery(task, checkpoint, wait) {
  const agent = await getAgentRecord(wait.sourceAgentId).catch(() => null);
  const sourceWorkspace = agent?.metadata?.sourceWorkspace || agent?.metadata?.workspacePath;
  if (agent?.taskId !== task.id || agent.startedAt !== wait.sourceStartedAt || !sourceWorkspace) return false;
  const repoSpec = githubRepoSpec(await getOriginInfo(sourceWorkspace).catch(() => null));
  if (!repoSpec || checkpoint.targets.some(target => !ownsClaimBranch(agent, target.branch) || !belongsToRepo(target, repoSpec))) return false;
  const appId = task.metadata.app;
  const app = appId ? await import('./agent/agentAppWorkspace.js').then(({ getAppDataForTask }) => getAppDataForTask(task)).catch(() => null) : null;
  const repoPath = app?.repoPath ? expandHome(app.repoPath) : sourceWorkspace;
  const appOrigin = app?.repoPath && githubRepoSpec(await getOriginInfo(repoPath).catch(() => null));
  // Preserve the assigned account if one is configured; do not silently fall
  // back to another login if its app or repository can no longer be resolved.
  if (appId && (!appOrigin || appOrigin.toLowerCase() !== repoSpec.toLowerCase())) return false;
  const opts = { repoPath, repoSpec, forgeAccount: app?.forgeAccount || null };
  let allSettled = true;
  for (const target of checkpoint.targets) {
    const state = await observeDelivery(target, opts);
    if (state === 'actionable') return true;
    if (state === 'waiting') allSettled = false;
  }
  return allSettled;
}

/** Called from the existing task cooldown pass; no separate queue or timer. */
export async function advanceGithubCiWait(task, taskType, now = Date.now()) {
  const meta = task.metadata;
  const wait = meta.githubCiWait;
  const instanceId = await ensureInstanceId().catch(() => null);
  if (!instanceId || wait?.instanceId !== instanceId) return false;
  const checkpoint = githubCiCheckpoint(meta.taskOutcome?.recovery);
  const expiry = Date.parse(wait?.expiresAt);
  if (checkpoint && Number.isFinite(expiry) && await shouldResumeDelivery(task, checkpoint, wait)) return true;
  const expired = !checkpoint || !Number.isFinite(expiry) || now >= expiry;
  await updateTask(task.id, { metadata: expired ? {
    blockedCategory: 'task-recovery-exhausted', cooldownUntil: undefined,
    blockedReason: 'GitHub checks did not settle in the recovery window. The published PRs and worktrees are retained; verify GitHub CI before resuming delivery.',
  } : { cooldownUntil: iso(Math.min(expiry, now + POLL_MS)) } }, taskType, {
    expectedStatus: 'blocked',
    expectedTask: { metadata: meta },
    recoveryOwner: { requireInactive: true }, suppressDequeue: true,
  });
  return false;
}
