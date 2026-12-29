/** Greedy server and client test shard assignment from recorded per-file Vitest durations. */

import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { treeEntryPath, walkTreeSync } from '../../server/lib/walkTree.js';
import { FULL_SUITE_SHARDS } from './ciPlanOutput.js';
import { serverShardSlice } from './testMemoSharding.js';
import { toRepoPath } from './workspaceTests.js';
import { exclusiveTestsFor } from '../vitestCiPool.js';

export const DEFAULT_THRESHOLD_MS = 5000;
// The shards run on hosted Linux, whichever machine rebalances them.
const HOSTED_EXCLUSIVE_TESTS = exclusiveTestsFor({ CI: 'true' }, 'linux');
const WORKER_COUNTS = Object.freeze({ server: 4, client: 3 });

export const DEFAULT_CO_LOCATED_GROUPS = Object.freeze([
  Object.freeze({
    id: 'ctc-numpy-venv',
    reason: 'All provision the CTC numpy venv; one shard owns them so a single job saves the ctc-venv cache instead of racing another shard for the key.',
    files: Object.freeze([
      'scripts/ml/align_lyrics_ctc.test.js',
      'scripts/ml/avatarforcing/avatarforcing.test.js',
      'scripts/ml/lora_effect_probe.test.js',
      // Full runs only (run-ci-tests.js numpyVenvSuites).
      'scripts/ml/_minimax_h3_mlx_history.test.js',
      'scripts/ml/generate_wan22_cuda.test.js',
    ]),
  }),
]);

const asciiSort = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const normalizeRepoPath = (file) => String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim();

/**
 * Normalize raw timing payloads (an array of `{ file, ms }` or `{ files: [...] }`)
 * into a sorted, deduplicated list of `{ file, ms }`. Duplicate entries keep
 * the larger duration so slow retries are not underestimated.
 */
export function normalizeTimingEntries(input) {
  const raw = Array.isArray(input) ? input : Array.isArray(input?.files) ? input.files : [];
  const byFile = new Map();
  for (const entry of raw) {
    const file = normalizeRepoPath(entry?.file);
    const ms = Number(entry?.ms);
    if (!file || !Number.isFinite(ms) || ms < 0) continue;
    const rounded = Math.round(ms);
    const prev = byFile.get(file);
    if (prev === undefined || rounded > prev) byFile.set(file, rounded);
  }
  return [...byFile.entries()]
    .sort(([a], [b]) => asciiSort(a, b))
    .map(([file, ms]) => ({ file, ms }));
}

/** Read and merge every JSON timing artifact under a downloaded artifact directory. */
export function readTimingFilesFromDir(dir) {
  const entries = [];
  for (const item of walkTreeSync(dir)) {
    if (!item.isFile() || !item.name.endsWith('.json')) continue;
    entries.push(...normalizeTimingEntries(JSON.parse(readFileSync(treeEntryPath(item), 'utf8'))));
  }
  return normalizeTimingEntries(entries);
}

const BROWSER_SUITE_RE = /\.browser\.test\.[cm]?[jt]sx?$/;

/**
 * Merge timings from several runs into one map. Memoized runs only record the
 * un-memoized subset, so each file takes the p75 of the runs that measured it.
 */
export function aggregateTimingRuns(runs) {
  const samples = new Map();
  for (const run of runs) {
    for (const { file, ms } of normalizeTimingEntries(run)) {
      if (!samples.has(file)) samples.set(file, []);
      samples.get(file).push(ms);
    }
  }
  return [...samples.entries()].sort(([a], [b]) => asciiSort(a, b)).map(([file, list]) => {
    list.sort((a, b) => a - b);
    return { file, ms: list[Math.min(list.length - 1, Math.ceil(list.length * 0.75) - 1)] };
  });
}

/**
 * Replace the window's duration with `latest`'s for every file `latest` measured.
 * For a change that makes suites much slower: the p75 of older, faster samples
 * would hide it until those runs leave the window.
 */
export function overlayTimings(base, latest) {
  const byFile = new Map(normalizeTimingEntries(base).map(({ file, ms }) => [file, ms]));
  for (const { file, ms } of normalizeTimingEntries(latest)) byFile.set(file, ms);
  return normalizeTimingEntries([...byFile].map(([file, ms]) => ({ file, ms })));
}

// Matches Vitest's per-file completion line in CI logs:
//   ✓ parallel lib/foo.test.js (12 tests) 3456ms
//   ✓ capture ../scripts/bar.test.js (3 tests | 1 skipped) 12345ms
//   ✓ lib/baz.test.js (1 test) 42ms
const VITEST_FILE_LINE_RE = /✓\s+(?:(?:parallel|capture)\s+)?((?:\.\.\/)?[\w./-]+\.test\.[cm]?[jt]sx?)\s+\(\d+\s+tests?[^)]*\)\s+(\d+(?:\.\d+)?)(ms|s)\b/;
// `gh run view --log` escapes ESC (\x1b) as literal `^[` when piped.
const CARET_ANSI_RE = /\^\[\[[0-9;]*[A-Za-z]/g;

/**
 * Extract per-file `{ file, ms }` entries from Vitest stdout logs (for example,
 * when bootstrapping before a run has uploaded `server-test-timings-*` artifacts).
 */
export function parseVitestLogTimings(logText, scope = 'server') {
  const byFile = new Map();
  for (const rawLine of String(logText ?? '').split(/\r?\n/)) {
    const line = stripVTControlCharacters(rawLine.replace(CARET_ANSI_RE, ''));
    const match = VITEST_FILE_LINE_RE.exec(line);
    if (!match) continue;
    const [, workspacePath, value, unit] = match;
    const ms = Math.round(unit === 's' ? Number(value) * 1000 : Number(value));
    if (!Number.isFinite(ms) || ms < 0) continue;
    const file = toRepoPath(scope, workspacePath);
    const prev = byFile.get(file);
    if (prev === undefined || ms > prev) byFile.set(file, ms);
  }
  return [...byFile.entries()]
    .sort(([a], [b]) => asciiSort(a, b))
    .map(([file, ms]) => ({ file, ms }));
}

/**
 * Greedily assign heavy server test suites (`ms >= thresholdMs`) and fixed
 * co-located groups to `shardCount` shards, starting each shard from the
 * measured work of its hashed remainder. Capture files run serially
 * after the parallel workers finish.
 *
 * Deterministic for a given timing input, file inventory, and constraints.
 */
export function rebalanceServerShards({
  scope = 'server',
  timings,
  allFiles = [],
  repoRoot = '/repo',
  shardCount = FULL_SUITE_SHARDS[scope],
  thresholdMs = DEFAULT_THRESHOLD_MS,
  coLocatedGroups = scope === 'server' ? DEFAULT_CO_LOCATED_GROUPS : [],
  fileExists = null,
  exclusiveFiles = scope === 'server' ? HOSTED_EXCLUSIVE_TESTS.map(file => toRepoPath('server', file)) : [],
  // Mirrors each workspace's Vitest `maxWorkers` (server 4, client/vitest.config.js 3).
  workerCount = WORKER_COUNTS[scope],
  // The committed manifest's owners; when given, its predicted loads are returned too.
  committedOwners = null,
}) {
  if (!Object.hasOwn(WORKER_COUNTS, scope)) throw new Error(`scope must be server or client, got ${scope}`);
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`shardCount must be a positive integer, got ${shardCount}`);
  }
  if (!Number.isFinite(thresholdMs) || thresholdMs < 0) {
    throw new Error(`thresholdMs must be a non-negative number, got ${thresholdMs}`);
  }

  if (!Number.isInteger(workerCount) || workerCount < 1) {
    throw new Error(`workerCount must be a positive integer, got ${workerCount}`);
  }
  const exclusiveSet = new Set(exclusiveFiles.map(normalizeRepoPath));
  const normalizedTimings = normalizeTimingEntries(timings);
  const exists = fileExists ?? (allFiles.length > 0 ? (file) => inventorySet.has(file) : () => true);
  const inventorySet = new Set(allFiles.map(normalizeRepoPath).filter(Boolean));

  const timingMap = new Map();
  const droppedMissing = [];
  for (const { file, ms } of normalizedTimings) {
    if (!exists(file)) {
      droppedMissing.push(file);
      continue;
    }
    timingMap.set(file, ms);
    inventorySet.add(file);
  }

  const activeGroups = [];
  const groupedFiles = new Set();
  for (const group of coLocatedGroups) {
    const files = [...new Set((group.files ?? []).map(normalizeRepoPath).filter((file) => file && exists(file)))]
      .sort(asciiSort);
    if (files.length === 0) continue;
    for (const file of files) {
      groupedFiles.add(file);
      inventorySet.add(file);
    }
    activeGroups.push({
      id: String(group.id || files[0]),
      reason: String(group.reason || ''),
      files,
    });
  }

  const inventory = [...inventorySet].sort(asciiSort);
  const summarizeFiles = (files) => {
    const load = { parallelMs: 0, maxParallelMs: 0, captureMs: 0, browserCount: 0 };
    for (const file of files) {
      if (BROWSER_SUITE_RE.test(file)) load.browserCount += 1;
      const ms = timingMap.get(file) ?? 0;
      if (exclusiveSet.has(file)) {
        load.captureMs += ms;
      } else {
        load.parallelMs += ms;
        load.maxParallelMs = Math.max(load.maxParallelMs, ms);
      }
    }
    return load;
  };
  const combine = (a, b) => ({
    parallelMs: a.parallelMs + b.parallelMs,
    maxParallelMs: Math.max(a.maxParallelMs, b.maxParallelMs),
    captureMs: a.captureMs + b.captureMs,
    browserCount: a.browserCount + b.browserCount,
  });
  const wallTime = load => Math.max(load.maxParallelMs, load.parallelMs / workerCount) + load.captureMs;
  const totalWork = load => load.parallelMs + load.captureMs;
  // A single long outlier pins wallTime flat (Math.max masking), so wallTime alone
  // would pile further suites onto the masked shard. The client matrix therefore
  // balances wallTime and total work together, then browser-suite count.
  const placementScore = scope === 'client'
    ? load => wallTime(load) + totalWork(load) / workerCount
    : wallTime;
  const units = [];
  for (const group of activeGroups) {
    units.push({ files: group.files, ...summarizeFiles(group.files) });
  }
  for (const [file, ms] of timingMap.entries()) {
    if (groupedFiles.has(file)) continue;
    if (ms >= thresholdMs) units.push({ files: [file], ...summarizeFiles([file]) });
  }

  const pinnedSet = new Set(units.flatMap((unit) => unit.files));
  // Replay the runtime slicer with every pinned file owned by no shard, so the
  // remainder includes the client's unpinned browser round-robin.
  const sentinelOwners = Object.fromEntries([...pinnedSet].map((file) => [file, -1]));
  const hashedLoads = Array.from({ length: shardCount }, (_, idx) => {
    const slice = serverShardSlice(inventory, {
      repoRoot, scope, index: idx + 1, count: shardCount, owners: sentinelOwners,
    });
    return summarizeFiles(slice.filter(file => !pinnedSet.has(file)));
  });
  const shardLoads = [...hashedLoads];
  units.sort((a, b) =>
    Number(b.captureMs > 0) - Number(a.captureMs > 0)
    || (b.captureMs - a.captureMs)
    || (totalWork(b) - totalWork(a))
    || asciiSort(a.files[0], b.files[0]));

  const ownerEntries = [];
  for (const unit of units) {
    let target = 0;
    for (let i = 1; i < shardCount; i++) {
      const candidate = placementScore(combine(shardLoads[i], unit));
      const incumbent = placementScore(combine(shardLoads[target], unit));
      // An existing long parallel file may mask additional work; prefer the
      // less-loaded shard when both assignments predict the same score.
      if (candidate < incumbent
        || (candidate === incumbent && (totalWork(shardLoads[i]) < totalWork(shardLoads[target])
          || (totalWork(shardLoads[i]) === totalWork(shardLoads[target]) && shardLoads[i].browserCount < shardLoads[target].browserCount)))) {
        target = i;
      }
    }
    const shard = target + 1;
    for (const file of unit.files) ownerEntries.push([file, shard]);
    shardLoads[target] = combine(shardLoads[target], unit);
  }

  const committedShardMs = committedOwners && Array.from({ length: shardCount }, (_, idx) => wallTime(summarizeFiles(
    serverShardSlice(inventory, { repoRoot, scope, index: idx + 1, count: shardCount, owners: committedOwners }),
  )));

  ownerEntries.sort(([a], [b]) => asciiSort(a, b));
  const owners = Object.fromEntries(ownerEntries);

  const manifest = {
    version: 1,
    scope,
    shardCount,
    thresholdMs,
    constraints: {
      coLocatedGroups: activeGroups,
    },
    owners,
  };

  return {
    manifest,
    predictedShardMs: shardLoads.map(wallTime),
    committedShardMs,
    unpinnedShardMs: hashedLoads.map(totalWork),
    shardLoads,
    workerCount,
    pinnedCount: pinnedSet.size,
    unpinnedCount: inventory.length - pinnedSet.size,
    droppedMissing: droppedMissing.sort(asciiSort),
  };
}

/** Slowest shard over fastest; null when a shard has no measured time. */
export function shardRatio(shardMs) {
  const min = Math.min(...shardMs);
  return min > 0 ? Math.max(...shardMs) / min : null;
}

/** Format a concise human-readable summary of predicted per-shard load. */
export function formatShardPrediction({ predictedShardMs, shardLoads, workerCount, pinnedCount, unpinnedCount, droppedMissing }) {
  const fmt = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const lines = predictedShardMs.map((total, idx) => {
    const { parallelMs, maxParallelMs, captureMs } = shardLoads[idx];
    return `  Shard ${idx + 1}: ${fmt(total)} predicted (parallel ${fmt(parallelMs)} work across ${workerCount} workers, longest ${fmt(maxParallelMs)} + capture ${fmt(captureMs)})`;
  });
  const value = shardRatio(predictedShardMs);
  const ratio = value === null ? 'n/a' : `${value.toFixed(2)}x`;
  lines.push(`  Ratio (max/min): ${ratio} (${pinnedCount} pinned, ${unpinnedCount} hashed${droppedMissing.length ? `, ${droppedMissing.length} missing dropped` : ''})`);
  return lines.join('\n');
}
