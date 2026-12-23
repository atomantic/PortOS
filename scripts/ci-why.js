#!/usr/bin/env node
/** Explain a failed CI run (`npm run ci:why -- <run id or PR>`): failing files, whether others fail them too, and how to run them. Read-only. */

// Every request is a GET. The token comes from the existing `gh` login, stays in
// memory and is never printed. Log text is untrusted, so each printed line goes
// through `sanitizeLogText`.

import { execFile } from 'node:child_process';
import { stripVTControlCharacters, promisify } from 'node:util';

import { CI_FAILURE_LABELS } from './audit/ciOutcomesCore.js';
import { findOpenMainRedIssue } from './ci-nightly-report.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { extractFailingTests, nameKey, sanitizeLogText, workspaceForJob } from './lib/flakyTestRecorder.js';
import { classifyRunJobs, githubJson, githubText, resolveApiBase } from './lib/githubActionsApi.js';

export const OUTPUT_BUDGET = 3000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_RUN_PAGES = 3;
const MAX_COMPARED_RUNS = 60;
const CONCURRENCY = 6;
const TIMEOUT_MS = 30_000;
const MAX_LINE = 200;
const TAIL_LINES = 10;
const MAX_NAMED_RUNS = 4;
/** Run ids passed 10^8 years ago; a pull request number will not reach it. */
const RUN_ID_FLOOR = 100_000_000;
const USAGE = 'Usage: npm run ci:why -- <run id | pull request number | run or pull request URL>';

/** A one-line reason the report could not be produced. */
export class CiWhyError extends Error {}

export function parseTarget(argument) {
  const text = String(argument ?? '').trim();
  const url = /\/(actions\/runs|pull)\/(\d+)(?:[/?#]|$)/.exec(text);
  if (url) return { kind: url[1] === 'pull' ? 'pr' : 'run', id: url[2] };
  const number = /^(#)?(\d+)$/.exec(text);
  if (!number) return null;
  return { kind: number[1] || Number(number[2]) < RUN_ID_FLOOR ? 'pr' : 'run', id: number[2] };
}

export function parseRemote(remoteUrl) {
  const match = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/:]+@)([^/:]+)(?::\d+)?[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/
    .exec(String(remoteUrl || '').trim());
  return match ? { host: match[1].toLowerCase(), owner: match[2], repo: match[3] } : null;
}

/** Suites that skip themselves (and pass) without their opt-in variable. */
const LIVE_SWITCHES = {
  'server/services/backupDatabaseDump.restore.live.test.js': 'PORTOS_DB_RESTORE_LIVE',
  'server/services/dockerContainment.live.test.js': 'PORTOS_DOCKER_CONTAINMENT_LIVE',
  'server/services/superColliderRender.live.test.js': 'PORTOS_SUPERCOLLIDER_LIVE',
};

/** The command that reruns one repo-relative test file, from the workspace whose Vitest collects it. */
export function localCommand(file, jobName) {
  const workspace = file.startsWith('client/') ? 'client' : 'server';
  const selector = file.startsWith(`${workspace}/`) ? file.slice(workspace.length + 1) : `../${file}`;
  // The DB job also runs one live restore test that the DB config does not collect.
  if (jobName === 'DB tests' && /(?:^|[./])db\.test\.js$/.test(file)) return `npm run test:db --prefix server -- ${selector}`;
  const live = LIVE_SWITCHES[file] ? `${LIVE_SWITCHES[file]}=1 ` : '';
  return `${live}npm test --prefix ${workspace} -- ${selector}`;
}

const cleanLine = (line) => sanitizeLogText(
  stripVTControlCharacters(line)
    .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, '')
    .replace(/(?:[A-Za-z]:)?[\\/](?:(?:home|Users)[\\/]runner[\\/]work|a|__w)[\\/][^\\/\s]+[\\/][^\\/\s]+[\\/]/g, ''),
  MAX_LINE,
);

/** The last lines the first failing step printed before GitHub reported its exit code. */
export function failedStepTail(log) {
  const lines = String(log || '').split('\n');
  const exit = lines.findIndex((line) => line.includes('##[error]Process completed with exit code'));
  const end = exit >= 0 ? exit : lines.findLastIndex((line) => line.includes('##[error]')) + 1 || lines.length;
  const tail = [];
  for (let index = end - 1; index >= 0 && tail.length < TAIL_LINES; index -= 1) {
    if (/##\[(?:group|endgroup|start-action|end-action)/.test(lines[index])) continue;
    const text = cleanLine(lines[index]);
    if (text) tail.unshift(text);
  }
  return tail;
}

async function mapLimited(items, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  }));
  return results;
}

const branchKey = (run) => `${run.head_repository?.full_name || ''}:${run.head_branch}`;
const isMain = (run) => run.head_branch === 'main' && run.event !== 'pull_request';

function createReader({ fetchImpl, token, repoPath }) {
  const json = (path) => githubJson(fetchImpl, `${repoPath}${path}`, token, { timeoutMs: TIMEOUT_MS });
  return {
    json,
    log: (job) => githubText(fetchImpl, `${repoPath}/actions/jobs/${job.id}/logs`, token, { timeoutMs: TIMEOUT_MS }),
    /** Failing non-gate jobs of a run's latest attempt, or null when unreadable. */
    async failedJobs(runId, { cancelledRun = false } = {}) {
      const body = await json(`/actions/runs/${runId}/jobs?per_page=${PAGE_SIZE}`);
      if (!classifyRunJobs(body)) return null;
      const classify = (excludeGates) => body.jobs.flatMap((job) => {
        const { failed, neverStarted } = classifyRunJobs({ jobs: [job] }, { excludeGates });
        // A superseded run cancels jobs in flight; only a failed step or conclusion is a failure there.
        if (cancelledRun && job.conclusion === 'cancelled' && !failed[0]?.steps.length) return [];
        if (neverStarted.length) return [{ ...job, name: neverStarted[0], neverStarted: true }];
        return failed.length ? [{ ...job, ...failed[0] }] : [];
      });
      // The gate only repeats its inputs, unless it is the one thing that failed.
      const jobs = classify(true);
      return jobs.length ? jobs : classify(false);
    },
  };
}

async function resolveRun(reader, target) {
  if (target.kind === 'run') {
    const run = await reader.json(`/actions/runs/${target.id}`);
    if (!run?.id) throw new CiWhyError(`Could not fetch CI run ${target.id} from GitHub.`);
    return run;
  }
  const pull = await reader.json(`/pulls/${target.id}`);
  if (!pull?.head?.sha) throw new CiWhyError(`Could not fetch pull request #${target.id} from GitHub.`);
  const body = await reader.json(`/actions/workflows/ci.yml/runs?head_sha=${pull.head.sha}&per_page=20`);
  if (!Array.isArray(body?.workflow_runs)) throw new CiWhyError(`Could not list CI runs for pull request #${target.id}.`);
  const [newest] = [...body.workflow_runs].sort((a, b) => b.run_number - a.run_number);
  if (!newest) throw new CiWhyError(`No CI run exists for the head of pull request #${target.id}.`);
  return newest;
}

/** Failed runs of the last 24 hours, or null when any page is unreadable. */
async function recentFailedRuns(reader, now) {
  const since = encodeURIComponent(`>=${new Date(now - WINDOW_MS).toISOString().slice(0, 19)}Z`);
  const runs = [];
  let truncated = false;
  for (const status of ['failure', 'timed_out']) {
    for (let page = 1; page <= MAX_RUN_PAGES; page += 1) {
      const body = await reader.json(`/actions/workflows/ci.yml/runs?status=${status}&created=${since}&per_page=${PAGE_SIZE}&page=${page}`);
      if (!Array.isArray(body?.workflow_runs)) return null;
      runs.push(...body.workflow_runs);
      if (body.workflow_runs.length < PAGE_SIZE) break;
      if (page === MAX_RUN_PAGES) truncated = true;
    }
  }
  return { runs: runs.sort((a, b) => b.id - a.id), truncated };
}

/** Which other recent runs failed each of `files`. `unreadable` counts runs that could not be fully read. */
async function compareRuns(reader, { run, files, workspaces, now }) {
  const recent = await recentFailedRuns(reader, now);
  if (!recent) return null;
  const others = recent.runs.filter((other) => other.id !== run.id
    && (isMain(other) || branchKey(other) !== branchKey(run)));
  const compared = others.slice(0, MAX_COMPARED_RUNS);
  const seen = new Map([...files].map((file) => [file, []]));
  let unreadable = 0;
  const found = await mapLimited(compared, async (other) => {
    const jobs = await reader.failedJobs(other.id);
    if (!jobs) return null;
    const names = new Set();
    let complete = true;
    // The Windows job runs both workspaces, so it has no single one.
    const comparable = (job) => !job.neverStarted
      && (job.name === 'Windows native contracts' || workspaces.has(workspaceForJob(job.name)));
    for (const job of jobs.filter(comparable)) {
      const log = await reader.log(job);
      if (log === null) complete = false;
      else for (const file of extractFailingTests(log, job.name).files.keys()) names.add(file);
    }
    return { names, complete };
  });
  found.forEach((result, index) => {
    if (!result?.complete) unreadable += 1;
    for (const file of result?.names ?? []) seen.get(file)?.push(compared[index]);
  });
  return { seen, unreadable, compared: compared.length, omitted: others.length - compared.length, truncated: recent.truncated };
}

const namedRuns = (runs, label) => {
  const shown = runs.slice(0, MAX_NAMED_RUNS).map((run) => `${run.id}${label ? ` (${sanitizeLogText(run.head_branch, 50)})` : ''}`);
  return `${shown.join(', ')}${runs.length > shown.length ? `, +${runs.length - shown.length}` : ''}`;
};

export function sharedLine(runs, comparison) {
  if (!comparison) return 'other branches: could not be checked';
  const main = runs.filter(isMain);
  const byBranch = new Map();
  for (const run of runs.filter((entry) => !isMain(entry))) if (!byBranch.has(branchKey(run))) byBranch.set(branchKey(run), run);
  const parts = [];
  if (byBranch.size) parts.push(`also failing on ${byBranch.size} other ${byBranch.size === 1 ? 'branch' : 'branches'}: runs ${namedRuns([...byBranch.values()], true)}`);
  if (main.length) parts.push(`${parts.length ? 'and' : 'also failing'} on main: runs ${namedRuns(main)}`);
  if (parts.length) return parts.join('; ');
  const partial = comparison.unreadable || comparison.omitted || comparison.truncated;
  return partial ? 'no other failure seen, but not every recent run was compared' : 'only this branch';
}

/** Keep whole blocks within the budget; the header and footer always print. */
function assemble(header, blocks, footer) {
  let room = OUTPUT_BUDGET - [...header, ...footer].join('\n').length - 100;
  const kept = [];
  for (const block of blocks) {
    const text = block.join('\n');
    if (text.length > room && kept.length) break;
    kept.push(text);
    room -= text.length + 1;
  }
  const dropped = blocks.length - kept.length;
  return [...header, ...kept, ...(dropped ? [`${dropped} more failure(s) not shown; open the run.`] : []), ...footer].join('\n');
}

/**
 * Build the report for one target. Throws `CiWhyError` when the run itself cannot
 * be read; `ok` is false when a later read failed and the report is incomplete.
 */
export async function explainRun({ target, token, repoPath, fetchImpl = globalThis.fetch, now = Date.now() }) {
  const reader = createReader({ fetchImpl, token, repoPath });
  const run = await resolveRun(reader, target);
  const jobs = await reader.failedJobs(run.id, { cancelledRun: run.conclusion === 'cancelled' });
  if (!jobs) throw new CiWhyError(`Could not fetch the jobs of CI run ${run.id} from GitHub.`);
  const header = [`CI run ${run.id} (${run.event}, ${sanitizeLogText(run.head_branch, 80)} @ ${String(run.head_sha).slice(0, 9)}): ${run.conclusion || run.status}`];

  const files = new Map();
  const blocks = [];
  const workspaces = new Set();
  let ok = true;
  const logs = await mapLimited(jobs, (job) => (job.neverStarted ? '' : reader.log(job)));
  jobs.forEach((job, index) => {
    const title = `${sanitizeLogText(job.name, 80)} > ${job.steps?.join(', ') || job.reason || 'failed'}`;
    if (job.neverStarted) return blocks.push([`${sanitizeLogText(job.name, 80)}: no runner was acquired (capacity, not this commit).`]);
    const log = logs[index];
    if (log === null) {
      ok = false;
      return blocks.push([`${title}: the job log could not be read.`]);
    }
    const extracted = extractFailingTests(log, job.name);
    for (const [file, tests] of extracted.files) {
      workspaces.add(file.startsWith('client/') ? 'client' : 'server');
      const entry = files.get(file) ?? { job: job.name, tests: [] };
      for (const test of tests) if (!entry.tests.some((known) => nameKey(known.name) === nameKey(test.name))) entry.tests.push(test);
      files.set(file, entry);
    }
    if (!extracted.files.size || extracted.unplaced) blocks.push([title, ...failedStepTail(log).map((line) => `  ${line}`)]);
    return null;
  });

  const comparison = files.size ? await compareRuns(reader, { run, files: files.keys(), workspaces, now }) : null;
  const footer = [];
  if (files.size && (!comparison || comparison.unreadable)) {
    ok = false;
    footer.push(comparison
      ? `Could not fully read ${comparison.unreadable} of ${comparison.compared} recent failed runs.`
      : 'Could not list the failed runs of the last 24 hours.');
  }
  if (comparison?.omitted || comparison?.truncated) footer.push(`Compared only the newest ${comparison.compared} failed runs of the last 24 hours.`);

  const fileBlocks = [...files].map(([file, { job, tests }]) => [
    `${file}${tests.length > 1 ? ` (${tests.length} failures)` : ''}`,
    `  ${tests[0].message || tests[0].name || 'file-level failure'}`,
    `  ${sharedLine(comparison?.seen.get(file) ?? [], comparison)}`,
    `  run: ${localCommand(file, job)}`,
  ]);

  const issue = await findOpenMainRedIssue({ repoPath, token }, fetchImpl, {});
  if (issue === undefined) {
    ok = false;
    footer.push('main is red: could not check the open issues.');
  } else {
    footer.push(issue ? `main is red: open issue #${issue.number}` : 'main is red: no open issue');
  }
  if (jobs.length) {
    footer.push(`End the fixing commit with "CI-Failure: <label> <test file or job>". Labels: ${Object.keys(CI_FAILURE_LABELS).join(', ')} (docs/TESTING_STRATEGY.md).`);
  }
  if (!jobs.length) blocks.push([run.conclusion ? 'No failed job in this run.' : 'No job has failed yet; the run has not finished.']);
  return { text: assemble(header, [...fileBlocks, ...blocks], footer), ok };
}

const exec = promisify(execFile);
const command = async (file, args) => {
  try {
    return (await exec(file, args, { encoding: 'utf8', timeout: TIMEOUT_MS })).stdout.trim();
  } catch {
    return '';
  }
};

export async function main(argv, { logger = console, run = command, fetchImpl = globalThis.fetch } = {}) {
  const target = argv.length === 1 ? parseTarget(argv[0]) : null;
  if (!target) {
    logger.error(USAGE);
    return 2;
  }
  const remote = parseRemote(await run('git', ['remote', 'get-url', 'origin']));
  if (!remote) {
    logger.error('Could not read a GitHub repository from the origin remote.');
    return 1;
  }
  // `gh` hands out a token only for a host it is logged in to.
  const token = await run('gh', ['auth', 'token', '--hostname', remote.host]);
  const apiBase = resolveApiBase(remote.host === 'github.com' ? '' : `https://${remote.host}/api/v3`);
  if (!token || !apiBase) {
    logger.error('Could not use the GitHub CLI login; run `gh auth status`.');
    return 1;
  }
  const repoPath = `${apiBase}/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}`;
  try {
    const report = await explainRun({ target, token, repoPath, fetchImpl });
    logger.log(report.text);
    return report.ok ? 0 : 1;
  } catch (error) {
    logger.error(error instanceof CiWhyError ? error.message : `ci:why failed: ${sanitizeLogText(error?.message, MAX_LINE)}`);
    return 1;
  }
}

if (isDirectlyInvoked(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
