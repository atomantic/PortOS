#!/usr/bin/env node
/**
 * Rebalance the CI test shard owner maps from recorded per-file Vitest timings.
 *
 * Generates `scripts/lib/serverShardOwners.generated.json` (or, with
 * `--scope client`, `scripts/lib/clientShardOwners.generated.json`) from
 * recorded per-file Vitest timings of the most recent green full `main` CI run.
 *
 * Usage:
 *   node scripts/rebalance-server-shards.js [--scope server|client] [--run <id>] [--input <path>] [--from-logs] [--window <n>] [--threshold-ms <ms>] [--dry-run]
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { FULL_SUITE_SHARDS } from './lib/ciPlanOutput.js';
import {
  DEFAULT_CO_LOCATED_GROUPS, DEFAULT_THRESHOLD_MS, aggregateTimingRuns, formatShardPrediction,
  normalizeTimingEntries, parseVitestLogTimings, readTimingFilesFromDir, rebalanceServerShards,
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
const USAGE = 'Usage: node scripts/rebalance-server-shards.js [--scope server|client] [--run <id>] [--input <path>] [--from-logs] [--window <n>] [--threshold-ms <ms>] [--dry-run]';

function ghJson(args) {
  const stdout = execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(stdout);
}

function ghText(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

const DEFAULT_WINDOW = 20;

function findGreenMainRunsWithArtifacts(scope, limit) {
  const { workflow_runs: runs = [] } = ghJson([
    'api', 'repos/{owner}/{repo}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=100',
  ]);
  const found = [];
  for (const run of runs) {
    if (found.length >= limit) break;
    if (run.conclusion !== 'success') continue;
    if (!['push', 'schedule', 'workflow_dispatch'].includes(run.event)) continue;
    const { artifacts = [] } = ghJson([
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

function downloadRunTimings(scope, runId) {
  const scratch = mkdtempSync(join(tmpdir(), 'portos-shard-timings-'));
  try {
    execFileSync('gh', ['run', 'download', String(runId), '--pattern', `${timingArtifactPrefix(scope)}*`, '--dir', scratch], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return readTimingFilesFromDir(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function fetchTimingsFromRunLogs(scope, runId) {
  const { jobs = [] } = ghJson(['api', `repos/{owner}/{repo}/actions/runs/${runId}/jobs?per_page=100`]);
  const jobNamePattern = new RegExp(`^${JOB_NAME_LABELS[scope]} tests \\(\\d+/\\d+\\)$`);
  const shardJobs = jobs.filter((job) => jobNamePattern.test(job.name) && job.conclusion === 'success');
  if (shardJobs.length === 0) throw new Error(`No green ${JOB_NAME_LABELS[scope]} tests shard jobs found in run ${runId}.`);
  const entries = [];
  for (const job of shardJobs) {
    const log = ghText(['run', 'view', '--job', String(job.id), '--log']);
    entries.push(...parseVitestLogTimings(log, scope));
  }
  return normalizeTimingEntries(entries);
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

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        scope: { type: 'string', default: 'server' },
        run: { type: 'string' },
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
    timings = fetchTimingsFromRunLogs(scope, values.run);
    sourceLabel = `CI run ${values.run} logs (${timings.length} files)`;
  } else {
    let runIds = values.run ? [values.run] : [];
    if (runIds.length === 0) {
      runIds = findGreenMainRunsWithArtifacts(scope, windowSize).map(found => String(found.runId));
      if (runIds.length === 0) {
        console.error(`❌ rebalance-server-shards: no green full main CI run with ${scope}-test-timings-* artifacts found. Pass --run <id> --from-logs to bootstrap from job logs, or wait for a full main run after timing uploads land.`);
        process.exitCode = 2;
        return;
      }
    }
    timings = aggregateTimingRuns(runIds.map(id => downloadRunTimings(scope, id)));
    sourceLabel = `${runIds.length} CI run(s) timing artifacts (${timings.length} files)`;
  }

  if (timings.length === 0) {
    console.error('❌ rebalance-server-shards: timing input contained zero valid file entries.');
    process.exitCode = 1;
    return;
  }

  // The client matrix owns its browser suites; only the server unit runner excludes the browser registry.
  const allFiles = listWorkspaceTests(scope, { repoRoot: REPO_ROOT, env: scope === 'server' ? { PORTOS_CI_BROWSER_OWNER: 'unit' } : {} })
    .map((file) => toRepoPath(scope, file));
  const fileExists = (rel) => existsSync(join(REPO_ROOT, ...rel.split('/')));

  const result = buildManifestFromTimings({
    timings, allFiles, repoRoot: REPO_ROOT, scope, shardCount: FULL_SUITE_SHARDS[scope], thresholdMs, fileExists,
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

if (isDirectlyInvoked(import.meta.url)) main();
