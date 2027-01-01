import { describe, it, expect, vi } from 'vitest';
import { pinPlatform } from '../../server/lib/testHelper.js';
import { EXCLUSIVE_TESTS, GUARD_AGGREGATE_RUNNERS } from '../vitestCiPool.js';
import { buildCiTestPlan } from '../ci-test-plan.js';
import { getAlwaysRunTests } from './ciPlanRules.js';
import { FULL_SUITE_SHARDS } from './ciPlanOutput.js';
import {
  hygieneAffected, jsLintSelected, macosNativeAffected, planPregateStages, resolvePlanStages, runPregateStages, describeBrowserSelection, describeStageCommand,
  uncoveredSuites, workflowLintSelected, shellLintSelected, pythonLintSelected, UNCOVERED_SUITES, SHARED_SLOT_GUARD_RUNNERS,
} from './pregateStages.js';
import { downgradeFullPlan } from './pregateFocusedPlan.js';
import { stageSpawnEnv } from './pregateProcessGroup.js';
import { TEST_DATABASE } from './pregateResources.js';
import { BROWSER_SUITES } from './browserSuites.js';
import { BROWSER_FIDELITY_FILES } from './browserTestProfiles.js';

import { planWith, DEFAULT_OPTIONS } from './pregateTestFixtures.js';

describe('repository hygiene stage', () => {
  it('is omitted when the focused plan says the diff cannot affect it', () => {
    expect(resolvePlanStages(planWith(), { hygiene: false }).map((stage) => stage.suite)).toEqual(['scan', 'importCase', 'server']);
  });

  it('shares the slot only when the plan asks for it', () => {
    const slotOf = (options) => resolvePlanStages(planWith(), options).find((stage) => stage.suite === 'hygiene').sharedTestSlot;
    expect(slotOf({ shareGuardSlot: true })).toBe(true);
    expect(slotOf({})).toBe(false);
  });

  it('ignores docs, workflows, root manifests and generated snapshots', () => {
    expect(hygieneAffected(['docs/a.md', '.github/workflows/ci.yml', 'package.json', '.quality.json'])).toBe(false);
  });

  it.each([
    ['a changed module', ['server/lib/a.js']],
    ['a loader that is not a module', ['server/services/x/index.html']],
    ['a client root loader', ['client/vite.config.js']],
    ['a client postcss config loader', ['client/postcss.config.js']],
    ['an edited existing server test', ['server/lib/a.test.js']],
    ['an edited existing client test', ['client/src/x/b.spec.jsx']],
    ['an edited guard file under server/test/', ['server/test/guards/c.js']],
    ['a test-support fixture', ['server/lib/a.test.fixture.js']],
  ])('runs for %s', (_label, changed) => {
    expect(hygieneAffected(changed)).toBe(true);
  });
});

describe('resolvePlanStages', () => {
  it('runs only the scopes the plan selected', () => {
    const stages = resolvePlanStages(planWith());
    expect(stages.map((stage) => stage.name)).toEqual(['hidden-content scan', 'import case check', 'repository hygiene', 'server tests']);
    expect(stages[1]).toEqual({
      name: 'import case check', suite: 'importCase', script: 'check-import-case.js',
      args: ['--worktree'], env: {},
    });
  });

  it('hands each runner the plan\'s own selector lists', () => {
    const [, , , stage] = resolvePlanStages(planWith({
      server: { mode: 'files', files: ['server/lib/a.test.js', 'server/lib/b.test.js'] },
    }));
    expect(stage.script).toBe('run-ci-tests.js');
    expect(stage.args).toEqual(['server']);
    expect(stage.env).toEqual({
      PORTOS_CI_BROWSER_OWNER: 'unit',
      PORTOS_TEST_QUIET: '1',
      CI_TEST_MODE: 'files',
      CI_TEST_FILES: '["server/lib/a.test.js","server/lib/b.test.js"]',
    });
  });

  it('scans hidden content before lint and tests using the resolved base', () => {
    const stages = resolvePlanStages(planWith({
      lint: { mode: 'files', files: ['client/src/App.jsx'] },
      client: { mode: 'files', files: ['client/src/App.test.jsx'] },
    }), { baseSha: 'resolved-base' });
    expect(stages.map((stage) => stage.name)).toEqual(['hidden-content scan', 'import case check', 'repository hygiene', 'client/server lint', 'server tests', 'client tests']);
    expect(stages[0]).toEqual({
      name: 'hidden-content scan', suite: 'scan', script: 'scan-diff-hidden-content.js',
      args: ['--base', 'resolved-base', '--worktree'], env: {},
    });
    expect(stages[1]).toEqual({
      name: 'import case check', suite: 'importCase', script: 'check-import-case.js',
      args: ['--base', 'resolved-base', '--worktree'], env: {},
    });
    expect(stages[3].env).toEqual({ CI_LINT_MODE: 'files', CI_LINT_FILES: '["client/src/App.jsx"]' });
    for (const stage of stages.filter((item) => item.script === 'run-ci-tests.js')) {
      expect(stage.env.CI_BASE_SHA).toBe('resolved-base');
    }
  });

  it('drops the lint stage under --skip-lint but keeps the test stages', () => {
    const stages = resolvePlanStages(
      planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } }),
      { skipLint: true },
    );
    expect(stages.map((stage) => stage.name)).toEqual(['hidden-content scan', 'import case check', 'repository hygiene', 'server tests']);
  });

  it('runs each focused structural guard once while retaining direct regressions in both workspaces', () => {
    const plan = planWith({
      server: { mode: 'files', files: ['server/guard.test.js', 'server/service.test.js'] },
      client: { mode: 'files', files: ['client/src/guard.test.js'] }
    });
    const guardPlan = {
      server: { files: ['server/guard.test.js'] },
      client: { files: ['client/src/guard.test.js'] }
    };
    const stages = resolvePlanStages(plan, { guardPlan });
    expect(stages.map(stage => stage.name)).toEqual([
      'hidden-content scan', 'import case check', 'repository hygiene', 'server structural guards', 'client structural guards', 'server tests'
    ]);
    for (const scope of ['server', 'client']) {
      const files = stages.filter(stage => stage.suite === scope).flatMap(stage => JSON.parse(stage.env.CI_TEST_FILES));
      expect(files).toEqual(plan[scope].files);
    }
    expect(plan.server.files).toEqual(['server/guard.test.js', 'server/service.test.js']);
  });

  describe('shared local guard slot', () => {
    const REPO_GUARD = 'server/test/guards/repo.guard.test.js';
    const RUNTIME_GUARD = 'server/test/guards/runtime.guard.test.js';
    const MODULES_GUARD = 'server/test/guards/modules.guard.test.js';
    const ORDINARY = 'server/lib/a.test.js';
    const ci = process.env.CI;
    const planLocal = (platformName, files) => {
      const restorePlatform = pinPlatform(platformName);
      delete process.env.CI;
      try {
        return planPregateStages(planWith({ server: { mode: 'files', files } }), { options: DEFAULT_OPTIONS, downgraded: true }).stages;
      } finally {
        restorePlatform();
        if (ci === undefined) delete process.env.CI;
        else process.env.CI = ci;
      }
    };
    const selections = stages => stages.filter(stage => stage.suite === 'server')
      .map(({ name, sharedTestSlot, env }) => ({ name, sharedTestSlot, files: JSON.parse(env.CI_TEST_FILES) }));

    it('queues both selected aggregate guards in one slot stage and drops them from the later stage on macOS', () => {
      expect(selections(planLocal('darwin', [ORDINARY, RUNTIME_GUARD, REPO_GUARD]))).toEqual([
        { name: 'server structural guards', sharedTestSlot: true, files: [REPO_GUARD, RUNTIME_GUARD] },
        { name: 'server tests', sharedTestSlot: undefined, files: [ORDINARY] },
      ]);
    });

    it('queues only the aggregate guard a macOS plan selected', () => {
      expect(selections(planLocal('darwin', [ORDINARY, RUNTIME_GUARD]))).toEqual([
        { name: 'server structural guards', sharedTestSlot: true, files: [RUNTIME_GUARD] },
        { name: 'server tests', sharedTestSlot: undefined, files: [ORDINARY] },
      ]);
    });

    it('shares all three aggregate guard runners with the exclusive worker list', () => {
      expect(SHARED_SLOT_GUARD_RUNNERS).toEqual(GUARD_AGGREGATE_RUNNERS.map(file => `server/${file}`));
      expect(SHARED_SLOT_GUARD_RUNNERS).toContain(MODULES_GUARD);
      expect(EXCLUSIVE_TESTS).toEqual(expect.arrayContaining(GUARD_AGGREGATE_RUNNERS));
    });

    it('queues the modules guard in the shared slot with the other aggregate guards on macOS', () => {
      expect(selections(planLocal('darwin', [ORDINARY, MODULES_GUARD, RUNTIME_GUARD, REPO_GUARD]))).toEqual([
        { name: 'server structural guards', sharedTestSlot: true, files: [MODULES_GUARD, REPO_GUARD, RUNTIME_GUARD] },
        { name: 'server tests', sharedTestSlot: undefined, files: [ORDINARY] },
      ]);
    });

    it('adds no guard stage when a macOS plan selects neither aggregate guard', () => {
      expect(selections(planLocal('darwin', [ORDINARY]))).toEqual([
        { name: 'server tests', sharedTestSlot: undefined, files: [ORDINARY] },
      ]);
    });

    it('keeps the aggregate guards in the ordinary stage off macOS', () => {
      expect(selections(planLocal('linux', [ORDINARY, RUNTIME_GUARD, REPO_GUARD]))).toEqual([
        { name: 'server tests', sharedTestSlot: undefined, files: [ORDINARY, RUNTIME_GUARD, REPO_GUARD] },
      ]);
    });
  });

  it('runs shared guards before every costly stage of a full plan without changing its selection', () => {
    const tracked = ['server/lib/socketEventInventory.test.js', getAlwaysRunTests()[0], 'client/src/fooConventions.guard.test.js'];
    const plan = planWith({
      server: { mode: 'full', files: tracked.slice(0, 2) },
      client: { mode: 'full', files: tracked.slice(2) },
      lint: { mode: 'full', files: [] },
      build: true, smoke: true, db: true, browser: { files: BROWSER_SUITES.slice(0, 1) },
    });
    const stages = resolvePlanStages(plan, { guardPlan: downgradeFullPlan(plan, tracked, ['server/lib/helper.js', 'client/src/App.jsx']) });
    // A full plan runs CI's shard split one shard per stage.
    const unit = (scope) => Array.from({ length: FULL_SUITE_SHARDS[scope] }, (_, index) => `${scope} tests (shard ${index + 1}/${FULL_SUITE_SHARDS[scope]})`);
    expect(stages.map(stage => stage.name)).toEqual([
      'hidden-content scan', 'import case check', 'repository hygiene', 'server structural guards', 'client structural guards',
      'client/server lint', 'workflow lint (actionlint)', 'shell lint (shellcheck)', 'python lint (ruff)', ...unit('server'), ...unit('client'), 'client build',
      'boot smoke', 'browser suites', 'DB provision (portos_test)', 'DB suite (portos_test)',
    ]);
    for (const scope of ['server', 'client']) {
      for (const name of unit(scope)) {
        expect(stages.find(stage => stage.name === name).env).toMatchObject({
          CI_TEST_MODE: 'full', CI_TEST_FILES: JSON.stringify(plan[scope].files),
        });
      }
    }
    expect(stages.filter(stage => stage.guard).flatMap(stage => stage.files).sort()).toEqual(tracked.sort());
  });
});

describe('UNCOVERED_SUITES', () => {
  // The gate reads these from the CI plan. A field renamed in ci-test-plan.js would read `undefined` here: its warning
  // would just stop appearing, and a DB-risk diff would leave looking fully covered.
  it('reports every one of them for the complete CI plan on a machine that has none of the tools', () => {
    const { browserFiles, ...plan } = buildCiTestPlan([], { ciTier: 'full', trackedFiles: BROWSER_SUITES });
    const tools = ['db', 'browser', 'actionlint', 'shellcheck', 'ruff'];
    const uncovered = uncoveredSuites({ ...plan, browser: { files: browserFiles }, macosNative: true }, {
      options: { skipBuild: true, skipSmoke: true }, platform: 'linux',
      prerequisites: Object.fromEntries(tools.map((tool) => [tool, { ok: false, reason: 'missing' }])),
    });
    expect(uncovered.map(({ suite }) => suite).sort()).toEqual(Object.keys(UNCOVERED_SUITES).sort());
  });

  /** A bare `npx vitest` can fetch an unpinned release when node_modules is missing; every emitted one must fail closed. */
  it('pins every emitted npx vitest command to the workspace binary', () => {
    const remedies = [
      ...Object.values(UNCOVERED_SUITES),
      ...uncoveredSuites(planWith({ relatedOverflow: [{ source: 'client/src/lib/x.js', count: 9 }] }), {}).map(({ remedy }) => remedy),
    ];
    const npxVitest = remedies.join('\n').match(/npx (?!--no-install vitest)\S* ?vitest/g) ?? [];
    expect(npxVitest).toEqual([]);
    expect(remedies.some((remedy) => remedy.includes('npx --no-install vitest related --run --configLoader native'))).toBe(true);
  });
});

describe('client browser suites (#25554)', () => {
  const edited = ['client/src/pages/X.browser.test.js'];
  const related = ['client/src/pages/Y.browser.test.js'];
  const plan = planWith({ clientBrowser: { edited, related } });
  const options = { ...DEFAULT_OPTIONS, skipLint: true };
  const planned = (opts, chrome) => planPregateStages(plan, { options: { ...options, ...opts }, downgraded: true, baseSha: 'base' }, { clientBrowser: chrome });
  const stageFiles = result => result.stages.find(({ suite }) => suite === 'clientBrowser')?.files;

  it('runs the edited ones, and reports them with the reason when Chrome is missing or browsers are skipped', () => {
    const ran = planned({}, { ok: true });
    expect(stageFiles(ran)).toEqual(edited);
    expect(ran.uncovered.map(({ reason }) => reason).join()).not.toContain(edited[0]);

    for (const [opts, chrome, why] of [[{}, { ok: false, reason: 'Chrome not found' }, 'prerequisite missing: Chrome not found'], [{ skipBrowser: true }, null, 'skipped by --skip-browser']]) {
      const blocked = planned(opts, chrome);
      expect(stageFiles(blocked)).toBeUndefined();
      const entry = blocked.uncovered.find(({ suite }) => suite === 'client browser suites');
      expect(entry.reason).toContain(`${why}: ${edited[0]}, ${related[0]}`);
      expect(entry.remedy).toContain('vitest run --configLoader native src/pages/X.browser.test.js src/pages/Y.browser.test.js');
    }
  });

  it('says "none selected" only when neither browser group matches', () => {
    expect(describeBrowserSelection([], { edited: [], related }).join('\n')).not.toContain('none selected');
    expect(describeBrowserSelection([], { edited: [], related: [] }).join('\n')).toContain('none selected');
  });
});

describe('describeBrowserSelection', () => {
  const selected = BROWSER_SUITES.slice(0, 10);
  const fidelity = BROWSER_FIDELITY_FILES[0];

  it('distinguishes no selection from a selection with fidelity cases', () => {
    expect(describeBrowserSelection([]).join('\n')).toContain('none selected');
    const some = describeBrowserSelection([fidelity, ...selected]).join('\n');
    expect(some).toContain('selected');
    expect(some).toContain('nightly and on the release PR');
    expect(describeBrowserSelection(selected.filter((file) => !BROWSER_FIDELITY_FILES.includes(file))).join('\n'))
      .not.toContain('Fidelity cases');
  });


});

describe('full-suite unit shards', () => {
  const fullPlan = planWith({
    server: { mode: 'full', files: [] },
    client: { mode: 'full', files: [] },
    browser: { files: BROWSER_SUITES.slice(0, 1) },
  });
  const unitStages = (stages, scope) => stages.filter((stage) => stage.suite === scope && stage.script === 'run-ci-tests.js' && !stage.guard);

  it('runs CI\'s documented shard split sequentially with one shared per-scope env', () => {
    const stages = resolvePlanStages(fullPlan, { baseSha: 'base' });
    for (const scope of ['server', 'client']) {
      const shards = unitStages(stages, scope);
      const count = FULL_SUITE_SHARDS[scope];
      expect(shards.map((stage) => stage.env.CI_SHARD)).toEqual(Array.from({ length: count }, (_, index) => `${index + 1}/${count}`));
      expect(shards.map((stage) => stage.name)).toEqual(shards.map((_, index) => `${scope} tests (shard ${index + 1}/${count})`));
      const { CI_SHARD: _shard, ...shared } = shards[0].env;
      for (const stage of shards) expect({ ...stage.env, CI_SHARD: undefined }).toEqual({ ...shared, CI_SHARD: undefined });
    }
    expect(unitStages(stages, 'server')[0].env).toMatchObject({ PORTOS_CI_BROWSER_OWNER: 'unit', PORTOS_TEST_QUIET: '1' });
    expect(unitStages(stages, 'client')[0].env).not.toHaveProperty('PORTOS_CI_BROWSER_OWNER');
  });

  it('keeps scoped plans, guards and the browser stage on one unslice invocation', () => {
    const scoped = resolvePlanStages(planWith(), { baseSha: 'base' });
    expect(unitStages(scoped, 'server')).toHaveLength(1);
    const browser = resolvePlanStages(fullPlan, { baseSha: 'base' }).find((stage) => stage.suite === 'browser');
    expect(browser.env).toHaveProperty('CI_SHARD', undefined);
    // An inherited matrix shard cannot slice a non-sharded stage.
    expect(stageSpawnEnv({ CI_SHARD: '1/2' }, browser.env, { ownsGroup: false })).not.toHaveProperty('CI_SHARD');
    expect(stageSpawnEnv({ CI_SHARD: '1/2' }, unitStages(scoped, 'server')[0].env, { ownsGroup: false })).not.toHaveProperty('CI_SHARD');
    const guards = resolvePlanStages(planWith(), { baseSha: 'base', guardPlan: { server: { files: ['server/lib/a.test.js'] }, client: { files: [] } } })
      .find((stage) => stage.guard);
    expect(stageSpawnEnv({ CI_SHARD: '1/2' }, guards.env, { ownsGroup: false })).not.toHaveProperty('CI_SHARD');
  });
});

describe('resource suite stages', () => {
  const fullPlan = planWith({
    lint: { mode: 'full', files: [] },
    client: { mode: 'files', files: ['client/src/App.test.jsx'] },
    browser: { files: BROWSER_SUITES.slice(0, 2) },
    db: true, build: true, smoke: true,
  });
  const databaseEnv = { PGDATABASE: TEST_DATABASE, TEST_DB_OK: undefined };

  it('orders every selected stage the way CI depends on them, DB suite last', () => {
    const stages = resolvePlanStages(fullPlan, { baseSha: 'base', databaseEnv });
    expect(stages.map((stage) => stage.name)).toEqual([
      'hidden-content scan', 'import case check', 'repository hygiene', 'client/server lint', 'workflow lint (actionlint)', 'shell lint (shellcheck)', 'python lint (ruff)', 'server tests', 'client tests',
      'client build', 'boot smoke', 'browser suites',
      'DB provision (portos_test)', 'DB suite (portos_test)',
    ]);
    expect(stages.map(describeStageCommand)).toEqual([
      'node scripts/scan-diff-hidden-content.js --base base --worktree',
      'node scripts/check-import-case.js --base base --worktree',
      'node scripts/repo-health-audit.js --section hygiene --fail-on unreferenced',
      'node scripts/run-ci-lint.js',
      'node scripts/run-actionlint.js',
      'node scripts/run-shellcheck.js',
      'node scripts/run-ruff.js',
      'node scripts/run-ci-tests.js server',
      'node scripts/run-ci-tests.js client',
      'npm run build --prefix client',
      'node scripts/smoke-boot.js',
      'node scripts/run-ci-tests.js server',
      'npm run setup:db:test --prefix server',
      'npm run test:db:ci --prefix server',
    ]);
  });

  it('gives the browser stage the exact env CI\'s browser job sets', () => {
    const browser = resolvePlanStages(fullPlan, { baseSha: 'base' }).find((stage) => stage.name === 'browser suites');
    expect(browser.env).toEqual({
      CI_TEST_MODE: 'files',
      CI_TEST_FILES: JSON.stringify(BROWSER_SUITES.slice(0, 2)),
      PORTOS_BROWSER_TEST_PROFILE: 'smoke',
      PORTOS_REQUIRE_BROWSER_SUITES: '1',
      PORTOS_TEST_QUIET: '1',
      CI_BASE_SHA: 'base',
    });
  });

  it('hands both DB stages the pinned portos_test environment', () => {
    const dbStages = resolvePlanStages(fullPlan, { databaseEnv }).filter((stage) => stage.suite === 'db');
    expect(dbStages).toHaveLength(2);
    for (const stage of dbStages) {
      expect(stage.env).toBe(databaseEnv);
      expect(stage.npm).toContain('server');
    }
  });

  it('drops each skipped suite\'s stages and nothing else', () => {
    const names = (skip) => resolvePlanStages(fullPlan, { skip }).map((stage) => stage.suite);
    expect(names({ db: true })).not.toContain('db');
    expect(names({ browser: true })).not.toContain('browser');
    expect(names({ build: true })).not.toContain('build');
    expect(names({ smoke: true })).not.toContain('smoke');
    expect(names({ db: true, browser: true, build: true, smoke: true })).toEqual(['scan', 'importCase', 'hygiene', 'lint', 'actionlint', 'shellcheck', 'ruff', 'server', 'client']);
    expect(names({})).toEqual(['scan', 'importCase', 'hygiene', 'lint', 'actionlint', 'shellcheck', 'ruff', 'server', 'client', 'build', 'smoke', 'browser', 'db', 'db']);
  });

  it('runs the real native macOS probe and suite locally only on a selected Mac', () => {
    const plan = planWith({ macosNative: true });
    const stages = resolvePlanStages(plan, { platform: 'darwin' }).filter((stage) => stage.suite === 'macosNative');
    expect(stages.map(describeStageCommand)).toEqual([
      'python3 -I server/lib/darwinAgentSupervisor.py --probe',
      'npm test --prefix server -- --run lib/windowsAgentProcess.darwin.test.js',
    ]);
    expect(stages[1].env).toMatchObject({ PORTOS_TEST_MEMO: 'off', CI_SHARD: undefined });
    expect(uncoveredSuites(plan, { platform: 'darwin', downgraded: true })).toEqual([]);
    expect(resolvePlanStages(plan, { platform: 'linux' }).some(s => s.suite === 'macosNative')).toBe(false);
    expect(resolvePlanStages(planWith(), { platform: 'darwin' }).some(s => s.suite === 'macosNative')).toBe(false);
  });

  it('proves the macOS boundary for its supervisor and launcher alone', () => {
    for (const path of ['server/lib/windowsAgentProcess.js', 'server/lib/windowsAgentProcess.darwin.test.js', 'server/lib/darwinAgentSupervisor.py']) {
      expect(macosNativeAffected(['docs/README.md', path]), path).toBe(true);
    }
    for (const path of ['server/lib/windowsAgentSupervisor.ps1', 'server/lib/linuxAgentSupervisor.py', 'server/lib/bufferedSpawn.js']) {
      expect(macosNativeAffected([path]), path).toBe(false);
    }
  });

  it('plans no resource stage the planner did not select', () => {
    expect(resolvePlanStages(planWith(), { databaseEnv }).map((stage) => stage.suite)).toEqual(['scan', 'importCase', 'hygiene', 'server']);
  });
});

describe('uncoveredSuites', () => {
  const selected = planWith({ browser: { files: [BROWSER_SUITES[0]] }, db: true, build: true, smoke: true, native: true });
  // The jobs of the complete CI plan that no local machine runs.
  const CI_ONLY = [
    ['windows', 'a Windows runner has no local equivalent'],
    ['linuxContainment', 'needs a Linux host with bubblewrap namespaces'],
    ['supercolliderLive', 'needs a native Linux Docker engine on amd64 and arm64'],
    ['dockerContainmentLive', 'needs a real Docker engine and pulls the pinned Node image'],
  ];

  it('reports only the CI-only jobs when every selected suite can run', () => {
    expect(uncoveredSuites(selected, { prerequisites: { db: { ok: true }, browser: { ok: true } } }))
      .toEqual(CI_ONLY.map(([suite, reason]) => ({ suite, reason, remedy: UNCOVERED_SUITES[suite] })));
    expect(uncoveredSuites(planWith({ macosNative: true }), { platform: 'linux' }))
      .toEqual([{ suite: 'macosNative', reason: 'requires a real macOS launchd domain', remedy: UNCOVERED_SUITES.macosNative }]);
    expect(uncoveredSuites(planWith())).toEqual([]);
  });

  it('keeps a suite with CI for a flag, a downgraded full plan, or a failed probe — in that precedence', () => {
    const flagged = uncoveredSuites(selected, { options: { skipDb: true, skipBuild: true }, downgraded: true });
    expect(flagged.map(({ suite, reason }) => [suite, reason])).toEqual([
      ['build', 'skipped by --skip-build'],
      ['smoke', 'local focused mode; hosted CI determines coverage (opt in locally with --full)'],
      ['browser', 'local focused mode; hosted CI determines coverage (opt in locally with --full)'],
      ['db', 'skipped by --skip-db'],
      ...CI_ONLY,
    ]);
    const probed = uncoveredSuites(selected, {
      prerequisites: {
        db: { ok: false, reason: 'Postgres not reachable (ECONNREFUSED)' },
        browser: { ok: false, reason: 'missing ffmpeg' },
      },
    });
    expect(probed.map(({ suite, reason }) => [suite, reason])).toEqual([
      ['browser', 'prerequisite missing: missing ffmpeg'],
      ['db', 'prerequisite missing: Postgres not reachable (ECONNREFUSED)'],
      ...CI_ONLY,
    ]);
    expect(probed.find(({ suite }) => suite === 'db').remedy).toBe(UNCOVERED_SUITES.db);
  });

  it('reports a probe lifecycle failure apart from a missing prerequisite and keeps browser uncovered', () => {
    const probeFailed = uncoveredSuites(selected, {
      prerequisites: { browser: { ok: false, reason: 'Chrome with H.264 probe failed (teardown-failed)', category: 'probe-failed' } },
    }).find(({ suite }) => suite === 'browser');
    expect(probeFailed.reason).toBe('probe failed: Chrome with H.264 probe failed (teardown-failed)');
    expect(probeFailed.category).toBe('probe-failed');
    expect(probeFailed.remedy).not.toBe(UNCOVERED_SUITES.browser);
    expect(probeFailed.remedy).not.toMatch(/installed/);

    const missing = uncoveredSuites(selected, {
      prerequisites: { browser: { ok: false, reason: 'missing ffmpeg', category: 'missing' } },
    }).find(({ suite }) => suite === 'browser');
    expect(missing).toMatchObject({ reason: 'prerequisite missing: missing ffmpeg', category: 'missing', remedy: UNCOVERED_SUITES.browser });

    const skip = Object.fromEntries([probeFailed].map(({ suite }) => [suite, true]));
    expect(resolvePlanStages(selected, { skip }).some((stage) => stage.suite === 'browser')).toBe(false);
  });

  it('turns a failed probe into a skipped stage with the prerequisite diagnostic', () => {
    const prerequisites = { db: { ok: false, reason: 'Postgres not reachable (ECONNREFUSED)' } };
    const uncovered = uncoveredSuites(selected, { prerequisites, options: { skipBrowser: true, skipBuild: true, skipSmoke: true } });
    const skip = Object.fromEntries(uncovered.map(({ suite }) => [suite, true]));
    const stages = resolvePlanStages(selected, { skip });
    expect(stages.map((stage) => stage.suite)).toEqual(['scan', 'importCase', 'hygiene', 'server']);
    expect(uncovered.map(({ suite }) => suite)).toEqual(['build', 'smoke', 'browser', 'db', ...CI_ONLY.map(([suite]) => suite)]);
    expect(uncovered.find(({ suite }) => suite === 'db').reason).toBe('prerequisite missing: Postgres not reachable (ECONNREFUSED)');
  });
});

describe('workflow lint (actionlint) stage', () => {
  const workflowPlan = planWith({ lint: { mode: 'files', files: ['.github/workflows/ci.yml'] } });
  const available = { actionlint: { ok: true, bin: 'actionlint', version: '1.7.12' } };
  const missing = { actionlint: { ok: false, bin: 'actionlint', reason: 'no actionlint at PATH (need 1.7.12)' } };

  it('selects the stage only when the plan lints a workflow file or actionlint tooling', () => {
    expect(workflowLintSelected(workflowPlan)).toBe(true);
    for (const file of [
      'scripts/lib/actionlint.js',
      'scripts/install-actionlint.js',
      'scripts/run-actionlint.js',
      'scripts/fixtures/actionlint/runner-context-in-job-env.yml',
    ]) {
      const toolingPlan = planWith({ lint: { mode: 'files', files: [file] } });
      expect(workflowLintSelected(toolingPlan), file).toBe(true);
      expect(shellLintSelected(toolingPlan), file).toBe(false);
      expect(pythonLintSelected(toolingPlan), file).toBe(false);
      expect(uncoveredSuites(toolingPlan, { prerequisites: missing }), file).toEqual([{
        suite: 'actionlint', reason: 'prerequisite missing: no actionlint at PATH (need 1.7.12)', remedy: UNCOVERED_SUITES.actionlint,
      }]);
    }
    expect(workflowLintSelected(planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } }))).toBe(false);
    expect(workflowLintSelected(planWith({ lint: { mode: 'full', files: [] } }))).toBe(true);
  });

  it('runs actionlint with the same CI lint env as the client/server lint stage', () => {
    const stage = resolvePlanStages(workflowPlan, { skip: {} }).find((item) => item.suite === 'actionlint');
    expect(stage).toEqual({
      name: 'workflow lint (actionlint)', suite: 'actionlint', script: 'run-actionlint.js', args: [],
      env: { CI_LINT_MODE: 'files', CI_LINT_FILES: '[".github/workflows/ci.yml"]' },
    });
  });

  it('is reported as not covered, with no stage, when the pinned tool is unavailable', () => {
    const uncovered = uncoveredSuites(workflowPlan, { prerequisites: missing });
    expect(uncovered).toEqual([{
      suite: 'actionlint', reason: 'prerequisite missing: no actionlint at PATH (need 1.7.12)', remedy: UNCOVERED_SUITES.actionlint,
    }]);
    const stages = resolvePlanStages(workflowPlan, { skip: { actionlint: true } });
    expect(stages.map((stage) => stage.suite)).not.toContain('actionlint');
  });

  it('stays out of a JavaScript-only plan and under --skip-lint', () => {
    const jsPlan = planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } });
    expect(uncoveredSuites(jsPlan, { prerequisites: missing })).toEqual([]);
    expect(uncoveredSuites(workflowPlan, { options: { skipLint: true }, prerequisites: missing })).toEqual([]);
    expect(resolvePlanStages(workflowPlan, { skipLint: true }).map((stage) => stage.suite)).not.toContain('actionlint');
    expect(uncoveredSuites(workflowPlan, { prerequisites: available })).toEqual([]);
  });
});

describe('shell lint (shellcheck) stage', () => {
  const shellPlan = planWith({ lint: { mode: 'files', files: ['scripts/db.sh'] } });
  const available = { shellcheck: { ok: true, bin: 'shellcheck', version: '0.9.0' } };
  const missing = { shellcheck: { ok: false, bin: 'shellcheck', reason: 'no shellcheck at PATH' } };

  it('selects the stage only when the plan lints an eligible shell script or shellcheck tooling', () => {
    expect(shellLintSelected(shellPlan)).toBe(true);
    for (const file of [
      'scripts/lib/shellcheck.js',
      'scripts/lib/compositeActions.js',
      'scripts/run-shellcheck.js',
      'scripts/fixtures/shellcheck/unquoted-expansion.sh',
      'scripts/fixtures/shellcheck/unquoted-composite-action.yml',
    ]) {
      const toolingPlan = planWith({ lint: { mode: 'files', files: [file] } });
      expect(shellLintSelected(toolingPlan), file).toBe(true);
      expect(workflowLintSelected(toolingPlan), file).toBe(false);
      expect(pythonLintSelected(toolingPlan), file).toBe(false);
      expect(uncoveredSuites(toolingPlan, { prerequisites: missing }), file).toEqual([{
        suite: 'shellcheck', reason: 'prerequisite missing: no shellcheck at PATH', remedy: UNCOVERED_SUITES.shellcheck,
      }]);
    }
    expect(shellLintSelected(planWith({ lint: { mode: 'files', files: ['scripts/my-tool'] }, shellLint: true }))).toBe(true);
    expect(shellLintSelected(planWith({ lint: { mode: 'files', files: ['scripts/my-notes'] }, shellLint: false }))).toBe(false);
    expect(shellLintSelected(planWith({ lint: { mode: 'files', files: ['shell/ghostty.sh'] } }))).toBe(false);
    expect(shellLintSelected(planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } }))).toBe(false);
    expect(shellLintSelected(planWith({ lint: { mode: 'full', files: [] } }))).toBe(true);
  });

  it('runs shellcheck with the same CI lint env as the client/server lint stage', () => {
    const stage = resolvePlanStages(shellPlan, { skip: {} }).find((item) => item.suite === 'shellcheck');
    expect(stage).toEqual({
      name: 'shell lint (shellcheck)', suite: 'shellcheck', script: 'run-shellcheck.js', args: [],
      env: { CI_LINT_MODE: 'files', CI_LINT_FILES: '["scripts/db.sh"]' },
    });
    const extensionlessPlan = planWith({ lint: { mode: 'files', files: ['scripts/my-tool'] }, shellLint: true });
    const extensionlessStage = resolvePlanStages(extensionlessPlan, { skip: {} }).find((item) => item.suite === 'shellcheck');
    expect(extensionlessStage).toEqual({
      name: 'shell lint (shellcheck)', suite: 'shellcheck', script: 'run-shellcheck.js', args: [],
      env: { CI_LINT_MODE: 'files', CI_LINT_FILES: '["scripts/my-tool"]' },
    });
  });

  it('is reported as not covered, with no stage, when shellcheck is unavailable', () => {
    const uncovered = uncoveredSuites(shellPlan, { prerequisites: missing });
    expect(uncovered).toEqual([{
      suite: 'shellcheck', reason: 'prerequisite missing: no shellcheck at PATH', remedy: UNCOVERED_SUITES.shellcheck,
    }]);
    const stages = resolvePlanStages(shellPlan, { skip: { shellcheck: true } });
    expect(stages.map((stage) => stage.suite)).not.toContain('shellcheck');
  });

  it('hands the shellcheck version pregate already probed to the launcher, reusing the actionlint probe', () => {
    const viaActionlint = { actionlint: { ok: true, bin: 'actionlint', version: '1.7.12', shellcheckVersion: '0.12.0' } };
    const planned = planPregateStages(shellPlan, { options: DEFAULT_OPTIONS, downgraded: false }, viaActionlint);
    expect(planned.shellcheck).toEqual({ ok: true, bin: 'shellcheck', version: '0.12.0' });
    expect(planned.stages.find((stage) => stage.suite === 'shellcheck').env.PORTOS_PREGATE_SHELLCHECK_VERSION).toBe('0.12.0');
    const unknown = planPregateStages(shellPlan, { options: DEFAULT_OPTIONS, downgraded: false }, { actionlint: { ok: true, bin: 'actionlint', version: '1.7.12', shellcheckVersion: null } });
    expect(unknown.stages.find((stage) => stage.suite === 'shellcheck').env.PORTOS_PREGATE_SHELLCHECK_VERSION).toBe('');
  });

  it('passes PORTOS_PREGATE_SHELLCHECK_BIN when available and stays out of JS-only plans or --skip-lint', () => {
    const planned = planPregateStages(shellPlan, { options: DEFAULT_OPTIONS, downgraded: false }, available);
    expect(planned.stages.find((stage) => stage.suite === 'shellcheck')?.env.PORTOS_PREGATE_SHELLCHECK_BIN).toBe('shellcheck');
    const jsPlan = planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } });
    expect(uncoveredSuites(jsPlan, { prerequisites: missing })).toEqual([]);
    expect(uncoveredSuites(shellPlan, { options: { skipLint: true }, prerequisites: missing })).toEqual([]);
    expect(resolvePlanStages(shellPlan, { skipLint: true }).map((stage) => stage.suite)).not.toContain('shellcheck');
    expect(uncoveredSuites(shellPlan, { prerequisites: available })).toEqual([]);
  });
});

describe('python lint (ruff) stage', () => {
  const pythonPlan = planWith({ lint: { mode: 'files', files: ['scripts/ml/_runner_common.py'] } });
  const available = { ruff: { ok: true, bin: '/opt/pipx/bin/ruff', version: '0.17.6' } };
  const missing = { ruff: { ok: false, bin: 'ruff', reason: 'no ruff at PATH (need 0.17.6)' } };

  it('selects the stage only when the plan lints an eligible Python file, ruff.toml, or ruff tooling', () => {
    expect(pythonLintSelected(pythonPlan)).toBe(true);
    expect(pythonLintSelected(planWith({ lint: { mode: 'files', files: ['ruff.toml'] } }))).toBe(true);
    for (const file of [
      'scripts/lib/ruff.js',
      'scripts/install-ruff.js',
      'scripts/run-ruff.js',
      'scripts/fixtures/ruff/undefined-name.py',
    ]) {
      const toolingPlan = planWith({ lint: { mode: 'files', files: [file] } });
      expect(pythonLintSelected(toolingPlan), file).toBe(true);
      expect(workflowLintSelected(toolingPlan), file).toBe(false);
      expect(shellLintSelected(toolingPlan), file).toBe(false);
      expect(uncoveredSuites(toolingPlan, { prerequisites: missing }), file).toEqual([{
        suite: 'ruff', reason: 'prerequisite missing: no ruff at PATH (need 0.17.6)', remedy: UNCOVERED_SUITES.ruff,
      }]);
    }
    expect(pythonLintSelected(planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } }))).toBe(false);
    expect(pythonLintSelected(planWith({ lint: { mode: 'full', files: [] } }))).toBe(true);

    const sharedArchivePlan = planWith({ lint: { mode: 'files', files: ['scripts/lib/ciToolArchive.js'] } });
    expect(workflowLintSelected(sharedArchivePlan)).toBe(true);
    expect(pythonLintSelected(sharedArchivePlan)).toBe(true);
    expect(shellLintSelected(sharedArchivePlan)).toBe(false);
  });

  it('runs ruff with the same CI lint env as the client/server lint stage', () => {
    const stage = resolvePlanStages(pythonPlan, { skip: {} }).find((item) => item.suite === 'ruff');
    expect(stage).toEqual({
      name: 'python lint (ruff)', suite: 'ruff', script: 'run-ruff.js', args: [],
      env: { CI_LINT_MODE: 'files', CI_LINT_FILES: '["scripts/ml/_runner_common.py"]' },
    });
    const configPlan = planWith({ lint: { mode: 'files', files: ['ruff.toml'] } });
    const configStage = resolvePlanStages(configPlan, { skip: {} }).find((item) => item.suite === 'ruff');
    expect(configStage).toEqual({
      name: 'python lint (ruff)', suite: 'ruff', script: 'run-ruff.js', args: [],
      env: { CI_LINT_MODE: 'files', CI_LINT_FILES: '["ruff.toml"]' },
    });
  });

  it('is reported as not covered, with no stage, when the pinned ruff is unavailable', () => {
    const uncovered = uncoveredSuites(pythonPlan, { prerequisites: missing });
    expect(uncovered).toEqual([{
      suite: 'ruff', reason: 'prerequisite missing: no ruff at PATH (need 0.17.6)', remedy: UNCOVERED_SUITES.ruff,
    }]);
    const configUncovered = uncoveredSuites(planWith({ lint: { mode: 'files', files: ['ruff.toml'] } }), { prerequisites: missing });
    expect(configUncovered).toEqual([{
      suite: 'ruff', reason: 'prerequisite missing: no ruff at PATH (need 0.17.6)', remedy: UNCOVERED_SUITES.ruff,
    }]);
    const stages = resolvePlanStages(pythonPlan, { skip: { ruff: true } });
    expect(stages.map((stage) => stage.suite)).not.toContain('ruff');
  });

  it('passes PORTOS_PREGATE_RUFF_BIN when available and stays out of JS-only plans or --skip-lint', () => {
    const planned = planPregateStages(pythonPlan, { options: DEFAULT_OPTIONS, downgraded: false }, available);
    expect(planned.stages.find((stage) => stage.suite === 'ruff')?.env.PORTOS_PREGATE_RUFF_BIN).toBe('/opt/pipx/bin/ruff');
    const jsPlan = planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } });
    expect(uncoveredSuites(jsPlan, { prerequisites: missing })).toEqual([]);
    expect(uncoveredSuites(pythonPlan, { options: { skipLint: true }, prerequisites: missing })).toEqual([]);
    expect(resolvePlanStages(pythonPlan, { skipLint: true }).map((stage) => stage.suite)).not.toContain('ruff');
    expect(uncoveredSuites(pythonPlan, { prerequisites: available })).toEqual([]);
  });
});

describe('client/server lint (jsLintSelected) stage', () => {
  it.each([
    ['.github/workflows/ci.yml', false],
    ['scripts/db.sh', false],
    ['scripts/my-tool', false],
    ['scripts/ml/_runner_common.py', false],
    ['ruff.toml', false],
    ['client/src/App.jsx', true],
    ['server/lib/helper.js', true],
    ['scripts/lib/ruff.js', true],
    ['scripts/run-shellcheck.js', true],
    ['biome.rules.jsonc', true],
    ['client/biome.jsonc', true],
    ['server/biome.jsonc', true],
    ['lint-no-file-url-to-path-import-meta.grit', true],
    ['scripts/fixtures/biome/runtime-lint.mjs', true],
    ['scripts/check-ui-copy.js', true],
    ['server/lib/ui/copyGlossary.js', true],
  ])('evaluates jsLintSelected for %s as %s and gates the client/server lint stage', (file, expected) => {
    const plan = planWith({ lint: { mode: 'files', files: [file] }, shellLint: file === 'scripts/my-tool' });
    expect(jsLintSelected(plan)).toBe(expected);
    const suites = resolvePlanStages(plan, { skip: {} }).map((stage) => stage.suite);
    expect(suites.includes('lint')).toBe(expected);
  });

  it('selects client/server lint in full mode and skips it in skip mode', () => {
    expect(jsLintSelected(planWith({ lint: { mode: 'full', files: [] } }))).toBe(true);
    expect(jsLintSelected(planWith({ lint: { mode: 'skip', files: [] } }))).toBe(false);
    expect(resolvePlanStages(planWith({ lint: { mode: 'full', files: [] } }), { skip: {} }).map((stage) => stage.suite)).toContain('lint');
    expect(resolvePlanStages(planWith({ lint: { mode: 'skip', files: [] } }), { skip: {} }).map((stage) => stage.suite)).not.toContain('lint');
  });

  it('announces uncovered suites when no deferred stages remain after early stages pass', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const uncovered = [{
        suite: 'ruff',
        reason: 'prerequisite missing: no ruff at RUFF_BIN (need 0.17.6)',
        remedy: UNCOVERED_SUITES.ruff,
      }];
      const plan = planWith({ lint: { mode: 'files', files: ['ruff.toml'] } });
      const result = await runPregateStages(
        plan,
        { options: DEFAULT_OPTIONS, downgraded: false },
        { stages: [], uncovered },
        { owner: { signal: null }, initialHashError: null, repoRoot: process.cwd(), commonDir: process.cwd() },
      );
      expect(result.verdict).toBeNull();
      expect(result.uncovered).toEqual(uncovered);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('CI will also run: ruff'));

      logSpy.mockClear();
      await runPregateStages(
        plan,
        { options: DEFAULT_OPTIONS, downgraded: false },
        { stages: [], uncovered },
        { owner: { signal: 'SIGINT' }, initialHashError: null, repoRoot: process.cwd(), commonDir: process.cwd() },
      );
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });
});
