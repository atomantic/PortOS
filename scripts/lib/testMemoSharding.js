/** Slice Vitest inventories by hash and pinned heavy suite owners. */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { FULL_SUITE_SHARDS } from './ciPlanOutput.js';
import { isClientBrowserSuite } from './importReach.js';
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

export const SERVER_SHARD_OWNERS_PATH = fileURLToPath(new URL('./serverShardOwners.generated.json', import.meta.url));
const DEFAULT_REPO_ROOT = nodePath.resolve(nodePath.dirname(SERVER_SHARD_OWNERS_PATH), '../..');

/**
 * Load pinned server shard owners from the committed generated manifest
 * (`scripts/lib/serverShardOwners.generated.json`). Entries whose file no
 * longer exists are dropped with a single log line.
 */
export function loadServerHeavyShardOwners({
  manifestPath = SERVER_SHARD_OWNERS_PATH,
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
    if (!Number.isInteger(shard) || shard < 1 || shard > FULL_SUITE_SHARDS.server) continue;
    if (!fileExists(file)) {
      missing.push(file);
      continue;
    }
    owners[file] = shard;
  }
  if (missing.length > 0) {
    log(`ℹ️ Shard owners: dropped ${missing.length} missing file(s) from serverShardOwners.generated.json: ${missing.join(', ')}`);
  }
  return owners;
}

// Generated from recorded CI timings via `node scripts/rebalance-server-shards.js` (#24221).
export const SERVER_HEAVY_SHARD_OWNERS = Object.freeze(loadServerHeavyShardOwners());

// One heavy browser suite per full-width client shard. Owners balance the
// remaining alphabetical round-robin using cold main run 49537147811 (#23422).
export const CLIENT_HEAVY_BROWSER_OWNERS = {
  'client/src/pages/VoiceCall.browser.test.js': 1,
  'client/src/components/musicVideo/scene/SceneCard.browser.test.js': 2,
  'client/src/components/media/MediaLightbox.browser.test.js': 3,
  'client/src/pages/PageLayout.browser.test.js': 4,
  'client/src/components/musicVideo/scene/SceneClipCoverageLayout.browser.test.js': 5,
  'client/src/pages/MoodBoardDetail.browser.test.js': 6,
};

/**
 * Full-width matrices pin costly suites to their configured owners. Unpinned
 * real-Chromium client suites spread round-robin in sorted order on multi-shard
 * matrices. Other files keep their `vitestShardSlice` owner.
 */
export function serverShardSlice(files, options) {
  const { index, count, scope } = options;
  if (scope === 'client' && count > 1) {
    const browser = files.filter(isClientBrowserSuite).sort();
    if (browser.length === 0) return vitestShardSlice(files, options);
    const browserSet = new Set(browser);
    const hashed = vitestShardSlice(files, options).filter((file) => !browserSet.has(file));
    const owners = count === FULL_SUITE_SHARDS.client ? CLIENT_HEAVY_BROWSER_OWNERS : {};
    const pinned = browser.filter((file) => owners[file] === index);
    const unpinned = browser.filter((file) => !owners[file]);
    const roundRobin = unpinned.filter((_, pos) => (pos % count) + 1 === index);
    return [...hashed, ...pinned, ...roundRobin];
  }
  const owners = scope === 'server' && count === FULL_SUITE_SHARDS.server ? SERVER_HEAVY_SHARD_OWNERS : null;
  if (!owners) return vitestShardSlice(files, options);
  const pinned = new Set(files.filter((file) => Number.isInteger(owners[file])));
  if (pinned.size === 0) return vitestShardSlice(files, options);
  const hashed = vitestShardSlice(files, options).filter((file) => !pinned.has(file));
  const owned = files.filter((file) => owners[file] === index).sort();
  return [...hashed, ...owned];
}
