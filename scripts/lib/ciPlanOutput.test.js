import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fansOut,
  emitGitHubPlan,
  formatPlanSummary,
  githubPlanOutput,
  FULL_SUITE_SHARDS,
  PR_CLIENT_SHARDS,
  CLIENT_BROWSER_FANOUT_SUITES,
  CLIENT_BROWSER_FULL_FANOUT_SUITES,
  CLIENT_BROWSER_STEPPED_SHARDS,
  CLIENT_FANOUT_TEST_FILES,
  MAX_TARGETED_TEST_FILES,
  runnerShardCount,
  shardIndexes,
} from './ciPlanOutput.js';
import { TRACKED } from '../fixtures/ciPlanTrackedFiles.js';
import { buildCiTestPlan } from '../ci-test-plan.js';
import { BROWSER_SUITES, browserShardSlice } from './browserSuites.js';
import { browserTestProfileFiles } from './browserTestProfiles.js';
import { WINDOWS_CONTRACT_TESTS } from './ciPlanRules.js';
import { serverShardSlice } from './testMemoRunner.js';

it('uses a stepped 2-shard client matrix for 4–7 browser suites and full 6 shards for 8+ or >400 files (#17616, #21379)', () => {
  const source = 'client/src/components/settings/SettingsPanel.jsx';
  const browser = Array.from({ length: 8 }, (_, i) => `client/src/components/settings/s${i}.browser.test.js`);
  const plain = Array.from({ length: CLIENT_FANOUT_TEST_FILES }, (_, i) => `client/src/components/settings/plain${String(i).padStart(3, '0')}.test.jsx`);
  const trackedFiles = [source, ...browser, ...plain];
  const fullClientShards = shardIndexes('full', FULL_SUITE_SHARDS.client);
  const steppedClientShards = shardIndexes('full', CLIENT_BROWSER_STEPPED_SHARDS);

  const three = buildCiTestPlan([...browser.slice(0, 3), plain[0]], { trackedFiles });
  expect(three.shards.client).toEqual([1]);
  expect(three.suiteReasons.client).not.toMatch(/sharded/);

  for (const count of [CLIENT_BROWSER_FANOUT_SUITES, 5, 6, CLIENT_BROWSER_FULL_FANOUT_SUITES - 1]) {
    const selected = browser.slice(0, count);
    const plan = buildCiTestPlan(selected, { trackedFiles });
    expect(plan.client, `${count} browser suites`).toMatchObject({ mode: 'files', files: selected });
    expect(plan.shards.client, `${count} browser suites`).toEqual(steppedClientShards);
    expect(plan.suiteReasons.client, `${count} browser suites`)
      .toContain(`${count} real-Chromium suites selected (at least ${CLIENT_BROWSER_FANOUT_SUITES}), sharded ${CLIENT_BROWSER_STEPPED_SHARDS} ways`);
  }

  // Exact 400-file boundary with 4–7 browser suites stays on [1, 2], while 401 files escalates to [1..6].
  const atCapWithSeven = [...browser.slice(0, 7), ...plain.slice(0, CLIENT_FANOUT_TEST_FILES - 7)];
  const atCapPlan = buildCiTestPlan([source], { trackedFiles: [source, ...atCapWithSeven] });
  expect(atCapPlan.full).toBe(false);
  expect(atCapPlan.client.files).toHaveLength(CLIENT_FANOUT_TEST_FILES);
  expect(atCapPlan.shards.client).toEqual(steppedClientShards);
  const coveredStepped = atCapPlan.shards.client.flatMap((index) => serverShardSlice(atCapPlan.client.files, {
    repoRoot: '/repo', scope: 'client', index, count: atCapPlan.shards.client.length,
  }));
  expect(coveredStepped.sort()).toEqual([...atCapPlan.client.files].sort());

  const overCapWithFour = [...browser.slice(0, 4), ...plain.slice(0, CLIENT_FANOUT_TEST_FILES - 3)];
  const overCapPlan = buildCiTestPlan([source], { trackedFiles: [source, ...overCapWithFour] });
  expect(overCapPlan.full).toBe(false);
  expect(overCapPlan.client.files).toHaveLength(CLIENT_FANOUT_TEST_FILES + 1);
  expect(overCapPlan.shards.client).toEqual(fullClientShards);
  expect(overCapPlan.suiteReasons.client).toContain(`exceed the ${CLIENT_FANOUT_TEST_FILES}-file cap, sharded ${FULL_SUITE_SHARDS.client} ways`);

  const eight = buildCiTestPlan(browser, { trackedFiles });
  expect(eight.client).toMatchObject({ mode: 'files', files: browser });
  expect(eight.shards.client).toEqual(fullClientShards);
  expect(eight.suiteReasons.client)
    .toContain(`${CLIENT_BROWSER_FULL_FANOUT_SUITES} real-Chromium suites selected (at least ${CLIENT_BROWSER_FULL_FANOUT_SUITES}), sharded ${FULL_SUITE_SHARDS.client} ways`);
  const coveredFull = eight.shards.client.flatMap((index) => serverShardSlice(eight.client.files, {
    repoRoot: '/repo', scope: 'client', index, count: eight.shards.client.length,
  }));
  expect(coveredFull.sort()).toEqual([...eight.client.files].sort());

  // Direct boundary checks on runnerShardCount and fansOut.
  expect(runnerShardCount('client', { mode: 'files', files: [] }, 0, 3)).toBe(1);
  expect(runnerShardCount('client', { mode: 'files', files: [] }, 0, 4)).toBe(2);
  expect(runnerShardCount('client', { mode: 'files', files: [] }, 0, 7)).toBe(2);
  expect(runnerShardCount('client', { mode: 'files', files: [] }, 0, 8)).toBe(6);
  expect(runnerShardCount('client', { mode: 'full', files: [] }, 0, 0, { skipClientBrowser: true })).toBe(PR_CLIENT_SHARDS);
  expect(runnerShardCount('client', { mode: 'files', files: [] }, 0, 8, { skipClientBrowser: true })).toBe(1);
  expect(runnerShardCount('client', { mode: 'related', files: [] }, CLIENT_FANOUT_TEST_FILES + 1, 8, { skipClientBrowser: true })).toBe(PR_CLIENT_SHARDS);
  expect(runnerShardCount('client', { mode: 'related', files: [] }, CLIENT_FANOUT_TEST_FILES, 7)).toBe(2);
  expect(runnerShardCount('client', { mode: 'related', files: [] }, CLIENT_FANOUT_TEST_FILES + 1, 4)).toBe(6);
  expect(runnerShardCount('client', { mode: 'skip', files: [] }, 0, 10)).toBe(1);
  expect(fansOut('client', { mode: 'files', files: [] }, 0, 3)).toBe(false);
  expect(fansOut('client', { mode: 'files', files: [] }, 0, 4)).toBe(true);
  expect(fansOut('client', { mode: 'files', files: [] }, 0, 8)).toBe(true);
});

describe('CI plan shard selection', () => {
  it('shards primary full plans and preserves native Windows selection', () => {
    expect(shardIndexes('full', 3)).toEqual([1, 2, 3]);
    expect(shardIndexes('related', 3)).toEqual([1]);
    expect(shardIndexes('files', 3)).toEqual([1]);
    expect(shardIndexes('skip', 3)).toEqual([1]);
    for (const [runner, count] of Object.entries(FULL_SUITE_SHARDS)) {
      expect(count, runner).toBeGreaterThan(1);
    }

    const full = buildCiTestPlan(['server/vitest.config.js'], { trackedFiles: [...TRACKED, ...BROWSER_SUITES] });
    expect(full.shards).toEqual({
      server: [1, 2, 3, 4],
      client: [1, 2, 3, 4, 5, 6],
      browser: [1, 2, 3, 4, 5, 6, 7],
    });
    const scoped = buildCiTestPlan(['server/services/auth.js'], { trackedFiles: TRACKED });
    expect(scoped.shards).toEqual({ server: [1], client: [1], browser: [1] });
    const relatedWindows = buildCiTestPlan(['server/lib/bufferedSpawn.js'], { trackedFiles: TRACKED });
    expect(relatedWindows).toMatchObject({ full: false, windows: true,
      shards: { server: [1], client: [1], browser: [1] } });
    expect(relatedWindows.windowsFiles).toEqual(WINDOWS_CONTRACT_TESTS.filter(path => TRACKED.includes(path)).sort());
    const exactWindows = buildCiTestPlan(['server/lib/bufferedSpawn.test.js'], { trackedFiles: TRACKED });
    expect(exactWindows.windows).toBe(true);
    const docsOnly = buildCiTestPlan(['docs/README.md'], { trackedFiles: TRACKED });
    expect(docsOnly.shards).toEqual({ server: [1], client: [1], browser: [1] });
  });

  it.each([
    [0, 1, [1]], [1, 1, [1]], [2, 2, [1, 2]], [3, 2, [1, 2]],
    [4, 4, [2, 3, 4]], [6, 4, [2, 3, 4]], [7, 7, [2, 5, 7]],
  ])('chooses non-empty browser runners for %i selected suites while keeping partition count %i', (suiteCount, shardCount, shards) => {
    const browserFiles = BROWSER_SUITES.slice(0, suiteCount);
    const plan = buildCiTestPlan(browserFiles, { trackedFiles: [...TRACKED, ...BROWSER_SUITES] });
    expect(plan.browserFiles).toEqual([...browserFiles].sort());
    expect(plan.browserShardCount).toBe(shardCount);
    expect(plan.shards.browser).toEqual(shards);
    if (suiteCount > 0) {
      const active = browserTestProfileFiles('smoke', plan.browserFiles);
      const covered = plan.shards.browser.flatMap((index) => browserShardSlice(active, { index, count: shardCount }, 'smoke'));
      expect(covered.sort()).toEqual([...active].sort());
    }
  });

  describe('scoped fan-out instead of a full plan (#11871)', () => {
    const SERVER_FANOUT = shardIndexes('full', FULL_SUITE_SHARDS.server);
    const CLIENT_FANOUT = shardIndexes('full', FULL_SUITE_SHARDS.client);
    const featureTests = (prefix, count, ext = 'js') => Array.from({ length: count },
      (_, i) => `${prefix}/case${String(i).padStart(3, '0')}.test.${ext}`);

    it('keeps an over-cap server selection scoped, runs every selected test, and fans only the server out', () => {
      const source = 'server/services/bigfeature/core.js';
      const tests = featureTests('server/services/bigfeature', MAX_TARGETED_TEST_FILES + 5);
      const plan = buildCiTestPlan([source], { trackedFiles: [...TRACKED, ...WINDOWS_CONTRACT_TESTS, source, ...tests] });

      expect(plan).toMatchObject({ full: false, reason: 'targeted features: bigfeature',
        server: { mode: 'related', sources: [source] }, client: { mode: 'skip' },
        lint: { mode: 'files', files: [source] }, build: false, smoke: true, windows: false });
      // Sharding partitions the selection; it never drops a selector.
      expect(plan.server.files).toEqual(expect.arrayContaining(tests));
      expect(plan.shards).toEqual({ server: SERVER_FANOUT, client: [1], browser: [1] });
      expect(plan.suiteReasons.server).toMatch(/exceed the 125-file cap, sharded 4 ways/);
      // A broad shared dependency can still reach the slashdo contracts.
      expect(plan.slashdo).toBe(true);
    });

    it('keeps a client selection of 165 files on one runner (the server cap does not apply to the client)', () => {
      const source = 'client/src/components/bigfeature/Panel.jsx';
      const tests = featureTests('client/src/components/bigfeature', 165, 'jsx');
      const plan = buildCiTestPlan([source], { trackedFiles: [...TRACKED, source, ...tests] });

      expect(plan).toMatchObject({ full: false, client: { mode: 'related', sources: [source] }, build: true });
      expect(plan.client.files).toEqual(expect.arrayContaining(tests));
      expect(plan.shards.client).toEqual([1]);
      expect(plan.shards.server).toEqual([1]);
    });

    it('fans the client out only when its own selection exceeds CLIENT_FANOUT_TEST_FILES', () => {
      const source = 'client/src/components/bigfeature/Panel.jsx';
      const tests = featureTests('client/src/components/bigfeature', CLIENT_FANOUT_TEST_FILES + 1, 'jsx');
      const plan = buildCiTestPlan([source], { trackedFiles: [...TRACKED, source, ...tests] });

      expect(plan.client.files).toEqual(expect.arrayContaining(tests));
      expect(plan.shards.client).toEqual(CLIENT_FANOUT);
      expect(plan.shards.server).toEqual([1]);
      expect(plan.suiteReasons.client).toContain(`exceed the 400-file cap, sharded ${CLIENT_FANOUT.length} ways`);

      // TRACKED adds client selectors of its own, so size the boundary case from the measured floor.
      const floor = plan.client.files.length - tests.length;
      const atCap = buildCiTestPlan([source], { trackedFiles: [...TRACKED, source, ...tests.slice(0, CLIENT_FANOUT_TEST_FILES - floor)] });
      expect(atCap.client.files).toHaveLength(CLIENT_FANOUT_TEST_FILES);
      expect(atCap.shards.client).toEqual([1]);
    });

    it('keeps a server related graph and an exact-file plan under the cap on one runner', () => {
      // Record-aware selection (#16424) bounds a related plan's reach, so only the cap fans out.
      const source = 'server/services/flat.js';
      const tests = featureTests('server/services/flatfeature', 3);
      const trackedFiles = [...TRACKED, source, ...tests];
      const related = buildCiTestPlan([source, ...tests.slice(0, 2)], { trackedFiles });
      expect(related.server.mode).toBe('related');
      expect(related.shards.server).toEqual([1]);
      expect(related.suiteReasons.server).not.toMatch(/sharded/);

      const exact = buildCiTestPlan(tests, { trackedFiles });
      expect(exact.server.mode).toBe('files');
      expect(exact.shards.server).toEqual([1]);
    });

    it('fans a server related plan out on measured import reach over the cap, never on a small one (#16547)', () => {
      const source = 'server/services/flat.js';
      const tests = featureTests('server/services/flatfeature', 3);
      const trackedFiles = [...TRACKED, source, ...tests];
      const reach = (selected) => ({ selected, rows: [{ source, dynamicReach: selected, staticReach: 10 }] });

      const broad = buildCiTestPlan([source], { trackedFiles, serverReach: reach(1069) });
      expect(broad.server.mode).toBe('related');
      expect(broad.slashdo).toBe(true);
      expect(buildCiTestPlan([source], { trackedFiles, serverRelatedCount: MAX_TARGETED_TEST_FILES + 1 }).slashdo).toBe(true);
      expect(broad.shards).toEqual({ server: SERVER_FANOUT, client: [1], browser: [1] });
      expect(broad.suiteReasons.server).toMatch(/related import reach of 1069 suites exceeds the 125-file cap, sharded 4 ways/);

      const narrow = buildCiTestPlan([source], { trackedFiles, serverReach: reach(50) });
      expect(narrow.shards.server).toEqual([1]);
      expect(narrow.slashdo).toBe(false);
      expect(narrow.suiteReasons.server).not.toMatch(/sharded/);

      // Reach only partitions a related walk: an exact-file plan stays put.
      const exact = buildCiTestPlan(tests, { trackedFiles, serverReach: reach(1069) });
      expect(exact.server.mode).toBe('files');
      expect(exact.shards.server).toEqual([1]);
    });

    it('fans a client related plan out on measured import reach over the client cap, never at or under it (#17456)', () => {
      const source = 'client/src/services/apiShared.js';
      const tests = featureTests('client/src/components/sharedfeature', 2, 'jsx');
      const trackedFiles = [...TRACKED, source, ...tests];
      const reach = (selected) => ({ selected, rows: [{ source, dynamicReach: selected, staticReach: 10 }] });

      const broad = buildCiTestPlan([source], { trackedFiles, clientReach: reach(1042) });
      expect(broad.client).toMatchObject({ mode: 'related', sources: [source] });
      expect(broad.shards).toEqual({ server: [1], client: CLIENT_FANOUT, browser: [1] });
      expect(broad.suiteReasons.client).toContain(`related import reach of 1042 suites exceeds the 400-file cap, sharded ${CLIENT_FANOUT.length} ways`);
      expect(broad.suiteReasons.client).toContain(`dynamic-aware fan-out 1042 suite(s): ${source} 1042 (static 10)`);

      // The server's lower cap never applies to client reach.
      for (const selected of [MAX_TARGETED_TEST_FILES + 1, CLIENT_FANOUT_TEST_FILES]) {
        const low = buildCiTestPlan([source], { trackedFiles, clientReach: reach(selected) });
        expect(low.shards.client).toEqual([1]);
        expect(low.suiteReasons.client).not.toMatch(/sharded/);
      }
      expect(fansOut('client', { mode: 'related', files: [] }, CLIENT_FANOUT_TEST_FILES + 1)).toBe(true);
      expect(fansOut('client', { mode: 'files', files: [] }, CLIENT_FANOUT_TEST_FILES + 1)).toBe(false);

      // Each runner reads only its own reach.
      const serverOnly = buildCiTestPlan([source], { trackedFiles, serverReach: reach(1042) });
      expect(serverOnly.shards.client).toEqual([1]);
      const exact = buildCiTestPlan(tests, { trackedFiles, clientReach: reach(1042) });
      expect(exact.client.mode).toBe('files');
      expect(exact.shards.client).toEqual([1]);
    });
  });
});

it('writes the plan, the shard matrices and the step summary through the GitHub command files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-plan-emit-'));
  const env = { GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary') };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    Object.assign(process.env, env);
    const plan = buildCiTestPlan(['docs/README.md'], { linuxContainmentInputs: [], supercolliderLiveInputs: [] });
    emitGitHubPlan(plan, { gatedBaseSha: 'a'.repeat(40) });
    const lines = readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().split('\n');
    const outputs = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    expect(Object.keys(outputs)).toEqual(['plan', 'server_shards', 'client_shards', 'browser_shards', 'browser_shard_count']);
    expect(JSON.parse(outputs.plan)).toEqual(githubPlanOutput(plan));
    expect(JSON.parse(outputs.plan)).toMatchObject({ full: false, lint_files: [], browser: false, browser_files: [] });
    expect(JSON.parse(outputs.server_shards)).toEqual(plan.shards.server);
    expect(JSON.parse(outputs.browser_shards)).toEqual([1]);
    expect(outputs.browser_shard_count).toBe('1');
    const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    expect(summary).toBe(`${formatPlanSummary(githubPlanOutput(plan), plan.shards, 'a'.repeat(40))}\n`);
    expect(summary).toMatch(/^### CI impact plan\n\n- Reason: `documentation-only change`\n/);
    expect(summary).toContain(`- Native jobs gated against last green main run: \`${'a'.repeat(40)}\``);
    expect(summary).toContain('- Node minimum compatibility: `false`');
    expect(formatPlanSummary(githubPlanOutput(plan), plan.shards)).toContain('main run: `none`');
  } finally {
    log.mockRestore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
