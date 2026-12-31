/** Read-only proof that an ended claim has no retained checkout or unpublished
 * ref and its historical branch was merged. This never releases, deletes or
 * edits a branch or an agent receipt; completed bindings are audit history.
 */
import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isSafeGitRef } from '../../lib/gitArgs.js';
import { isGitCommitSha } from '../completedCheckoutEvidence.js';
import { execGit } from '../../lib/execGit.js';
import { claimCheckoutOwnerReason, ownsClaimBranch } from '../../lib/claimContinuation.js';
import { safeJSONParse } from '../../lib/fileUtils.js';
import { expandHome } from '../../lib/paths.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { githubRepoSpec } from '../../lib/workTracker.js';
import { getAgentsWithArchive } from './cosAgentHistory.js';
import { readClaimOwnershipAgents } from './cosClaimOwnershipState.js';

const MAX_BRANCHES = 12;
const PR_LIMIT = 50;
const TIMEOUT_MS = 10_000;
const branchName = value => typeof value === 'string' ? value.replace(/^refs\/heads\//, '') : null;
const metaOf = record => record?.metadata || {};
const ownerRepository = agent => metaOf(agent).sourceWorkspace || agent.sourceWorkspace || metaOf(agent).workspacePath || agent.workspacePath;

async function localInventory(path) {
  const [{ listWorktrees }, local] = await Promise.all([
    import('../worktreeManager.js'),
    execGit(['for-each-ref', '--format=%(refname)', 'refs/heads/'], path, { timeout: TIMEOUT_MS }),
  ]);
  const rows = local.stdout?.trim().split(/\r?\n/).filter(Boolean);
  if (local.exitCode !== 0 || !Array.isArray(rows) || rows.some(ref => !ref.startsWith('refs/heads/') || !isSafeGitRef(ref))) return null;
  const trees = await listWorktrees(path);
  // A real repository has a primary worktree record. An unreadable or empty
  // listing cannot be interpreted as proof of absence.
  if (!Array.isArray(trees) || !trees.length || trees.some(tree => !tree?.path)) return null;
  return { local: new Set(rows.map(branchName)), worktrees: trees };
}

async function mergedRemoteAbsent(repoPath, branch, notBefore, app) {
  const [{ execGh }, { resolveForgeExecOptions }, { readMergedPrDelivery }] = await Promise.all([
    import('../github/github.js'), import('../forgeExecOptions.js'), import('../mergedPrEvidence.js'),
  ]);
  const origin = await getOriginInfo(repoPath);
  const repoSpec = githubRepoSpec(origin);
  if (!repoSpec) return false;
  const options = await resolveForgeExecOptions(repoPath, { forgeAccount: app.forgeAccount });
  const rows = safeJSONParse(await execGh(['pr', 'list', '--repo', repoSpec, '--head', branch,
    '--state', 'all', '--limit', String(PR_LIMIT), '--json', 'state,url,headRefName,headRefOid,baseRefName,isCrossRepository,mergedAt'], TIMEOUT_MS, options), null);
  if (!Array.isArray(rows) || rows.length >= PR_LIMIT || rows.some(row => row?.state === 'OPEN')) return false;
  const merged = rows.filter(row => row?.state === 'MERGED' && row.headRefName === branch
    && row.isCrossRepository === false && isGitCommitSha(row.headRefOid)
    && Number.isFinite(Date.parse(row.mergedAt)) && Date.parse(row.mergedAt) >= notBefore);
  if (merged.length !== 1) return false;
  const row = merged[0];
  // Fresh by-number delivery verification proves both sides' repository, exact
  // published head, default branch and remote ref absence. It does not delete.
  const proof = await readMergedPrDelivery(repoPath, branch, row.url, { forgeAccount: app.forgeAccount, exactDeliveredHead: row.headRefOid });
  return proof?.scopeProof === 'exact-delivered-head' && proof.prHead === row.headRefOid && proof.remoteHead === null
    && row.baseRefName === proof.defaultBranch;
}

/** All inputs must be proven, not inferred from a model's blocker prose. */
export async function verifyRetiredBlockedClaim(task, app, verifiedIssues, deps = {}) {
  const history = deps.history || getAgentsWithArchive;
  const owners = deps.owners || readClaimOwnershipAgents;
  const canonical = deps.realpath || realpath;
  const inventory = deps.inventory || localInventory;
  const merged = deps.merged || mergedRemoteAbsent;
  const absent = deps.absent || (async path => {
    try { await lstat(path); return false; } catch (err) { return err.code === 'ENOENT'; }
  });
  const instance = deps.instance || (async () => {
    const { getInstanceId, UNKNOWN_INSTANCE_ID } = await import('../instanceIdentity.js');
    const id = await getInstanceId();
    return id && id !== UNKNOWN_INSTANCE_ID ? id : null;
  });
  try {
    if (!app?.repoPath || app.contributionMode === 'upstream') return false;
    const repoPath = await canonical(expandHome(app.repoPath));
    const repoSpec = githubRepoSpec(await getOriginInfo(repoPath));
    if (!repoSpec || !Array.isArray(verifiedIssues) || !verifiedIssues.length || verifiedIssues.some(issue => issue?.repo !== repoSpec)) return false;
    const stamped = task.metadata?.blockedIssues ?? (task.metadata?.blockedIssue ? [task.metadata.blockedIssue] : []);
    if (!Array.isArray(stamped) || stamped.some(issue => issue?.repo !== repoSpec)) return false;
    const expectedIssueUrl = `https://${repoSpec}/issues`;
    const [runs, instanceId] = await Promise.all([history({ taskIds: [task.id] }), instance()]);
    const lastId = task.metadata?.deliveryDecisionAgentId || task.metadata?.lastAgentId;
    if (!instanceId || !Array.isArray(runs) || !runs.length || !lastId || !runs.some(run => run.id === lastId && metaOf(run).instanceId === instanceId)
      || runs.some(run => run.status !== 'completed')) return false;
    const branches = new Map();
    const checkouts = new Set();
    const recordPath = path => { if (typeof path !== 'string' || !path) return false; checkouts.add(resolve(expandHome(path))); return true; };
    for (const run of runs) {
      const m = metaOf(run);
      const bound = m.claimBranches ?? run.claimBranches ?? [];
      const released = m.claimReleasedBranches ?? run.claimReleasedBranches ?? [];
      if (!Array.isArray(bound) || !Array.isArray(released)
        || [...bound, ...released].some(branch => typeof branch !== 'string')) return false;
      const candidates = [...new Set([m.claimBranch ?? run.claimBranch, ...bound,
        ...(m.isWorktree === true ? [m.worktreeBranch] : [])].filter(value => value != null))]
        .filter(branch => !released.includes(branch));
      if (candidates.some(branch => !isSafeGitRef(branch) || branchName(branch) !== branch
        || !(ownsClaimBranch(run, branch) || m.worktreeBranch === branch))) return false;
      if (!candidates.length) continue;
      // A directory can be repointed at an unrelated origin. Bind old receipts
      // to the recorded forge, or a durable issue stamp for legacy agents.
      if (m.instanceId !== instanceId || (m.repoIssueUrl ? m.repoIssueUrl !== expectedIssueUrl : !stamped.length)) return false;
      const recorded = ownerRepository(run);
      const started = Date.parse(run.startedAt);
      if (!recorded || !Number.isFinite(started) || await canonical(expandHome(recorded)) !== repoPath) return false;
      for (const branch of candidates) {
        if (!isSafeGitRef(branch) || !branch.startsWith('claim/') && !branch.startsWith('next/') && !branch.startsWith('cos/')) return false;
        branches.set(branch, Math.min(branches.get(branch) ?? started, started));
        if (m.isWorktree === true && m.worktreeBranch === branch) {
          if (!recordPath(m.workspacePath ?? run.workspacePath)) return false;
        }
        for (const snapshot of Array.isArray(m.completedCheckouts) ? m.completedCheckouts : []) {
          if (snapshot?.branch !== branch) continue;
          if (!recordPath(snapshot.path)) return false;
        }
      }
    }
    const pointer = branchName(task.metadata?.existingBranch);
    if (pointer && !branches.has(pointer)) return false;
    if (task.metadata?.resumeWorktreePath) {
      if (!recordPath(task.metadata.resumeWorktreePath)) return false;
    }
    if (!branches.size || branches.size > MAX_BRANCHES) return false;
    const noLocalOwner = async () => {
      const [current, refs] = await Promise.all([owners(), inventory(repoPath)]);
      if (githubRepoSpec(await getOriginInfo(repoPath)) !== repoSpec || !Array.isArray(current) || !refs || current.some(agent => agent.taskId === task.id && ['running', 'paused'].includes(agent.status))) return false;
      // A retained detached checkout can outlive or be relocated from its
      // named branch. Hold unknown detached registrations instead of guessing
      // they belong to someone else. Known paths must actually be gone.
      if (checkouts.has(resolve(repoPath)) || refs.worktrees.some(tree => checkouts.has(resolve(tree.path))
        || (!tree.branch && !tree.bare))) return false;
      if (!(await Promise.all([...checkouts].map(path => absent(path)))).every(Boolean)) return false;
      return [...branches.keys()].every(branch => !refs.local.has(branch)
        && !refs.worktrees.some(tree => branchName(tree.branch) === branch)
        && !claimCheckoutOwnerReason({ branchName: branch, sourceWorkspace: repoPath, agents: current }));
    };
    if (!await noLocalOwner()) return false;
    for (const [branch, notBefore] of branches) if (!await merged(repoPath, branch, notBefore, app)) return false;
    return await noLocalOwner();
  } catch {
    return false;
  }
}
