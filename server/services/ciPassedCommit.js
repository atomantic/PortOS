/**
 * The newest commit on origin's default branch that CI passed: what an
 * automatic update on the `main` channel installs, and the furthest an agent
 * task may move the PortOS checkout.
 *
 * Three answers that must never collapse into each other:
 *   - `passed`  — GitHub named a commit.
 *   - `none`    — there is nothing to wait for (not a GitHub origin, no such
 *                 workflow, or no successful push run at all).
 *   - `unknown` — could not tell. Never treat this as `none`: that would move
 *                 the install to an unproven tip. The update panel shows its
 *                 `detail`, so it names the cause and the remedy.
 */

import { CI_WORKFLOW_FILE } from '../../scripts/lib/ciWorkflowIdentity.js';
import { execGit } from '../lib/execGit.js';
import { PATHS } from '../lib/fileUtils.js';
import { getOriginInfo } from '../lib/gitRemote.js';
import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { forgeNoAccessRemedy, isForgeNoAccessError } from '../lib/forgeAccessErrors.js';
import { crossesMajorVersion, hasBreakingChangeMarker } from '../lib/versionUtils.js';
import { execGh } from './github/github.js';
import { classifyGhError, ghRemedy } from './github/ghHealth.js';

const BACKOFF_KEY = 'auto-update-ci';
const LOOKUP_TIMEOUT_MS = 15_000;

// Why the last `gh` read failed. A failure also trips execGh's backoff, whose
// rejection no longer says why.
let ghProblem = null;

const unknown = (detail) => ({ state: 'unknown', detail });

function describeGhFailure(error) {
  const { status, detail } = classifyGhError(error);
  if (status === 'error' && /HTTP 403|resource not accessible/i.test(detail)) {
    return 'The gh account may not read GitHub Actions: give its token the Actions read permission, or sign in again from GitHub › Accounts.';
  }
  return ghRemedy(status) ?? ghRemedy('error');
}

/** The same read without a token: enough for a public repository. */
async function readAnonymously(path) {
  const response = await fetchWithTimeout(`https://api.github.com/${path}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PortOS', 'X-GitHub-Api-Version': '2022-11-28' },
  }, LOOKUP_TIMEOUT_MS).catch(() => null);
  if (!response) return { problem: 'could not reach api.github.com' };
  if (response.status === 404) return { notFound: true, problem: 'api.github.com does not show this repository without signing in' };
  if (!response.ok) return { problem: `api.github.com answered HTTP ${response.status}` };
  const text = await response.text().catch(() => null);
  return text === null ? { problem: 'could not read the answer from api.github.com' } : { text };
}

/** GET `path` as the `gh` account, or without a token when `gh` cannot answer: `{ text }`, or `{ problem, notFound? }`. */
async function readGithub(path, repoSpec) {
  try {
    const text = await execGh(['api', '--hostname', 'github.com', path], LOOKUP_TIMEOUT_MS, { backoffKey: BACKOFF_KEY });
    ghProblem = null;
    return { text };
  } catch (error) {
    if (isForgeNoAccessError(error)) return { notFound: true, problem: forgeNoAccessRemedy(repoSpec) };
    // A known GitHub quota pause applies to this operation. An anonymous retry
    // would add traffic during the hold (including secondary/IP limits).
    if (error.code === 'GITHUB_QUOTA_WAIT') return { problem: describeGhFailure(error) };
    if (error.code !== 'GH_BACKOFF_ACTIVE') ghProblem = describeGhFailure(error);
    const answer = await readAnonymously(path);
    return answer.text === undefined ? { ...answer, problem: `${answer.problem}. ${ghProblem ?? ghRemedy('error')}` } : answer;
  }
}

/**
 * The newest push run of the CI workflow on `branch` with `status`.
 * @returns {Promise<{state: 'passed', sha: string, conclusion: string} | {state: 'none'} | {state: 'unknown', detail: string}>}
 */
async function readNewestRun(origin, branch, status) {
  const repo = `repos/${encodeURIComponent(origin.owner)}/${encodeURIComponent(origin.repo)}`;
  const repoSpec = `${origin.owner}/${origin.repo}`;
  const answer = await readGithub(`${repo}/actions/workflows/${CI_WORKFLOW_FILE}/runs`
    + `?branch=${encodeURIComponent(branch)}&event=push&status=${status}&per_page=1`, repoSpec);
  if (answer.notFound) {
    // GitHub answers 404 for a repository the reader may not see, too. Only a
    // repository it can see has no such workflow, and so no CI to wait for.
    const visible = await readGithub(repo, repoSpec);
    return visible.text === undefined ? unknown(visible.problem) : { state: 'none' };
  }
  if (answer.text === undefined) return unknown(answer.problem);
  let listing;
  try { listing = JSON.parse(answer.text); } catch { /* unreadable: refused below */ }
  const runs = listing?.workflow_runs;
  if (!Array.isArray(runs)) return unknown('GitHub returned an unreadable CI run list');
  if (!runs.length) return listing.total_count === 0 ? { state: 'none' } : unknown('GitHub returned an incomplete CI run list');
  const sha = runs[0]?.head_sha;
  // The value reaches a child process, so nothing but a full object name passes.
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) return unknown('GitHub returned an invalid commit for the newest CI run');
  return { state: 'passed', sha, conclusion: runs[0].conclusion };
}

const readOrigin = () => getOriginInfo().catch(() => null);

/**
 * @param {string} branch - origin's default branch.
 * @returns {Promise<{state: 'passed', sha: string} | {state: 'none'} | {state: 'unknown', detail: string}>}
 */
async function readCiPassedCommit(branch) {
  const origin = await readOrigin();
  if (!origin?.hasOrigin) return unknown('could not read the origin remote');
  return origin.isGithub ? readNewestRun(origin, branch, 'success') : { state: 'none' };
}

/** The commit whose CI run failed since the last one that passed, or null while CI has only not finished. */
export async function readCiFailedCommit(branch) {
  const origin = await readOrigin();
  const newest = origin?.isGithub ? await readNewestRun(origin, branch, 'completed') : null;
  return ['failure', 'timed_out', 'startup_failure'].includes(newest?.conclusion) ? newest.sha : null;
}

/**
 * Where the PortOS checkout may move on `branch`: to the newest commit CI passed.
 * Fetch origin first.
 *
 * @returns {Promise<{commit: string|null} | {waiting: true} | {unknown: string}>}
 *   a null commit follows origin's branch, because there is no CI to wait for.
 */
export async function ciPassedTarget(branch) {
  const answer = await readCiPassedCommit(branch);
  if (answer.state === 'none') return { commit: null };
  if (answer.state !== 'passed') return { unknown: answer.detail };
  const ancestryOf = (ref) => execGit(['merge-base', '--is-ancestor', answer.sha, ref], PATHS.root, { ignoreExitCode: true })
    .then((result) => result.exitCode, () => null);
  if (await ancestryOf(`refs/remotes/origin/${branch}`) !== 0) {
    return { unknown: `the commit CI passed (${answer.sha.slice(0, 10)}) is not on origin/${branch}` };
  }
  const held = await ancestryOf('HEAD');
  if (held === 0) return { waiting: true };
  return held === 1 ? { commit: answer.sha } : { unknown: `could not compare ${answer.sha.slice(0, 10)} with this checkout` };
}

/**
 * Does moving the PortOS checkout from HEAD to `ref` need a human? A major
 * release, or a commit that marks a breaking change, can retire a feature and
 * delete its data. An unreadable version or commit range counts too: "could not
 * tell" is not "safe".
 *
 * @param {string} ref - a commit or a remote branch.
 * @param {string} [fromVersion] - defaults to the version checked out.
 * @returns {Promise<{reason: string, detail: string}|null>}
 */
export async function breakingChangeUpTo(ref, fromVersion) {
  const target = /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 10) : ref;
  const read = (args) => execGit(args, PATHS.root, { ignoreExitCode: true }).catch(() => null);
  const versionAt = async (commit) => {
    const manifest = await read(['show', `${commit}:package.json`]);
    try { return manifest?.exitCode === 0 ? JSON.parse(manifest.stdout).version : null; } catch { return null; }
  };
  const [log, incoming, current] = await Promise.all([
    read(['log', '--format=%B%x1e', `HEAD..${ref}`]), versionAt(ref), fromVersion ?? versionAt('HEAD'),
  ]);
  if (log?.exitCode !== 0) return { reason: 'breaking-check-unavailable', detail: `could not read the incoming commits on ${target}` };
  const crosses = crossesMajorVersion(current, incoming);
  if (crosses === null) return { reason: 'version-unknown', detail: `cannot compare v${current} with ${target}` };
  if (crosses) return { reason: 'major-release', detail: `${target} is at major version v${incoming}` };
  const marked = log.stdout.split('\x1e').filter(hasBreakingChangeMarker).length;
  return marked ? { reason: 'breaking-change', detail: `${marked} incoming commit(s) on ${target} mark a breaking change` } : null;
}

/** Test-only: forget how the last `gh` read failed. */
export function __resetCiPassedCommitForTests() {
  ghProblem = null;
}
