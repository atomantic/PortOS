/**
 * Explicit publication of a screened, exact-head repair proposal. A GitHub
 * compare-and-swap commit is the only write: no checkout, hooks, force push,
 * alternate credentials, retries or merge. Proposals are ephemeral by design.
 */
import { sameGithubPullRequestUrl } from '../lib/gitForge.js';
import { createHash, randomUUID } from 'node:crypto';
import { ServerError } from '../lib/errorHandler.js';
import { safeJSONParse } from '../lib/fileUtils.js';
import { collectRepairFeedback } from './prRepairEvidence.js';
import { scanDiffForHiddenContent, HIDDEN_CONTENT_ALLOW_MARKER } from '../lib/diffHiddenContentScan.js';

const HEAD = /^[a-f0-9]{40}$/;
const TTL_MS = 15 * 60_000;
const MAX_PROPOSALS = 24;
const proposals = new Map();

const FAILED = new Set(['FAILURE', 'FAILED', 'ERROR', 'CANCELLED', 'CANCELED', 'TIMED_OUT', 'ACTION_REQUIRED']);
const CONFLICT = new Set(['DIRTY', 'CONFLICTING', 'CANNOT_BE_MERGED', 'BEHIND']);

export const needsPrRepair = row => row?.checks?.some(check => FAILED.has(check.status?.toUpperCase()))
  || row?.reviewDecision === 'CHANGES_REQUESTED'
  || CONFLICT.has(row?.mergeStateStatus?.toUpperCase())
  || CONFLICT.has(row?.mergeable?.toUpperCase());

export const repairBlockerFingerprint = row => JSON.stringify({
  review: row.reviewDecision, merge: row.mergeStateStatus, mergeable: row.mergeable, baseSha: row.baseSha,
  failures: (row.checks || []).filter(check => FAILED.has(check.status?.toUpperCase()))
    .map(check => JSON.stringify([check.name, check.status, check.url])).sort(),
});

const refuse = (message, code = 'PR_REPAIR_APPLY_UNAVAILABLE', status = 409) => {
  throw new ServerError(message, { status, code });
};

export const gitBlobOid = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const nodeId = id => typeof id === 'string' && id.length > 0 && id.length < 256;

/** Traverse the exact commit tree, not the Contents API's symlink dereference. */
export function createPinnedTreeReader(runGh, host, repo, head) {
  const api = async path => safeJSONParse(await runGh(['api', '--hostname', host, `repos/${repo}/${path}`]), null, { logError: false });
  let root;
  const trees = new Map();
  return async path => {
    root ??= api(`git/commits/${head}`).then(commit => commit?.sha === head && HEAD.test(commit?.tree?.sha || '') ? commit.tree.sha : null);
    let treeSha = await root;
    const parts = path.split('/');
    if (!treeSha || parts.length > 12) return null;
    for (const [index, part] of parts.entries()) {
      if (!trees.has(treeSha)) trees.set(treeSha, api(`git/trees/${treeSha}`).then(tree => tree?.sha === treeSha && tree.truncated === false && Array.isArray(tree.tree) ? tree.tree : null));
      const entries = await trees.get(treeSha);
      const matches = entries?.filter(entry => entry.path === part);
      if (matches?.length !== 1) return null;
      const entry = matches[0];
      if (!HEAD.test(entry.sha || '')) return null;
      if (index === parts.length - 1) return entry.type === 'blob' && ['100644', '100755'].includes(entry.mode) ? { mode: entry.mode, sha: entry.sha } : null;
      if (entry.type !== 'tree' || entry.mode !== '040000') return null;
      treeSha = entry.sha;
    }
    return null;
  };
}

const IDENTITY_QUERY = `query($owner:String!,$repo:String!,$number:Int!){
  viewer { login }
  repository(owner:$owner,name:$repo) {
    id nameWithOwner viewerPermission
    pullRequest(number:$number) {
      id number state isDraft isCrossRepository maintainerCanModify
      headRefName headRefOid baseRefName
      headRepository { id nameWithOwner defaultBranchRef { name } }
      headRef { id name prefix target { oid } repository { id } }
    }
  }
}`;

const COMMIT_MUTATION = `mutation($input:CreateCommitOnBranchInput!){
  createCommitOnBranch(input:$input) {
    clientMutationId
    commit { oid parents(first:2) { totalCount nodes { oid } } }
    ref { id target { oid } repository { id } }
  }
}`;

async function graphql(execGh, host, options, query, variables) {
  const reply = safeJSONParse(await execGh(['api', 'graphql', '--hostname', host, '--input', '-'], undefined, {
    ...options, input: JSON.stringify({ query, variables }), maxOutputBytes: 512_000,
  }), null, { logError: false });
  return reply && !reply.errors?.length ? reply.data : null;
}

// The CLI can exit nonzero on GraphQL errors. Only a structured refusal of
// the mutation itself is a definite denial; a partial result or a transport
// failure leaves the outcome unknown.
function mutationDenied(reply) {
  return reply?.data?.createCommitOnBranch == null && Array.isArray(reply?.errors) && reply.errors.length > 0
    && reply.errors.every(error => ['FORBIDDEN', 'UNAUTHORIZED'].includes(error.type)
      && error.path?.length === 1 && error.path[0] === 'createCommitOnBranch');
}

async function createCommit(execGh, host, options, input) {
  const request = JSON.stringify({ query: COMMIT_MUTATION, variables: { input } });
  const parse = raw => safeJSONParse(raw, null, { logError: false });
  let reply;
  try {
    const result = await execGh(['api', 'graphql', '--hostname', host, '--input', '-'], undefined, {
      ...options, input: request, maxOutputBytes: 512_000, result: true,
    });
    reply = parse(typeof result === 'string' ? result : result.stdout);
  } catch (error) {
    reply = parse(error.ghStdout);
  }
  if (mutationDenied(reply)) refuse('GitHub refused permission to update this contributor branch. Nothing was published; copy the patch instead.', 'PR_REPAIR_APPLY_DENIED');
  if (!reply || reply.errors?.length) refuse('GitHub did not confirm the commit. The outcome is unknown; refresh the pull request before trying again.', 'PR_REPAIR_APPLY_UNKNOWN', 502);
  return reply.data;
}

async function readIdentity({ execGh, host, options, owner, repo, number, head, headRepo, headBranch, baseBranch, viewer }) {
  const data = await graphql(execGh, host, options, IDENTITY_QUERY, { owner, repo, number });
  const base = data?.repository;
  const pr = base?.pullRequest;
  const fork = pr?.headRepository;
  const ref = pr?.headRef;
  if (!same(base?.nameWithOwner, `${owner}/${repo}`) || !['WRITE', 'MAINTAIN', 'ADMIN'].includes(base.viewerPermission)
    || !nodeId(base.id) || !nodeId(pr?.id) || pr.number !== number || pr.state !== 'OPEN' || pr.isDraft !== false
    || pr.isCrossRepository !== true || pr.maintainerCanModify !== true
    || pr.headRefOid !== head || pr.headRefName !== headBranch || pr.baseRefName !== baseBranch
    || !same(fork?.nameWithOwner, headRepo) || !nodeId(fork.id) || fork.id === base.id
    || !fork.defaultBranchRef?.name || fork.defaultBranchRef.name === headBranch
    || !nodeId(ref?.id) || ref.name !== headBranch || ref.prefix !== 'refs/heads/'
    || ref.target?.oid !== head || ref.repository?.id !== fork.id
    || !same(data?.viewer?.login, viewer)) return null;
  return { baseId: base.id, prId: pr.id, forkId: fork.id, refId: ref.id, viewer: data.viewer.login.toLowerCase() };
}

const restrictedPath = path => path.split('/').some(part => /^(?:\.github|\.gitlab|\.circleci|\.buildkite|\.azuredevops|\.drone\.yml|\.travis\.yml|\.woodpecker|bitbucket-pipelines\.yml|\.gitmodules|\.gitattributes|\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.ssh|\.aws|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519|ecdsa)|jenkinsfile|azure-pipelines\.yml|\.gitlab-ci\.yml)$/i.test(part)
  || /\.(?:pem|p12|pfx|key)$/i.test(part));

const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function prune() {
  const now = Date.now();
  for (const [id, record] of proposals) if (record.expiresAt <= now) proposals.delete(id);
  while (proposals.size >= MAX_PROPOSALS) proposals.delete(proposals.keys().next().value);
}

export async function preparePrRepairPublication({ app, parsed, pullRequest, headRepo, viewer, files, patch, feedbackFingerprint = null, execGh, options }) {
  if (!patch || !files.length || pullRequest.isCrossRepository !== true || pullRequest.maintainerCanModify !== true) {
    return { applyUnavailable: 'The contributor can apply the copied patch; no writable fork target was verified.' };
  }
  if (files.some(file => file.mode !== '100644' || restrictedPath(file.path))) {
    return { applyUnavailable: 'This proposal includes executable, automation or sensitive files. Apply it through your own reviewed workflow.' };
  }
  const target = {
    host: parsed.host, owner: parsed.owner, repo: parsed.repo, number: pullRequest.number,
    head: pullRequest.headSha, headRepo, headBranch: pullRequest.headBranch, baseBranch: pullRequest.baseBranch, viewer,
  };
  const identity = await readIdentity({ ...target, execGh, options }).catch(() => null);
  if (!identity) return { applyUnavailable: 'GitHub did not verify a writable contributor branch. You can still copy the patch.' };
  const payload = {
    appId: app.id, repoPath: app.repoPath, forgeAccount: app.forgeAccount ?? null,
    target, identity, files, patch, feedbackFingerprint, blockers: repairBlockerFingerprint(pullRequest),
  };
  prune();
  for (const [id, record] of proposals) {
    if (record.payload.appId === app.id && record.payload.target.number === pullRequest.number) proposals.delete(id);
  }
  const proposalId = randomUUID();
  const digest = digestOf(payload);
  const expiresAt = Date.now() + TTL_MS;
  proposals.set(proposalId, { payload, digest, expiresAt });
  return { applyProposal: { id: proposalId, digest, expiresAt: new Date(expiresAt).toISOString(),
    repository: headRepo, branch: target.headBranch, headSha: target.head, paths: files.map(file => file.path) } };
}

/** Screen the exact deterministic patch, both before exposing it and before committing it. */
export async function screenPrRepairPatch(patch, screenUntrustedContent) {
  if (!patch || patch.includes(HIDDEN_CONTENT_ALLOW_MARKER) || scanDiffForHiddenContent(patch).length) {
    refuse('The intended patch did not pass the hidden-content scan. No patch was accepted or published.', 'PR_REPAIR_SCREENING_WITHHELD');
  }
  const screened = await screenUntrustedContent({ content: patch, source: 'github-pr' });
  if (screened?.ok !== true || screened.safe !== true) refuse('The intended patch did not pass security screening. No patch was accepted or published.', 'PR_REPAIR_SCREENING_WITHHELD');
}

export async function applyPrRepairProposal({ app, number, proposalId, digest, expectedHeadSha, expectedPullRequestUrl }, deps = {}) {
  const record = proposals.get(proposalId);
  if (!record || record.expiresAt <= Date.now() || record.digest !== digest || digestOf(record.payload) !== digest
    || record.payload.appId !== app.id || record.payload.repoPath !== app.repoPath
    || record.payload.forgeAccount !== (app.forgeAccount ?? null) || record.payload.target.number !== number
    || record.payload.target.head !== expectedHeadSha
    || (expectedPullRequestUrl && !sameGithubPullRequestUrl(expectedPullRequestUrl, `https://${record.payload.target.host}/${record.payload.target.owner}/${record.payload.target.repo}/pull/${number}`))) {
    refuse('The repair proposal expired or does not match this request. Generate a fresh proposal.', 'PR_REPAIR_PROPOSAL_STALE');
  }
  // Consume before any await. No retry after a timeout, ambiguous response,
  // concurrent click or partial verification; generate fresh evidence instead.
  proposals.delete(proposalId);
  const { target, identity, files, patch, feedbackFingerprint, blockers } = record.payload;
  const { resolveForgeExecOptions } = deps.forgeOptions || await import('./forgeExecOptions.js');
  const { execGh } = deps.github || await import('./github/github.js');
  const { cwd, env } = await resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
  const options = { cwd, env };
  const { resolvePrReviewerTargetScope } = deps.security || await import('./prReviewerSecurity.js');
  const scope = await resolvePrReviewerTargetScope(app);
  if (!scope?.ok || !same(scope.hostname, target.host) || !same(scope.repoFullName, `${target.owner}/${target.repo}`)
    || scope.defaultBranch !== target.baseBranch || !same(scope.selfLogin, identity.viewer)) refuse('The managed repository or authenticated account changed. Generate a fresh proposal.', 'PR_REPAIR_PROPOSAL_STALE');

  const { screenUntrustedContent } = deps.screen || await import('./untrustedContent.js');
  await screenPrRepairPatch(patch, screenUntrustedContent);

  const { readGithubPullRequest } = deps.readers || await import('./appPullRequests.js');
  const row = await readGithubPullRequest({ repoSpec: `${target.host}/${target.owner}/${target.repo}`,
    number, cwd, env }).catch(() => null);
  if (!row || row.headSha !== target.head || !needsPrRepair(row) || repairBlockerFingerprint(row) !== blockers) {
    refuse('The repair blockers or head changed. Nothing was published.', 'PR_REPAIR_PROPOSAL_STALE');
  }
  if (feedbackFingerprint) {
    const runGh = args => execGh(args, undefined, { ...options, maxOutputBytes: 512_000 });
    const feedback = await collectRepairFeedback({ runGh, parsed: target, repo: `${target.owner}/${target.repo}`, number, head: target.head, required: row.reviewDecision === 'CHANGES_REQUESTED' }).catch(() => null);
    if (!feedback || digestOf(feedback) !== feedbackFingerprint) refuse('Review feedback changed or became unavailable. Nothing was published.', 'PR_REPAIR_PROPOSAL_STALE');
  }
  const current = await readIdentity({ ...target, execGh, options }).catch(() => null);
  if (!current || digestOf(current) !== digestOf(identity)) {
    refuse('The exact pull request, branch, head or write permission changed. Nothing was published.', 'PR_REPAIR_PROPOSAL_STALE');
  }

  // The forge owns the atomic expected-head gate and permissions. A non-answer
  // may have committed already: never retry or use a second write mechanism.
  const input = {
    branch: { id: identity.refId }, expectedHeadOid: target.head,
    message: { headline: 'fix: apply reviewed PortOS repair proposal' },
    fileChanges: { additions: files.map(file => ({ path: file.path, contents: Buffer.from(file.updated).toString('base64') })) },
    clientMutationId: proposalId,
  };
  const response = await createCommit(execGh, target.host, options, input);
  const commitResult = response?.createCommitOnBranch;
  const commit = commitResult?.commit?.oid;
  if (commitResult?.clientMutationId !== proposalId || !HEAD.test(commit || '') || commit === target.head
    || commitResult.commit.parents?.totalCount !== 1 || commitResult.commit.parents.nodes?.[0]?.oid !== target.head
    || commitResult.ref?.id !== identity.refId || commitResult.ref.repository?.id !== identity.forkId
    || commitResult.ref.target?.oid !== commit) {
    refuse('GitHub did not return a verifiable commit receipt. Refresh the pull request before trying again.', 'PR_REPAIR_APPLY_UNKNOWN', 502);
  }
  const verified = await execGh(['api', '--hostname', target.host, `repos/${target.headRepo}/commits/${commit}`], undefined, {
    ...options, maxOutputBytes: 512_000,
  }).then(raw => safeJSONParse(raw, null, { logError: false }), () => null);
  if (verified?.sha !== commit || verified.parents?.length !== 1 || verified.parents[0].sha !== target.head
    || verified.files?.length !== files.length || !files.every(file => verified.files.filter(entry =>
      entry.filename === file.path && entry.status === 'modified' && entry.sha === gitBlobOid(Buffer.from(file.updated))).length === 1)) {
    refuse('GitHub returned a commit receipt, but its exact file changes could not be verified. Refresh the pull request.', 'PR_REPAIR_APPLY_UNKNOWN', 502);
  }
  // Verify the resulting tree's regular files and bytes, including their modes.
  const readTree = createPinnedTreeReader(args => execGh(args, undefined, { ...options, maxOutputBytes: 512_000 }), target.host, target.headRepo, commit);
  const trees = await Promise.all(files.map(file => readTree(file.path).catch(() => null)));
  if (trees.some((entry, index) => entry?.mode !== '100644' || entry.sha !== gitBlobOid(Buffer.from(files[index].updated)))) {
    refuse('GitHub returned a commit receipt, but its resulting file modes or blobs could not be verified. Refresh the pull request.', 'PR_REPAIR_APPLY_UNKNOWN', 502);
  }
  const after = await readIdentity({ ...target, head: commit, execGh, options }).catch(() => null);
  return { applied: true, commit, pullRequestCurrent: !!after && digestOf(after) === digestOf(identity) };
}
