/** Pure aggregation and formatting for `npm run audit:ci` (#24221). */

import { parseArgs } from 'node:util';
import { FULL_SUITE_SHARDS, PR_CLIENT_SHARDS } from '../lib/ciPlanOutput.js';
import { aggregateTimingRuns, rebalanceServerShards, shardRatio } from '../lib/serverShardRebalance.js';
import { table } from './report.js';

// A committed cold-run ratio above this means the owner manifest should be regenerated.
const REBALANCE_RATIO = 1.3;
const REBALANCE_COMMANDS = Object.freeze({
  server: 'node scripts/rebalance-server-shards.js',
  client: 'node scripts/rebalance-server-shards.js --scope client',
});

const DEFAULT_RUNS = 30;
export const MAX_RUNS = 200;
const MIN_WINDOW_HOURS = 24;
export const CI_AUDIT_USAGE = `Usage: npm run audit:ci -- [--runs <integer between 1 and ${MAX_RUNS}>] [--since <ISO date or commit SHA>] [--json] [--help]`;
export const GH_UNAVAILABLE_NEXT_STEP = 'Install GitHub CLI (gh) and authenticate with `gh auth login`, then rerun.';

const SHARD_SUFFIX_RE = /\s+\(\d+\/\d+\)$/;
const CLIENT_SHARD_SCOPE = { jobRe: /^Client tests \((\d+)\/(\d+)\)$/, step: 'Run client tests' };
// Keys are stats names. Both client widths share one job pattern; collectShardRun keeps their runs apart by width.
const SHARD_SCOPES = Object.freeze({
  server: { jobRe: /^Server tests \((\d+)\/(\d+)\)$/, step: 'Run server tests' },
  client: CLIENT_SHARD_SCOPE,
  clientPr: CLIENT_SHARD_SCOPE,
});

/** Parse CLI arguments for `scripts/audit/ci.js`. */
export function parseCiAuditArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      runs: { type: 'string', default: String(DEFAULT_RUNS) },
      since: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  const runs = Number(values.runs);
  if (!/^\d+$/.test(values.runs) || !Number.isSafeInteger(runs) || runs < 1 || runs > MAX_RUNS) {
    throw new Error(`--runs must be an integer between 1 and ${MAX_RUNS}.`);
  }
  return { runs, since: parseSince(values.since), json: values.json, help: values.help };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const COMMIT_SHA = /^[0-9a-f]{7,40}$/i;

/** `--since` value: `{ ms }` for an ISO date or `{ sha }` for a commit SHA prefix; null when absent. Throws on anything else. */
function parseSince(value) {
  if (value === undefined) return null;
  if (ISO_DATE.test(value) && Number.isFinite(Date.parse(value))) return { ms: Date.parse(value) };
  if (COMMIT_SHA.test(value)) return { sha: value.toLowerCase() };
  throw new Error('--since must be an ISO date (2026-12-20) or a commit SHA of at least 7 hex digits.');
}

const runStart = (run) => run?.created_at ?? run?.run_started_at;

/**
 * Keep the runs at or after `since`, given newest-first runs. A SHA keeps every
 * run down to and including the first one whose head SHA matches; `matched` is
 * false when no fetched run has that SHA (all fetched runs are kept).
 */
export function limitRunsSince(runs, since) {
  if (!since) return { runs, matched: true };
  if (since.ms !== undefined) {
    return { runs: runs.filter((run) => Date.parse(runStart(run)) >= since.ms), matched: true };
  }
  const index = runs.findIndex((run) => String(run?.head_sha ?? '').toLowerCase().startsWith(since.sha));
  return index === -1 ? { runs, matched: false } : { runs: runs.slice(0, index + 1), matched: true };
}

/** Quantile (`p` in 0..100) using linear interpolation on finite numeric samples. */
export function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

/** Normalize a job name into its family by stripping trailing shard indices `(i/n)`. */
export function jobFamily(name) {
  return String(name ?? 'unknown').replace(SHARD_SUFFIX_RE, '').trim() || 'unknown';
}

function secondsBetween(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, (end - start) / 1000);
}

const round1 = (value) => (value === null ? null : Math.round(value * 10) / 10);
const round2 = (value) => (value === null ? null : Math.round(value * 100) / 100);

const newShardStats = (shardCount) => ({
  shardCount,
  samples: Array.from({ length: shardCount }, () => []),
  ratios: [],
  fullRuns: 0,
});

/** Record a run's per-shard test-step durations when every shard of the full-width matrix completed. */
function collectShardRun(stats, { jobRe, step: stepName }, jobs) {
  const { shardCount } = stats;
  const durations = new Map();
  for (const job of jobs) {
    const match = jobRe.exec(String(job.name ?? ''));
    if (!match) continue;
    const idx = Number(match[1]);
    if (Number(match[2]) !== shardCount || idx < 1 || idx > shardCount) continue;
    const step = Array.isArray(job.steps) ? job.steps.find((entry) => entry?.name === stepName) : null;
    const duration = step ? secondsBetween(step.started_at, step.completed_at) : null;
    if (duration !== null) durations.set(idx, duration);
  }
  if (durations.size !== shardCount) return;
  stats.fullRuns++;
  const values = [];
  for (let i = 1; i <= shardCount; i++) {
    stats.samples[i - 1].push(durations.get(i));
    values.push(durations.get(i));
  }
  const min = Math.min(...values);
  if (min > 0) stats.ratios.push(Math.max(...values) / min);
}

function summarizeShardStats({ shardCount, samples, ratios, fullRuns }) {
  const shards = samples.map((values, idx) => ({
    shard: idx + 1,
    runs: values.length,
    p50s: round1(percentile(values, 50)),
    p90s: round1(percentile(values, 90)),
    maxs: values.length ? round1(Math.max(...values)) : null,
  }));
  const medians = shards.map((entry) => entry.p50s).filter((value) => value !== null && value > 0);
  return {
    shardCount,
    fullRuns,
    shards,
    ratioP50: round2(percentile(ratios, 50)),
    ratioP90: round2(percentile(ratios, 90)),
    medianRatio: medians.length === shardCount ? round2(Math.max(...medians) / Math.min(...medians)) : null,
  };
}

// A job that was never assigned a runner has no runner id and no steps, though
// GitHub still stamps started_at and completed_at on it.
const jobRan = (job) => job?.conclusion !== 'skipped' && (job?.runner_id > 0 || job?.steps?.length > 0);

// Mirrors the ci.yml concurrency groups: PR runs, the schedule, and ref runs never supersede each other.
const concurrencyKey = (run) => [
  ['pull_request', 'schedule'].includes(run.event) ? run.event : 'ref',
  run.head_repository?.full_name ?? '',
  run.head_branch,
].join('\n');

// A re-run keeps the first attempt's created_at, but the jobs API returns the latest attempt.
const attemptStartMs = (run) => Date.parse((run.run_attempt > 1 && run.run_started_at) || runStart(run));

/**
 * Split cancelled runs into those that never reached a runner and those that
 * did. A started run holds its successor (the next run on the same branch) from
 * the successor's creation until the cancelled run's last job finishes.
 */
function summarizeCancelled(runs, jobsByRunId) {
  const summary = { neverStarted: 0, startedThenSuperseded: 0, unknown: 0, jobSeconds: 0 };
  const holds = [];
  for (const run of runs.filter((entry) => entry?.conclusion === 'cancelled')) {
    const jobs = jobsByRunId.get(run.id);
    if (!jobs) {
      summary.unknown++;
      continue;
    }
    const ran = jobs.filter(jobRan);
    if (ran.length === 0) {
      summary.neverStarted++;
      continue;
    }
    summary.startedThenSuperseded++;
    for (const job of ran) summary.jobSeconds += secondsBetween(job.started_at, job.completed_at) ?? 0;

    const createdMs = attemptStartMs(run);
    let successorMs = Infinity;
    for (const other of runs) {
      // A later re-run of the successor must not hide when its first attempt arrived.
      const otherMs = [Date.parse(runStart(other)), attemptStartMs(other)].find((ms) => ms > createdMs);
      // head_branch is nullable; an unknown branch matches nothing.
      if (run.head_branch && other !== run && otherMs < successorMs && concurrencyKey(other) === concurrencyKey(run)) successorMs = otherMs;
    }
    const endMs = Math.max(...ran.map((job) => Date.parse(job.completed_at)).filter(Number.isFinite));
    // A run that finished before its successor existed held nothing.
    if (endMs > successorMs) holds.push((endMs - successorMs) / 1000);
  }
  return {
    ...summary,
    jobSeconds: Math.round(summary.jobSeconds),
    hold: {
      runs: holds.length,
      totals: Math.round(holds.reduce((sum, value) => sum + value, 0)),
      p50s: round1(percentile(holds, 50)),
      maxs: holds.length ? round1(Math.max(...holds)) : null,
    },
  };
}

/** Slowest files and predicted cold-run shard balance for one workspace's timing sample. */
function summarizeWorkspaceTimings(scope, { status = 'none', timingRuns, failedRuns = 0, inventory, committedOwners } = {}) {
  if (status !== 'ok') return { status, runs: 0, failedRuns: 0, slowestFiles: [], balance: null };
  const merged = aggregateTimingRuns(timingRuns);
  // Older runs still time suites that have since been deleted.
  const slowestFiles = merged.filter(({ file }) => inventory.fileExists(file))
    .sort((a, b) => (b.ms - a.ms) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .slice(0, 10);
  const { committedShardMs, predictedShardMs } = rebalanceServerShards({
    scope, timings: merged, committedOwners, ...inventory,
  });
  return {
    status,
    runs: timingRuns.length,
    failedRuns,
    slowestFiles,
    balance: { committedRatio: shardRatio(committedShardMs), predictedRatio: shardRatio(predictedShardMs) },
  };
}

/**
 * Aggregate CI runs, per-run job details, and per-file timing artifacts into
 * the structured `audit:ci` report.
 */
export function buildCiAuditReport({
  runs = [],
  jobsByRunId = new Map(),
  timings = {},
  sinceMatched = true,
  shardCount = FULL_SUITE_SHARDS.server,
  clientShardCount = FULL_SUITE_SHARDS.client,
  clientPrShardCount = PR_CLIENT_SHARDS,
}) {
  const nonCancelled = [];
  let cancelledSkipped = 0;
  for (const run of runs) {
    if (run?.conclusion === 'cancelled') cancelledSkipped++;
    else nonCancelled.push(run);
  }

  const wallByEvent = new Map();
  const familyTotals = new Map();
  const queueWaits = [];
  const shardStats = {
    server: newShardStats(shardCount),
    client: newShardStats(clientShardCount),
    clientPr: newShardStats(clientPrShardCount),
  };

  for (const run of nonCancelled) {
    const jobs = jobsByRunId.get(run.id) ?? [];
    const runStartMs = Date.parse(run.run_started_at || run.created_at);
    let maxCompletedMs = NaN;
    for (const job of jobs) {
      if (job?.conclusion === 'skipped') continue;
      const completedMs = Date.parse(job.completed_at);
      if (Number.isFinite(completedMs) && (!Number.isFinite(maxCompletedMs) || completedMs > maxCompletedMs)) {
        maxCompletedMs = completedMs;
      }
      const duration = secondsBetween(job.started_at, job.completed_at);
      if (duration !== null) {
        const family = jobFamily(job.name);
        const current = familyTotals.get(family) ?? { jobs: 0, jobSeconds: 0 };
        current.jobs += 1;
        current.jobSeconds += duration;
        familyTotals.set(family, current);
      }
      const wait = secondsBetween(job.created_at, job.started_at);
      if (wait !== null) queueWaits.push(wait);
    }

    const wallSeconds = Number.isFinite(runStartMs) && Number.isFinite(maxCompletedMs)
      ? Math.max(0, (maxCompletedMs - runStartMs) / 1000)
      : secondsBetween(run.run_started_at || run.created_at, run.updated_at);
    if (wallSeconds !== null) {
      const event = String(run.event || 'unknown');
      const list = wallByEvent.get(event) ?? [];
      list.push(wallSeconds);
      wallByEvent.set(event, list);
    }

    for (const scope of Object.keys(shardStats)) collectShardRun(shardStats[scope], SHARD_SCOPES[scope], jobs);
  }

  const wallTimeByEvent = [...wallByEvent.entries()]
    .map(([event, values]) => ({
      event,
      runs: values.length,
      p50s: round1(percentile(values, 50)),
      p90s: round1(percentile(values, 90)),
    }))
    .sort((a, b) => (b.runs - a.runs) || a.event.localeCompare(b.event));

  const totalJobSeconds = [...familyTotals.values()].reduce((sum, entry) => sum + entry.jobSeconds, 0);
  const jobFamilyShare = [...familyTotals.entries()]
    .map(([family, { jobs, jobSeconds }]) => ({
      family,
      jobs,
      jobSeconds: Math.round(jobSeconds),
      share: totalJobSeconds > 0 ? round1((jobSeconds / totalJobSeconds) * 100) : 0,
    }))
    .sort((a, b) => (b.jobSeconds - a.jobSeconds) || a.family.localeCompare(b.family));

  const dated = runs.filter((run) => Number.isFinite(Date.parse(runStart(run))))
    .sort((a, b) => Date.parse(runStart(a)) - Date.parse(runStart(b)));
  const describeRun = (run) => (run ? { at: new Date(runStart(run)).toISOString(), sha: String(run.head_sha ?? '').slice(0, 7) } : null);

  const hours = dated.length ? round1(secondsBetween(runStart(dated[0]), runStart(dated.at(-1))) / 3600) : null;

  return {
    version: 1,
    window: { oldest: describeRun(dated[0]), newest: describeRun(dated.at(-1)), hours, sinceMatched },
    runsFetched: runs.length,
    runsAnalyzed: nonCancelled.length,
    cancelledSkipped,
    cancelled: summarizeCancelled(runs, jobsByRunId),
    totalJobSeconds: Math.round(totalJobSeconds),
    wallTimeByEvent,
    jobFamilyShare,
    queueWait: {
      jobs: queueWaits.length,
      p50s: round1(percentile(queueWaits, 50)),
      p90s: round1(percentile(queueWaits, 90)),
    },
    serverShards: summarizeShardStats(shardStats.server),
    clientShards: summarizeShardStats(shardStats.client),
    clientPrShards: summarizeShardStats(shardStats.clientPr),
    timings: {
      server: summarizeWorkspaceTimings('server', timings.server),
      client: summarizeWorkspaceTimings('client', timings.client),
    },
  };
}

const fmtSec = (value) => (value === null ? 'n/a' : `${value.toFixed(1)}s`);
const fmtRatio = (value) => (value === null ? 'n/a' : `${value.toFixed(2)}x`);

function shardSection(heading, scope, stats) {
  const title = `## ${heading} ("${SHARD_SCOPES[scope].step}" step, ${stats.fullRuns} full runs)`;
  if (stats.fullRuns === 0) return [title, `No full runs with ${stats.shardCount} shards in this window.`];
  return [
    title,
    table(
      ['Shard', 'Runs', 'p50', 'p90', 'Max'],
      stats.shards.map(({ shard, runs, p50s, p90s, maxs }) => [
        `${shard}/${stats.shardCount}`, runs, fmtSec(p50s), fmtSec(p90s), fmtSec(maxs),
      ]),
    ),
    `Max/min shard ratio: p50 ${fmtRatio(stats.ratioP50)}, p90 ${fmtRatio(stats.ratioP90)}, median-to-median ${fmtRatio(stats.medianRatio)}.`,
  ];
}

function cancelledSection({ neverStarted, startedThenSuperseded, unknown, jobSeconds, hold }) {
  return [
    '## Cancelled runs',
    [
      `Never started: ${neverStarted}. Started then superseded: ${startedThenSuperseded} (${jobSeconds} job-seconds).`
        + (unknown ? ` Jobs not fetched: ${unknown}.` : ''),
      hold.runs > 0
        ? `Held the next run on the same branch: ${hold.runs} runs, total ${fmtSec(hold.totals)}, p50 ${fmtSec(hold.p50s)}, max ${fmtSec(hold.maxs)}.`
        : 'No held-successor samples.',
    ].join('\n'),
  ];
}

const NO_TIMINGS = Object.freeze({
  none: 'no timing artifacts in recent green main runs.',
  unavailable: 'timing artifacts could not be fetched.',
});

function balanceLine(scope, { status, balance }) {
  if (status !== 'ok') return `${scope}: ${NO_TIMINGS[status]}`;
  const { committedRatio, predictedRatio } = balance;
  const command = committedRatio > REBALANCE_RATIO ? ` Run \`${REBALANCE_COMMANDS[scope]}\`.` : '';
  return `${scope}: committed owners ${fmtRatio(committedRatio)}, ${fmtRatio(predictedRatio)} after regeneration.${command}`;
}

function slowestSection(scope, { status, runs, failedRuns, slowestFiles }) {
  const heading = `## Slowest ten ${scope} test files`;
  if (status !== 'ok') return [heading, NO_TIMINGS[status]];
  const source = `${runs} green main runs${failedRuns ? `; ${failedRuns} more failed to download` : ''}`;
  return [
    `${heading} (${source})`,
    table(['File', 'Duration'], slowestFiles.map(({ file, ms }) => [file, `${(ms / 1000).toFixed(2)}s`])),
  ];
}

function renderWindow(window) {
  if (!window?.oldest) return 'Window: no runs.';
  const label = ({ at, sha }) => `${at.slice(0, 16).replace('T', ' ')} UTC ${sha || 'unknown SHA'}`;
  return `Window: oldest ${label(window.oldest)}, newest ${label(window.newest)}.`
    + ` Length: ${window.hours.toFixed(1)} hours.`
    + (window.hours < MIN_WINDOW_HOURS ? ` Warning: under ${MIN_WINDOW_HOURS} hours; too short to decide a ledger row from.` : '')
    + (window.sinceMatched ? '' : ' The --since SHA was not among the fetched runs; raise --runs.');
}

/** Render the `audit:ci` report as Markdown. */
export function renderCiAuditMarkdown(report) {
  const { serverShards, clientShards, clientPrShards, queueWait, timings } = report;
  const sections = [
    `# CI audit (last ${report.runsFetched} completed runs)`,
    renderWindow(report.window),
    `Analyzed ${report.runsAnalyzed} non-cancelled runs (${report.cancelledSkipped} cancelled, reported below), ${report.totalJobSeconds} total job-seconds.`,
    ...cancelledSection(report.cancelled),
    '## Wall time by event',
    table(
      ['Event', 'Runs', 'p50', 'p90'],
      report.wallTimeByEvent.map(({ event, runs, p50s, p90s }) => [event, runs, fmtSec(p50s), fmtSec(p90s)]),
    ),
    '## Job-seconds share by job family',
    table(
      ['Job family', 'Jobs', 'Job-seconds', 'Share'],
      report.jobFamilyShare.map(({ family, jobs, jobSeconds, share }) => [family, jobs, jobSeconds, `${share.toFixed(1)}%`]),
    ),
    '## Queue wait',
    queueWait.jobs > 0
      ? `p50: ${fmtSec(queueWait.p50s)}, p90: ${fmtSec(queueWait.p90s)} (${queueWait.jobs} jobs).`
      : 'No job queue-wait samples available.',
    ...shardSection('Server test shards', 'server', serverShards),
    ...shardSection('Client test shards, pushes and pull requests', 'clientPr', clientPrShards),
    ...shardSection('Client test shards, complete matrix', 'client', clientShards),
    '## Shard balance (predicted cold run, from timing artifacts)',
    Object.entries(timings).map(([scope, entry]) => balanceLine(scope, entry)).join('\n'),
    ...Object.entries(timings).flatMap(([scope, entry]) => slowestSection(scope, entry)),
  ];
  return sections.join('\n\n');
}
