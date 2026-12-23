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
 *                 the install to an unproven tip.
 */

import { CI_WORKFLOW_FILE } from '../../scripts/ci-base-sha.js';
import { execGit } from '../lib/execGit.js';
import { PATHS } from '../lib/fileUtils.js';
import { getOriginInfo } from '../lib/gitRemote.js';
import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { isForgeNoAccessError } from '../lib/forgeAccessErrors.js';
import { execGh } from './github/github.js';
import { classifyGhError } from './github/ghHealth.js';

const BACKOFF_KEY = 'auto-update-ci';
const LOOKUP_TIMEOUT_MS = 15_000;

// A missing or signed-out `gh` also trips execGh's backoff, whose rejection no
// longer says why. Remember it so those installs keep reading anonymously.
let ghUnusable = false;

const unknown = (detail) => ({ state: 'unknown', detail });
const none = () => ({ state: 'none' });

function readListing(listing) {
  const runs = listing?.workflow_runs;
  if (!Array.isArray(runs)) return unknown('GitHub returned an unreadable CI run list');
  if (!runs.length) return listing.total_count === 0 ? none() : unknown('GitHub returned an incomplete CI run list');
  const sha = runs[0]?.head_sha;
  // The value reaches a child process, so nothing but a full object name passes.
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) return unknown('GitHub returned an invalid commit for the newest CI run');
  return { state: 'passed', sha };
}

function parseListing(text) {
  try {
    return readListing(JSON.parse(text));
  } catch {
    return unknown('GitHub returned an unreadable CI run list');
  }
}

/** The same read without a token, for an install that has no usable `gh`. */
async function readAnonymously(path) {
  const response = await fetchWithTimeout(`https://api.github.com/${path}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PortOS', 'X-GitHub-Api-Version': '2022-11-28' },
  }, LOOKUP_TIMEOUT_MS).catch(() => null);
  if (!response) return unknown('could not reach api.github.com');
  if (response.status === 404) return none();
  if (!response.ok) return unknown(`api.github.com answered HTTP ${response.status}`);
  const text = await response.text().catch(() => null);
  return text === null ? unknown('could not read the answer from api.github.com') : parseListing(text);
}

/**
 * @param {string} branch - origin's default branch.
 * @returns {Promise<{state: 'passed', sha: string} | {state: 'none'} | {state: 'unknown', detail: string}>}
 */
export async function readCiPassedCommit(branch) {
  const origin = await getOriginInfo().catch(() => null);
  if (!origin?.hasOrigin) return unknown('could not read the origin remote');
  if (!origin.isGithub) return none();

  const path = `repos/${encodeURIComponent(origin.owner)}/${encodeURIComponent(origin.repo)}/actions/workflows/${CI_WORKFLOW_FILE}/runs`
    + `?branch=${encodeURIComponent(branch)}&event=push&status=success&per_page=1`;
  try {
    const raw = await execGh(['api', '--hostname', 'github.com', path], LOOKUP_TIMEOUT_MS, { backoffKey: BACKOFF_KEY });
    ghUnusable = false;
    return parseListing(raw);
  } catch (error) {
    if (error.code !== 'GH_BACKOFF_ACTIVE') {
      ghUnusable = ['not-installed', 'not-authenticated'].includes(classifyGhError(error).status);
    }
    if (ghUnusable) return readAnonymously(path);
    if (isForgeNoAccessError(error)) return none();
    return unknown('could not read the CI runs from GitHub');
  }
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

/** Test-only: forget how the last `gh` read failed. */
export function __resetCiPassedCommitForTests() {
  ghUnusable = false;
}
