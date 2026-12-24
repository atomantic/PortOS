#!/usr/bin/env node
/**
 * Report what recent CI failures turned out to be: which tests caught real bugs, which only needed
 * upkeep, and which bugs a coding rule or review step could catch instead. Reads GitHub through
 * `gh` and stores nothing (`npm run audit:ci-outcomes`).
 */

import { readGhText } from '../../server/lib/github/ghRawOutput.js';
import { mapWithConcurrency } from '../../server/lib/mapWithConcurrency.js';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { extractFailingTests, isFailingJob, onlyInfraSteps, sanitizeLogText } from '../lib/flakyTestRecorder.js';
import { CI_GATE_NAMES } from '../lib/githubActionsApi.js';
import { runGh } from '../rebalance-server-shards.js';
import { jobFamily } from './ciCore.js';
import { buildCiOutcomesReport, findFailures, isRed, labelFailure, passedUnchanged, renderCiOutcomes } from './ciOutcomesCore.js';
import { runAudit } from './report.js';

const CONCURRENCY = 6;
const PAGE_SIZE = 100;
// GitHub lists at most 1,000 runs per filter, so the window is read in half days.
const LIST_WINDOW_MS = 43_200_000;

function githubReader(gh) {
  const text = (path) => readGhText(gh, ['api', `repos/{owner}/{repo}/${path}`]);
  const json = async (path) => JSON.parse(await text(path));
  const pages = async (path, pick = (body) => body) => {
    const items = [];
    for (let page = 1; ; page += 1) {
      const batch = pick(await json(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE_SIZE}&page=${page}`));
      items.push(...batch);
      if (batch.length < PAGE_SIZE) return items;
    }
  };
  return { text, json, pages };
}

async function listRuns({ pages }, since, now) {
  const stamp = (ms) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
  const starts = Array.from({ length: Math.ceil((now - since) / LIST_WINDOW_MS) }, (_, index) => since + index * LIST_WINDOW_MS);
  const windows = await mapWithConcurrency(starts, CONCURRENCY, (start) => pages(
    `actions/workflows/ci.yml/runs?status=completed&created=${stamp(start)}..${stamp(Math.min(start + LIST_WINDOW_MS, now) - 1000)}`,
    (body) => body.workflow_runs,
  ));
  return windows.flat();
}

/** A run that was run again shows only its last attempt, which hides a first one that failed. */
async function withFirstAttempt({ json }, run) {
  if (!(run.run_attempt > 1)) return run;
  const { conclusion, updated_at } = await json(`actions/runs/${run.id}/attempts/1`);
  return { ...run, first: { conclusion, updated_at } };
}

/** The test files and jobs one red run reported, leaving out jobs only the runner broke. */
async function readRedRun({ text, json }, run) {
  const { jobs } = await json(`actions/runs/${run.id}${isRed(run) ? '' : '/attempts/1'}/jobs?per_page=${PAGE_SIZE}`);
  const failed = jobs.filter((job) => isFailingJob(job) && !onlyInfraSteps(job) && !CI_GATE_NAMES.has(job.name));
  const results = await Promise.all(failed.map(async (job) => ({
    job: sanitizeLogText(jobFamily(job.name), 80),
    files: [...extractFailingTests(await text(`actions/jobs/${job.id}/logs`), job.name).files.keys()],
  })));
  return {
    files: results.flatMap(({ files }) => files),
    jobs: results.filter(({ files }) => !files.length).map(({ job }) => job),
    // Only scheduled and release runs require this gate.
    full: jobs.some((job) => job.name === 'Full CI Gate' && job.conclusion !== 'skipped'),
  };
}

const toCommit = ({ sha, commit, parents }) => ({ sha, message: commit.message, merge: parents.length > 1 });

/** The pull request a run tested. A branch name can be reused, so it is the one open when the run started. */
async function findPullRequest({ json }, run) {
  const head = encodeURIComponent(`${run.head_repository.owner.login}:${run.head_branch}`);
  return (await json(`pulls?state=all&head=${head}&per_page=${PAGE_SIZE}`)).find((pull) => (
    pull.created_at <= run.created_at && (!pull.closed_at || pull.closed_at >= run.created_at)))?.number ?? null;
}

/** What was committed to a pull request between the red and green runs. */
async function readPullRequestFix({ json, pages }, pr, { reds: [first], green }) {
  const all = pr ? (await pages(`pulls/${pr}/commits`)).map(toCommit) : [];
  const start = all.findIndex(({ sha }) => sha === first.head_sha);
  const end = all.findIndex(({ sha }) => sha === green?.head_sha);
  // Still red, rewritten, or passed under a later pull request: which commits fixed it is unknown.
  if (start === -1 || end === -1) return { commits: all.slice(start + 1), changed: null, mixed: true };
  const commits = all.slice(start + 1, end + 1);
  const details = await Promise.all(commits.filter(({ merge }) => !merge).map(({ sha }) => json(`commits/${sha}`)));
  return { commits, changed: details.flatMap(({ files = [] }) => files.map(({ filename }) => filename)) };
}

/** GitHub commits a squash merge itself. It drops the pull request's commits, and the label is in those. */
const isSquash = ({ commit, parents }) => parents.length === 1 && commit.committer?.name === 'GitHub';

/** Everything merged between the red and green runs of `main` or the schedule. */
async function readMainFix({ json, pages }, { reds: [first], green }) {
  const merged = green ? await pages(`compare/${first.head_sha}...${green.head_sha}`, (body) => body.commits) : [];
  const squashed = await Promise.all(merged.filter(isSquash).map(async ({ sha }) => {
    const [pull] = await json(`commits/${sha}/pulls`);
    return pull ? pages(`pulls/${pull.number}/commits`) : [];
  }));
  return { commits: [...merged, ...squashed.flat()].map(toCommit), changed: null, mixed: true };
}

async function readFix(reader, pr, failure) {
  if (passedUnchanged(failure)) return { commits: [], changed: null, unchanged: true };
  return failure.source === 'pr' ? readPullRequestFix(reader, pr, failure) : readMainFix(reader, failure);
}

async function readFailure(reader, failure) {
  const { source, reds } = failure;
  const pr = source === 'pr' ? await findPullRequest(reader, reds[0]) : null;
  const [fix, ...results] = await Promise.all([readFix(reader, pr, failure), ...reds.map((run) => readRedRun(reader, run))]);
  const files = [...new Set(results.flatMap((result) => result.files))];
  const jobs = [...new Set(results.flatMap((result) => result.jobs))];
  const isFull = source === 'schedule' || (source === 'pr' && results.some(({ full }) => full));
  return { ...failure, pr, stage: isFull ? 'full' : source, ...labelFailure({ files, jobs, ...fix }) };
}

export async function collectCiOutcomes({ days, since, now, gh = runGh }) {
  const reader = githubReader(gh);
  // null is "could not be read", which is counted and never reported as a pass or an unlabelled failure.
  const readAll = async (items, read) => {
    const results = await mapWithConcurrency(items, CONCURRENCY, (item) => read(reader, item).catch(() => null));
    const known = results.filter(Boolean);
    return { known, unreadable: results.length - known.length };
  };
  const listed = await listRuns(reader, since, now);
  const runs = await readAll(listed, withFirstAttempt);
  const failures = await readAll(findFailures(runs.known), readFailure);
  return buildCiOutcomesReport({
    failures: failures.known, runs: listed.length, unreadable: runs.unreadable + failures.unreadable, days, now,
  });
}

if (isDirectlyInvoked(import.meta.url)) await runAudit('CI outcomes', 7, collectCiOutcomes, renderCiOutcomes);
