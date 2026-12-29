/** Fresh GitHub facts about a merged pull request. Read-only: no fetch, policy
 * write or retirement authority follows from either answer.
 */
import { withoutServerSecretsEnv } from '../lib/serverSecretEnv.js';
import { execGit } from '../lib/execGit.js';
import { getOriginInfo } from '../lib/gitRemote.js';
import { parsePullRequestUrl } from '../lib/gitForge.js';
import { isSafeGitRef } from '../lib/gitArgs.js';

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);

/** Whether the forge reports `head` as a strict descendant of `tip`. A tip the
 * forge does not know (never pushed, or collected) is not contained. */
async function forgeContainsTip(origin, options, execGh, tip, head) {
  const raw = await execGh(['api', '--hostname', origin.host, `repos/${origin.fullName}/compare/${tip}...${head}?per_page=1`], undefined, options)
    .catch(error => {
      if (/\(HTTP (404|422)\)/.test(error.ghStderr || '')) return null;
      throw new Error('merged-pr-forge-unavailable');
    });
  if (raw === null) return false;
  let compare;
  try { compare = JSON.parse(raw); } catch { throw new Error('merged-pr-forge-unavailable'); }
  return compare?.status === 'ahead' && compare.behind_by === 0
    && compare.base_commit?.sha === tip && compare.merge_base_commit?.sha === tip;
}

/** Selects the merged PR for an exact local tip. Selection is not proof: callers
 * re-read the PR with `readMergedPrDelivery` before relying on it.
 * `mergedAt` is the forge's merge time, or null for a historical-branch match.
 */
export async function findMergedPullRequest(repoPath, branch, tip, { forgeAccount = null } = {}) {
  const [{ execGh }, { resolveForgeExecOptions }, { githubRepoSpec }] = await Promise.all([
    import('./github/github.js'), import('./forgeExecOptions.js'), import('../lib/workTracker.js'),
  ]);
  const origin = await getOriginInfo(repoPath);
  const spec = githubRepoSpec(origin);
  if (!spec) throw new Error('merged-pr-forge-unsupported');
  const options = await resolveForgeExecOptions(repoPath, { forgeAccount });
  if (!oid(tip)) throw new Error('merged-pr-ambiguous');
  // Query the exact commit, not an unbounded reused-branch history. A capped
  // association result cannot establish uniqueness.
  const association = await execGh(['api', '--hostname', origin.host,
    `repos/${origin.fullName}/commits/${tip}/pulls?per_page=100`], undefined, options)
    .catch(error => {
      // An unpublished/rebased local tip may not exist on the forge. That
      // endpoint's missing-commit response does not establish empty history:
      // permit only the bounded historical lookup below, which must succeed.
      const detail = error.ghStderr || '';
      if (/\(HTTP 404\)/.test(detail)
        || (detail.includes(`No commit found for SHA: ${tip}`) && /\(HTTP 422\)/.test(detail))) return null;
      throw new Error('merged-pr-forge-unavailable');
    });
  const rows = association === null ? [] : JSON.parse(association);
  if (!Array.isArray(rows) || rows.length >= 100
    || new Set(rows.map(row => row?.html_url)).size !== rows.length
    || rows.some(row => {
      const parsed = parsePullRequestUrl(row?.html_url);
      return !parsed || parsed.host !== origin.host || `${parsed.owner}/${parsed.repo}` !== origin.fullName
        || typeof row.head?.ref !== 'string' || !oid(row.head?.sha);
    })) throw new Error('merged-pr-ambiguous');
  const matches = rows.filter(row => row.head.sha === tip && row.head.ref === branch
    && row.head.repo?.full_name === origin.fullName && row.base?.repo?.full_name === origin.fullName
    && row.state === 'closed' && typeof row.merged_at === 'string' && Number.isFinite(Date.parse(row.merged_at)));
  if (matches.length > 1) throw new Error('merged-pr-ambiguous');
  if (matches.length === 1) return { url: matches[0].html_url, mergedAt: matches[0].merged_at };
  // An older local tip may still name its branch's one merged PR. Never choose
  // among several candidates.
  const historical = await execGh(['pr', 'list', '--repo', spec, '--head', branch, '--state', 'merged',
    '--limit', '2', '--json', 'url'], undefined, options).then(JSON.parse)
    .catch(() => { throw new Error('merged-pr-forge-unavailable'); });
  const selected = Array.isArray(historical) && historical.length === 1 && parsePullRequestUrl(historical[0]?.url);
  if (!selected || selected.host !== origin.host || `${selected.owner}/${selected.repo}` !== origin.fullName) throw new Error('merged-pr-ambiguous');
  return { url: historical[0].url, mergedAt: null };
}

/** Read the default, target and claim refs together without spending GitHub API
 * quota. Only a readable advertisement for the exact refs can prove absence.
 */
async function readDeliveryRefs(repoPath, branch, targetBranch, prHead) {
  const claimRef = `refs/heads/${branch}`;
  const targetRef = `refs/heads/${targetBranch}`;
  const requested = [...new Set(['HEAD', targetRef, claimRef])];
  const advertisement = await execGit(['ls-remote', '--symref', '--', 'origin', ...requested], repoPath,
    { env: { ...withoutServerSecretsEnv(), GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' } })
    .catch(() => null);
  if (advertisement?.exitCode !== 0 || typeof advertisement.stdout !== 'string') throw new Error('merged-pr-remote-ref-unreadable');
  let defaultBranch = null;
  const tips = new Map();
  for (const line of advertisement.stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const match = /^ref: refs\/heads\/(.+)\tHEAD$/.exec(line);
    if (match && defaultBranch === null && isSafeGitRef(match[1])) {
      defaultBranch = match[1];
      continue;
    }
    const [sha, ref, ...extra] = line.split('\t');
    if (extra.length || !oid(sha) || (ref !== 'HEAD' && (!ref?.startsWith('refs/') || !isSafeGitRef(ref)))) {
      throw new Error('merged-pr-remote-ref-unreadable');
    }
    // ls-remote tail-matches patterns even when they look fully qualified.
    // Ignore unrelated well-formed refs; they cannot prove any requested tip.
    if (!requested.includes(ref)) continue;
    if (tips.has(ref)) throw new Error('merged-pr-remote-ref-unreadable');
    tips.set(ref, sha);
  }
  const defaultHead = tips.get('HEAD');
  if (!defaultBranch || !defaultHead) throw new Error('merged-pr-default-unreadable');
  const targetHead = tips.get(targetRef);
  if (!targetHead || (targetBranch === defaultBranch && targetHead !== defaultHead)) throw new Error('merged-pr-target-unreadable');
  const claimHead = tips.get(claimRef);
  if (claimHead && claimHead !== prHead) throw new Error('merged-pr-remote-head-changed');
  return { defaultBranch, defaultHead,
    ...(targetBranch !== defaultBranch && { targetBranch, targetHead }),
    remoteHead: claimHead ? `${claimHead}\t${claimRef}` : null };
}

/**
 * Proves that `prUrl` is this repository's merged, same-repository PR for
 * `branch`, and returns its merged head and actual target. With
 * `exactDeliveredHead`, `scopeProof` says whether that commit is the merged head
 * itself (`exact-delivered-head`) or a forge-confirmed ancestor of it
 * (`ancestor-of-delivered-head`). A live remote branch that moved past the
 * merged head means work was pushed after the merge, so the read refuses.
 */
export async function readMergedPrDelivery(repoPath, branch, prUrl, { forgeAccount = null, exactDeliveredHead = null } = {}) {
  const origin = await getOriginInfo(repoPath);
  const parsed = parsePullRequestUrl(prUrl);
  if (!origin || !parsed || parsed.host !== origin.host || `${parsed.owner}/${parsed.repo}` !== origin.fullName) {
    throw new Error('merged-pr-repository-mismatch');
  }
  const [{ execGh }, { resolveForgeExecOptions }, { githubRepoSpec }] = await Promise.all([
    import('./github/github.js'), import('./forgeExecOptions.js'), import('../lib/workTracker.js'),
  ]);
  if (!githubRepoSpec(origin)) throw new Error('merged-pr-forge-unsupported');
  const options = await resolveForgeExecOptions(repoPath, { forgeAccount });
  // One fresh by-number response supplies both sides' repository identities
  // and the exact merged head; there is no need to read the same PR via GraphQL.
  const detail = await execGh(['api', '--hostname', origin.host, `repos/${origin.fullName}/pulls/${parsed.number}`], undefined, options)
    .then(JSON.parse).catch(() => { throw new Error('merged-pr-forge-unavailable'); });
  const { head, base, merge_commit_sha: mergeCommit } = detail ?? {};
  const targetBranch = base?.ref;
  const prHead = head?.sha;
  if (detail?.number !== parsed.number || detail.html_url !== prUrl || detail.state !== 'closed' || detail.merged !== true
    || head?.repo?.full_name !== origin.fullName || base?.repo?.full_name !== origin.fullName
    || head?.ref !== branch || !isSafeGitRef(branch) || !isSafeGitRef(targetBranch) || !oid(prHead) || !oid(mergeCommit)) {
    throw new Error('merged-pr-not-matching');
  }
  const exact = oid(exactDeliveredHead) && exactDeliveredHead === prHead;
  // A PR head rewritten after this checkout last pushed can still contain every
  // local commit. Those exact commits stay in the merged PR's own history.
  const ancestor = !exact && oid(exactDeliveredHead)
    && await forgeContainsTip(origin, options, execGh, exactDeliveredHead, prHead);
  const refs = await readDeliveryRefs(repoPath, branch, targetBranch, prHead);
  return { repository: `${origin.host}/${origin.fullName}`, prUrl, prHead, mergeCommit, ...refs,
    ...(exact && { scopeProof: 'exact-delivered-head' }),
    ...(ancestor && { scopeProof: 'ancestor-of-delivered-head', deliveredAncestorHead: exactDeliveredHead }) };
}
