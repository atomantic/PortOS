/** Server-owned, opt-in contribution checkout and publication. Never touches the runtime branch. */
import { isDeepStrictEqual } from 'node:util';
import { execGit } from '../../lib/execGit.js';
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { parseGitRemoteUrl } from '../../lib/gitRemote.js';
import { githubApiHost } from '../../lib/workTracker.js';
import { resolveTaskTargetBranch } from '../../lib/taskTargetBranch.js';
import { execGh } from '../github/ghCli.js';
import { getAppById } from '../apps.js';
import { verifyContributionStartupRetry } from './contributionStartupRetry.js';
import { auditFindingsCheckpointPath } from '../../lib/auditFindings.js';
import { readContributionSummary } from './upstreamContributionSummary.js';

const SHA = /^[a-f0-9]{40}$/i;
const REPO = /^[a-z0-9.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const gitOptions = () => ({ env: { ...withoutServerSecretsEnv(), GIT_TERMINAL_PROMPT: '0' } });
const resolveTarget = async (app, repoPath) => (await import('../managedAppRepositories.js')).resolveAppContributionTarget(app, { repoPath });
const forgeEnv = async (app, repoPath) => {
  const { resolveForgeExecOptions } = await import('../forgeExecOptions.js');
  const forge = await resolveForgeExecOptions(repoPath, { forgeAccount: app.forgeAccount });
  return withoutServerSecretsEnv(forge?.env);
};
const featureAllowed = async (branch, target, workspace) => {
  const { isContributionFeatureBranch, readContributionRuntimeBranches } = await import('../upstreamContributionFollowUp.js');
  return isContributionFeatureBranch(branch, target.origin, target.upstream, await readContributionRuntimeBranches(workspace));
};
const readPr = async (...args) => (await import('../upstreamContributionFollowUp.js')).readContributionPullRequest(...args);

export function normalizeContributionFollowUp(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Number.isSafeInteger(raw.number) || raw.number < 1
    || !SHA.test(raw.headSha || '') || !REPO.test(raw.upstreamRepo || '') || !REPO.test(raw.originRepo || '')
    || !Number.isSafeInteger(raw.headRepositoryId) || raw.headRepositoryId <= 0
    || !Number.isSafeInteger(raw.baseRepositoryId) || raw.baseRepositoryId <= 0
    || typeof raw.baseBranch !== 'string' || !raw.baseBranch || raw.baseBranch.length > 255
    || typeof raw.headBranch !== 'string' || !raw.headBranch || raw.headBranch.length > 255
    || /[\x00-\x20\x7f]/.test(raw.headBranch) || raw.headBranch.startsWith('-')) return null;
  return { number: raw.number, headSha: raw.headSha.toLowerCase(), headBranch: raw.headBranch,
    upstreamRepo: raw.upstreamRepo, originRepo: raw.originRepo,
    url: 'https://' + raw.upstreamRepo + '/pull/' + raw.number,
    ...(Number.isSafeInteger(raw.headRepositoryId) && raw.headRepositoryId > 0 ? { headRepositoryId: raw.headRepositoryId } : {}),
    ...(Number.isSafeInteger(raw.baseRepositoryId) && raw.baseRepositoryId > 0 ? { baseRepositoryId: raw.baseRepositoryId } : {}),
    ...(typeof raw.baseBranch === 'string' && raw.baseBranch.length <= 255 ? { baseBranch: raw.baseBranch } : {}) };
}

function assertTargets(target, pin) {
  if (!target || !same(target.upstream.repoSpec, pin.upstreamRepo) || !same(target.origin.repoSpec, pin.originRepo)
    || (pin.baseBranch && target.upstream.branch !== pin.baseBranch)
    || (pin.originId && pin.originId !== target.origin.repositoryId) || (pin.upstreamId && pin.upstreamId !== target.upstream.repositoryId)) throw new Error('Contribution repository or default branch changed; requeue after verifying the new target.');
}

export async function verifyQueuedContributionTarget(app, metadata, sourceWorkspace, resolve = resolveTarget) {
  const pin = metadata?.contributionTargetAtQueue;
  if (metadata?.contributionModeAtQueue !== 'upstream' || !pin
    || !REPO.test(pin.upstreamRepo || '') || !REPO.test(pin.originRepo || '')
    || !Number.isSafeInteger(pin.originId) || pin.originId <= 0 || !Number.isSafeInteger(pin.upstreamId) || pin.upstreamId <= 0
    || typeof pin.baseBranch !== 'string' || !pin.baseBranch || pin.baseBranch.length > 255) {
    throw new Error('Missing verified upstream queue authority. Requeue this contribution.');
  }
  const target = await resolve(app, sourceWorkspace);
  assertTargets(target, pin);
  return target;
}

async function assertFeatureBranch(branch, target, sourceWorkspace, git, checkFeature) {
  if (!branch || branch === target.origin.branch || branch === target.upstream.branch) throw new Error('Contribution must use a distinct feature branch.');
  await git(['check-ref-format', '--branch', branch], sourceWorkspace);
  const current = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], sourceWorkspace)).stdout.trim();
  if (current === branch || !await checkFeature(branch, target, sourceWorkspace)) throw new Error('Contribution cannot modify a protected or managed runtime checkout branch.');
}

export async function prepareContributionTask({ app, task, sourceWorkspace, issueOnlyAudit = false, git = execGit, resolve = resolveTarget, verify = readPr, checkFeature = featureAllowed, verifyStartupRetry = verifyContributionStartupRetry }) {
  if (app?.contributionMode !== 'upstream') {
    if (task.metadata?.contributionExecution || task.metadata?.contributionFollowUp) throw new Error('Upstream contribution mode is no longer enabled.');
    return null;
  }
  const target = await verifyQueuedContributionTarget(app, task.metadata, sourceWorkspace, resolve);
  const prior = task.metadata?.contributionExecution;
  if (prior) {
    assertTargets(target, prior);
    if (Boolean(prior.issueOnlyAudit) !== issueOnlyAudit) throw new Error('Contribution audit mode changed; requeue this task.');
  }
  if (issueOnlyAudit && task.metadata?.contributionFollowUp) throw new Error('An issue-only audit cannot update a pull request.');
  let followUp = null;
  let baseSha;
  let startupRetry = null;
  if (task.metadata?.contributionFollowUp) {
    const pin = normalizeContributionFollowUp(task.metadata.contributionFollowUp);
    if (!pin) throw new Error('Malformed upstream contribution follow-up.');
    assertTargets(target, { ...pin, originId: pin.headRepositoryId, upstreamId: pin.baseRepositoryId });
    await assertFeatureBranch(pin.headBranch, target, sourceWorkspace, git, checkFeature);
    followUp = await verify(app, pin.number, { expectedHeadSha: pin.headSha, expectedHeadBranch: pin.headBranch,
      expectedUpstreamRepo: pin.upstreamRepo, expectedOriginRepo: pin.originRepo, expectedOriginRepositoryId: pin.headRepositoryId, expectedUpstreamRepositoryId: pin.baseRepositoryId, expectedBaseBranch: pin.baseBranch, repoPath: sourceWorkspace });
    baseSha = pin.headSha;
  } else {
    if (resolveTaskTargetBranch(task.metadata) || prior?.assignedBranch) {
      if (prior?.assignedBranch && (!resolveTaskTargetBranch(task.metadata) || resolveTaskTargetBranch(task.metadata) === prior.assignedBranch)) {
        await assertFeatureBranch(prior.assignedBranch, target, sourceWorkspace, git, checkFeature);
        startupRetry = await verifyStartupRetry({ task, pin: prior, target, sourceWorkspace, git, forgeEnv: () => forgeEnv(app, sourceWorkspace) }).catch(() => null);
      }
      if (!startupRetry) throw new Error('Old contribution work is preserved. If the prior attempt never started, retry only after its pristine, unpublished checkout can be verified; otherwise resume through the exact upstream PR or create a fresh task.');
      baseSha = prior.baseSha;
    } else {
      const url = 'https://' + target.upstream.webHost + '/' + target.upstream.fullName + '.git';
      const refs = (await git(['ls-remote', '--exit-code', url, target.upstream.ref], sourceWorkspace, gitOptions())).stdout.trim().split('\n');
      const [head, ref] = refs[0]?.split('\t') || [];
      if (refs.length !== 1 || !SHA.test(head || '') || ref !== target.upstream.ref) throw new Error('Could not verify fresh upstream default head.');
      await git(['fetch', '--no-tags', '--no-write-fetch-head', url, head], sourceWorkspace, gitOptions());
      if ((await git(['rev-parse', '--verify', head + '^{commit}'], sourceWorkspace)).stdout.trim() !== head) throw new Error('Upstream base not available locally.');
      baseSha = head;
    }
  }
  const pin = startupRetry ? prior : { upstreamRepo: target.upstream.repoSpec, originRepo: target.origin.repoSpec, baseBranch: target.upstream.branch,
    baseSha, sourceWorkspace, ...(issueOnlyAudit ? { issueOnlyAudit: true } : {}), originId: target.origin.repositoryId, upstreamId: target.upstream.repositoryId, ...(followUp ? { followUp: normalizeContributionFollowUp(followUp) } : {}) };
  task.metadata = { ...task.metadata, contributionExecution: pin,
    ...(startupRetry ? { existingBranch: startupRetry.branch, resumeWorktreePath: startupRetry.worktreePath, resumedFromAgentId: startupRetry.agentId } : {}),
    ...(followUp ? { contributionFollowUp: normalizeContributionFollowUp(followUp), existingBranch: followUp.headBranch } : {}),
    useWorktree: true, openPR: !issueOnlyAudit, ...(issueOnlyAudit ? { noCodeOutput: true, auditDispositionVersion: 1 } : {}), prCompletion: 'leave-open', autoApprovePR: false, adminMerge: false,
    useAutoMerge: false, reviewLoop: false, discardWorktree: false, slashdoCommand: null, slashdoArgs: null };
  return pin;
}

export async function publishContribution({ task, pin, workspacePath, agentId, codingRun = {}, git = execGit, resolve = resolveTarget, verify = readPr, getApp = getAppById, gh = execGh, getForgeEnv = forgeEnv, checkFeature = featureAllowed }) {
  if (!pin?.assignedBranch || !pin.baseSha || !pin.sourceWorkspace || workspacePath === pin.sourceWorkspace) throw new Error('Contribution workspace provenance is missing.');
  const app = await getApp(task.metadata.app);
  if (app?.contributionMode !== 'upstream') throw new Error('Contribution mode changed; work is preserved.');
  const target = await resolve(app, pin.sourceWorkspace);
  assertTargets(target, pin);
  const revalidatePublication = async () => {
    const current = await getApp(task.metadata.app);
    if (current?.contributionMode !== 'upstream' || current.repoPath !== app.repoPath
      || !isDeepStrictEqual(current.forgeAccount, app.forgeAccount)) throw new Error('Contribution configuration changed; publication held.');
    assertTargets(await resolve(current, workspacePath), pin);
  };
  const branch = pin.assignedBranch;
  await assertFeatureBranch(branch, target, pin.sourceWorkspace, git, checkFeature);
  const branchNow = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], workspacePath)).stdout.trim();
  if (branchNow !== branch) throw new Error('Contribution checkout is no longer on its assigned branch.');
  // A successful delivery is a clean committed descendant of the actual pinned base.
  const checkpoint = Number(task.metadata?.auditDispositionVersion) === 1
    ? auditFindingsCheckpointPath('.', agentId) : null;
  const dirty = (await git(['status', '--porcelain=v1', '--untracked-files=all'], workspacePath)).stdout.split('\n')
    .filter(line => line && line !== '?? .agent-done-' + agentId
      && (!checkpoint || line !== '?? ' + checkpoint));
  if (dirty.length) throw new Error('Contribution contains uncommitted changes; work preserved.');
  const head = (await git(['rev-parse', '--verify', 'HEAD^{commit}'], workspacePath)).stdout.trim();
  if (!SHA.test(head)) throw new Error('Contribution head is invalid.');
  await git(['merge-base', '--is-ancestor', pin.baseSha, head], workspacePath);
  if (pin.issueOnlyAudit && head !== pin.baseSha) throw new Error('Issue-only audit changed the assigned checkout; no pull request will be published.');
  const verifyOptions = { expectedHeadSha: head, expectedHeadBranch: branch, expectedUpstreamRepo: pin.upstreamRepo,
    expectedOriginRepo: pin.originRepo, expectedOriginRepositoryId: pin.originId, expectedUpstreamRepositoryId: pin.upstreamId, expectedBaseBranch: pin.baseBranch, repoPath: pin.sourceWorkspace };
  if (head === pin.baseSha && !pin.followUp) return { empty: true, branch };
  // An audit register is local evidence, not contributor source. Check its
  // whole unpublished commit range, not merely the final working tree.
  if (checkpoint && (await git(['log', '--format=%H', pin.baseSha + '..' + head, '--',
    checkpoint, '.agent-done-' + agentId], workspacePath)).stdout.trim()) {
    throw new Error('Audit contribution history contains a local evidence file; publication held.');
  }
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
  const pushUrls = (await git(['remote', 'get-url', '--push', '--all', 'origin'], workspacePath)).stdout.trim().split('\n');
  if (!pushUrls.length || pushUrls.some(url => {
    const parsed = parseGitRemoteUrl(url);
    return !parsed || !/^(?:https:\/\/|ssh:\/\/|[a-z0-9._-]+@[^:]+:)/i.test(url)
      || !same(githubApiHost(parsed.host), target.origin.apiHost) || !same(parsed.owner + '/' + parsed.repo, target.origin.fullName);
  })) throw new Error('Origin push transport no longer points to the verified fork.');
  const expectedRemote = pin.followUp?.headSha;
  // All configured push endpoints were verified against the fork. Read the
  // precise destination(s) first; keep git's SSH aliases/account selection.
  for (const pushUrl of new Set(pushUrls)) {
    const remoteOutput = await git(['ls-remote', pushUrl, remoteRef], workspacePath, gitOptions())
      .then(result => result.stdout.trim(), () => { throw new Error('Could not read the verified fork branch.'); });
    if (remoteOutput && remoteOutput !== head + '\t' + remoteRef
      && (!expectedRemote || remoteOutput !== expectedRemote + '\t' + remoteRef)) throw new Error('Fork branch changed; refusing publication.');
    if (expectedRemote && !remoteOutput) throw new Error('Fork follow-up branch disappeared.');
  }
  // Build the message from exact committed objects before publishing any ref.
  // Follow-ups and recovered PRs keep the maintainer's existing title/body.
  const issue = /^\d+$/.test(String(task.metadata.claimTarget || '')) ? String(task.metadata.claimTarget) : null;
  const summary = pin.followUp ? null : await readContributionSummary({
    git, workspacePath, baseSha: pin.baseSha, headSha: head, gitOptions: gitOptions(), issue, codingRun,
  });
  await revalidatePublication();
  await git(['push', '--no-follow-tags', '--recurse-submodules=no', 'origin', head + ':' + remoteRef], workspacePath, { ...gitOptions(), timeout: 240000, processGroup: true })
    .catch(() => { throw new Error('Push to the verified fork failed; work preserved.'); });
  if (pin.followUp) return { branch, ...(await verify(app, pin.followUp.number, verifyOptions)) };
  const { title, body } = summary;
  await revalidatePublication();
  const output = (await gh(['pr', 'create', '--repo', target.upstream.repoSpec, '--head', target.origin.owner + ':' + branch,
    '--base', target.upstream.branch, '--title', title, '--body', body], 60000, { cwd: workspacePath, env })).trim();
  const number = Number(output.match(/\/pull\/(\d+)\/?$/)?.[1]);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Upstream PR creation did not return a verifiable reference; check upstream before retrying.');
  return { branch, ...(await verify(app, number, verifyOptions)) };
}
