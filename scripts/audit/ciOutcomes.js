#!/usr/bin/env node
/**
 * Report what recent CI failures turned out to be: which tests caught real bugs, which only needed
 * upkeep, and which bugs a coding rule or review step could catch instead. Reads GitHub through
 * `gh` and stores nothing (`npm run audit:ci-outcomes`).
 */

import { mapWithConcurrency } from '../../server/lib/mapWithConcurrency.js';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { extractFailingTests, isFailingJob, onlyInfraSteps, sanitizeLogText } from '../lib/flakyTestRecorder.js';
import { CI_GATE_NAMES } from '../lib/githubActionsApi.js';
import { runGh } from '../rebalance-server-shards.js';
import { jobFamily } from './ciCore.js';
import { buildCiOutcomesReport, findFailures, labelFailure, renderCiOutcomes } from './ciOutcomesCore.js';
import { runAudit } from './report.js';

const CONCURRENCY = 6;
const PAGE_SIZE = 100;
// GitHub lists at most 1,000 runs per filter, so the window is read in half days.
const LIST_WINDOW_MS = 43_200_000;

function githubReader(gh) {
  const text = (path) => gh(['api', `repos/{owner}/{repo}/${path}`]);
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

/** The test files and jobs one red run reported, leaving out jobs only the runner broke. */
async function readRedRun({ text, json }, run) {
  const { jobs } = await json(`actions/runs/${run.id}/jobs?per_page=${PAGE_SIZE}`);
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

/** The pull request a failure stopped, and what was committed to it between the red and green runs. */
async function readPullRequestFix({ json, pages }, { reds: [first], green }) {
  const head = encodeURIComponent(`${first.head_repository.owner.login}:${first.head_branch}`);
  // A branch name can be reused, so take the pull request that was open when the run started.
  const pr = (await json(`pulls?state=all&head=${head}&per_page=${PAGE_SIZE}`)).find((pull) => (
    pull.created_at <= first.created_at && (!pull.closed_at || pull.closed_at >= first.created_at)))?.number ?? null;
  const all = pr ? (await pages(`pulls/${pr}/commits`)).map(toCommit) : [];
  const start = all.findIndex(({ sha }) => sha === first.head_sha);
  // A rewritten branch no longer holds the failed commit, so its fix cannot be told apart.
  if (start === -1) return { pr, commits: all, changed: null, mixed: true };
  const end = all.findIndex(({ sha }) => sha === green?.head_sha);
  const commits = all.slice(start + 1, end === -1 ? undefined : end + 1);
  const details = await Promise.all(commits.filter(({ merge }) => !merge).map(({ sha }) => json(`commits/${sha}`)));
  return { pr, commits, changed: details.flatMap(({ files = [] }) => files.map(({ filename }) => filename)) };
}

/** Everything merged between the red and green runs of `main` or the schedule. */
async function readMainFix({ pages }, { reds: [first], green }) {
  const commits = green ? await pages(`compare/${first.head_sha}...${green.head_sha}`, (body) => body.commits) : null;
  return { pr: null, commits: commits?.map(toCommit) ?? null, changed: null, mixed: true };
}

async function readFailure(reader, failure) {
  const { source, reds } = failure;
  const [results, fix] = await Promise.all([
    Promise.all(reds.map((run) => readRedRun(reader, run))),
    (source === 'pr' ? readPullRequestFix : readMainFix)(reader, failure),
  ]);
  const files = [...new Set(results.flatMap((result) => result.files))];
  const jobs = [...new Set(results.flatMap((result) => result.jobs))];
  const isFull = source === 'schedule' || (source === 'pr' && results.some(({ full }) => full));
  return { ...failure, pr: fix.pr, stage: isFull ? 'full' : source, ...labelFailure({ files, jobs, ...fix }) };
}

export async function collectCiOutcomes({ days, since, now, gh = runGh }) {
  const reader = githubReader(gh);
  const runs = await listRuns(reader, since, now);
  // null is "could not be read", which is counted and never reported as a failure without a label.
  const read = await mapWithConcurrency(findFailures(runs), CONCURRENCY, (failure) => readFailure(reader, failure).catch(() => null));
  const failures = read.filter(Boolean);
  return buildCiOutcomesReport({ failures, runs: runs.length, unreadable: read.length - failures.length, days, now });
}

if (isDirectlyInvoked(import.meta.url)) await runAudit('CI outcomes', 7, collectCiOutcomes, renderCiOutcomes);
