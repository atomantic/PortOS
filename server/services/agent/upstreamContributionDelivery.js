/** Server-owned, opt-in contribution checkout and publication. Never touches the runtime branch. */
import { execGit } from '../../lib/execGit.js';
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { resolveTaskTargetBranch } from '../../lib/taskTargetBranch.js';
import { execGh } from '../github/ghCli.js';
import { getAppById } from '../apps.js';

const SHA = /^[a-f0-9]{40}$/i;
const REPO = /^[a-z0-9.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const gitOptions = () => ({ env: { ...withoutServerSecretsEnv(), GIT_TERMINAL_PROMPT: '0' } });
const resolveTarget = async (app, repoPath) => (await import('../managedAppRepositories.js')).resolveAppContributionTarget(app, { repoPath });
const forgeEnv = async (app, repoPath) => {
  const { resolveForgeForRepo } = await import('../forgeAuth.js');
  const forge = await resolveForgeForRepo(repoPath, { forgeAccount: app.forgeAccount });
  return withoutServerSecretsEnv(forge?.env);
};
const readPr = async (...args) => (await import('../upstreamContributionFollowUp.js')).readContributionPullRequest(...args);

export function normalizeContributionFollowUp(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Number.isSafeInteger(raw.number) || raw.number < 1
    || !SHA.test(raw.headSha || '') || !REPO.test(raw.upstreamRepo || '') || !REPO.test(raw.originRepo || '')
    || typeof raw.headBranch !== 'string' || !raw.headBranch || raw.headBranch.length > 255
    || /[\x00-\x20\x7f]/.test(raw.headBranch) || raw.headBranch.startsWith('-')) return null;
  return { number: raw.number, headSha: raw.headSha.toLowerCase(), headBranch: raw.headBranch,
    upstreamRepo: raw.upstreamRepo, originRepo: raw.originRepo,
    ...(Number.isSafeInteger(raw.headRepositoryId) && raw.headRepositoryId > 0 ? { headRepositoryId: raw.headRepositoryId } : {}),
    ...(Number.isSafeInteger(raw.baseRepositoryId) && raw.baseRepositoryId > 0 ? { baseRepositoryId: raw.baseRepositoryId } : {}),
    ...(typeof raw.baseBranch === 'string' && raw.baseBranch.length <= 255 ? { baseBranch: raw.baseBranch } : {}) };
}

function assertTargets(target, pin) {
  if (!target || !same(target.upstream.repoSpec, pin.upstreamRepo) || !same(target.origin.repoSpec, pin.originRepo)
    || (pin.baseBranch && target.upstream.branch !== pin.baseBranch)
    || (pin.originId && pin.originId !== target.origin.repositoryId) || (pin.upstreamId && pin.upstreamId !== target.upstream.repositoryId)) throw new Error('Contribution repository or default branch changed; requeue after verifying the new target.');
}

async function assertFeatureBranch(branch, target, sourceWorkspace, git) {
  if (!branch || branch === target.origin.branch || branch === target.upstream.branch) throw new Error('Contribution must use a distinct feature branch.');
  await git(['check-ref-format', '--branch', branch], sourceWorkspace);
  const current = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], sourceWorkspace)).stdout.trim();
  if (current === branch) throw new Error('Contribution cannot modify the managed runtime checkout branch.');
}

export async function prepareContributionTask({ app, task, sourceWorkspace, git = execGit, resolve = resolveTarget, verify = readPr }) {
  if (app?.contributionMode !== 'upstream') {
    if (task.metadata?.contributionExecution || task.metadata?.contributionFollowUp) throw new Error('Upstream contribution mode is no longer enabled.');
    return null;
  }
  const target = await resolve(app, sourceWorkspace);
  if (!target) throw new Error('Contribution target could not be verified.');
  const prior = task.metadata?.contributionExecution;
  if (prior) assertTargets(target, prior);
  let followUp = null;
  let baseSha;
  if (task.metadata?.contributionFollowUp) {
    const pin = normalizeContributionFollowUp(task.metadata.contributionFollowUp);
    if (!pin) throw new Error('Malformed upstream contribution follow-up.');
    assertTargets(target, pin);
    await assertFeatureBranch(pin.headBranch, target, sourceWorkspace, git);
    followUp = await verify(app, pin.number, { expectedHeadSha: pin.headSha, expectedHeadBranch: pin.headBranch,
      expectedUpstreamRepo: pin.upstreamRepo, expectedOriginRepo: pin.originRepo, expectedOriginRepositoryId: pin.headRepositoryId, expectedUpstreamRepositoryId: pin.baseRepositoryId, expectedBaseBranch: pin.baseBranch, repoPath: sourceWorkspace });
    baseSha = pin.headSha;
  } else {
    if (resolveTaskTargetBranch(task.metadata) || prior?.assignedBranch) throw new Error('Old contribution work is preserved. Resume through the exact upstream PR, or create a fresh task.');
    const url = 'https://' + target.upstream.webHost + '/' + target.upstream.fullName + '.git';
    const refs = (await git(['ls-remote', '--exit-code', url, target.upstream.ref], sourceWorkspace, gitOptions())).stdout.trim().split('\n');
    const [head, ref] = refs[0]?.split('\t') || [];
    if (refs.length !== 1 || !SHA.test(head || '') || ref !== target.upstream.ref) throw new Error('Could not verify fresh upstream default head.');
    await git(['fetch', '--no-tags', '--no-write-fetch-head', url, head], sourceWorkspace, gitOptions());
    if ((await git(['rev-parse', '--verify', head + '^{commit}'], sourceWorkspace)).stdout.trim() !== head) throw new Error('Upstream base not available locally.');
    baseSha = head;
  }
  const pin = { upstreamRepo: target.upstream.repoSpec, originRepo: target.origin.repoSpec, baseBranch: target.upstream.branch,
    baseSha, sourceWorkspace, originId: target.origin.repositoryId, upstreamId: target.upstream.repositoryId, ...(followUp ? { followUp: normalizeContributionFollowUp(followUp) } : {}) };
  task.metadata = { ...task.metadata, contributionExecution: pin,
    ...(followUp ? { contributionFollowUp: normalizeContributionFollowUp(followUp), existingBranch: followUp.headBranch } : {}),
    useWorktree: true, openPR: true, prCompletion: 'leave-open', autoApprovePR: false, adminMerge: false,
    useAutoMerge: false, reviewLoop: false, discardWorktree: false, slashdoCommand: null, slashdoArgs: null };
  return pin;
}

export async function publishContribution({ task, pin, workspacePath, agentId, git = execGit, resolve = resolveTarget, verify = readPr, getApp = getAppById, gh = execGh, getForgeEnv = forgeEnv }) {
  if (!pin?.assignedBranch || !pin.baseSha || !pin.sourceWorkspace || workspacePath === pin.sourceWorkspace) throw new Error('Contribution workspace provenance is missing.');
  const app = await getApp(task.metadata.app);
  if (app?.contributionMode !== 'upstream') throw new Error('Contribution mode changed; work is preserved.');
  const target = await resolve(app, pin.sourceWorkspace);
  assertTargets(target, pin);
  const branch = pin.assignedBranch;
  await assertFeatureBranch(branch, target, pin.sourceWorkspace, git);
  const branchNow = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], workspacePath)).stdout.trim();
  if (branchNow !== branch) throw new Error('Contribution checkout is no longer on its assigned branch.');
  // A successful delivery is a clean committed descendant of the actual pinned base.
  const dirty = (await git(['status', '--porcelain=v1', '--untracked-files=all'], workspacePath)).stdout.split('\n')
    .filter(line => line && line !== '?? .agent-done-' + agentId);
  if (dirty.length) throw new Error('Contribution contains uncommitted changes; work preserved.');
  const head = (await git(['rev-parse', '--verify', 'HEAD^{commit}'], workspacePath)).stdout.trim();
  if (!SHA.test(head)) throw new Error('Contribution head is invalid.');
  await git(['merge-base', '--is-ancestor', pin.baseSha, head], workspacePath);
  const verifyOptions = { expectedHeadSha: head, expectedHeadBranch: branch, expectedUpstreamRepo: pin.upstreamRepo,
    expectedOriginRepo: pin.originRepo, expectedOriginRepositoryId: pin.originId, expectedUpstreamRepositoryId: pin.upstreamId, expectedBaseBranch: pin.baseBranch, repoPath: pin.sourceWorkspace };
  if (head === pin.baseSha && !pin.followUp) return { empty: true, branch };
  // Existing open PRs are deduplicated before publication. A follow-up must still
  // match the head reviewed when queued (or the exact new head from a prior attempt).
  const env = { ...(await getForgeEnv(app, workspacePath)), GH_HOST: target.upstream.apiHost };
  const listed = JSON.parse(await gh(['api', '--hostname', target.upstream.apiHost, '--method', 'GET',
    'repos/' + target.upstream.fullName + '/pulls', '-f', 'state=open', '-f', 'head=' + target.origin.owner + ':' + branch,
    '-f', 'base=' + target.upstream.branch], 30000, { cwd: workspacePath, env }));
  if (!Array.isArray(listed) || listed.length > 1) throw new Error('Ambiguous upstream pull request.');
  if (listed.length === 1 && listed[0]?.head?.sha === head) {
    if (pin.followUp && listed[0].number !== pin.followUp.number) throw new Error('Wrong follow-up PR.');
    return { branch, ...(await verify(app, listed[0].number, verifyOptions)) };
  }
  if (pin.followUp) {
    if (listed.length !== 1 || listed[0].number !== pin.followUp.number) throw new Error('Upstream follow-up PR is no longer open.');
    await verify(app, pin.followUp.number, { ...verifyOptions, expectedHeadSha: pin.followUp.headSha });
  } else if (listed.length) throw new Error('Another upstream pull request already owns this branch.');
  // Check the actual push URL at the point of use, not the model's remote selection.
  assertTargets(await resolve(app, workspacePath), pin);
  const remoteRef = 'refs/heads/' + branch;
  const pushUrl = 'https://' + target.origin.webHost + '/' + target.origin.fullName + '.git';
  const remoteOutput = (await git(['ls-remote', pushUrl, remoteRef], workspacePath, gitOptions())).stdout.trim();
  const expectedRemote = pin.followUp?.headSha;
  if (remoteOutput && remoteOutput !== head + '\t' + remoteRef
    && (!expectedRemote || remoteOutput !== expectedRemote + '\t' + remoteRef)) throw new Error('Fork branch changed; refusing publication.');
  if (expectedRemote && !remoteOutput) throw new Error('Fork follow-up branch disappeared.');
  await git(['push', pushUrl, head + ':' + remoteRef], workspacePath, { ...gitOptions(), timeout: 240000, processGroup: true });
  if (pin.followUp) return { branch, ...(await verify(app, pin.followUp.number, verifyOptions)) };
  const title = String(task.description || 'PortOS contribution').split('\n')[0].trim().slice(0, 150) || 'PortOS contribution';
  const issue = /^\d+$/.test(String(task.metadata.claimTarget || '')) ? String(task.metadata.claimTarget) : null;
  const body = 'Proposed contribution for maintainer review.\n\n' + (issue ? 'Refs #' + issue + '\n\n' : '') + 'This PR is intentionally left open for upstream maintainers.';
  const output = (await gh(['pr', 'create', '--repo', target.upstream.repoSpec, '--head', target.origin.owner + ':' + branch,
    '--base', target.upstream.branch, '--title', title, '--body', body], 60000, { cwd: workspacePath, env })).trim();
  const number = Number(output.match(/\/pull\/(\d+)\/?$/)?.[1]);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Upstream PR creation did not return a verifiable reference; check upstream before retrying.');
  return { branch, ...(await verify(app, number, verifyOptions)) };
}
