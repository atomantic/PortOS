#!/usr/bin/env node
/**
 * Rebalance the CI test shard owner maps from recorded per-file Vitest timings.
 *
 * Generates `scripts/lib/serverShardOwners.generated.json` (or, with
 * `--scope client`, `scripts/lib/clientShardOwners.generated.json`) from
 * recorded per-file Vitest timings of the most recent green full `main` CI run.
 *
 * Usage:
 *   node scripts/rebalance-server-shards.js [--scope server|client] [--run <id>] [--prefer-run <id>] [--input <path>] [--from-logs] [--window <n>] [--threshold-ms <ms>] [--dry-run]
 *
 * `--prefer-run` takes that run's duration for every file it measured and the
 * window's p75 for the rest.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { FULL_SUITE_SHARDS } from './lib/ciPlanOutput.js';
import {
  DEFAULT_CO_LOCATED_GROUPS, DEFAULT_THRESHOLD_MS, aggregateTimingRuns, formatShardPrediction,
  normalizeTimingEntries, overlayTimings, parseVitestLogTimings, readTimingFilesFromDir, rebalanceServerShards,
} from './lib/serverShardRebalance.js';
import { listWorkspaceTests, toRepoPath } from './lib/workspaceTests.js';

export const MANIFEST_RELATIVE_PATHS = Object.freeze({
  server: 'scripts/lib/serverShardOwners.generated.json',
  client: 'scripts/lib/clientShardOwners.generated.json',
});
export const MANIFEST_RELATIVE_PATH = MANIFEST_RELATIVE_PATHS.server;
const REPO_ROOT = join(import.meta.dirname, '..');
const timingArtifactPrefix = (scope) => `${scope}-test-timings-`;
const JOB_NAME_LABELS = { server: 'Server', client: 'Client' };
const USAGE = 'Usage: node scripts/rebalance-server-shards.js [--scope server|client] [--run <id>] [--prefer-run <id>] [--input <path>] [--from-logs] [--window <n>] [--threshold-ms <ms>] [--dry-run]';

const execFileAsync = promisify(execFile);

/** Run `gh` and resolve its stdout; the functions below take a replacement for tests. */
export async function runGh(args, { maxBuffer = 64 * 1024 * 1024 } = {}) {
  const { stdout } = await execFileAsync('gh', args, { encoding: 'utf8', maxBuffer });
  return stdout;
}

const ghJson = async (gh, args) => JSON.parse(await gh(args));

export const DEFAULT_WINDOW = 20;
const RUNS_PER_PAGE = 100;
const MAX_RUN_PAGES = 10;
const ARTIFACT_RETENTION_DAYS = 14;
const ARTIFACT_RETENTION_MS = ARTIFACT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const SCOPE_RUN_EVENTS = Object.freeze({
  server: [null],
  client: ['schedule', 'workflow_dispatch'],
});
const SCOPE_ALLOWED_EVENTS = Object.freeze({
  server: new Set(['push', 'schedule', 'workflow_dispatch']),
  client: new Set(['schedule', 'workflow_dispatch']),
});

function compareRunsNewestFirst(a, b) {
  const aTime = Date.parse(a?.created_at ?? '');
  const bTime = Date.parse(b?.created_at ?? '');
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && bTime !== aTime) {
    return bTime - aTime;
  }
  return Number(b?.id ?? 0) - Number(a?.id ?? 0);
}

function isOlderThanCutoff(run, cutoffMs) {
  const createdAt = Date.parse(run?.created_at ?? '');
  return Number.isFinite(createdAt) && createdAt < cutoffMs;
}

function buildWorkflowRunsPath(event, page) {
  const eventQuery = event ? `&event=${event}` : '';
  return `repos/{owner}/{repo}/actions/workflows/ci.yml/runs?branch=main&status=completed${eventQuery}&per_page=${RUNS_PER_PAGE}&page=${page}`;
}

async function ensureStreamBuffered(stream, { gh, allowedEvents, cutoffMs, maxPages }) {
  while (!stream.done && stream.index >= stream.buffer.length) {
    if (stream.page >= maxPages) {
      stream.done = true;
      return;
    }
    stream.page += 1;
    const payload = await ghJson(gh, ['api', buildWorkflowRunsPath(stream.event, stream.page)]);
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    let hitCutoff = false;
    const candidates = [];
    for (const run of runs) {
      if (isOlderThanCutoff(run, cutoffMs)) {
        hitCutoff = true;
        continue;
      }
      if (run.conclusion !== 'success') continue;
      if (!allowedEvents.has(run.event)) continue;
      candidates.push(run);
    }
    candidates.sort(compareRunsNewestFirst);
    stream.buffer = candidates;
    stream.index = 0;
    if (runs.length < RUNS_PER_PAGE || hitCutoff || stream.page >= maxPages) {
      stream.done = true;
    }
  }
}

/** The newest `limit` green full `main` runs that still hold `scope` timing artifacts. */
export async function findGreenMainRunsWithArtifacts(scope, limit, { gh = runGh, now = Date.now(), maxPages = MAX_RUN_PAGES } = {}) {
  if (limit <= 0) return [];
  const cutoffMs = now - ARTIFACT_RETENTION_MS;
  const queryEvents = SCOPE_RUN_EVENTS[scope] ?? [null];
  const allowedEvents = SCOPE_ALLOWED_EVENTS[scope] ?? SCOPE_ALLOWED_EVENTS.server;
  const streams = queryEvents.map((event) => ({ event, page: 0, buffer: [], index: 0, done: false }));
  const found = [];
  const seenRunIds = new Set();

  while (found.length < limit) {
    let newestStream = null;
    for (const stream of streams) {
      await ensureStreamBuffered(stream, { gh, allowedEvents, cutoffMs, maxPages });
      if (stream.index >= stream.buffer.length) continue;
      if (
        newestStream === null ||
        compareRunsNewestFirst(stream.buffer[stream.index], newestStream.buffer[newestStream.index]) < 0
      ) {
        newestStream = stream;
      }
    }
    if (newestStream === null) break;

    const run = newestStream.buffer[newestStream.index++];
    if (seenRunIds.has(run.id)) continue;
    seenRunIds.add(run.id);

    const { artifacts = [] } = await ghJson(gh, [
      'api', `repos/{owner}/{repo}/actions/runs/${run.id}/artifacts?per_page=100`,
    ]);
    const timingArtifacts = artifacts.filter((artifact) => !artifact.expired && artifact.name.startsWith(timingArtifactPrefix(scope)));
    // Fully memoized shards upload nothing; partial runs still carry valid samples.
    if (timingArtifacts.length >= 1) {
      found.push({ runId: run.id, artifactCount: timingArtifacts.length });
    }
  }
  return found;
}

/** Per-file `{ file, ms }` entries from one run's `scope` timing artifacts. */
export async function downloadRunTimings(scope, runId, { gh = runGh } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'portos-shard-timings-'));
  try {
    await gh(['run', 'download', String(runId), '--pattern', `${timingArtifactPrefix(scope)}*`, '--dir', scratch]);
    return readTimingFilesFromDir(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function fetchTimingsFromRunLogs(scope, runId) {
  const { jobs = [] } = await ghJson(runGh, ['api', `repos/{owner}/{repo}/actions/runs/${runId}/jobs?per_page=100`]);
  const jobNamePattern = new RegExp(`^${JOB_NAME_LABELS[scope]} tests \\(\\d+/\\d+\\)$`);
  const shardJobs = jobs.filter((job) => jobNamePattern.test(job.name) && job.conclusion === 'success');
  if (shardJobs.length === 0) throw new Error(`No green ${JOB_NAME_LABELS[scope]} tests shard jobs found in run ${runId}.`);
  const entries = [];
  for (const job of shardJobs) {
    const log = await runGh(['run', 'view', '--job', String(job.id), '--log']);
    entries.push(...parseVitestLogTimings(log, scope));
  }
  return normalizeTimingEntries(entries);
}

/** The inventory the generator balances: repo-relative test files and an existence check. */
export function readShardInventory(scope, repoRoot = REPO_ROOT) {
  // The client matrix owns its browser suites; only the server unit runner excludes the browser registry.
  const allFiles = listWorkspaceTests(scope, { repoRoot, env: scope === 'server' ? { PORTOS_CI_BROWSER_OWNER: 'unit' } : {} })
    .map((file) => toRepoPath(scope, file));
  const fileExists = (rel) => existsSync(join(repoRoot, ...rel.split('/')));
  return { repoRoot, allFiles, fileExists };
}

/**
 * Compute the deterministic manifest JSON string from a timing list and file
 * inventory. Exported for unit and position-invariance tests.
 */
export function buildManifestFromTimings({
  timings,
  allFiles,
  repoRoot = REPO_ROOT,
  scope = 'server',
  shardCount = FULL_SUITE_SHARDS[scope],
  thresholdMs = DEFAULT_THRESHOLD_MS,
  coLocatedGroups = scope === 'server' ? DEFAULT_CO_LOCATED_GROUPS : [],
  fileExists = null,
}) {
  const result = rebalanceServerShards({
    scope, timings, allFiles, repoRoot, shardCount, thresholdMs, coLocatedGroups, fileExists,
  });
  return { ...result, json: `${JSON.stringify(result.manifest, null, 2)}\n` };
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        scope: { type: 'string', default: 'server' },
        run: { type: 'string' },
        'prefer-run': { type: 'string' },
        input: { type: 'string' },
        'from-logs': { type: 'boolean', default: false },
        window: { type: 'string', default: String(DEFAULT_WINDOW) },
        'threshold-ms': { type: 'string', default: String(DEFAULT_THRESHOLD_MS) },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    console.error(`❌ rebalance-server-shards: ${error.message}\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (values.help) {
    console.log(USAGE);
    return;
  }

  const scope = values.scope;
  if (!Object.hasOwn(MANIFEST_RELATIVE_PATHS, scope)) {
    console.error(`❌ rebalance-server-shards: --scope must be server or client.\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  const thresholdMs = Number(values['threshold-ms']);
  if (!Number.isFinite(thresholdMs) || thresholdMs < 0) {
    console.error(`❌ rebalance-server-shards: --threshold-ms must be a non-negative number.\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  const windowSize = Number(values.window);
  if (!Number.isInteger(windowSize) || windowSize < 1) {
    console.error(`❌ rebalance-server-shards: --window must be a positive integer.\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  const preferRun = values['prefer-run'];
  if (preferRun !== undefined && (!/^\d+$/.test(preferRun) || values.input || values['from-logs'])) {
    console.error(`❌ rebalance-server-shards: --prefer-run takes a numeric run id and reads artifacts (no --input or --from-logs).\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  let timings;
  let sourceLabel;
  if (values.input) {
    timings = normalizeTimingEntries(JSON.parse(readFileSync(values.input, 'utf8')));
    sourceLabel = `input file (${timings.length} files)`;
  } else if (values['from-logs']) {
    if (!values.run || !/^\d+$/.test(values.run)) {
      console.error(`❌ rebalance-server-shards: --from-logs requires --run <numeric-id>.\n${USAGE}`);
      process.exitCode = 1;
      return;
    }
    timings = await fetchTimingsFromRunLogs(scope, values.run);
    sourceLabel = `CI run ${values.run} logs (${timings.length} files)`;
  } else {
    let runIds = values.run ? [values.run] : [];
    if (runIds.length === 0) {
      runIds = (await findGreenMainRunsWithArtifacts(scope, windowSize)).map(found => String(found.runId));
      if (runIds.length === 0) {
        console.error(`❌ rebalance-server-shards: no green full main CI run with ${scope}-test-timings-* artifacts found. Pass --run <id> --from-logs to bootstrap from job logs, or wait for a full main run after timing uploads land.`);
        process.exitCode = 2;
        return;
      }
    }
    const perRun = [];
    for (const id of runIds) perRun.push(await downloadRunTimings(scope, id));
    timings = aggregateTimingRuns(perRun);
    if (preferRun) timings = overlayTimings(timings, await downloadRunTimings(scope, preferRun));
    sourceLabel = `${runIds.length} CI run(s) timing artifacts${preferRun ? `, preferring run ${preferRun}` : ''} (${timings.length} files)`;
  }

  if (timings.length === 0) {
    console.error('❌ rebalance-server-shards: timing input contained zero valid file entries.');
    process.exitCode = 1;
    return;
  }

  const result = buildManifestFromTimings({
    timings, ...readShardInventory(scope), scope, shardCount: FULL_SUITE_SHARDS[scope], thresholdMs,
  });

  const manifestPath = join(REPO_ROOT, MANIFEST_RELATIVE_PATHS[scope]);
  if (!values['dry-run']) {
    writeFileSync(manifestPath, result.json);
    console.log(`✅ Wrote ${MANIFEST_RELATIVE_PATHS[scope]} from ${sourceLabel}`);
  } else {
    console.log(`ℹ️ Dry run from ${sourceLabel} (not written)`);
  }
  console.log(formatShardPrediction(result));
}

if (isDirectlyInvoked(import.meta.url)) await main();
