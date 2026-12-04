/**
 * The one way PortOS deletes a branch on `origin`: by remote name, endpoint-checked and leased on an observed head.
 *
 * The remote is addressed by name, never by a URL captured from
 * `git remote get-url`: Git applies `url.<base>.insteadOf`/`pushInsteadOf` to
 * URL arguments too, so an expanded URL passed back can be rewritten a second
 * time and reach another repository. A name can be re-pointed instead, so the
 * fetch/push endpoint is read before the head check and again immediately
 * before the push, and the push carries `--force-with-lease` on the exact head
 * the caller observed: it succeeds only where that ref still holds that commit.
 */
import { execGit } from '../../lib/execGit.js';
import { PROTECTED_BRANCHES } from '../../lib/gitArgs.js';

const FULL_SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export const REMOTE_TARGET_UNVERIFIED = 'remote target unverified';
export const REMOTE_STATE_UNAVAILABLE = 'remote branch state unavailable';
export const REMOTE_HEAD_CHANGED = 'remote branch head changed';
export const REMOTE_DELETE_FAILED = 'remote branch deletion failed or is unverified';

const remoteGitOptions = timeout => ({ ignoreExitCode: true, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

/** `origin`'s single endpoint when fetch and push each list exactly one
 * identical URL, otherwise null. */
async function originEndpoint(repo, gitOpts) {
  const [fetches, pushes] = await Promise.all([
    execGit(['remote', 'get-url', '--all', 'origin'], repo, gitOpts).catch(() => null),
    execGit(['remote', 'get-url', '--push', '--all', 'origin'], repo, gitOpts).catch(() => null),
  ]);
  if (fetches?.exitCode !== 0 || pushes?.exitCode !== 0) return null;
  const fetchUrls = fetches.stdout.trim().split(/\r?\n/).filter(Boolean);
  const pushUrls = pushes.stdout.trim().split(/\r?\n/).filter(Boolean);
  return fetchUrls.length === 1 && pushUrls.length === 1 && fetchUrls[0] === pushUrls[0] ? pushUrls[0] : null;
}

/**
 * Read `origin`'s head for one branch through the remote name.
 * @returns {Promise<{state: 'present', head: string} | {state: 'absent'} | {state: 'unavailable'}>}
 *   `unavailable` covers a failed read and any answer other than one exact line.
 */
export async function readOriginBranchHead(repo, branch, { timeout = 5000 } = {}) {
  const ref = `refs/heads/${branch}`;
  const listed = await execGit(['ls-remote', '--heads', '--', 'origin', ref], repo, remoteGitOptions(timeout)).catch(() => null);
  if (listed?.exitCode !== 0) return { state: 'unavailable' };
  const lines = listed.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (!lines.length) return { state: 'absent' };
  const [head, actualRef, ...extra] = lines[0].split('\t');
  if (lines.length !== 1 || !FULL_SHA.test(head) || actualRef !== ref || extra.length) return { state: 'unavailable' };
  return { state: 'present', head };
}

/**
 * Delete `refs/heads/<branch>` on `origin` only while it still points at `expectedHead`.
 *
 * @param {string} repo - Repository the remote is configured in
 * @param {string} branch - Branch name (no `refs/heads/` prefix)
 * @param {string} expectedHead - Full SHA the caller observed and authorizes deleting
 * @param {object} [options]
 * @param {() => Promise<string|null|false>} [options.hold] - Caller gate (ownership,
 *   completion policy, exclusions) run after the head check; a reason retains the branch
 * @param {number} [options.timeout=5000] - Per-Git-call limit
 * @param {string} [options.endpoint] - Endpoint the caller already read evidence from;
 *   `origin` must still resolve to it
 * @returns {Promise<string|null>} null when deleted or already gone, otherwise why nothing was deleted
 */
export async function deleteRemoteBranchAtHead(repo, branch, expectedHead, { hold = async () => null, timeout = 5000, endpoint = null } = {}) {
  if (typeof branch !== 'string' || !branch || branch === 'HEAD' || PROTECTED_BRANCHES.includes(branch)) return 'protected branch';
  if (!FULL_SHA.test(expectedHead || '')) return 'expected remote head unavailable';
  const gitOpts = remoteGitOptions(timeout);
  const ref = `refs/heads/${branch}`;
  const valid = await execGit(['check-ref-format', ref], repo, gitOpts).catch(() => null);
  if (valid?.exitCode !== 0) return 'invalid branch name';
  const target = await originEndpoint(repo, gitOpts);
  if (!target || (endpoint && target !== endpoint)) return REMOTE_TARGET_UNVERIFIED;
  const observed = await readOriginBranchHead(repo, branch, { timeout });
  if (observed.state === 'absent') return null;
  if (observed.state !== 'present') return REMOTE_STATE_UNAVAILABLE;
  if (observed.head !== expectedHead) return REMOTE_HEAD_CHANGED;
  const reason = await hold();
  if (reason) return reason;
  if (await originEndpoint(repo, gitOpts) !== target) return REMOTE_TARGET_UNVERIFIED;
  const deletion = await execGit(['push', '--no-follow-tags', `--force-with-lease=${ref}:${expectedHead}`, '--', 'origin', `:${ref}`], repo, gitOpts)
    .catch(() => null);
  return deletion?.exitCode === 0 ? null : REMOTE_DELETE_FAILED;
}
