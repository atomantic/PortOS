/**
 * Whether the forge shows a branch never shipped, by an exact `--head` PR query.
 *
 * A leaf so the claim-ownership fence can release a completion hold without
 * importing branch reconciliation, which statically imports that fence; the old
 * lazy import back held both in one CI-selection cycle (#12285, #17499).
 */
import { execGh } from '../github/github.js';
import { resolveForgeExecOptions } from '../forgeExecOptions.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { githubApiHost, githubRepoSpec } from '../../lib/workTracker.js';
import { execGit } from '../../lib/execGit.js';
import { safeJSONParse } from '../../lib/fileUtils.js';

const isCommit = value => /^[a-f0-9]{40,64}$/.test(value || '');

// Deduplicate concurrent default-branch fetches across parallel claim checks
// for the same repository so two workers missing the same commit don't race git fetch.
const inFlightDefaultFetches = new Map();

function fetchDefaultBranch(repoPath, defaultBranch) {
  const key = `${repoPath}\0${defaultBranch}`;
  let pending = inFlightDefaultFetches.get(key);
  if (!pending) {
    pending = (async () => execGit(
      ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', `refs/heads/${defaultBranch}`],
      repoPath,
    ))().finally(() => {
      if (inFlightDefaultFetches.get(key) === pending) {
        inFlightDefaultFetches.delete(key);
      }
    });
    inFlightDefaultFetches.set(key, pending);
  }
  return pending;
}

/**
 * Whether the forge shows `branch` never shipped: no open PR, and none closed
 * unmerged (a deliberate decision, e.g. superseded, that a second PR must not
 * override). A merged PR does not count — later commits are new work. Null when
 * the forge cannot answer (non-GitHub origin, gh failure, unparseable output):
 * an exact `--head` query rather than `getOpenPrsByHead`'s capped list, whose
 * empty Map for a non-GitHub origin must never read as "no PR" to a caller
 * releasing a hold.
 * @returns {Promise<boolean|null>}
 */
export async function readBranchUnshipped(repoPath, branch, { origin, forgeExec = null, forgeAccount = null } = {}) {
  const repoSpec = githubRepoSpec(origin === undefined ? await getOriginInfo(repoPath).catch(() => null) : origin);
  if (!repoSpec || !branch) return null;
  const { cwd, env } = forgeExec || await resolveForgeExecOptions(repoPath, { forgeAccount });
  const raw = await execGh(['pr', 'list', '--repo', repoSpec, '--state', 'all', '--head', branch, '--json', 'state'],
    undefined, { cwd, env }).catch(() => null);
  const parsed = raw === null ? null : safeJSONParse(raw, null);
  return Array.isArray(parsed) ? parsed.every(pr => pr?.state === 'MERGED') : null;
}

/** An exact local claim with a closed, unmerged delivery and a distinct PR
 * that demonstrably closed the issue on this repository's default branch.
 * This invites diff review only. It is not proof the local edits are redundant. */
export async function readClosedClaimReplacement(repoPath, branch, { origin, forgeExec, forgeAccount = null, defaultBranch } = {}) {
  const number = Number(/^claim\/issue-([1-9]\d*)$/.exec(branch)?.[1]);
  if (!Number.isSafeInteger(number) || !defaultBranch) return null;
  try {
    origin ??= await getOriginInfo(repoPath);
    const repoSpec = githubRepoSpec(origin);
    if (!repoSpec) return null;
    const opts = forgeExec || await resolveForgeExecOptions(repoPath, { forgeAccount });
    const run = args => execGh(args, undefined, opts);
    const rows = safeJSONParse(await run(['pr', 'list', '--repo', repoSpec, '--state', 'all', '--head', branch,
      '--limit', '100', '--json', 'number,state,isCrossRepository']), null);
    if (!Array.isArray(rows) || rows.length >= 100 || rows.some(row => !['CLOSED', 'MERGED'].includes(row?.state))) return null;
    const closed = rows.filter(row => row.state === 'CLOSED' && row.isCrossRepository === false && Number.isSafeInteger(row.number));
    if (!closed.length) return null;
    const { readGithubClaimDisposition } = await import('../claimDisposition.js');
    const delivery = await readGithubClaimDisposition({ number, target: { fullName: origin.fullName, apiHost: githubApiHost(origin.host) }, run, includeDefaultCommit: true });
    if (delivery.status !== 'verified' || delivery.disposition !== 'delivered' || delivery.defaultBranch !== defaultBranch
      || closed.some(row => row.number === delivery.changeRequest)) return null;
    const baseTip = delivery.defaultCommit;
    if (!isCommit(baseTip)) return null;
    const checkCommit = () => execGit(['cat-file', '-e', `${baseTip}^{commit}`], repoPath, { ignoreExitCode: true });
    if ((await checkCommit())?.exitCode !== 0) {
      // Acquire comparison objects without switching a worktree or moving refs.
      await fetchDefaultBranch(repoPath, defaultBranch);
      if ((await checkCommit())?.exitCode !== 0) return null;
    }
    const ancestor = await execGit(['merge-base', '--is-ancestor', delivery.mergeCommit, baseTip], repoPath, { ignoreExitCode: true });
    if (ancestor?.exitCode !== 0) return null;
    return { issue: number, closedPrs: closed.map(row => row.number), mergedPr: delivery.changeRequest, mergeCommit: delivery.mergeCommit, baseTip };
  } catch {
    return null;
  }
}

/** A cached comparison can survive unrelated default-branch work, but not a
 * rewrite or a changed file that the local branch or its working copy touches. */
export async function isClosedClaimComparisonCurrent(repoPath, branch, verdict, replacement) {
  const { comparedDefaultTip } = verdict;
  const { baseTip, mergeCommit } = replacement;
  if (!isCommit(comparedDefaultTip) || !isCommit(baseTip) || !isCommit(branch.tip) || branch.tip !== verdict.tip
    || !Array.isArray(verdict.replacedBy) || !verdict.replacedBy.includes(mergeCommit)) return false;
  if (comparedDefaultTip === baseTip) return true;
  try {
    const ancestor = await execGit(['merge-base', '--is-ancestor', comparedDefaultTip, baseTip], repoPath, { ignoreExitCode: true });
    if (ancestor?.exitCode !== 0) return false;
    const common = (await execGit(['merge-base', comparedDefaultTip, branch.tip], repoPath))?.stdout?.trim();
    if (!isCommit(common)) return false;
    const diff = await execGit(['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', common, branch.tip, '--'], repoPath);
    if (typeof diff?.stdout !== 'string') return false;
    const paths = [...new Set([...diff.stdout.split('\0').filter(Boolean), ...(branch.dirtyPaths || [])])];
    if (!paths.length) return true;
    const unchanged = await execGit(['--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff',
      comparedDefaultTip, baseTip, '--', ...paths], repoPath, { ignoreExitCode: true });
    return unchanged?.exitCode === 0;
  } catch {
    return false;
  }
}
