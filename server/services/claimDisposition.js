/** Read-only completion evidence for an issue claim or an exhausted GitHub picker. */
import { resolve } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { hasClaimFlowContract } from '../lib/claimFlowTaskTypes.js';
import { liveClaimBranches } from '../lib/claimContinuation.js';
import { claimIssueNumber } from '../lib/issueClaimEvidence.js';
import { expandHome, safeJSONParse } from '../lib/fileUtils.js';
import { resolveAppForgeTarget } from '../lib/workTracker.js';
import { sameCheckoutPath } from '../lib/pathContainment.js';
import { getAppDataForTask } from './agent/agentAppWorkspace.js';
import { listWorktrees } from './worktreeManager.js';
import { getInstanceId } from './instanceIdentity.js';

const unverified = reason => ({ status: 'unverified', reason });
const sameRepo = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const positiveIssue = value => /^[1-9]\d*$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
// `needs-input` is the park the claim prompt's Phase 3 applies, so a parked
// claim must settle here instead of retrying until its budget is exhausted.
const PARK_LABELS = new Set(['blocked', 'needs-input']);
// Dispositions that delivered no change, so the bound checkout must hold none.
const NO_CODE_DISPOSITIONS = new Set(['operator-blocked', 'ci-recovered']);

async function trustedGithubEvent(event, target, run) {
  const { createGithubActorTrust } = await import('./forgeActorTrust.js');
  const trust = await createGithubActorTrust({ runGh: run, host: target.apiHost, repoFullName: target.fullName });
  return trust.isTrusted(event.actor?.login);
}

// A relaunch continues the previous run's claim checkout as its own worktree and
// may never bind it. Branch and path must both match: a branch name alone can be
// another run's checkout, and a released branch was handed to another owner.
function isOwnCheckout(metadata, branch, path) {
  return metadata?.isWorktree === true && metadata.worktreeBranch === branch
    && !metadata.claimReleasedBranches?.includes(branch) && sameCheckoutPath(metadata.workspacePath, path);
}

function parseClaimIssueBranches(branches) {
  if (!Array.isArray(branches) || !branches.length) return null;
  const numbers = branches.map(branch => typeof branch === 'string'
    ? positiveIssue(branch.match(/^claim\/issue-([1-9]\d*)$/)?.[1]) : null);
  return numbers.every(Boolean) ? [...new Set(numbers)] : null;
}

// Non-handoff released branches may self-settle once their checkout is gone and
// the forge confirms the disposition. Handoff releases transfer ownership to
// another run, so the handing-off run cannot self-settle them.
function releasedClaimIssues(agent) {
  const released = agent?.metadata?.claimReleasedBranches;
  if (!Array.isArray(released) || !released.length) return null;
  const handoffs = agent.metadata?.claimHandoffBranches;
  if (handoffs != null && (!Array.isArray(handoffs) || handoffs.length)) return null;
  return parseClaimIssueBranches(released);
}

function hasLiveWorktreeForIssues(worktrees, numbers) {
  const branches = new Set(Array.from(numbers, number => `claim/issue-${number}`));
  return worktrees.some(tree => branches.has(tree.branch?.replace(/^refs\/heads\//, '')));
}

function unboundPicker(agent, source, instanceId, { allowReleasedBranches = false } = {}) {
  const meta = agent.metadata;
  const emptyKeys = allowReleasedBranches
    ? ['claimBranches', 'completedCheckouts']
    : ['claimBranches', 'claimReleasedBranches', 'completedCheckouts'];
  return meta?.configClaimFlow === true && meta.claimPicksOwnBranch === true && meta.isWorktree === false
    && meta.instanceId === instanceId && sameCheckoutPath(meta.sourceWorkspace || meta.workspacePath, source)
    && sameCheckoutPath(meta.workspacePath, source)
    && !meta.claimBranch && !meta.worktreeBranch && !meta.resumedFromAgentId && meta.claimSelection == null
    && emptyKeys.every(key =>
      meta[key] == null || (Array.isArray(meta[key]) && !meta[key].length))
    && (meta.checkoutCapture == null || meta.checkoutCapture.status === 'captured')
    && !meta.cleanupOutcome && !Object.keys(meta.cleanupOutcomes || {}).length
    && !meta.reviewHandoff && !agent.result?.cleanupPending;
}

async function verifyQueueOwnership({ task, agent, source, inFlight, target, run }) {
  const instanceId = await getInstanceId();
  if (!instanceId || instanceId === 'unknown' || !unboundPicker(agent, source, instanceId)) return false;
  const [{ readAgentsStateForSafetyCheck }, { getAgentRecord }] = await Promise.all([
    import('./cos/cosState.js'), import('./cos/cosAgentRecord.js'),
  ]);
  const snapshot = await readAgentsStateForSafetyCheck();
  const records = snapshot?.agents;
  const current = records?.[agent.id];
  if (snapshot?.trusted !== true || current?.id !== agent.id || current.taskId !== task.id
    || !Number.isFinite(Date.parse(agent.startedAt)) || current.startedAt !== agent.startedAt
    || !unboundPicker(current, source, instanceId)) return false;

  const agents = Object.values(records);
  if (agents.some(row => !row || !['running', 'paused', 'completed'].includes(row.status))) return false;
  const priorById = new Map(agents.filter(row => row.taskId === task.id && row.id !== current.id).map(row => [row.id, row]));
  const pending = new Set([...priorById.keys(), task.metadata?.deliveryDecisionAgentId, current.metadata.priorClaimDeliveryAgentId]
    .filter(id => id != null));
  const priorReleasedIssues = new Set();
  for (const id of pending) {
    if (typeof id !== 'string' || !/^agent-[a-z0-9-]+$/i.test(id) || id === current.id) return false;
    const prior = priorById.get(id) || await getAgentRecord(id);
    if (prior?.id !== id || prior.taskId !== task.id || prior.status !== 'completed'
      || !(Date.parse(prior.completedAt) <= Date.parse(current.startedAt))) return false;
    if (!unboundPicker(prior, source, instanceId)) {
      if (!unboundPicker(prior, source, instanceId, { allowReleasedBranches: true })) return false;
      const released = releasedClaimIssues(prior);
      if (!released?.length) return false;
      for (const number of released) priorReleasedIssues.add(number);
      if (priorReleasedIssues.size > 50) return false;
    }
    const predecessor = prior.metadata.priorClaimDeliveryAgentId;
    if (predecessor != null) pending.add(predecessor);
  }
  if (priorReleasedIssues.size) {
    const worktrees = await listWorktrees(source).catch(() => null);
    if (!Array.isArray(worktrees) || hasLiveWorktreeForIssues(worktrees, priorReleasedIssues)) return false;
    for (const number of priorReleasedIssues) {
      const disposition = await readGithubClaimDisposition({ number, target, run });
      if (disposition.status !== 'verified') return false;
      if (NO_CODE_DISPOSITIONS.has(disposition.disposition) && !isCommitSha(disposition.defaultCommit)) return false;
    }
  }

  // Use the ownership snapshot taken after the forge reads. A live binding may
  // precede the GitHub assignee, label, ref or PR by an entire pre-claim check.
  const others = agents.filter(row => row.taskId !== task.id && row.status !== 'completed' &&
    (row.metadata?.claimBranch || row.metadata?.claimBranches != null || row.metadata?.configClaimFlow === true));
  if (others.some(({ metadata: meta }) => {
    const workspace = meta.sourceWorkspace || meta.workspacePath;
    return typeof workspace !== 'string' || !workspace || sameCheckoutPath(workspace, source)
      && ['claimBranches', 'claimReleasedBranches'].some(key => meta[key] != null
        && (!Array.isArray(meta[key]) || meta[key].some(branch => typeof branch !== 'string')));
  })) return false;
  for (const branch of liveClaimBranches(others, source)) {
    const number = claimIssueNumber(branch);
    if (number !== null) inFlight.add(number);
  }
  return true;
}

async function verifyGithubQueueDisposition({ task, agent, source, target, run }) {
  const { readGithubClaimQueue } = await import('./claimGithubQueue.js');
  const queue = await readGithubClaimQueue({ target, run, source, metadata: task.metadata });
  if (!queue) return unverified('claim-queue-incomplete');
  if (!await verifyQueueOwnership({ task, agent, source, inFlight: queue.inFlight, target, run })) return unverified('claim-queue-ownership-unverified');
  if (queue.hasEligibleIssue()) return unverified('claim-queue-actionable');
  return { status: 'verified', disposition: 'queue-exhausted', tracker: 'github',
    repository: `${target.webHost}/${target.fullName}`, taskId: task.id, candidateCount: queue.candidateCount };
}

async function selectedIssues(task, agent, context) {
  const branches = agent?.metadata?.claimBranches;
  if (branches != null && !Array.isArray(branches)) return null;
  if (Array.isArray(branches) && branches.length) {
    // Every bound child must be accounted for; never settle an entire swarm by
    // presenting one convenient closed issue. Unknown branch formats refuse.
    const numbers = parseClaimIssueBranches(branches);
    return numbers ? { numbers, fromReleased: false } : null;
  }
  const number = positiveIssue(task.metadata?.claimTarget);
  if (number) return { numbers: [number], fromReleased: false };
  if (task.metadata?.claimTarget) return null;
  const released = agent?.metadata?.claimReleasedBranches;
  if (released != null && !Array.isArray(released)) return null;
  if (Array.isArray(released) && released.length) {
    const numbers = releasedClaimIssues(agent);
    return numbers ? { numbers, fromReleased: true } : null;
  }
  if (!agent.metadata?.claimSelection) return null;
  const { claimSelectionIssues } = await import('./cos/cosClaimSelection.js');
  const numbers = claimSelectionIssues(agent, task, { ...context, instanceId: await getInstanceId() });
  return numbers ? { numbers, fromReleased: false } : null;
}

const PR_FIELDS = `number merged mergedAt baseRefName baseRepository { nameWithOwner }
  mergeCommit { oid } closingIssuesReferences(first:100) { nodes { number repository { nameWithOwner } } }`;
const CLAIM_QUERY = `query($owner:String!,$name:String!,$number:Int!) {
  repository(owner:$owner,name:$name) { nameWithOwner defaultBranchRef { name target { oid } }
    issue(number:$number) { number state stateReason repository { nameWithOwner }
      labels(first:100) { nodes { name } }
      timelineItems(last:100,itemTypes:[CLOSED_EVENT,CROSS_REFERENCED_EVENT,LABELED_EVENT,UNLABELED_EVENT]) { nodes {
        ... on ClosedEvent { __typename actor { login } createdAt closer { __typename ... on PullRequest { ${PR_FIELDS} } } }
        ... on CrossReferencedEvent { source { __typename ... on PullRequest { ${PR_FIELDS} } } }
        ... on LabeledEvent { __typename actor { login } createdAt label { name } }
        ... on UnlabeledEvent { __typename actor { login } createdAt label { name } }
      } }
    }
  }
}`;

function deliveredPr(pr, number, target, defaultBranch, closedAt) {
  return pr?.__typename === 'PullRequest' && pr.merged === true
    && Number.isSafeInteger(pr.number) && pr.number > 0
    && isCommitSha(pr.mergeCommit?.oid)
    && sameRepo(pr.baseRepository?.nameWithOwner, target.fullName) && pr.baseRefName === defaultBranch
    && Number.isFinite(Date.parse(pr.mergedAt)) && Date.parse(pr.mergedAt) <= Date.parse(closedAt)
    && pr.closingIssuesReferences?.nodes?.some(issue => issue.number === number
      && sameRepo(issue.repository?.nameWithOwner, target.fullName));
}

export async function readGithubClaimDisposition({ number, target, run, includeDefaultCommit = false }) {
  const [owner, name] = target.fullName.split('/');
  const raw = await run(['api', 'graphql', '--hostname', target.apiHost, '-f', `query=${CLAIM_QUERY}`,
    '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`]);
  const response = safeJSONParse(raw, null, { logError: false });
  const repository = response?.data?.repository;
  const issue = repository?.issue;
  if (response?.errors || !sameRepo(repository?.nameWithOwner, target.fullName)
    || issue?.number !== number || !sameRepo(issue.repository?.nameWithOwner, target.fullName)) {
    return unverified('issue-not-closed-or-mismatched');
  }
  const events = issue.timelineItems?.nodes;
  const parkLabels = new Set((issue.labels?.nodes || []).map(label => label.name).filter(name => PARK_LABELS.has(name)));
  if (issue.state === 'OPEN' && parkLabels.size) {
    const blocked = Array.isArray(events) ? events.filter(event => parkLabels.has(event?.label?.name)).at(-1) : null;
    if (blocked?.__typename !== 'LabeledEvent' || !Number.isFinite(Date.parse(blocked.createdAt))
      || !await trustedGithubEvent(blocked, target, run)) return unverified('block-authority-unverified');
    return { status: 'verified', disposition: 'operator-blocked', issue: number,
      blockedAt: blocked.createdAt, blockedBy: blocked.actor.login,
      defaultBranch: repository.defaultBranchRef?.name, defaultCommit: repository.defaultBranchRef?.target?.oid };
  }
  if (issue.state !== 'CLOSED') return unverified('issue-not-closed-or-mismatched');
  if (!Array.isArray(events)) return unverified('closure-unavailable');
  const closed = events.filter(event => event?.__typename === 'ClosedEvent').at(-1);
  if (!closed || !Number.isFinite(Date.parse(closed.createdAt))) return unverified('closure-unavailable');
  if (issue.stateReason === 'NOT_PLANNED') {
    // A typed stand-down is distinct from delivery. Only a repository operator
    // may invalidate work: arbitrary contributor labels/comments grant nothing.
    if (!await trustedGithubEvent(closed, target, run)) return unverified('closure-authority-unverified');
    return { status: 'verified', disposition: 'not-planned', issue: number, closedAt: closed.createdAt };
  }
  if (issue.stateReason !== 'COMPLETED') return unverified('closure-reason-unverified');
  const defaultBranch = repository.defaultBranchRef?.name;
  if (typeof defaultBranch !== 'string' || !defaultBranch) return unverified('default-branch-unavailable');
  const candidates = [closed.closer, ...events.map(event => event?.source)];
  const pr = candidates.find(candidate => deliveredPr(candidate, number, target, defaultBranch, closed.createdAt));
  if (pr) return { status: 'verified', disposition: 'delivered', issue: number, closedAt: closed.createdAt,
    changeRequest: pr.number, mergeCommit: pr.mergeCommit.oid, defaultBranch,
    ...(includeDefaultCommit && { defaultCommit: repository.defaultBranchRef?.target?.oid }) };
  // Revalidation can find a fix shipped without a closing-keyword link, or
  // superseding work. A trusted manual closure settles the selected task; it
  // does not prove a particular PR delivered code. An automatic PR closure
  // still needs the exact merged/default-branch evidence above.
  if (closed.closer != null) return unverified('merged-delivery-unverified');
  // The shared Actions bot is never a collaborator. Its closure counts only when
  // Actions evidence proves the Main health workflow recorded a green main run.
  if (closed.actor?.login?.toLowerCase() === 'github-actions') {
    const { verifyMainHealthClosure } = await import('./mainHealthClosure.js');
    const defaultCommit = repository.defaultBranchRef?.target?.oid;
    const recovery = await verifyMainHealthClosure({ number, target, run, closed, defaultBranch, defaultCommit });
    if (!recovery.verified) return unverified(recovery.reason);
    return { status: 'verified', disposition: 'ci-recovered', issue: number, closedAt: closed.createdAt,
      closedBy: closed.actor.login, ciRun: recovery.ciRun, ciCommit: recovery.ciCommit,
      monitorRun: recovery.monitorRun, defaultBranch, defaultCommit };
  }
  if (!await trustedGithubEvent(closed, target, run)) return unverified('closure-authority-unverified');
  return { status: 'verified', disposition: 'operator-closed', issue: number,
    closedAt: closed.createdAt, closedBy: closed.actor.login };
}

const isCommitSha = value => /^[a-f0-9]{40,64}$/i.test(value || '');

const createGitlabReader = (target, run) => async endpoint =>
  safeJSONParse(await run(['api', '--hostname', target.webHost, '--method', 'GET', endpoint]), null, { logError: false });

async function gitlabDisposition({ number, target, run }) {
  const project = `projects/${encodeURIComponent(target.fullName)}`;
  const read = createGitlabReader(target, run);
  const repository = await read(project);
  const issue = await read(`${project}/issues/${number}`);
  if (!sameRepo(repository?.path_with_namespace, target.fullName) || !Number.isSafeInteger(repository?.id)
    || issue?.iid !== number || issue.project_id !== repository.id) return unverified('issue-not-closed-or-mismatched');
  const parkLabels = new Set((Array.isArray(issue.labels) ? issue.labels : []).filter(label => PARK_LABELS.has(label)));
  if (issue.state === 'opened' && parkLabels.size) {
    const events = [];
    for (let page = 1; ; page++) {
      const rows = await read(`${project}/issues/${number}/resource_label_events?per_page=100&page=${page}`);
      if (!Array.isArray(rows)) return unverified('block-authority-unverified');
      events.push(...rows);
      if (rows.length < 100) break;
    }
    const relevant = events.filter(event => parkLabels.has(event?.label?.name));
    if (relevant.some(event => !Number.isSafeInteger(event.id) || !Number.isFinite(Date.parse(event.created_at)))) {
      return unverified('block-authority-unverified');
    }
    relevant.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
    const blocked = relevant.at(-1);
    const actorId = blocked?.user?.id;
    if (blocked?.action !== 'add' || !Number.isSafeInteger(actorId) || actorId < 1) return unverified('block-authority-unverified');
    const member = await read(`${project}/members/all/${actorId}`);
    if (member?.id !== actorId || !Number.isInteger(member.access_level) || member.access_level < 30) {
      return unverified('block-authority-unverified');
    }
    if (!repository.default_branch) return unverified('default-branch-unavailable');
    const branch = await read(`${project}/repository/branches/${encodeURIComponent(repository.default_branch)}`);
    return { status: 'verified', disposition: 'operator-blocked', issue: number,
      blockedAt: blocked.created_at, blockedBy: blocked.user.username,
      defaultBranch: repository.default_branch, defaultCommit: branch?.commit?.id };
  }
  if (issue.state !== 'closed' || !Number.isFinite(Date.parse(issue.closed_at))) return unverified('issue-not-closed-or-mismatched');
  const requests = await read(`${project}/issues/${number}/related_merge_requests?per_page=100`);
  if (!Array.isArray(requests)) return unverified('merged-delivery-unavailable');
  for (const mr of requests) {
    if (!Number.isSafeInteger(mr?.iid) || mr.iid < 1 || mr.project_id !== repository.id
      || mr.target_project_id !== repository.id || mr.state !== 'merged'
      || !repository.default_branch || mr.target_branch !== repository.default_branch
      || !isCommitSha(mr.merge_commit_sha)
      || !Number.isFinite(Date.parse(mr.merged_at)) || Date.parse(mr.merged_at) > Date.parse(issue.closed_at)) continue;
    const closes = await read(`${project}/merge_requests/${mr.iid}/closes_issues?per_page=100`);
    if (Array.isArray(closes) && closes.some(row => row.iid === number && row.project_id === repository.id)) {
      return { status: 'verified', disposition: 'delivered', issue: number, closedAt: issue.closed_at,
        changeRequest: mr.iid, mergeCommit: mr.merge_commit_sha, defaultBranch: repository.default_branch };
    }
  }
  // GitLab's issue response does not distinguish automatic MR closure. Related
  // MRs with unproven delivery must not fall through to operator authority.
  if (requests.length) return unverified('merged-delivery-unverified');
  // Without a related MR, verify the actual closer's project write authority
  // rather than treating labels or agent prose as a disposition.
  const closerId = issue.closed_by?.id;
  if (!Number.isSafeInteger(closerId) || closerId < 1) return unverified('closure-authority-unverified');
  const member = await read(`${project}/members/all/${closerId}`);
  if (member?.id !== closerId || !Number.isInteger(member.access_level) || member.access_level < 30) {
    return unverified('closure-authority-unverified');
  }
  return { status: 'verified', disposition: 'operator-closed', issue: number, closedAt: issue.closed_at };
}

/**
 * Uses the persisted task and agent, not supplied issue URLs or the sentinel's
 * reason. The app registry owns tracker/remote resolution. Reads only, so both
 * live finalization and restart recovery can safely repeat the same check.
 */
export async function verifyClaimDisposition({ task, agent, reportedOutcome, success }) {
  if (!success || !['no-action-needed', 'blocked'].includes(reportedOutcome?.status)
    || reportedOutcome.recovery || !hasClaimFlowContract(task)) return null;
  return inspectClaimDisposition(task, agent, reportedOutcome.status === 'no-action-needed');
}

/** Read the same tracker evidence during a cleanup hold without settling the
 * task or authorizing retirement. The completed swarm remains the owner of its
 * captured checkouts while the service retains any no-PR stand-down. */
export async function verifyCleanupClaimDisposition({ task, agent }) {
  const result = agent?.result;
  if (agent?.status !== 'completed' || agent.metadata?.isWorktree !== false
    || agent.metadata?.configClaimFlow !== true || result?.executionSuccess !== true
    || result.validationPassed === false || result.cleanupPending !== true || result.deliveryRecoveryOwned !== true
    || result.executionInterruption || agent.metadata?.executionInterruption
    || !['incomplete', 'blocked'].includes(result.taskOutcome?.status)
    || result.taskOutcome?.recovery?.mode !== 'cleanup' || !hasClaimFlowContract(task)) return null;
  return inspectClaimDisposition(task, agent);
}

async function resolveClaimContext(task, agent) {
  if (!task?.id || agent?.taskId !== task.id) return unverified('task-binding-unverified');
  const app = await getAppDataForTask(task);
  const source = agent.metadata?.sourceWorkspace || agent.metadata?.workspacePath;
  if (!app?.repoPath || typeof source !== 'string'
    || resolve(expandHome(app.repoPath)) !== resolve(source)) return unverified('repository-binding-unverified');
  const { tracker, target } = await resolveAppForgeTarget(app);
  if (!['github', 'gitlab'].includes(tracker) || target?.forge !== tracker || !target?.fullName?.includes('/')) {
    return unverified('tracker-unsupported');
  }
  return { app, source, tracker, target };
}

const isFreshUnboundClaim = metadata => metadata?.claimTarget == null && !metadata?.deliveryRecovery
  && !metadata?.resumedFromAgentId && !metadata?.existingBranch && !metadata?.resumeWorktreePath;

function isEligibleForQueueExhaustion({ task, agent, source, tracker, allowQueueExhaustion }) {
  const type = task.metadata?.analysisType || task.metadata?.taskAnalysisType || task.taskType;
  return allowQueueExhaustion && tracker === 'github' && ['claim-issue', 'claim-work'].includes(type)
    && isFreshUnboundClaim(task.metadata)
    && typeof agent.metadata?.instanceId === 'string' && Boolean(agent.metadata.instanceId)
    && unboundPicker(agent, source, agent.metadata?.instanceId);
}

async function resolveForgeRunner({ app, source, tracker, target }) {
  const { resolveForgeForRepo } = await import('./forgeAuth.js');
  const forge = await resolveForgeForRepo(source, { forgeAccount: app.forgeAccount || null });
  if (forge?.cli !== (tracker === 'github' ? 'gh' : 'glab')) return null;
  return tracker === 'github'
    ? async args => (await import('./github/github.js')).execGh(args, undefined, { cwd: source, env: forge.env || null, backoffKey: target.repoSpec })
    : async args => (await import('./gitlab.js')).execGlab(args, source, undefined, { env: forge.env || null });
}

/** Ask the forge whether a just-merged default head (absent locally) contains the checkout HEAD. */
async function remoteContainsHead({ tracker, target, run, head, defaultCommit }) {
  if (tracker === 'gitlab') {
    const project = `projects/${encodeURIComponent(target.fullName)}`;
    const read = createGitlabReader(target, run);
    const comparison = await read(`${project}/repository/compare?from=${head}&to=${defaultCommit}`);
    const base = await read(`${project}/repository/merge_base?refs[]=${head}&refs[]=${defaultCommit}`);
    return comparison?.commit?.id === defaultCommit && base?.id === head;
  }
  const comparison = safeJSONParse(await run(['api', '--hostname', target.apiHost, '--method', 'GET',
    `repos/${target.fullName}/compare/${head}...${defaultCommit}`]), null, { logError: false });
  return ['ahead', 'identical'].includes(comparison?.status) && comparison.base_commit?.sha === head
    && comparison.merge_base_commit?.sha === head;
}

/** Returns an unverified result, or null when this no-code issue's checkout is clean and contained. */
async function verifyNoCodeCheckoutAncestry({ issue, agent, trees, tracker, target, run }) {
  const branch = `claim/issue-${issue.issue}`;
  const holders = trees.filter(tree => tree.branch?.replace(/^refs\/heads\//, '') === branch);
  if (!agent.metadata?.claimBranches?.length) {
    if (!holders.length) return null;
    if (holders.length !== 1 || !isOwnCheckout(agent.metadata, branch, holders[0].path)) {
      return unverified('checkout-has-undelivered-work');
    }
  }
  if (holders.length !== 1) return unverified('checkout-unavailable');
  const workspace = holders[0].path;
  if (typeof workspace !== 'string' || !workspace) return unverified('checkout-unavailable');
  const status = await execGit(['status', '--porcelain', '--untracked-files=all'], workspace);
  if (status.stdout.trim()) return unverified('checkout-has-undelivered-work');
  const ancestry = await execGit(['merge-base', '--is-ancestor', 'HEAD', issue.defaultCommit], workspace, { ignoreExitCode: true });
  if (ancestry.exitCode === 0) return null;
  if (ancestry.exitCode === 1) return unverified('checkout-has-undelivered-work');
  // A just-merged default head may not exist locally yet. Ask the forge about
  // these exact commits instead of fetching or retrying a correct stand-down.
  const head = (await execGit(['rev-parse', '--verify', 'HEAD'], workspace)).stdout.trim();
  if (!isCommitSha(head)) return unverified('checkout-has-undelivered-work');
  return await remoteContainsHead({ tracker, target, run, head, defaultCommit: issue.defaultCommit })
    ? null : unverified('checkout-has-undelivered-work');
}

/** Returns an unverified result, or null when every claimed checkout is safe to stand down. */
async function verifyClaimCheckouts({ selected, numbers, issues, source, agent, tracker, target, run }) {
  let cachedTrees = null;
  const readWorktrees = async () => {
    if (cachedTrees !== null) return cachedTrees;
    cachedTrees = await listWorktrees(source).catch(() => false);
    return cachedTrees;
  };
  if (selected?.fromReleased) {
    const trees = await readWorktrees();
    if (!Array.isArray(trees)) return unverified('checkout-unavailable');
    if (hasLiveWorktreeForIssues(trees, numbers)) {
      return unverified('checkout-has-undelivered-work');
    }
  }
  // Parking or a CI recovery settles this attempt, not unfinished code: neither
  // shipped a change for this claim. Bound claims, including a relaunch's own
  // checkout, must be clean and contained in the live default head. Other unbound
  // runs own no checkout: never inspect the shared primary checkout's unrelated
  // work.
  for (const issue of issues.filter(issue => NO_CODE_DISPOSITIONS.has(issue.disposition))) {
    if (!isCommitSha(issue.defaultCommit)) return unverified('default-branch-unavailable');
    const trees = await readWorktrees();
    if (!Array.isArray(trees)) return unverified('checkout-unavailable');
    const failure = await verifyNoCodeCheckoutAncestry({ issue, agent, trees, tracker, target, run });
    if (failure) return failure;
  }
  return null;
}

async function inspectClaimDisposition(task, agent, allowQueueExhaustion = false) {
  const context = await resolveClaimContext(task, agent);
  if (context.status) return context;
  const { app, source, tracker, target } = context;
  const selected = await selectedIssues(task, agent, { repoPath: source, tracker, target });
  const numbers = selected?.numbers || null;
  const checkQueue = isEligibleForQueueExhaustion({ task, agent, source, tracker, allowQueueExhaustion });
  if ((!numbers?.length && !checkQueue) || numbers?.length > 50) return unverified('selected-issue-unverified');
  const run = await resolveForgeRunner({ app, source, tracker, target });
  if (!run) return unverified('forge-mismatched');
  if (!numbers?.length) return verifyGithubQueueDisposition({ task, agent, source, target, run });
  const issues = [];
  for (const number of numbers) {
    const result = await (tracker === 'github' ? readGithubClaimDisposition : gitlabDisposition)({ number, target, run });
    if (result.status !== 'verified') return result;
    issues.push(result);
  }
  const failure = await verifyClaimCheckouts({ selected, numbers, issues, source, agent, tracker, target, run });
  if (failure) return failure;
  return { status: 'verified', tracker, repository: `${target.webHost}/${target.fullName}`, taskId: task.id, issues };
}
