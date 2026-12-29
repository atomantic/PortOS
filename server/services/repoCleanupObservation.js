import { lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isSafeGitRef } from '../lib/gitArgs.js';
import { parsePullRequestUrl } from '../lib/gitForge.js';
import { execGit } from '../lib/execGit.js';
import { withoutServerSecretsEnv } from '../lib/processEnv.js';

const COMMIT_SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const BRANCH_REF_PREFIX = 'refs/heads/';
const COMMON_GIT_DIR = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
const localBranchGitOptions = () => ({
  ignoreExitCode: true,
  env: { ...withoutServerSecretsEnv(), GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
});

function parseCommonGitDir(stdout) {
  // Preserve directory whitespace, and refuse paths with lossy UTF-8 decoding.
  const commonDir = stdout.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
  return isAbsolute(commonDir) && !commonDir.includes('\uFFFD') ? commonDir : null;
}

/** Only ENOENT means absent. A broken symlink or non-directory still occupies
 * the requested path and cannot establish successful cleanup.
 */
export async function readCheckoutPathPresence(path) {
  return lstat(path).then(() => true).catch(error => error.code === 'ENOENT' ? false : null);
}

/** `show-ref --exists` exits 0 when present, 2 when cleanly absent, and
 * otherwise reports a broken or unreadable ref store (or a Git older than 2.43
 * that lacks the flag); anything but 0 or 2 is unknown, never absence.
 */
export async function readLocalBranchPresence(repoPath, branch) {
  const options = localBranchGitOptions();
  const run = args => execGit(args, repoPath, options);
  const ref = BRANCH_REF_PREFIX + branch;
  try {
    if ((await run(['check-ref-format', ref])).exitCode !== 0) return null;
    const { exitCode } = await run(['show-ref', '--exists', ref]);
    if (exitCode === 0) return true;
    if (exitCode !== 2) return null;
    // show-ref reports a directory or dangling symlink squatting on the loose
    // ref path as absent; it still blocks the branch, so it must read unknown.
    const gitDir = await run(COMMON_GIT_DIR);
    const commonDir = gitDir.exitCode === 0 && parseCommonGitDir(gitDir.stdout);
    if (!commonDir) return null;
    return await readCheckoutPathPresence(join(commonDir, ref)) === false ? false : null;
  } catch { return null; }
}

/** A branch listing cannot prove absence if Git skipped a broken ref. */
export async function readLocalBranchHeads(repoPath) {
  const options = localBranchGitOptions();
  const run = args => execGit(args, repoPath, options).catch(() => null);
  const [refs, gitDir] = await Promise.all([
    run(['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads']),
    run(COMMON_GIT_DIR),
  ]);
  if (refs?.exitCode !== 0 || refs.stderr || gitDir?.exitCode !== 0 || gitDir.stderr) return null;
  const commonDir = parseCommonGitDir(gitDir.stdout);
  if (!commonDir || refs.stdout.includes('\uFFFD')) return null;
  const lines = refs.stdout.split(/\r?\n/);
  if (lines.pop() !== '') return null;
  const heads = new Map();
  for (const line of lines) {
    const [ref, head, extra] = line.split('\0');
    if (!ref.startsWith(BRANCH_REF_PREFIX) || !COMMIT_SHA.test(head) || extra !== undefined) return null;
    heads.set(ref.slice(BRANCH_REF_PREFIX.length), head);
  }
  return { heads, commonDir };
}

/** Return a head, false for proven absence, or null for unreadable refs. */
export async function readInventoryBranchHead(repoPath, branch, snapshot) {
  if (!isSafeGitRef(branch)) return null;
  if (snapshot) {
    const head = snapshot.heads.get(branch);
    if (head !== undefined) return head;
    // check-ref-format also rejects empty, dot-prefixed and .lock components.
    if (branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))) {
      const occupied = await readCheckoutPathPresence(join(snapshot.commonDir, BRANCH_REF_PREFIX, branch));
      if (occupied === false) return false;
    }
  }
  const present = await readLocalBranchPresence(repoPath, branch);
  if (present !== true) return present;
  const result = await execGit(['rev-parse', '--verify', BRANCH_REF_PREFIX + branch], repoPath, localBranchGitOptions())
    .catch(() => null);
  const head = result?.stdout.trim();
  return result?.exitCode === 0 && COMMIT_SHA.test(head) ? head : null;
}

/** Observe only existing local objects. A relationship describes two captured
 * commits; it never authorizes adopting a PR, fetching, or replacing local work.
 */
async function readDeliveryAncestry(repoPath, branch, publishedHead) {
  if (!isSafeGitRef(branch) || !COMMIT_SHA.test(publishedHead)) return null;
  const env = { ...withoutServerSecretsEnv(), GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  const run = args => execGit(args, repoPath, { ignoreExitCode: true, env, timeout: 5000, maxBuffer: 4096 });
  const ref = `refs/heads/${branch}`;
  try {
    if ((await run(['check-ref-format', ref])).exitCode !== 0) return null;
    const readHead = () => run(['rev-parse', '--verify', `${ref}^{commit}`]);
    const local = await readHead();
    const localHead = local.stdout.trim();
    if (local.exitCode !== 0 || !COMMIT_SHA.test(localHead)) return null;
    if ((await run(['cat-file', '-e', `${publishedHead}^{commit}`])).exitCode !== 0) return null;
    let relation = 'equal';
    if (localHead !== publishedHead) {
      const publishedBeforeLocal = await run(['merge-base', '--is-ancestor', publishedHead, localHead]);
      const localBeforePublished = await run(['merge-base', '--is-ancestor', localHead, publishedHead]);
      if (![0, 1].includes(publishedBeforeLocal.exitCode) || ![0, 1].includes(localBeforePublished.exitCode)) return null;
      if (publishedBeforeLocal.exitCode === 0 && localBeforePublished.exitCode === 1) relation = 'local-ahead';
      else if (publishedBeforeLocal.exitCode === 1 && localBeforePublished.exitCode === 0) relation = 'local-behind';
      else if (publishedBeforeLocal.exitCode === 1 && localBeforePublished.exitCode === 1) {
        const shallow = await run(['rev-parse', '--is-shallow-repository']);
        if (shallow.exitCode !== 0 || shallow.stdout.trim() !== 'false') return null;
        relation = 'diverged';
      } else return null;
    }
    const current = await readHead();
    return current.exitCode === 0 && current.stdout.trim() === localHead ? { relation, localHead, publishedHead } : null;
  } catch { return null; }
}

/** A known open PR is not, by itself, a request for cognitive work. */
export async function inspectOpenDeliveryRepair(repoPath, branch, prUrl, { forgeAccount = null } = {}) {
  const target = parsePullRequestUrl(prUrl);
  const { getOriginInfo } = await import('../lib/gitRemote.js');
  const origin = await getOriginInfo(repoPath);
  if (!target || target.host !== origin?.host || `${target.owner}/${target.repo}` !== origin?.fullName) return { reason: 'delivery-repository-unverified' };
  const { readPullRequest, isOpenSameRepoPr, awaitsHumanReviewOnRequiredChecks } = await import('./prProbe.js');
  const { githubRepoSpec } = await import('../lib/workTracker.js');
  const spec = githubRepoSpec(origin);
  if (!spec) return { reason: 'delivery-forge-unsupported' };
  const view = await readPullRequest(target.number,
    'number,state,isDraft,isCrossRepository,headRefName,headRefOid,mergeable,reviewDecision,statusCheckRollup',
    { repoPath, forgeAccount, repoSpec: spec });
  if (!view) return { reason: 'delivery-evidence-unavailable' };
  // Drafts are classified below, after the head is proven, with their own reason.
  if (view.number !== target.number || !isOpenSameRepoPr(view, { branch, allowDraft: true })
    || !COMMIT_SHA.test(view.headRefOid || '')) return { reason: 'delivery-head-unverified' };
  const ancestry = await readDeliveryAncestry(repoPath, branch, view.headRefOid);
  if (!ancestry) return { reason: 'delivery-head-unverified' };
  if (ancestry.relation !== 'equal') return { reason: `delivery-${ancestry.relation}`, ancestry };
  if (view.isDraft !== false) return { reason: 'delivery-draft-held', ancestry };
  const failed = (view.statusCheckRollup || []).filter(check => ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(check.conclusion || check.state));
  const blocked = view.mergeable === 'CONFLICTING' || view.reviewDecision === 'CHANGES_REQUESTED';
  // A failing advisory check does not stop a merge; only required ones make it agent work.
  const awaitsHuman = !blocked && await awaitsHumanReviewOnRequiredChecks(view, { repoPath, forgeAccount, repoSpec: spec });
  const actionable = blocked || (failed.length > 0 && !awaitsHuman);
  // No `headSha`, so every caller holds instead of queuing review or repair: no
  // agent can supply a required human approval, and a follow-up would only stop
  // at the same merge gate. The next sweep re-reads it once someone approves.
  if (!actionable && awaitsHuman) return { ancestry, reason: 'delivery-human-review-pending' };
  return actionable ? { actionable: true, headSha: view.headRefOid, ancestry, evidence: { head: view.headRefOid, conflicts: view.mergeable === 'CONFLICTING',
    changesRequested: view.reviewDecision === 'CHANGES_REQUESTED', checks: failed.map(check => ({ name: check.name || check.context, conclusion: check.conclusion || check.state })).sort((a,b) => String(a.name).localeCompare(String(b.name))) } }
    : { headSha: view.headRefOid, ancestry, reason: 'delivery-ci-or-review-pending' };
}
