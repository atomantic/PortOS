/** Read-only proof for reopening a never-started, pristine contribution checkout. */
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { pathsEqual, WORKTREES_DIR } from '../worktree/paths.js';
import { listWorktrees } from '../worktree/status.js';
import { execGit } from '../../lib/execGit.js';
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { execGh } from '../github/ghCli.js';

// Both terminal reasons are emitted only by the pre-Enter paste/readiness
// driver. 'prompt-not-submitted' is intentionally excluded: the later PTY
// idle gate emits it *after* one or more submission Enters/nudges.
const noSubmitReasons = new Set(['paste-not-rendered', 'tui-not-ready']);
const isProvenPreSubmitFailure = (result, meta) =>
  ['runner-tui', 'tui'].includes(meta?.executionMode)
  && result?.success === false && result.executionSuccess === false
  && result.errorAnalysis?.category === 'startup-failure'
  && result.errorAnalysis.origin === 'runner'
  && result.errorAnalysis.completionReason === result.completionReason
  && noSubmitReasons.has(result.completionReason);
const history = async taskId => (await import('../cos/cosAgentHistory.js')).getAgentsWithArchive({ taskIds: [taskId] });
const liveState = async () => (await import('../cos/cosState.js')).readAgentsStateForSafetyCheck();
const instanceId = async () => (await import('../instanceIdentity.js')).getInstanceId();
const gitOptions = () => ({ env: { ...withoutServerSecretsEnv(), GIT_TERMINAL_PROMPT: '0' } });

export async function verifyEmptyContributionCheckout({ workspacePath, branch, baseSha, git = execGit }) {
  const [ref, head, status] = await Promise.all([
    git(['symbolic-ref', '--quiet', 'HEAD'], workspacePath),
    git(['rev-parse', '--verify', 'HEAD^{commit}'], workspacePath),
    git(['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'], workspacePath),
  ]);
  return ref.stdout.trim() === 'refs/heads/' + branch && head.stdout.trim() === baseSha && !status.stdout.trim();
}

// Only the original, server-owned normal worktree is eligible. Claim branches
// retained after an interrupted claim still require the separate claim lifecycle.
export async function verifyContributionStartupRetry({ task, pin, target, sourceWorkspace, forgeEnv,
  git = execGit, gh = execGh, readHistory = history, readLiveState = liveState,
  readInstanceId = instanceId, readWorktrees = listWorktrees, worktreesDir = WORKTREES_DIR }) {
  if (!task.id || !pin?.assignedBranch || !pin.baseSha || pin.followUp
    || task.metadata?.claimTarget || !pathsEqual(pin.sourceWorkspace, sourceWorkspace)) return null;
  const [agents, live, instance, worktrees] = await Promise.all([
    readHistory(task.id), readLiveState(), readInstanceId(), readWorktrees(sourceWorkspace),
  ]);
  if (!Array.isArray(agents) || !agents.length || !live?.trusted || !live.agents || !instance || instance === 'unknown' || !Array.isArray(worktrees)) return null;
  if (agents.some(agent => agent.status !== 'completed')) return null;
  const prior = [...agents].sort((a,b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
  const meta = prior?.metadata;
  const receipt = meta?.completionCleanup;
  const result = prior?.result;
  if (prior.taskId !== task.id || !/^agent-[a-z0-9]+$/i.test(prior.id || '') || meta?.instanceId !== instance
    || !isDeepStrictEqual(meta.contributionExecution, pin) || !meta.isWorktree || meta.contributionPullRequest
    || !isProvenPreSubmitFailure(result, meta) || receipt?.status !== 'completed'
    || receipt.taskHandoff?.taskId !== task.id || receipt.startedAt !== prior.startedAt) return null;
  const worktreePath = join(worktreesDir, prior.id);
  const matchingCapture = meta.completedCheckouts?.filter(row => row.agentId === prior.id && row.startedAt === prior.startedAt
    && row.branch === pin.assignedBranch && row.head === pin.baseSha && pathsEqual(row.repoPath, sourceWorkspace)
    && pathsEqual(row.path, worktreePath));
  if (matchingCapture?.length !== 1 || meta.checkoutCapture?.status !== 'captured' || !pathsEqual(meta.workspacePath, worktreePath)
    || meta.worktreeBranch !== pin.assignedBranch) return null;
  const holders = worktrees.filter(row => row.branch === 'refs/heads/' + pin.assignedBranch);
  if (holders.length !== 1 || !pathsEqual(holders[0].path, worktreePath) || holders[0].head !== pin.baseSha
    || holders[0].locked || holders[0].prunable || holders[0].detached) return null;
  // Check the safety snapshot, not only task history: another task can own the branch.
  if (Object.values(live.agents).some(agent => agent?.status !== 'completed'
    && (agent.taskId === task.id || pathsEqual(agent.metadata?.workspacePath, worktreePath)
      || (pathsEqual(agent.metadata?.sourceWorkspace, sourceWorkspace) && agent.metadata?.worktreeBranch === pin.assignedBranch)))) return null;
  if (!await verifyEmptyContributionCheckout({ workspacePath: worktreePath, branch: pin.assignedBranch, baseSha: pin.baseSha, git })) return null;
  const originUrl = 'https://' + target.origin.webHost + '/' + target.origin.fullName + '.git';
  const upstreamUrl = 'https://' + target.upstream.webHost + '/' + target.upstream.fullName + '.git';
  const [fork, upstream] = await Promise.all([
    git(['ls-remote', originUrl, 'refs/heads/' + pin.assignedBranch], sourceWorkspace, gitOptions()),
    git(['ls-remote', '--exit-code', upstreamUrl, target.upstream.ref], sourceWorkspace, gitOptions()),
  ]);
  if (fork.stdout.trim() || upstream.stdout.trim() !== pin.baseSha + '\t' + target.upstream.ref) return null;
  const prs = JSON.parse(await gh(['api', '--hostname', target.upstream.apiHost, '--method', 'GET',
    'repos/' + target.upstream.fullName + '/pulls', '-f', 'state=all', '-f', 'head=' + target.origin.owner + ':' + pin.assignedBranch],
  30000, { cwd: sourceWorkspace, env: await forgeEnv() }));
  if (!Array.isArray(prs) || prs.length) return null;
  return { agentId: prior.id, worktreePath, branch: pin.assignedBranch, baseSha: pin.baseSha };
}
