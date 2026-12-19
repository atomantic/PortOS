/** Query branch pull requests, pull request state and issue dispatch hints. */

import { hasHealthyAutoMergeRequest } from '../../lib/mergeGateContract.js';
import { safeJSONParse } from '../../lib/fileUtils.js';
import { dispatchHintFromLabels } from '../../lib/dispatchLabels.js';
import { execGh, DEFAULT_EXEC_GH_TIMEOUT_MS } from './ghCli.js';

/**
 * Does a pull request exist for `branch`? Three answers, never collapsed to two
 * (#3358): `found` (the forge has one), `none` (the forge answered and has
 * none), `unavailable` (we could not ask). A caller must never read
 * `unavailable` as `none` — that is how a run that opened no PR gets recorded as
 * a success while `gh` is firewalled.
 *
 * `--state all` deliberately: a PR that was opened and then closed still proves
 * the agent DID reach the forge, which is the question being asked by default.
 * Duplicate-creation recovery needs only the currently open PR.
 *
 * @param {string} branch - head branch name
 * @param {{ cwd?: string, env?: object|null, openOnly?: boolean }} [opts] - repo dir gh resolves the
 *   remote from, and the env overlay to run under. Pass the `env` from
 *   `resolveForgeForRepo` so the lookup authenticates as the SAME repo-owner-
 *   pinned account that opened the PR — on a multi-login host the ambient
 *   account may not even see it, which would read as "no PR".
 * @returns {Promise<{ status: 'found'|'none'|'unavailable', number: number|null, url: string|null, body: string|null, detail: string|null }>}
 */
export async function findPullRequestForBranch(branch, { cwd = null, env = null, includeDraft = false, openOnly = false } = {}) {
  if (!branch) return { status: 'unavailable', number: null, url: null, detail: 'no branch name' };
  const raw = await execGh(
    ['pr', 'list', '--head', branch, '--state', openOnly ? 'open' : 'all', '--limit', '1', '--json', 'number,url,body,state,isDraft,mergedAt,autoMergeRequest,headRefName,headRefOid,baseRefName,isCrossRepository,statusCheckRollup'],
    DEFAULT_EXEC_GH_TIMEOUT_MS,
    { cwd, env }
  ).catch(err => err);
  if (raw instanceof Error) {
    return { status: 'unavailable', number: null, url: null, detail: raw.message };
  }
  const parsed = safeJSONParse(raw, null);
  // A zero-exit gh that emitted nothing parseable told us nothing — that is
  // "could not ask", not "no PR".
  if (!Array.isArray(parsed)) {
    return { status: 'unavailable', number: null, url: null, detail: 'gh returned unparseable output' };
  }
  const pr = parsed[0];
  if (!pr) return { status: 'none', number: null, url: null, detail: null };
  const mergedAt = typeof pr.mergedAt === 'string' && Number.isFinite(Date.parse(pr.mergedAt)) ? pr.mergedAt : null;
  return {
    status: 'found',
    number: pr.number ?? null, url: pr.url || null, body: typeof pr.body === 'string' ? pr.body : null,
    detail: pr.state || null, headRefOid: typeof pr.headRefOid === 'string' ? pr.headRefOid : null,
    headBranch: pr.headRefName, baseBranch: pr.baseRefName, sameRepository: pr.isCrossRepository === false,
    autoMergeEnabled: hasHealthyAutoMergeRequest(pr),
    ...(mergedAt ? { mergedAt } : {}), ...(includeDraft ? { isDraft: pr.isDraft === true } : {}),
  };
}

/**
 * Read ONE pull request's state. Same two-not-three-answers discipline as
 * `findPullRequestForBranch`: `known` carries a real forge answer, `unavailable`
 * means we could not ask (gh firewalled, PR deleted, unparseable output). A
 * caller must never read `unavailable` as "not merged" — the whole point is to
 * distinguish "the forge says OPEN" from "we never got to ask", because the
 * merge-follow-up reaper turns the first into a needs-manual-finish failure and
 * the second must leave prior behavior alone.
 *
 * GitHub only. PortOS opens GitLab MRs too, and `gh pr view` against a GitLab
 * URL answers nothing useful — callers classify the host first and skip this.
 *
 * @param {string} prRef - PR url or number (anything `gh pr view` accepts)
 * @param {{ cwd?: string, env?: object|null }} [opts] - repo dir gh resolves the
 *   remote from, and the env overlay to run under (see `resolveForgeForRepo`).
 * @returns {Promise<{ status: 'known'|'unavailable', state: string|null, detail: string|null }>}
 *   `state` is upper-cased (`MERGED` / `OPEN` / `CLOSED`) when status is `known`.
 */
export async function getPullRequestState(prRef, { cwd = null, env = null } = {}) {
  if (!prRef) return { status: 'unavailable', state: null, detail: 'no PR reference' };
  const { readPullRequestOutcome } = await import('../prProbe.js');
  const { view, reason } = await readPullRequestOutcome(prRef, 'state', { cwd, env, timeoutMs: DEFAULT_EXEC_GH_TIMEOUT_MS });
  if (!view) return { status: 'unavailable', state: null, detail: reason };
  const state = typeof view.state === 'string' ? view.state.toUpperCase() : null;
  // A zero-exit gh that emitted nothing parseable told us nothing.
  if (!state) return { status: 'unavailable', state: null, detail: 'gh returned unparseable output' };
  return { status: 'known', state, detail: null };
}

/**
 * Read one issue's `model:`/`effort:` dispatch-hint labels, for a caller (e.g.
 * branch-reconcile's per-branch prompt line) that wants to route an
 * issue-derived branch by the same labels a planner already chose. GitHub only
 * — same scope as `findPullRequestForBranch` / `getPullRequestState`.
 *
 * Same two-not-three-answers discipline as those two: `unavailable` means we
 * could not ask (gh firewalled, issue deleted, unparseable output) and a
 * caller must never read it as "no labels" — the whole point is to let a
 * failed read be silently omitted rather than misreported as an actual
 * absence of dispatch hints.
 *
 * @param {number|string} issueNumber
 * @param {{ cwd?: string, env?: object|null }} [opts] - repo dir gh resolves the remote from, and the env overlay to run under
 * @returns {Promise<{ status: 'known'|'unavailable', model: string|null, effort: string|null }>}
 */
export async function getIssueDispatchHint(issueNumber, { cwd = null, env = null } = {}) {
  if (!issueNumber) return { status: 'unavailable', model: null, effort: null };
  const raw = await execGh(
    ['issue', 'view', String(issueNumber), '--json', 'labels'],
    DEFAULT_EXEC_GH_TIMEOUT_MS,
    { cwd, env }
  ).catch(err => err);
  if (raw instanceof Error) return { status: 'unavailable', model: null, effort: null };
  const parsed = safeJSONParse(raw, null);
  const labels = Array.isArray(parsed?.labels) ? parsed.labels : null;
  // A zero-exit gh that emitted nothing parseable told us nothing.
  if (!labels) return { status: 'unavailable', model: null, effort: null };
  const names = labels.map((l) => (typeof l?.name === 'string' ? l.name : '')).filter(Boolean);
  return { status: 'known', ...dispatchHintFromLabels(names) };
}
