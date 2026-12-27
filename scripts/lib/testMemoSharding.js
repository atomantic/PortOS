/** Slice Vitest inventories by hash and pinned heavy suite owners. */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { FULL_SUITE_SHARDS } from './ciPlanOutput.js';
import { isClientBrowserSuite } from './browserSuites.js';
import { workspaceOf } from './workspaceTests.js';

/** Vitest's `BaseSequencer.calculateShardRange`: the [start, end) slice of `count` hash-sorted files for shard `index` of `total`. */
export function vitestShardRange(count, index, total) {
  const base = Math.floor(count / total);
  const remainder = count % total;
  if (remainder >= index) {
    const size = base + 1;
    return [size * (index - 1), size * index];
  }
  const start = remainder * (base + 1) + (index - remainder - 1) * base;
  return [start, start + base];
}

/**
 * The string Vitest hashes for a test file when sharding (`BaseSequencer.shard`
 * in vitest/dist/chunks/index.*.js): `resolve(slash(root), slash(moduleId))`
 * with pathe's forward-slash `resolve`, sliced at `root.length` (the
 * unslashed root has the same length). So on every platform an in-workspace
 * file hashes as `/lib/x.test.js` and a file outside the workspace hashes the
 * forward-slashed tail of its absolute path. `path` is injectable so a
 * Windows-shaped root is pinned in the tests.
 */
export function vitestShardHashInput(rel, { repoRoot, scope, path = nodePath }) {
  const slash = (value) => value.replace(/\\/g, '/');
  const root = path.resolve(repoRoot, workspaceOf(scope));
  return slash(path.resolve(repoRoot, ...rel.split('/'))).slice(root.length);
}

/**
 * The files shard `index` of `count` runs, mirroring Vitest's
 * `BaseSequencer.shard`: sort by the sha1 of `vitestShardHashInput`, then
 * take `vitestShardRange`. Pinned against a real `vitest run --shard` in
 * the tests.
 */
export function vitestShardSlice(files, { repoRoot, scope, index, count, path = nodePath }) {
  const hashed = files.map((rel) => ({
    rel,
    hash: createHash('sha1').update(vitestShardHashInput(rel, { repoRoot, scope, path })).digest('hex'),
  })).sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  const [start, end] = vitestShardRange(hashed.length, index, count);
  return hashed.slice(start, end).map(({ rel }) => rel);
}

export const SERVER_SHARD_OWNERS_PATH = nodePath.join(import.meta.dirname, './serverShardOwners.generated.json');
export const CLIENT_SHARD_OWNERS_PATH = nodePath.join(import.meta.dirname, './clientShardOwners.generated.json');
const DEFAULT_REPO_ROOT = nodePath.resolve(nodePath.dirname(SERVER_SHARD_OWNERS_PATH), '../..');

/**
 * Load pinned heavy-suite shard owners for `scope` from its committed
 * generated manifest. Entries whose file no longer exists are dropped with a
 * single log line.
 */
export function loadHeavyShardOwners({
  scope = 'server',
  manifestPath = scope === 'client' ? CLIENT_SHARD_OWNERS_PATH : SERVER_SHARD_OWNERS_PATH,
  repoRoot = DEFAULT_REPO_ROOT,
  fileExists = (rel) => existsSync(nodePath.join(repoRoot, ...rel.split('/'))),
  log = console.log,
} = {}) {
  if (!existsSync(manifestPath)) return {};
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const rawOwners = parsed?.owners && typeof parsed.owners === 'object' ? parsed.owners : {};
  const owners = {};
  const missing = [];
  for (const [file, shard] of Object.entries(rawOwners)) {
    if (!Number.isInteger(shard) || shard < 1 || shard > FULL_SUITE_SHARDS[scope]) continue;
    if (!fileExists(file)) {
      missing.push(file);
      continue;
    }
    owners[file] = shard;
  }
  if (missing.length > 0) {
    log(`ℹ️ Shard owners: dropped ${missing.length} missing file(s) from ${nodePath.basename(manifestPath)}: ${missing.join(', ')}`);
  }
  return owners;
}

export const loadServerHeavyShardOwners = (options = {}) => loadHeavyShardOwners({ ...options, scope: 'server' });

// Generated from recorded CI timings via `node scripts/rebalance-server-shards.js` (#24221, #24829).
export const SERVER_HEAVY_SHARD_OWNERS = Object.freeze(loadHeavyShardOwners({ scope: 'server' }));
// Same generator with `--scope client`; pins every client suite at or above the threshold.
export const CLIENT_HEAVY_SHARD_OWNERS = Object.freeze(loadHeavyShardOwners({ scope: 'client' }));

function defaultClientOwners(count) {
  if (!Number.isInteger(count) || count <= 1 || FULL_SUITE_SHARDS.client % count !== 0) return {};
  if (count === FULL_SUITE_SHARDS.client) return CLIENT_HEAVY_SHARD_OWNERS;
  return Object.fromEntries(
    Object.entries(CLIENT_HEAVY_SHARD_OWNERS).map(([file, shard]) => [file, ((shard - 1) % count) + 1]),
  );
}

/**
 * Full-width matrices pin costly suites to their configured owners. Client
 * matrices whose shard count evenly divides `FULL_SUITE_SHARDS.client` fold
 * `CLIENT_HEAVY_SHARD_OWNERS` via modulo (`((shard - 1) % count) + 1`), while
 * non-divisor widths fall back to an empty owner map. Unpinned real-Chromium
 * client suites spread round-robin in sorted order on multi-shard matrices.
 * Other files keep their `vitestShardSlice` owner.
 */
export function serverShardSlice(files, options) {
  const { index, count, scope } = options;
  // `options.owners` lets the rebalancer replay a hypothetical pinning; a sentinel owner (for example -1) pins a file to no shard.
  if (scope === 'client' && count > 1) {
    const owners = options.owners ?? defaultClientOwners(count);
    const pinnedSet = new Set(files.filter((file) => Number.isInteger(owners[file])));
    const browser = files.filter((file) => isClientBrowserSuite(file) && !pinnedSet.has(file)).sort();
    const browserSet = new Set(browser);
    const hashed = vitestShardSlice(files, options).filter((file) => !browserSet.has(file) && !pinnedSet.has(file));
    const owned = files.filter((file) => owners[file] === index).sort();
    const roundRobin = browser.filter((_, pos) => (pos % count) + 1 === index);
    return [...hashed, ...owned, ...roundRobin];
  }
  const owners = options.owners ?? (scope === 'server' && count === FULL_SUITE_SHARDS.server ? SERVER_HEAVY_SHARD_OWNERS : null);
  if (!owners) return vitestShardSlice(files, options);
  const pinned = new Set(files.filter((file) => Number.isInteger(owners[file])));
  if (pinned.size === 0) return vitestShardSlice(files, options);
  const hashed = vitestShardSlice(files, options).filter((file) => !pinned.has(file));
  const owned = files.filter((file) => owners[file] === index).sort();
  return [...hashed, ...owned];
}
