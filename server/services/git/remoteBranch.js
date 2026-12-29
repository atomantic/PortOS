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
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { execGit } from '../../lib/execGit.js';
import { PROTECTED_BRANCHES } from '../../lib/gitArgs.js';

const FULL_SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export const REMOTE_TARGET_UNVERIFIED = 'remote target unverified';
export const REMOTE_STATE_UNAVAILABLE = 'remote branch state unavailable';
export const REMOTE_HEAD_CHANGED = 'remote branch head changed';
export const REMOTE_DELETE_FAILED = 'remote branch deletion failed or is unverified';

function originGit(repo, { timeout, env, config = [] }) {
  const prefix = config.flatMap(entry => ['-c', entry]);
  const options = { ignoreExitCode: true, timeout, env: { ...withoutServerSecretsEnv(), ...env, GIT_TERMINAL_PROMPT: '0' } };
  return args => execGit([...prefix, ...args], repo, options).catch(() => null);
}

/** `origin`'s single endpoint when fetch and push each list exactly one
 * identical URL, otherwise null. */
async function originEndpoint(git) {
  const [fetches, pushes] = await Promise.all([
    git(['remote', 'get-url', '--all', 'origin']),
    git(['remote', 'get-url', '--push', '--all', 'origin']),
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
  return readBranchHead(originGit(repo, { timeout }), `refs/heads/${branch}`);
}

async function readBranchHead(git, ref) {
  const listed = await git(['ls-remote', '--heads', '--', 'origin', ref]);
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
 * @param {object} [options.env] - Environment overrides for every Git call (prompts remain disabled)
 * @param {string[]} [options.config] - Git configuration entries in key=value form
 * @returns {Promise<string|null>} null when deleted or already gone, otherwise why nothing was deleted
 */
export async function deleteRemoteBranchAtHead(repo, branch, expectedHead, { hold = async () => null, timeout = 5000, endpoint = null, env, config } = {}) {
  if (typeof branch !== 'string' || !branch || branch === 'HEAD' || PROTECTED_BRANCHES.includes(branch)) return 'protected branch';
  if (!FULL_SHA.test(expectedHead || '')) return 'expected remote head unavailable';
  const git = originGit(repo, { timeout, env, config });
  const ref = `refs/heads/${branch}`;
  const valid = await git(['check-ref-format', ref]);
  if (valid?.exitCode !== 0) return 'invalid branch name';
  const target = await originEndpoint(git);
  if (!target || (endpoint && target !== endpoint)) return REMOTE_TARGET_UNVERIFIED;
  const observed = await readBranchHead(git, ref);
  if (observed.state === 'absent') return null;
  if (observed.state !== 'present') return REMOTE_STATE_UNAVAILABLE;
  if (observed.head !== expectedHead) return REMOTE_HEAD_CHANGED;
  const reason = await hold();
  if (reason) return reason;
  if (await originEndpoint(git) !== target) return REMOTE_TARGET_UNVERIFIED;
  // A deletion publishes no commits for the repository's pre-push hook to check.
  const deletion = await git(['push', '--no-verify', '--no-follow-tags', `--force-with-lease=${ref}:${expectedHead}`, '--', 'origin', `:${ref}`]);
  return deletion?.exitCode === 0 ? null : REMOTE_DELETE_FAILED;
}
