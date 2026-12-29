#!/usr/bin/env node

/**
 * "Is main red, and which merge turned it?" — the verdict a finished `main` CI
 * run owes its reader.
 *
 * `main` is tested on every push and twice a day. Each finished run lands here
 * (from `.github/workflows/main-health.yml`, a `workflow_run` consumer, because
 * a workflow called by release.yml cannot hold `issues: write`). A red run writes
 * the failing jobs and tests and the merges since the last GREEN run to the step
 * summary, and opens or updates the "main is red" issue at once: each test job has
 * already run its failed tests a second time. Only a run that is red for another
 * reason, right after a green one, gets a rerun of its failed jobs first. A conclusive
 * green run closes the open issue. A cancelled run changes nothing. A test that failed
 * and then passed in the same job is filed as `Flaky on main: <file>`
 * (scripts/lib/flakyTestRecorder.js).
 *
 * CI run and job state must be readable before changing the alert. Compare
 * lookups are diagnostic and best-effort. An unreadable base
 * is reported as unreadable, never as an empty range — "no merges" would clear
 * the suspects, "could not tell" does not. A failure to read or write the issue
 * is reported as `syncFailed` so the job goes
 * red rather than silently leaving a stale or duplicate issue.
 *
 * Builtins only and nothing outside scripts/: the job checks out `scripts/`
 * alone and installs nothing (scripts/pre-install-entrypoints.test.js).
 */

import { isDirectlyInvoked } from './lib/directInvocation.js';
import {
  currentRunTargetFromEnv, fetchRunJobOutcomes, formatFailedJob, githubJson, githubRequest, isCapacityOnly, isSuccess,
} from './lib/githubActionsApi.js';
import { readRedTests, recordFlakyTests, renderTests } from './lib/flakyTestRecorder.js';
import { safeWorkflowText, writeStepSummary } from './lib/githubOutput.js';

/** The compare API pages at 100 commits; a day's merges plus their parents fit. */
const COMPARE_PER_PAGE = 100;
const MAX_LISTED_MERGES = 60;
const MAX_LISTED_TEST_FILES = 15;
const API_TIMEOUT_MS = 10_000;
const ISSUES_PER_PAGE = 100;
const MAX_ISSUE_PAGES = 5;
const RUNS_PER_PAGE = 100;
export const MAIN_RED_TITLE = 'main is red';
const MAIN_RED_LABELS = ['bug', 'area:ci', 'model:medium', 'effort:medium'];
export const RED_CONCLUSIONS = new Set(['failure', 'timed_out']);
export const MAIN_EVENTS = new Set(['push', 'schedule']);
const isMainRun = (run) => run?.head_branch === 'main' && MAIN_EVENTS.has(run.event);
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const HEX_SHA = /^[0-9a-f]{7,40}$/i;
export const CAPACITY_ATTEMPT_LIMIT = 3;
export const CAPACITY_RETRY_WORKFLOW = 'ci-capacity-retry.yml';
export const CAPACITY_RETRY_WORKFLOW_NAME = 'Delayed CI capacity retry';
const DELAYED_RETRY_TITLE_RE = /^Delayed capacity retry for CI run ([1-9]\d{0,19}) \(attempt ([1-9]\d{0,5})\)$/;
const RECOVERY_LINE_START = 'Green again at ';
const FULL_CI_GATE_JOB = 'Full CI Gate';
// The primary server suite runs on every non-scoped main push plan and is skipped by the generated-snapshot plan (#18457).
const PUSH_EVIDENCE_JOB = /^Server tests \(/;
const RECOVERY_TIER_LINE = /^Required recovery tier:\s*(full|push)$/;
const LATEST_PUSH_FAILURE_HEADING = '### Latest push CI failure';
const LATEST_PUSH_SECTION_RE = /\r?\n\r?\n### Latest push CI failure\r?\n[\s\S]*$/;
const TIER_RANK = { scoped: 0, push: 1, full: 2 };

export const runEventTier = (run) => (run?.event === 'schedule' ? 'full' : run?.event === 'push' ? 'push' : 'scoped');
export const tierCovers = (candidateTier, requiredTier) => (TIER_RANK[candidateTier] ?? 0) >= (TIER_RANK[requiredTier] ?? Infinity);

/**
 * Classify a run's coverage tier from its event and succeeded job names:
 * - `full`: `Full CI Gate` succeeded (or a red/in-flight `schedule` run when job evidence is not used).
 * - `push`: `Server tests (...)` succeeded on `push`.
 * - `scoped`: neither succeeded (e.g. generated-snapshot push).
 */
export function classifyRunTier(run, succeededJobs = []) {
  if (succeededJobs.includes(FULL_CI_GATE_JOB)) return 'full';
  if (run?.event === 'push' && succeededJobs.some((name) => PUSH_EVIDENCE_JOB.test(name))) return 'push';
  if (run?.event === 'schedule' && succeededJobs.some((name) => PUSH_EVIDENCE_JOB.test(name))) return 'push';
  return 'scoped';
}

/**
 * Parse the single unambiguous `Required recovery tier: <full|push>` line from
 * a `main is red` issue body, or `null` when missing or ambiguous.
 */
export function parseRequiredRecoveryTier(body) {
  const matches = String(body ?? '')
    .split('\n')
    .map((line) => RECOVERY_TIER_LINE.exec(line.trim()))
    .filter(Boolean);
  if (matches.length !== 1) return null;
  return matches[0][1];
}

const normalizeRecoveryTier = (tier) => (tier === 'push' ? 'push' : 'full');

const MERGE_COMMIT_RE = /^Merge pull request #(\d+) from \S+/;
const SQUASH_SUFFIX_RE = /\(#(\d+)\)$/;

/**
 * The pull requests a commit list merged, oldest first.
 *
 * A merge commit carries the title on its second line; a squash/rebase merge
 * carries `(#N)` on its first. Titles are contributor-controlled, so they pass
 * through the workflow-text sanitizer and are never rendered as links.
 *
 * @param {Array<{sha?: string, commit?: {message?: string}}>} commits
 * @returns {Array<{number: number, title: string, sha: string}>}
 */
export function mergedPullRequests(commits) {
  return (Array.isArray(commits) ? commits : []).flatMap((entry) => {
    const [first = '', second = ''] = String(entry?.commit?.message || '').split('\n').filter((line) => line.trim());
    const merge = MERGE_COMMIT_RE.exec(first);
    const squash = SQUASH_SUFFIX_RE.exec(first.trim());
    if (!merge && !squash) return [];
    return [{
      number: Number((merge || squash)[1]),
      title: safeWorkflowText(merge ? second : first.trim().replace(SQUASH_SUFFIX_RE, '').trim(), 'untitled'),
      sha: String(entry?.sha || '').slice(0, 9),
    }];
  });
}

/** The failed tests per file, or nothing when the run is red for another reason. */
function failedTestLines(failedTests) {
  if (!failedTests?.size) return [];
  const files = [...failedTests];
  const listed = files.slice(0, MAX_LISTED_TEST_FILES).flatMap(([file, tests]) => [`\`${file}\``, renderTests(tests), '']);
  if (files.length > MAX_LISTED_TEST_FILES) listed.push(`And ${files.length - MAX_LISTED_TEST_FILES} more test files.`, '');
  return ['Failed tests:', '', ...listed];
}

/** Unacquired runner cancellations, rendered separately from genuine failed jobs. */
function unacquiredRunnerLines(neverStarted) {
  if (!Array.isArray(neverStarted) || !neverStarted.length) return [];
  return ['Unacquired runner cancellations (no runner assigned):', ...neverStarted.map((name) => `- ${name}`), ''];
}

/**
 * The summary body.
 *
 * @param {object} input
 * @param {Array<{name: string, steps: string[]}>|null} input.failedJobs - null: unreadable
 * @param {string[]} [input.neverStarted] - jobs cancelled before GitHub assigned a runner
 * @param {Map<string, Array<{name: string, message: string}>>|null} [input.failedTests] - per file
 * @param {{sha: string, runId: number|string}|null} input.base - last green push or scheduled run, null: none found
 * @param {string} input.head
 * @param {Array<{number: number, title: string, sha: string}>|null} input.pulls - null: range unreadable
 * @param {boolean} [input.truncated] - the compare listing was cut short
 * @returns {string}
 */
export function buildNightlyReport({ failedJobs, neverStarted = [], failedTests = null, base, head, pulls, truncated = false }) {
  const short = (sha) => String(sha || '').slice(0, 9);
  const lines = ['## CI on main failed — suspect merges', ''];

  if (failedJobs === null) lines.push("Failing jobs: **could not be read** — open the run's job logs.");
  else if (!failedJobs.length) lines.push('Failing jobs: none could be identified — open the run.');
  else lines.push('Failing jobs:', ...failedJobs.map((job) => `- ${formatFailedJob(job)}`));
  lines.push('', ...unacquiredRunnerLines(neverStarted), ...failedTestLines(failedTests));

  if (!base) {
    lines.push(`No earlier green run was found, so the suspect range is unknown (tested \`${short(head)}\`).`);
    return lines.join('\n');
  }
  lines.push(`Last green run: #${base.runId} at \`${short(base.sha)}\`; this run tested \`${short(head)}\`.`);
  if (pulls === null) {
    lines.push('', `The commit range could not be read: compare \`${short(base.sha)}...${short(head)}\` by hand.`);
    return lines.join('\n');
  }
  if (!pulls.length) {
    lines.push('', 'No pull request merged in that range: suspect a flake, a runner/dependency change, or the base itself.');
    return lines.join('\n');
  }
  const listed = pulls.slice(-MAX_LISTED_MERGES).reverse();
  lines.push('', `${pulls.length} pull request(s) merged since (newest first) — the first bad merge is among them:`, '');
  lines.push(...listed.map(({ number, title, sha }) => `- #${number} ${title} (\`${sha}\`)`));
  if (pulls.length > listed.length) lines.push('', 'List truncated: the oldest merges in the range are not shown.');
  // The compare API returns commits oldest-first, so a cut-off listing loses the NEWEST.
  if (truncated) lines.push('', `The compare listing holds only the first ${COMPARE_PER_PAGE} commits of the range: the newest merges are not shown.`);
  lines.push(
    '',
    'To bisect, run the failing suite at a merge in the middle of the list (`git checkout <sha>`) and halve the range.',
  );
  return lines.join('\n');
}


/** Read the current attempts of recent main runs, newest original run first. */
export async function readMainRuns(target, fetchImpl, logger, { event } = {}) {
  const eventQuery = event ? `&event=${encodeURIComponent(event)}` : '';
  const url = `${target.repoPath}/actions/workflows/ci.yml/runs?branch=main&per_page=${RUNS_PER_PAGE}${eventQuery}`;
  const body = await githubJson(fetchImpl, url, target.token, { timeoutMs: API_TIMEOUT_MS, logger });
  if (!Array.isArray(body?.workflow_runs)) return null;
  const runs = body.workflow_runs.filter((run) => isMainRun(run) && (!event || run.event === event));
  if (!runs.every(isUsableRun)) return null;
  return runs.sort((a, b) => b.run_number - a.run_number);
}

function isUsableRun(run) {
  return positiveInteger(run.id) && positiveInteger(run.run_number) && positiveInteger(run.run_attempt)
    && HEX_SHA.test(run.head_sha || '') && typeof run.status === 'string'
    && (run.status !== 'completed' || typeof run.conclusion === 'string');
}

export async function readMainRun(target, fetchImpl, logger) {
  const url = `${target.repoPath}/actions/runs/${target.runId}`;
  const run = await githubJson(fetchImpl, url, target.token, { timeoutMs: API_TIMEOUT_MS, logger });
  const path = typeof run?.path === 'string' && run.path.split('@', 1)[0];
  return path === '.github/workflows/ci.yml' && isMainRun(run) && isUsableRun(run) ? run : null;
}

async function readRetryRun(target, fetchImpl, logger) {
  const url = `${target.repoPath}/actions/runs/${target.runId}`;
  const run = await githubJson(fetchImpl, url, target.token, { timeoutMs: API_TIMEOUT_MS, logger });
  const path = typeof run?.path === 'string' && run.path.split('@', 1)[0];
  return path === `.github/workflows/${CAPACITY_RETRY_WORKFLOW}`
    && run?.head_branch === 'main'
    && run?.event === 'workflow_dispatch'
    && isUsableRun(run)
    ? run
    : null;
}

export function readRedJobs(run, target, fetchImpl) {
  return fetchRunJobOutcomes(fetchImpl, {
    ...target, runId: String(run.id), runAttempt: run.run_attempt, timeoutMs: API_TIMEOUT_MS, excludeGates: true,
  });
}

/** A newer original run keeps its last verdict while an inconclusive retry is in flight or finished. */
async function readNewerVerdict(run, target, fetchImpl, logger) {
  let attempt = run;
  while (true) {
    if (attempt.status === 'completed') {
      if (attempt.conclusion === 'success') return { verdict: 'green', runAttempt: attempt.run_attempt };
      if (RED_CONCLUSIONS.has(attempt.conclusion)) {
        const outcomes = await readRedJobs(attempt, target, fetchImpl);
        if (!outcomes) return null;
        if (!isCapacityOnly(outcomes) || attempt.run_attempt >= CAPACITY_ATTEMPT_LIMIT) return { verdict: 'red', runAttempt: attempt.run_attempt };
      }
    }
    const previous = attempt.run_attempt - 1;
    if (!previous) return false;
    const url = `${target.repoPath}/actions/runs/${run.id}/attempts/${previous}`;
    attempt = await githubJson(fetchImpl, url, target.token, { timeoutMs: API_TIMEOUT_MS, logger });
    if (!attempt || attempt.id !== run.id || attempt.run_attempt !== previous
      || attempt.status !== 'completed' || typeof attempt.conclusion !== 'string') return null;
  }
}

/**
 * Verify a green run's coverage tier across its attempts (`full`, `push`, or
 * `scoped`), or `null` when any attempt's job payload cannot be read.
 * Green failed-job reruns can inherit a successful server suite from an earlier attempt.
 */
export async function readRunCoverageTier(run, target, fetchImpl, { stopAtPush = false } = {}) {
  let hasPushEvidence = false;
  for (let runAttempt = run.run_attempt; runAttempt > 0; runAttempt -= 1) {
    const outcomes = await fetchRunJobOutcomes(fetchImpl, {
      ...target, runId: String(run.id), runAttempt, timeoutMs: API_TIMEOUT_MS,
    });
    if (!outcomes) return null;
    const tier = classifyRunTier(run, outcomes.succeeded);
    if (tier === 'full') return 'full';
    if (tier === 'push') {
      if (stopAtPush) return 'push';
      hasPushEvidence = true;
    }
  }
  return hasPushEvidence ? 'push' : 'scoped';
}

/**
 * Find the bisect base for a red run by matching its required tier against
 * verified job coverage (failing closed on unreadable jobs and skipping scoped runs):
 * - `schedule` (`full`): latest earlier green `schedule` run with passing `Full CI Gate`.
 * - `push`: latest earlier green `push` or `schedule` run with passing `Server tests` or `Full CI Gate`.
 */
async function findLastGreenRun(runs, current, target, fetchImpl, logger) {
  const requiredTier = runEventTier(current);
  const visited = new Set();
  const findQualifyingRun = async (candidates) => {
    for (const run of candidates) {
      if (visited.has(run.id)) continue;
      if (run.run_number >= current.run_number || run.status !== 'completed' || run.conclusion !== 'success') continue;
      if (requiredTier === 'full' && run.event !== 'schedule') continue;
      visited.add(run.id);
      const tier = await readRunCoverageTier(run, target, fetchImpl, { stopAtPush: requiredTier === 'push' });
      // Fail closed on unreadable jobs so we never skip over an unverified green run.
      if (tier === null) return { failed: true, base: null };
      if (!tierCovers(tier, requiredTier)) continue;
      return { failed: false, base: { sha: run.head_sha, runId: run.id } };
    }
    return { failed: false, base: null };
  };

  const firstPass = await findQualifyingRun(runs);
  if (firstPass.failed || firstPass.base || requiredTier !== 'full') return firstPass.base;

  const scheduleRuns = await readMainRuns(target, fetchImpl, logger, { event: 'schedule' });
  if (!scheduleRuns) return null;
  const fallbackPass = await findQualifyingRun(scheduleRuns);
  return fallbackPass.base;
}

const hasTierMarker = (body) => String(body ?? '').split('\n').some((line) => RECOVERY_TIER_LINE.test(line.trim()));

function stripLatestPushSection(body) {
  const text = String(body ?? '');
  if (text.startsWith(`${LATEST_PUSH_FAILURE_HEADING}\n`) || text.startsWith(`${LATEST_PUSH_FAILURE_HEADING}\r\n`)) return '';
  return text.replace(LATEST_PUSH_SECTION_RE, '').trimEnd();
}

function buildPushFailureDetails({ failedJobs, neverStarted = [], failedTests = null, base, head, runUrl, compareBase }) {
  const short = (sha) => String(sha || '').slice(0, 9);
  const lines = [`Run: ${runUrl}`, `Tested commit: \`${short(head)}\``, ''];
  if (failedJobs === null) lines.push('Failed jobs: could not be read; open the run.');
  else if (!failedJobs.length) lines.push('Failed jobs: none could be identified; open the run.');
  else lines.push('Failed jobs:', ...failedJobs.map((job) => `- ${formatFailedJob(job)}`));
  lines.push('', ...unacquiredRunnerLines(neverStarted), ...failedTestLines(failedTests));
  if (!base) lines.push('Commit range: unknown, no earlier green push/full run on `main` was found.');
  else lines.push(`Commit range since the last green push/full run: ${compareBase}/${base.sha}...${head} (\`${short(base.sha)}...${short(head)}\`)`);
  return lines.join('\n');
}

function mergePushFailureIntoFullBody(existingBody, pushDetail, fallbackBody) {
  const preserved = stripLatestPushSection(existingBody);
  if (!preserved) return fallbackBody;
  const baseBody = hasTierMarker(preserved) ? preserved : `${preserved}\n\nRequired recovery tier: full`;
  return `${baseBody}\n\n${LATEST_PUSH_FAILURE_HEADING}\n\n${pushDetail}`;
}

/**
 * The issue body: job and test names, the commit range, the run URL and what to do. The suspect
 * pull-request list lives in the run summary, not in a tracker issue.
 *
 * @param {object} input
 * @param {Array<{name: string, steps: string[]}>|null} input.failedJobs
 * @param {Map<string, Array<{name: string, message: string}>>|null} [input.failedTests] - per file
 * @param {{sha: string, runId: number|string}|null} input.base
 * @param {string} input.head
 * @param {string} input.runUrl
 * @param {string} input.compareBase - `https://<host>/<owner>/<repo>/compare`
 * @param {'full'|'push'} [input.requiredTier] - recovery tier required to close this alert
 * @returns {string}
 */
export function buildMainRedIssueBody({
  failedJobs, neverStarted = [], failedTests = null, base, head, runUrl, compareBase, requiredTier = 'full',
}) {
  const short = (sha) => String(sha || '').slice(0, 9);
  const tier = normalizeRecoveryTier(requiredTier);
  const opening = tier === 'push'
    ? 'The latest push CI run on `main` failed. Every pull request lands on top of it, so fix this before other work.'
    : 'The latest full CI run on `main` failed. Every pull request lands on top of it, so fix this before other work.';
  const closing = tier === 'push'
    ? 'This issue is updated by each further red run and closed by the next green push or full CI run. The run summary lists the merged pull requests in the range.'
    : 'This issue is updated by each further red run and closed by the next green full CI run (`Full CI Gate`). The run summary lists the merged pull requests in the range.';
  const lines = [opening, '', `Run: ${runUrl}`, `Tested commit: \`${short(head)}\``, `Required recovery tier: ${tier}`, ''];
  if (failedJobs === null) lines.push('Failed jobs: could not be read; open the run.');
  else if (!failedJobs.length) lines.push('Failed jobs: none could be identified; open the run.');
  else lines.push('Failed jobs:', ...failedJobs.map((job) => `- ${formatFailedJob(job)}`));
  lines.push('', ...unacquiredRunnerLines(neverStarted), ...failedTestLines(failedTests));
  if (!base) lines.push('Commit range: unknown, no earlier green run on `main` was found.');
  else lines.push(`Commit range since the last green run: ${compareBase}/${base.sha}...${head} (\`${short(base.sha)}...${short(head)}\`)`);
  lines.push(
    '',
    'Find the merge in that range that broke `main`, and correct its code, or the test if the change is intended. If the cause is not clear after a few minutes, revert that merge and reopen its issue.',
    '',
    'Merge the smallest change that turns `main` green first, and put other faults you find on the way in a second pull request. Until `main` is green, automatic updates wait and new failures hide behind these.',
    '',
    closing,
  );
  return lines.join('\n');
}

/**
 * The line a green run appends as it closes the issue. Claim verification
 * (server/services/mainHealthClosure.js) reads it as the pointer to the green CI
 * run, then proves that run and this job's closure through the Actions API, so
 * keep it the body's last line and keep both sides in step.
 */
export const mainHealthRecoveryLine = (head, runUrl) => `${RECOVERY_LINE_START}\`${head.slice(0, 9)}\`: ${runUrl}`;

/** The open "main is red" issue record, `null` when none, `undefined` when the listing failed. */
export async function findOpenMainRedIssue(target, fetchImpl, logger) {
  for (let page = 1; page <= MAX_ISSUE_PAGES; page += 1) {
    const issues = await githubJson(
      fetchImpl,
      `${target.repoPath}/issues?state=open&labels=${encodeURIComponent('area:ci')}&per_page=${ISSUES_PER_PAGE}&page=${page}`,
      target.token,
      { timeoutMs: API_TIMEOUT_MS, logger },
    );
    if (!Array.isArray(issues)) return undefined;
    // The issues endpoint also lists pull requests.
    const hit = issues.find((issue) => !issue?.pull_request && issue?.title === MAIN_RED_TITLE);
    if (hit) return hit;
    if (issues.length < ISSUES_PER_PAGE) return null;
  }
  return null;
}

/** Whether someone fixed the last alert after `run` was queued. A green run closes the alert with the recovery line instead. */
async function wasFixedSince(run, target, fetchImpl, logger) {
  const url = `${target.repoPath}/issues?state=closed&labels=${encodeURIComponent('area:ci')}&since=${run.created_at}&per_page=${ISSUES_PER_PAGE}`;
  const issues = await githubJson(fetchImpl, url, target.token, { timeoutMs: API_TIMEOUT_MS, logger });
  return Array.isArray(issues) && issues.some((issue) => issue?.title === MAIN_RED_TITLE
    && Date.parse(issue.closed_at) > Date.parse(run.created_at) && !String(issue.body).includes(RECOVERY_LINE_START));
}

/** Whether the last verdict before `current` was red. A newer push often cancels the rerun of a red run. */
function followsRedRun(runs, current) {
  const previous = runs.find((run) => run.run_number < current.run_number
    && (run.run_attempt > 1 || run.conclusion === 'success' || RED_CONCLUSIONS.has(run.conclusion)));
  return previous !== undefined && previous.conclusion !== 'success';
}

/**
 * Find the newest main CI run after `current` that has a conclusive verdict
 * covering `current`'s tier, or `{ error }` when any candidate cannot be read.
 */
export async function findSupersedingRun({ runs, current, red, target, fetchImpl, logger }) {
  const currentEventTier = runEventTier(current);
  for (const run of runs) {
    if (run.run_number <= current.run_number) break;
    const coversCurrent = tierCovers(runEventTier(run), currentEventTier);
    // A newer push run never supersedes a red schedule run.
    if (red && !coversCurrent) continue;
    const newer = await readNewerVerdict(run, target, fetchImpl, logger);
    if (newer === null) return { error: `the verdict for newer CI run #${run.id} could not be read.` };
    if (!newer) continue;
    if (newer.verdict === 'green') {
      // A newer green push run does not suppress a delayed green schedule run,
      // because only the schedule run can satisfy a full-tier incident.
      if (!coversCurrent) continue;
      const coverageTier = await readRunCoverageTier(
        { ...run, run_attempt: newer.runAttempt },
        target,
        fetchImpl,
        { stopAtPush: currentEventTier === 'push' },
      );
      if (coverageTier === null) return { error: `the coverage for newer CI run #${run.id} could not be read.` };
      if (!tierCovers(coverageTier, currentEventTier)) continue;
    }
    return { superseding: run };
  }
  return { superseding: null };
}

export async function writeGithub(fetchImpl, target, logger, method, path, payload) {
  try {
    const response = await githubRequest(fetchImpl, `${target.repoPath}${path}`, target.token, {
      method,
      timeoutMs: API_TIMEOUT_MS,
      ...(payload && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
    });
    if (isSuccess(response)) return true;
    logger.error?.(`⚠️ ${method} ${path.replace(/\d+/g, 'N')} returned ${response?.status}`);
  } catch (error) {
    logger.error?.(`⚠️ ${method} ${path.replace(/\d+/g, 'N')} failed: ${error?.message || 'network request failed'}`);
  }
  return false;
}

/**
 * Create, update or close the single "main is red" issue for one finished run.
 *
 * @returns {Promise<{action: 'created'|'updated'|'closed'|'none', ok: boolean}>}
 */
async function syncMainRedIssue({ existing, red, target, fetchImpl, logger, body, runUrl, head }) {
  if (red) {
    if (existing === null) {
      const ok = await writeGithub(fetchImpl, target, logger, 'POST', '/issues', { title: MAIN_RED_TITLE, body, labels: MAIN_RED_LABELS });
      return { action: 'created', ok };
    }
    const ok = await writeGithub(fetchImpl, target, logger, 'PATCH', `/issues/${existing.number}`, { body })
      && await writeGithub(fetchImpl, target, logger, 'POST', `/issues/${existing.number}/comments`, { body: `Still red at \`${head.slice(0, 9)}\`: ${runUrl}` });
    return { action: 'updated', ok };
  }
  const recovery = mainHealthRecoveryLine(head, runUrl);
  const ok = await writeGithub(fetchImpl, target, logger, 'PATCH', `/issues/${existing.number}`, {
    state: 'closed',
    state_reason: 'completed',
    body: existing.body ? `${existing.body}\n\n${recovery}` : recovery,
  });
  return { action: 'closed', ok };
}

/**
 * Handle one finished CI run on main.
 *
 * Reads the run under test from `CI_RUN_*` (the `workflow_run` payload), not from
 * `GITHUB_RUN_ID`, which names the consumer workflow's own run.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {{log?: Function, error?: Function}} [options.logger]
 * @param {Function} [options.writeSummary]
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<{ran: boolean, inconclusive?: boolean, report?: string, action?: string, syncFailed?: boolean}>}
 */
export async function reportMainHealth({
  env = process.env,
  logger = console,
  writeSummary = writeStepSummary,
  fetchImpl = globalThis.fetch,
} = {}) {
  const workflowName = String(env.CI_WORKFLOW_NAME || '').trim();
  const conclusion = String(env.CI_RUN_CONCLUSION || '').trim();
  const head = String(env.CI_RUN_SHA || '').trim();
  const runId = String(env.CI_RUN_ID || '').trim();
  const runAttempt = Number(env.CI_RUN_ATTEMPT);
  const target = currentRunTargetFromEnv({ ...env, GITHUB_RUN_ID: runId });
  if (workflowName === CAPACITY_RETRY_WORKFLOW_NAME) {
    return reportDelayedRetryFailure({ env, logger, writeSummary, fetchImpl, target, conclusion, runId, runAttempt });
  }
  const red = RED_CONCLUSIONS.has(conclusion);
  if (env.CI_RUN_BRANCH !== 'main' || !MAIN_EVENTS.has(env.CI_RUN_EVENT) || (!red && conclusion !== 'success')) {
    logger.log(`⏭️ Main health skipped: ${env.CI_RUN_EVENT || 'unknown'} run on ${env.CI_RUN_BRANCH || 'unknown'} concluded ${conclusion || 'unknown'}.`);
    return { ran: false };
  }
  if (!target || !HEX_SHA.test(head) || !positiveInteger(runAttempt)) {
    logger.log('⏭️ Main health skipped: no usable run environment.');
    return { ran: false };
  }
  const serverUrl = /^https:\/\/[a-z0-9.-]+$/i.test(env.GITHUB_SERVER_URL || '') ? env.GITHUB_SERVER_URL : 'https://github.com';
  const repoUrl = `${serverUrl}/${env.GITHUB_REPOSITORY}`;
  const runUrl = `${repoUrl}/actions/runs/${runId}`;

  const flaky = await recordFlakyTests({ fetchImpl, target, runId, runAttempt, runUrl, logger });
  if (flaky.summary) writeSummary(flaky.summary);
  const alert = await updateAlert({ env, logger, writeSummary, fetchImpl, target, red, conclusion, head, runId, runAttempt, repoUrl, runUrl });
  return flaky.ok ? alert : { ...alert, syncFailed: true };
}

/**
 * Handle a non-success completion of `ci-capacity-retry.yml` on `main`.
 *
 * When a delayed capacity retry cannot acquire a runner, times out, is
 * cancelled, or fails to read/rerun the original CI run, `main-health.yml`
 * receives its `workflow_run` completion inside the single-writer concurrency
 * group so the original red `main` CI run never silently loses alerting.
 */
async function reportDelayedRetryFailure({ env, logger, writeSummary, fetchImpl, target, conclusion, runId, runAttempt }) {
  if (env.CI_RUN_BRANCH !== 'main' || env.CI_RUN_EVENT !== 'workflow_dispatch' || !conclusion || conclusion === 'success') {
    logger.log(`⏭️ Main health skipped: delayed retry ${env.CI_RUN_EVENT || 'unknown'} run on ${env.CI_RUN_BRANCH || 'unknown'} concluded ${conclusion || 'unknown'}.`);
    return { ran: false };
  }
  if (!target || !positiveInteger(runAttempt)) {
    logger.log('⏭️ Main health skipped: no usable delayed retry run environment.');
    return { ran: false };
  }
  const serverUrl = /^https:\/\/[a-z0-9.-]+$/i.test(env.GITHUB_SERVER_URL || '') ? env.GITHUB_SERVER_URL : 'https://github.com';
  const repoUrl = `${serverUrl}/${env.GITHUB_REPOSITORY}`;
  const retryRunUrl = `${repoUrl}/actions/runs/${runId}`;
  let report;
  const noChange = { ran: true, action: 'none', syncFailed: false };
  const syncFailure = (message) => {
    logger.error?.(`⚠️ Main health could not sync delayed retry failure: ${message}`);
    return { ran: true, report, action: 'none', syncFailed: true };
  };

  const retryRun = await readRetryRun(target, fetchImpl, logger);
  if (!retryRun || String(retryRun.id) !== runId) {
    return syncFailure(`delayed retry run #${runId} could not be verified against ${CAPACITY_RETRY_WORKFLOW}.`);
  }
  if (retryRun.run_attempt !== runAttempt || retryRun.status !== 'completed' || retryRun.conclusion !== conclusion) {
    logger.log(`⏭️ Main health skipped: delayed retry run #${runId} no longer matches its failed attempt.`);
    return noChange;
  }
  const titleMatch = DELAYED_RETRY_TITLE_RE.exec(String(retryRun.display_title || '').trim());
  if (!titleMatch) {
    return syncFailure(`delayed retry run #${runId} ended with ${conclusion} without a parseable CI run target.`);
  }
  const ciRunId = titleMatch[1];
  const failedAttempt = Number(titleMatch[2]);

  const runs = await readMainRuns(target, fetchImpl, logger);
  if (!runs) return syncFailure('recent main CI runs could not be read.');
  const listedRun = runs.find((run) => String(run.id) === ciRunId);
  const current = listedRun ?? await readMainRun({ ...target, runId: ciRunId }, fetchImpl, logger);
  if (!current || String(current.id) !== ciRunId) {
    return syncFailure(`original CI run #${ciRunId} could not be verified against main CI.`);
  }
  if (current.run_attempt !== failedAttempt || current.status !== 'completed' || !RED_CONCLUSIONS.has(current.conclusion)) {
    logger.log(`⏭️ Main health skipped: CI run #${ciRunId} is no longer on failed attempt ${failedAttempt}.`);
    return noChange;
  }

  const superseding = await findSupersedingRun({ runs, current, red: true, target, fetchImpl, logger });
  if (superseding.error) return syncFailure(superseding.error);
  if (superseding.superseding) {
    logger.log(`⏭️ Main health skipped: newer CI run #${superseding.superseding.id} supersedes run #${ciRunId}.`);
    return noChange;
  }
  if (!listedRun) {
    return syncFailure(`CI run #${ciRunId} is outside the recent main CI run list, with no newer verdict found there.`);
  }

  const outcomes = await readRedJobs(current, target, fetchImpl);
  if (!outcomes) return syncFailure(`jobs for CI run #${ciRunId} attempt ${failedAttempt} could not be read.`);
  if (!isCapacityOnly(outcomes)) {
    logger.log(`⏭️ Main health skipped: CI run #${ciRunId} attempt ${failedAttempt} is not a capacity-only failure.`);
    return noChange;
  }

  const existing = await findOpenMainRedIssue(target, fetchImpl, logger);
  if (existing === undefined) return syncFailure('the open issue list could not be read.');
  const currentEventTier = runEventTier(current);
  const existingTier = existing === null ? null : (parseRequiredRecoveryTier(existing.body) ?? 'full');
  const requiredTier = existingTier === 'full' || currentEventTier === 'full' ? 'full' : 'push';
  const preserveFullBody = existing !== null && existingTier === 'full' && currentEventTier === 'push';
  const ciRunUrl = `${repoUrl}/actions/runs/${ciRunId}`;
  report = `Delayed capacity retry for CI run #${ciRunId} (attempt ${failedAttempt}) ended with \`${conclusion}\` (${retryRunUrl}). No runner was acquired for: ${outcomes.neverStarted.join(', ')}.`;
  const capacityDetail = `${report}\n\nRun: ${ciRunUrl}\nRetry run: ${retryRunUrl}\nTested commit: \`${current.head_sha.slice(0, 9)}\``;
  const fallbackBody = `${capacityDetail}\nRequired recovery tier: ${requiredTier}\n\nThe next green ${requiredTier === 'push' ? 'push or full' : 'full'} CI run closes this issue.`;
  const issueBody = preserveFullBody ? mergePushFailureIntoFullBody(existing.body, capacityDetail, fallbackBody) : fallbackBody;
  logger.log(report);
  writeSummary(report);

  const { action, ok } = await syncMainRedIssue({
    existing, red: true, target, fetchImpl, logger, body: issueBody, runUrl: ciRunUrl, head: current.head_sha,
  });
  const log = ok ? logger.log : logger.error;
  log.call(logger, `${ok ? '📋' : '⚠️'} main-is-red issue: ${action}${ok ? '' : ' (failed)'}`);
  return { ran: true, report, action, syncFailed: !ok };
}

/** Open, update or close the alert for one verified run environment. */
async function updateAlert({ env, logger, writeSummary, fetchImpl, target, red, conclusion, head, runId, runAttempt, repoUrl, runUrl }) {
  let report;
  const noChange = { ran: true, action: 'none', syncFailed: false };
  const syncFailure = (message) => {
    logger.error?.(`⚠️ Main health could not sync the issue: ${message}`);
    return { ran: true, report, action: 'none', syncFailed: true };
  };
  let existing;
  if (!red) {
    existing = await findOpenMainRedIssue(target, fetchImpl, logger);
    if (existing === undefined) return syncFailure('the open issue list could not be read.');
    if (existing === null && runAttempt === 1) return noChange;
  }

  const runs = await readMainRuns(target, fetchImpl, logger);
  if (!runs) return syncFailure('recent main CI runs could not be read.');
  const listedRun = runs.find((run) => String(run.id) === runId);
  // Older reruns can lie outside the recent page. Read their run number so a
  // known newer verdict can still supersede them, but never write from that gap.
  const current = listedRun ?? await readMainRun(target, fetchImpl, logger);
  if (!current || String(current.id) !== runId || current.head_sha !== head || current.event !== env.CI_RUN_EVENT) {
    return syncFailure(`event run #${runId} could not be verified against main CI.`);
  }
  if (current.run_attempt !== runAttempt || current.status !== 'completed' || current.conclusion !== conclusion) {
    logger.log(`⏭️ Main health skipped: event for run #${runId} no longer matches its current attempt.`);
    return noChange;
  }

  if (!red && existing === null) {
    const first = await readRedJobs({ ...current, run_attempt: 1 }, target, fetchImpl);
    const failures = first?.failed.map(({ name }) => name).join(', ');
    let detail = 'First-attempt jobs could not be read.';
    if (first) detail = failures ? `First-attempt failed jobs: ${failures}.` : 'No failed jobs identified on the first attempt.';
    report = `Green on attempt ${runAttempt}. ${detail}`;
    logger.log(report);
    writeSummary(report);
    return { ...noChange, report };
  }

  const currentEventTier = runEventTier(current);
  let issueBody = '';
  let outcomes;
  let failedTests = null;
  let failedJobs = null;
  let neverStarted = [];
  let lastGreen = null;
  let capacityOnly = false;
  let mixedCapacity = false;
  if (red && listedRun) {
    outcomes = await readRedJobs(current, target, fetchImpl);
    capacityOnly = isCapacityOnly(outcomes);
    neverStarted = outcomes?.neverStarted ?? [];
    mixedCapacity = Boolean(outcomes && outcomes.failed.length > 0 && outcomes.neverStarted.length > 0);
  }
  if (red && listedRun && !capacityOnly) {
    failedJobs = outcomes?.failed ?? null;
    lastGreen = await findLastGreenRun(runs, current, target, fetchImpl, logger);
    let pulls = null;
    let truncated = false;
    if (lastGreen) {
      const compare = await githubJson(
        fetchImpl,
        `${target.repoPath}/compare/${lastGreen.sha}...${head}?per_page=${COMPARE_PER_PAGE}`,
        target.token,
        { timeoutMs: API_TIMEOUT_MS, logger },
      );
      if (Array.isArray(compare?.commits)) {
        pulls = mergedPullRequests(compare.commits);
        truncated = Number(compare.total_commits) > compare.commits.length;
      }
    }
    failedTests = (await readRedTests({ fetchImpl, target, runId, runAttempt, logger }))?.files ?? null;
    report = buildNightlyReport({ failedJobs, neverStarted, failedTests, base: lastGreen, head, pulls, truncated });
    logger.log(report);
    writeSummary(report);
  }

  const superseding = await findSupersedingRun({ runs, current, red, target, fetchImpl, logger });
  if (superseding.error) return syncFailure(superseding.error);
  if (superseding.superseding) {
    logger.log(`⏭️ Main health skipped: newer CI run #${superseding.superseding.id} supersedes run #${runId}.`);
    return { ...noChange, report };
  }
  if (!listedRun) return syncFailure(`run #${runId} is outside the recent main CI run list, with no newer verdict found there.`);
  if (red) {
    if (!outcomes) return syncFailure(`jobs for CI run #${runId} attempt ${current.run_attempt} could not be read.`);
    if (capacityOnly && runAttempt < CAPACITY_ATTEMPT_LIMIT) {
      const requested = await writeGithub(fetchImpl, target, logger, 'POST', `/actions/workflows/${CAPACITY_RETRY_WORKFLOW}/dispatches`, {
        ref: 'main',
        inputs: {
          run_id: String(runId),
          run_attempt: String(runAttempt),
          run_event: current.event,
        },
      });
      if (requested) {
        logger.log(`⏳ Dispatched delayed capacity retry for CI run #${runId} (attempt ${runAttempt}) after no runner was acquired for ${outcomes.neverStarted.join(', ')}.`);
      }
      return { ran: false, inconclusive: true, ...(!requested && { syncFailed: true }) };
    }
    existing = await findOpenMainRedIssue(target, fetchImpl, logger);
    if (existing === undefined) return syncFailure('the open issue list could not be read.');
    // Preserve `full` as sticky when updating an existing `full`-tier or unmarked issue.
    const existingTier = existing === null ? null : (parseRequiredRecoveryTier(existing.body) ?? 'full');
    const requiredTier = existingTier === 'full' || currentEventTier === 'full' ? 'full' : 'push';
    const preserveFullBody = existing !== null && existingTier === 'full' && currentEventTier === 'push';
    if (capacityOnly) {
      report = `CI on main reached its ${CAPACITY_ATTEMPT_LIMIT}-attempt limit. No runner was acquired for: ${outcomes.neverStarted.join(', ')}.`;
      const capacityDetail = `${report}\n\nRun: ${runUrl}\nTested commit: \`${head.slice(0, 9)}\``;
      const fallbackBody = `${capacityDetail}\nRequired recovery tier: ${requiredTier}\n\nThe next green ${requiredTier === 'push' ? 'push or full' : 'full'} CI run closes this issue.`;
      issueBody = preserveFullBody ? mergePushFailureIntoFullBody(existing.body, capacityDetail, fallbackBody) : fallbackBody;
      logger.log(report);
      writeSummary(report);
    } else {
      const fullBody = buildMainRedIssueBody({
        failedJobs, neverStarted, failedTests, base: lastGreen, head, runUrl, compareBase: `${repoUrl}/compare`, requiredTier,
      });
      if (preserveFullBody) {
        const pushDetail = buildPushFailureDetails({
          failedJobs, neverStarted, failedTests, base: lastGreen, head, runUrl, compareBase: `${repoUrl}/compare`,
        });
        issueBody = mergePushFailureIntoFullBody(existing.body, pushDetail, fullBody);
      } else {
        issueBody = fullBody;
      }
    }
    if (existing === null && !capacityOnly) {
      if (runs[0].run_number > current.run_number && await wasFixedSince(current, target, fetchImpl, logger)) {
        logger.log(`⏭️ Main health skipped: a fix merged after run #${runId} was queued, and a newer run has it.`);
        return { ...noChange, report };
      }
      // A job has already run its failed tests twice. What fails outside the tests, like an install, gets its second run here.
      // Mixed runs with unacquired runners never suppress the genuine failure alert; they alert immediately and request a rerun below.
      if (!mixedCapacity && runAttempt === 1 && !failedTests?.size && !followsRedRun(runs, current)
        && await writeGithub(fetchImpl, target, logger, 'POST', `/actions/runs/${runId}/rerun-failed-jobs`)) {
        logger.log(`🔁 Requested a failed-job rerun for CI run #${runId}.`);
        return { ...noChange, report };
      }
    }
  }

  if (!red) {
    const requiredTier = parseRequiredRecoveryTier(existing.body) ?? 'full';
    const coverageTier = await readRunCoverageTier(current, target, fetchImpl, { stopAtPush: requiredTier === 'push' });
    if (coverageTier === null) return syncFailure(`jobs for CI run #${runId} could not be read.`);
    if (!tierCovers(coverageTier, requiredTier)) {
      logger.log(`⏭️ Main health skipped: run #${runId} (${coverageTier} tier) does not satisfy the open issue's required ${requiredTier} recovery tier.`);
      return noChange;
    }
  }

  const { action, ok } = await syncMainRedIssue({ existing, red, target, fetchImpl, logger, body: issueBody, runUrl, head });
  const log = ok ? logger.log : logger.error;
  log.call(logger, `${ok ? '📋' : '⚠️'} main-is-red issue: ${action}${ok ? '' : ' (failed)'}`);
  if (mixedCapacity && runAttempt < CAPACITY_ATTEMPT_LIMIT) {
    const requested = await writeGithub(fetchImpl, target, logger, 'POST', `/actions/runs/${runId}/rerun-failed-jobs`);
    if (requested) {
      logger.log(`🔁 Requested a failed-job rerun for CI run #${runId} after no runner was acquired for ${neverStarted.join(', ')}.`);
    }
  }
  return { ran: true, report, action, syncFailed: !ok };
}

if (isDirectlyInvoked(import.meta.url)) {
  const { syncFailed } = await reportMainHealth();
  if (syncFailed) process.exitCode = 1;
}
