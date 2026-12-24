/**
 * Pre-filter the browser shard matrix in the impact job (#24522).
 *
 * A shard whose selected suites are all covered by the trusted merged test
 * memo would boot a runner only to find nothing left to run. This asks the memo
 * first, under the same keyed environment, tools and profile the browser job
 * uses, and drops those shard indexes. `browser_shard_count` is never touched, so
 * `CI_SHARD`, shard cache keys and memo partitions stay stable.
 *
 * Every uncertainty keeps the shard: a missing memo, tool or suite selection, and
 * any error, leave the planner's matrix as it was. Builtins and `scripts/lib` only:
 * the impact job runs before `npm ci`.
 */

import { browserShardSlice } from './browserSuites.js';
import { browserProfileAcceptedVerdicts, browserTestProfileArgs, browserTestProfileFiles } from './browserTestProfiles.js';
import { writeStepOutput, writeStepSummary } from './githubOutput.js';
import { planTestMemo, createToolVersionResolver } from './testMemoRunner.js';
import { hasMemoEntries, resolveMemoDir } from './testMemoStore.js';
import { loadFactsCache } from './testMemo/factsCache.js';
import { serverTestSelectors } from './workspaceTests.js';

/**
 * Which shards still run once the memo has answered: `remaining` maps a shard index to the number of suites
 * it would still run, and a shard it does not name is kept. When the memo covers them all the first one stays,
 * so the `browser` job's `success` stays available to `Full CI Gate` and the merged-memo publish.
 */
export function selectBrowserShards(shards, remaining) {
  const active = shards.filter((index) => remaining.get(index) !== 0);
  return active.length > 0 ? active : shards.slice(0, 1);
}

/**
 * How many suites each shard would still run, or null when the memo cannot answer
 * for every shard (no memo entries, no verified ffmpeg/ffprobe pair or Chrome, no
 * suite selection).
 *
 * The planner call mirrors the browser job's `--check-remaining` run after audio
 * setup (scripts/run-ci-tests.js) for the same `env`, but plans from the
 * lockfiles because neither workspace is installed in the impact job.
 */
export function browserShardsRemaining({
  shards, shardCount, browserFiles, profile, memoDir, repoRoot, env = process.env,
  toolVersion = createToolVersionResolver({ env, verifyAudioPair: true }), plan = planTestMemo,
  factsCache = null,
}) {
  if (!memoDir || !hasMemoEntries(memoDir)) return null;
  if (!toolVersion('ffmpeg') || !toolVersion('chrome')) return null;
  const repoFiles = serverTestSelectors(browserTestProfileFiles(profile, browserFiles), env);
  if (repoFiles.length === 0) return null;
  const facts = factsCache ?? loadFactsCache(memoDir, 'server');
  // One planner call over the union of every requested shard's slice: the planner's
  // git listing and cache loads then run once instead of once per shard.
  const slices = new Map(shards.map((index) => [index, browserShardSlice(repoFiles, { index, count: shardCount }, profile)]));
  const unionFiles = [...new Set([...slices.values()].flat())];
  const { run } = plan({
    scope: 'server', mode: 'files', repoFiles: unionFiles, repoRoot, memoDir, env, toolVersion,
    requireToolVersions: true,
    planBeforeClientSetup: true,
    planBeforeServerSetup: true,
    caseFilter: browserTestProfileArgs(profile),
    acceptVerdictsFrom: browserProfileAcceptedVerdicts(profile),
    factsCache: facts,
  });
  const runSet = new Set(run);
  const remaining = new Map();
  for (const [index, slice] of slices) {
    remaining.set(index, slice.filter((file) => runSet.has(file)).length);
  }
  return remaining;
}

const parseJson = (text, label) => {
  try { return JSON.parse(text); } catch { throw new Error(`${label} is not JSON`); }
};

/**
 * `ci-test-plan.js --prune-browser-shards`: reads the impact plan from `env` and
 * writes `browser_shards` as a step output only when it changed the matrix. ci.yml
 * falls back to the planner's output when this writes none, including when it throws.
 */
export function pruneBrowserShardsFromEnv(env = process.env, { repoRoot = process.cwd(), remainingFor = browserShardsRemaining } = {}) {
  const plan = parseJson(env.CI_PLAN, 'CI_PLAN');
  const shards = parseJson(env.CI_BROWSER_SHARDS, 'CI_BROWSER_SHARDS');
  const shardCount = Number(env.CI_BROWSER_SHARD_COUNT);
  if (!Array.isArray(shards) || shards.length < 2 || !shards.every(Number.isInteger)
    || !Number.isInteger(shardCount) || shardCount < shards.length || !Array.isArray(plan.browser_files)) {
    console.log('🧠 Browser shard pre-filter: not a multi-shard browser plan; keeping the planned shards.');
    return null;
  }
  const profile = env.PORTOS_BROWSER_TEST_PROFILE;
  const remaining = remainingFor({
    shards, shardCount, browserFiles: plan.browser_files, profile, memoDir: resolveMemoDir(env), repoRoot, env,
  });
  if (!remaining) {
    console.log('🧠 Browser shard pre-filter: the memo cannot answer for every shard; keeping the planned shards.');
    return null;
  }
  const selected = selectBrowserShards(shards, remaining);
  if (selected.length === shards.length) {
    console.log(`🧠 Browser shard pre-filter: the memo covers none of the ${shards.length} planned shards; keeping them all.`);
    return selected;
  }
  const summary = `Browser shards ${JSON.stringify(selected)} of ${shardCount} run; the memo covers the rest.`;
  console.log(`🧠 Browser shard pre-filter: ${summary}`);
  writeStepOutput('browser_shards', JSON.stringify(selected));
  writeStepSummary(`- Browser shard pre-filter: ${summary}`);
  return selected;
}
