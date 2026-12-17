/** Slice Vitest inventories by hash and pinned heavy suite owners. */

import { createHash } from 'node:crypto';
import * as nodePath from 'node:path';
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

// Balance heavy suites, always-run guards and the serial tail against the
// four hashed slices using hosted cold and memoized timings (#19771).
// Shard 1 has extra headroom for the Smoke-boot step.
export const SERVER_HEAVY_SHARD_OWNERS = {
  'scripts/runCiTestsClientFixture.test.js': 1,
  'server/routes/musicVideoBlender.test.js': 1,
  'server/services/agent/agentTuiSpawning.test.js': 1,
  'server/services/backup.authority.test.js': 1,
  'server/services/creativeDirector/videoAssembly.test.js': 1,
  'server/services/databaseMaintenanceCutover.test.js': 1,
  'server/services/musicVideo/cast/castAndSetsService.test.js': 1,
  'server/services/musicVideo/sharingCopy.test.js': 1,
  'server/services/repoRepairCompletion.test.js': 1,
  'server/test/guards/repo.guard.test.js': 1,
  'scripts/ci-test-plan.test.js': 2,
  'scripts/lib/testMemoRunner.test.js': 2,
  'scripts/ml/generate_ltx2.mlxCache.test.js': 2,
  'scripts/pregate.test.js': 2,
  'scripts/vitestCiPool.test.js': 2,
  'scripts/vitestSiblingSweep.test.js': 2,
  'scripts/vitestTempRoot.test.js': 2,
  'server/lib/workTracker.trackerInstructions.test.js': 2,
  'server/scripts/run-local-code-review.test.js': 2,
  'server/services/updateExecutor.deferred.test.js': 2,
  'server/test/guards/runtime.guard.test.js': 2,
  // Both provision the CTC numpy venv; one shard owns them so a single job
  // saves the ctc-venv cache instead of racing another shard for the key.
  'scripts/ml/align_lyrics_ctc.test.js': 3,
  'scripts/ml/avatarforcing/avatarforcing.test.js': 3,
  'scripts/run-ci-tests.launcherIntegration.test.js': 3,
  'scripts/run-ci-tests.shardIntegration.test.js': 3,
  'scripts/setup-voice.ps1.test.js': 3,
  'scripts/workspaceCaches.test.js': 3,
  'server/lib/databaseMaintenanceWorker.test.js': 3,
  'server/services/eidoverse/eidoverseWorld.runtime.test.js': 3,
  'server/services/git.sharedRecovery.test.js': 3,
  'server/services/musicVideo/audioAnalysis.test.js': 3,
  'server/services/musicVideo/autonomousService.checkpoints.test.js': 3,
  'server/services/musicVideo/autonomousService.delivery.test.js': 3,
  'server/services/musicVideo/autonomousService.orchestrator.test.js': 3,
  'server/services/musicVideo/autonomousService.pipeline.test.js': 3,
  'server/services/musicVideo/documentGeneration.test.js': 3,
  'server/test/guards/modules.guard.test.js': 3,
  'scripts/db-lifecycle-dispatch.test.js': 4,
  'scripts/lib/testMemo.disk.test.js': 4,
  'scripts/run-ci-tests.selection.test.js': 4,
  'scripts/update-headless-checkout.test.js': 4,
  'scripts/update-headless-recovery.test.js': 4,
  'server/routes/cosAgentRoutes.ownershipResponse.test.js': 4,
  'server/routes/musicVideoDcp.test.js': 4,
  'server/services/claimBranchCleanup.integration.test.js': 4,
  'server/services/musicVideo/publishKit.test.js': 4,
  'server/services/peer/peerUsage.test.js': 4,
};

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
