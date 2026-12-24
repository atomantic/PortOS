/**
 * Git submodule inspection and lifecycle operations.
 *
 * Extracted from `server/services/git.js` to decouple submodule status inspection,
 * remote tracking, and default-branch pointer bumps from the monolithic Git service.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { execGit, execGitSafe } from '../lib/execGit.js';
import { execGitMutation } from './git/mutationRefusal.js';
import { clearStaleGitLock } from '../lib/gitStaleLock.js';
import { parseSubmoduleStatusLine } from '../lib/gitOutputParsers.js';
import { isSafeGitRef, toLiteralPathspec } from '../lib/gitArgs.js';
import { ServerError } from '../lib/errorHandler.js';
import {
  getBranch,
  getRepoBranches,
  stageFiles,
  commit
} from './git/status.js';
import { fetchFailed } from './git/fetch.js';

/**
 * Get submodule status for a repo.
 * @param {string} [repoPath] - Repo root; defaults to the PortOS checkout.
 */
export async function getSubmodules(repoPath) {
  const root = repoPath || PATHS.root;
  const result = await execGit(['submodule', 'status'], root);
  // Split before trimming — the leading space is a status character (means "up to date")
  const lines = result.stdout.split('\n').filter(l => l.trimEnd());

  const parsed = lines.map(parseSubmoduleStatusLine).filter(Boolean);

  const [configuredBranches, stagedPaths] = await Promise.all([
    readConfiguredBranches(root),
    readStagedPaths(root)
  ]);
  // `branch = .` names the superproject's own branch, so it is only read when a submodule uses it.
  const superprojectBranch = [...configuredBranches.values()].includes('.')
    ? await currentBranchName(root)
    : null;

  const submodules = await Promise.all(parsed.map(async ({ statusChar, commit, path: subPath }) => {
    const name = subPath.split('/').pop();
    const fullPath = join(root, subPath);
    const initialized = statusChar !== '-';
    const conflicted = statusChar === 'U';
    const exists = existsSync(fullPath);
    const pointerStaged = stagedPaths.has(subPath);
    // undefined: .gitmodules names no branch, so the remote default is compared. null: the branch cannot be named.
    const configured = configuredBranches.get(subPath);
    const trackedBranch = configured === undefined
      ? undefined
      : (configured === '.' ? superprojectBranch : configured);

    // Skip remote-info fetch when submodule is uninitialized or has merge conflicts
    const canFetchRemote = exists && initialized && !conflicted;

    // Run independent git queries concurrently
    const [urlResult, remoteInfo] = await Promise.all([
      execGitSafe(['config', `submodule.${subPath}.url`], root),
      canFetchRemote
        ? fetchRemoteInfo(fullPath, commit, trackedBranch)
        : Promise.resolve({ fetched: false, trackingRef: null, latestCommit: null, behind: null, latestMessage: null })
    ]);

    return {
      name,
      path: subPath,
      currentCommit: commit.substring(0, 7),
      ...remoteInfo,
      statusChar,
      initialized,
      conflicted,
      outOfSync: statusChar === '+',
      pointerStaged,
      url: urlResult.stdout.trim() || null
    };
  }));

  return submodules;
}

/**
 * Branch each submodule follows, from `.gitmodules` (`submodule.<name>.branch`), keyed by its path.
 * A submodule that names no branch is absent from the map.
 */
async function readConfiguredBranches(root) {
  const result = await execGitSafe(
    ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..+\\.(path|branch)$'],
    root
  );
  const byName = new Map();
  for (const line of result.stdout.split('\n')) {
    const space = line.indexOf(' ');
    const key = space < 0 ? line : line.slice(0, space);
    const match = /^submodule\.(.+)\.(path|branch)$/.exec(key);
    if (!match) continue;
    const entry = byName.get(match[1]) ?? {};
    entry[match[2]] = space < 0 ? '' : line.slice(space + 1);
    byName.set(match[1], entry);
  }
  const byPath = new Map();
  for (const { path, branch } of byName.values()) {
    if (path !== undefined && branch !== undefined) byPath.set(path, branch);
  }
  return byPath;
}

/** Paths whose index entry differs from HEAD: a pointer staged for the next commit, or a new submodule HEAD has no entry for. */
async function readStagedPaths(root) {
  const result = await execGitSafe(['diff', '--cached', '--name-only', '-z'], root);
  return new Set(result.stdout.split('\0').filter(Boolean));
}

/** The branch HEAD is on, or null when HEAD is detached. */
async function currentBranchName(root) {
  const result = await execGitSafe(['symbolic-ref', '--short', 'HEAD'], root);
  return result.stdout.trim() || null;
}

/**
 * The remote-tracking ref a submodule row compares with.
 * @param {string} fullPath - Submodule checkout
 * @param {string|null|undefined} trackedBranch - Branch `.gitmodules` names; undefined when it names none (the remote default applies), null when it cannot be named
 * @returns {Promise<string|null>} `origin/<branch>`, or null when that ref does not exist
 */
async function resolveRemoteRef(fullPath, trackedBranch) {
  if (trackedBranch !== undefined) {
    // The name is repository data: an unsafe value never reaches git, and a missing ref is never the default branch.
    if (!trackedBranch || !isSafeGitRef(trackedBranch)) return null;
    const verify = await execGitSafe(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${trackedBranch}`], fullPath);
    return verify.exitCode === 0 ? `origin/${trackedBranch}` : null;
  }
  // The remote default branch — origin/HEAD may not exist in all clones
  for (const candidate of ['origin/HEAD', 'origin/main', 'origin/master']) {
    const check = await execGitSafe(['rev-parse', candidate], fullPath);
    if (check.exitCode === 0) return candidate;
  }
  return null;
}

async function fetchRemoteInfo(fullPath, currentCommit, trackedBranch) {
  const fetched = !fetchFailed(await execGitSafe(['fetch', 'origin'], fullPath, { timeout: 15000 }));
  const trackingRef = await resolveRemoteRef(fullPath, trackedBranch);

  let latestCommit = null;
  let latestMessage = null;
  if (trackingRef) {
    const [latestResult, msgResult] = await Promise.all([
      execGitSafe(['rev-parse', trackingRef], fullPath),
      execGitSafe(['log', '-1', '--format=%s', trackingRef], fullPath)
    ]);
    if (latestResult.exitCode === 0) {
      latestCommit = latestResult.stdout.trim().substring(0, 7);
    }
    latestMessage = msgResult.stdout.trim() || null;
  }

  // A count taken from stale refs would read as "up to date", and so would one against a ref that does not exist.
  let behind = null;
  if (fetched && latestCommit) {
    const countResult = await execGitSafe(
      ['rev-list', '--count', `${currentCommit}..${trackingRef}`],
      fullPath
    );
    behind = countResult.exitCode === 0 ? parseInt(countResult.stdout.trim(), 10) : null;
  }

  return {
    fetched,
    trackingRef,
    latestCommit,
    behind,
    latestMessage
  };
}

/**
 * Submodule statuses plus the branch a pointer bump would be committed on, so
 * a caller that needs both doesn't pay for the whole `getGitInfo` fan-out
 * (status + log + diffstat + remote) to read one branch name.
 * @param {string} [repoPath] - Repo root; defaults to the PortOS checkout.
 * @returns {Promise<{submodules: object[], defaultBranch: string}>}
 */
export async function getSubmoduleOverview(repoPath) {
  const root = repoPath || PATHS.root;
  const [submodules, { baseBranch }] = await Promise.all([
    getSubmodules(root),
    getRepoBranches(root)
  ]);
  return { submodules, defaultBranch: baseBranch || 'main' };
}

/**
 * Get known submodule paths
 * @param {string} [repoPath] - Repo root; defaults to the PortOS checkout.
 */
export async function getSubmodulePaths(repoPath) {
  const root = repoPath || PATHS.root;
  const result = await execGit(['submodule', 'status'], root);
  return result.stdout.split('\n').filter(l => l.trimEnd())
    .map(parseSubmoduleStatusLine).filter(Boolean).map(s => s.path);
}

/**
 * @typedef {object} SubmoduleCommitResult
 * @property {boolean} committed - Whether a commit was written.
 * @property {string} [commitSha] - Sha of the commit, when one was written.
 * @property {string} [commitMessage] - Subject of the commit, when one was written.
 * @property {'not-on-default-branch'|'no-changes'} [commitSkipped] - Why nothing was committed.
 * @property {string} commitNote - One-phrase rendering of the outcome, for the UI.
 * @property {string} defaultBranch - Branch a pointer bump commits to.
 * @property {string} currentBranch - Branch the repo is actually checked out on.
 */

/**
 * Commit a submodule pointer bump on the repo's default branch.
 *
 * Stages ONLY the submodule path — a repo mid-edit keeps its other dirty files
 * out of the commit. Refuses to commit when the checkout is on any other branch:
 * "we updated the submodule" belongs on the default branch, and silently landing
 * it on whatever feature branch happens to be checked out would pollute unrelated
 * work. The caller gets a reason back instead of a silent no-op.
 *
 * The skip reason ships as both a code and a rendered `commitNote`, so the UI
 * reports what happened without keeping its own copy of the reason table.
 *
 * @param {string} root - Repo root
 * @param {string} subPath - Repo-relative submodule path
 * @param {string|null} newCommit - Short sha the submodule now points at (message detail)
 * @returns {Promise<SubmoduleCommitResult>}
 */
async function commitSubmoduleBump(root, subPath, newCommit) {
  const [{ baseBranch }, currentBranch] = await Promise.all([
    getRepoBranches(root),
    getBranch(root)
  ]);
  const defaultBranch = baseBranch || 'main';
  if (currentBranch !== defaultBranch) {
    console.log(`⏭️  Skipping submodule commit — ${root} is on ${currentBranch}, not ${defaultBranch}`);
    return {
      committed: false,
      commitSkipped: 'not-on-default-branch',
      commitNote: `not committed — repo is on ${currentBranch}, not ${defaultBranch}`,
      defaultBranch,
      currentBranch
    };
  }

  await stageFiles(root, [subPath]);
  const staged = await execGitSafe(['diff', '--cached', '--name-only', '--', toLiteralPathspec(subPath)], root);
  if (!staged.stdout.trim()) {
    return {
      committed: false,
      commitSkipped: 'no-changes',
      commitNote: 'pointer already committed',
      defaultBranch,
      currentBranch
    };
  }

  const message = `chore: update ${subPath} submodule${newCommit ? ` to ${newCommit}` : ''}`;
  // Scoped, so the user's own staged work is never swept into the bump.
  const { hash } = await commit(root, message, { paths: [subPath] });
  console.log(`📝 Committed submodule bump ${subPath} on ${defaultBranch} (${hash || 'unknown sha'})`);
  return {
    committed: true,
    commitSha: hash,
    commitMessage: message,
    commitNote: `committed on ${defaultBranch}`,
    defaultBranch,
    currentBranch
  };
}

/**
 * Throws a 400 unless `subPath` is a submodule of the repo. Owns the known-submodule
 * invariant for every caller, so the route doesn't have to re-list the submodules.
 */
async function assertKnownSubmodule(root, subPath) {
  const knownPaths = await getSubmodulePaths(root);
  if (!knownPaths.includes(subPath)) {
    throw new ServerError(`Unknown submodule path: ${subPath}`, { status: 400, code: 'VALIDATION_ERROR' });
  }
}

/**
 * Update a specific submodule to the latest remote version.
 * @param {string} subPath - Repo-relative submodule path
 * @param {object} [options]
 * @param {string} [options.repoPath] - Repo root; defaults to the PortOS checkout.
 * @param {boolean} [options.commit] - Commit the pointer bump on the default branch.
 * @returns {Promise<{newCommit: string|null, outOfSync: boolean} & SubmoduleCommitResult>}
 *   `outOfSync`: the repo still points at another commit, as in `getSubmodules`.
 */
export async function updateSubmodule(subPath, { repoPath, commit: shouldCommit = false } = {}) {
  const root = repoPath || PATHS.root;
  await assertKnownSubmodule(root, subPath);
  console.log(`📦 Updating submodule ${subPath}...`);
  const updateArgs = ['submodule', 'update', '--init', '--recursive', '--remote', subPath];
  // A submodule's lock lives in `.git/modules/<subPath>/`, which every worktree
  // of the parent repo shares, so one killed git process wedges this button
  // permanently — each press re-reports a concurrent git process that exited
  // long ago. Clear the abandoned lock and retry ONCE; a lock too young to call
  // stale, or a failure that names no lock, rethrows untouched so a genuinely
  // concurrent update still reports contention rather than racing it.
  const update = () => execGitMutation(updateArgs, root, 'GIT_SUBMODULE_UPDATE_FAILED', { timeout: 60000 });
  await update().catch(async (err) => {
    if (!clearStaleGitLock(err.message)) throw err;
    await update();
  });
  console.log(`✅ Submodule ${subPath} updated`);
  const statusResult = await execGit(['submodule', 'status', subPath], root);
  const parsed = parseSubmoduleStatusLine(statusResult.stdout);
  const newCommit = parsed ? parsed.commit.substring(0, 7) : null;

  const outOfSync = parsed?.statusChar === '+';

  if (!shouldCommit) return { newCommit, committed: false, outOfSync };
  const bump = await commitSubmoduleBump(root, subPath, newCommit);
  // A commit, or nothing left to commit, means that the repo points here now.
  return { newCommit, ...bump, outOfSync: outOfSync && bump.commitSkipped === 'not-on-default-branch' };
}

/**
 * Record the pointer the submodule checkout already has, on the default branch.
 * Unlike `updateSubmodule`, nothing is fetched or moved: a remote that has moved on,
 * or a local commit that was never pushed, is committed as the checkout has it, and
 * a pointer staged earlier is not replaced by a newer remote commit.
 * @param {string} subPath - Repo-relative submodule path
 * @param {object} [options]
 * @param {string} [options.repoPath] - Repo root; defaults to the PortOS checkout.
 * @returns {Promise<{newCommit: string|null, outOfSync: boolean} & SubmoduleCommitResult>}
 */
export async function commitSubmodulePointer(subPath, { repoPath } = {}) {
  const root = repoPath || PATHS.root;
  await assertKnownSubmodule(root, subPath);
  // `git add` on the submodule stages the checkout's HEAD, so the commit takes exactly what the row shows as Current.
  const head = await execGitSafe(['rev-parse', '--short=7', 'HEAD'], join(root, subPath));
  const newCommit = head.exitCode === 0 ? head.stdout.trim() : null;
  const bump = await commitSubmoduleBump(root, subPath, newCommit);
  const status = await execGit(['submodule', 'status', subPath], root);
  return { newCommit, ...bump, outOfSync: parseSubmoduleStatusLine(status.stdout)?.statusChar === '+' };
}
