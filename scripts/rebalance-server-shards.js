#!/usr/bin/env node
/**
 * Generate `scripts/lib/serverShardOwners.generated.json` from recorded
 * per-file Vitest timings of the most recent green full `main` CI run.
 *
 * Usage:
 *   node scripts/rebalance-server-shards.js [--run <id>] [--input <path>] [--from-logs] [--threshold-ms <ms>] [--dry-run]
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { FULL_SUITE_SHARDS } from './lib/ciPlanOutput.js';
import {
  DEFAULT_CO_LOCATED_GROUPS, DEFAULT_THRESHOLD_MS, formatShardPrediction,
  normalizeTimingEntries, parseVitestLogTimings, readTimingFilesFromDir, rebalanceServerShards,
} from './lib/serverShardRebalance.js';
import { listWorkspaceTests, toRepoPath } from './lib/workspaceTests.js';

export const MANIFEST_RELATIVE_PATH = 'scripts/lib/serverShardOwners.generated.json';
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TIMING_ARTIFACT_PREFIX = 'server-test-timings-';
const USAGE = 'Usage: node scripts/rebalance-server-shards.js [--run <id>] [--input <path>] [--from-logs] [--threshold-ms <ms>] [--dry-run]';

function ghJson(args) {
  const stdout = execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(stdout);
}

function ghText(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function findLatestGreenMainRunWithArtifacts(shardCount) {
  const { workflow_runs: runs = [] } = ghJson([
    'api', 'repos/{owner}/{repo}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=50',
  ]);
  for (const run of runs) {
    if (run.conclusion !== 'success') continue;
    if (!['push', 'schedule', 'workflow_dispatch'].includes(run.event)) continue;
    const { artifacts = [] } = ghJson([
      'api', `repos/{owner}/{repo}/actions/runs/${run.id}/artifacts?per_page=100`,
    ]);
    const timingArtifacts = artifacts.filter((artifact) => !artifact.expired && artifact.name.startsWith(TIMING_ARTIFACT_PREFIX));
    if (timingArtifacts.length >= shardCount) {
      return { runId: run.id, artifactCount: timingArtifacts.length };
    }
  }
  return null;
}

function downloadRunTimings(runId) {
  const scratch = mkdtempSync(join(tmpdir(), 'portos-shard-timings-'));
  try {
    execFileSync('gh', ['run', 'download', String(runId), '--pattern', `${TIMING_ARTIFACT_PREFIX}*`, '--dir', scratch], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return readTimingFilesFromDir(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function fetchTimingsFromRunLogs(runId) {
  const { jobs = [] } = ghJson(['api', `repos/{owner}/{repo}/actions/runs/${runId}/jobs?per_page=100`]);
  const serverJobs = jobs.filter((job) => /^Server tests \(\d+\/\d+\)$/.test(job.name) && job.conclusion === 'success');
  if (serverJobs.length === 0) throw new Error(`No green Server tests shard jobs found in run ${runId}.`);
  const entries = [];
  for (const job of serverJobs) {
    const log = ghText(['run', 'view', '--job', String(job.id), '--log']);
    entries.push(...parseVitestLogTimings(log, 'server'));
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
  shardCount = FULL_SUITE_SHARDS.server,
  thresholdMs = DEFAULT_THRESHOLD_MS,
  coLocatedGroups = DEFAULT_CO_LOCATED_GROUPS,
  fileExists = null,
}) {
  const result = rebalanceServerShards({
    timings, allFiles, repoRoot, shardCount, thresholdMs, coLocatedGroups, fileExists,
  });
  return { ...result, json: `${JSON.stringify(result.manifest, null, 2)}\n` };
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        run: { type: 'string' },
        input: { type: 'string' },
        'from-logs': { type: 'boolean', default: false },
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

  const thresholdMs = Number(values['threshold-ms']);
  if (!Number.isFinite(thresholdMs) || thresholdMs < 0) {
    console.error(`❌ rebalance-server-shards: --threshold-ms must be a non-negative number.\n${USAGE}`);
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
    timings = fetchTimingsFromRunLogs(values.run);
    sourceLabel = `CI run ${values.run} logs (${timings.length} files)`;
  } else {
    let runId = values.run;
    if (!runId) {
      const found = findLatestGreenMainRunWithArtifacts(FULL_SUITE_SHARDS.server);
      if (!found) {
        console.error('❌ rebalance-server-shards: no green full main CI run with server-test-timings-* artifacts found. Pass --run <id> --from-logs to bootstrap from job logs, or wait for a full main run after timing uploads land.');
        process.exitCode = 2;
        return;
      }
      runId = String(found.runId);
    }
    timings = downloadRunTimings(runId);
    sourceLabel = `CI run ${runId} timing artifacts (${timings.length} files)`;
  }

  if (timings.length === 0) {
    console.error('❌ rebalance-server-shards: timing input contained zero valid file entries.');
    process.exitCode = 1;
    return;
  }

  const allFiles = listWorkspaceTests('server', { repoRoot: REPO_ROOT, env: { PORTOS_CI_BROWSER_OWNER: 'unit' } })
    .map((file) => toRepoPath('server', file));
  const fileExists = (rel) => existsSync(join(REPO_ROOT, ...rel.split('/')));

  const result = buildManifestFromTimings({
    timings, allFiles, repoRoot: REPO_ROOT, shardCount: FULL_SUITE_SHARDS.server, thresholdMs, fileExists,
  });

  const manifestPath = join(REPO_ROOT, MANIFEST_RELATIVE_PATH);
  if (!values['dry-run']) {
    writeFileSync(manifestPath, result.json);
    console.log(`✅ Wrote ${MANIFEST_RELATIVE_PATH} from ${sourceLabel}`);
  } else {
    console.log(`ℹ️ Dry run from ${sourceLabel} (not written)`);
  }
  console.log(formatShardPrediction(result));
}

if (isDirectlyInvoked(import.meta.url)) main();
