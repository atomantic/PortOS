import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getAlwaysRunTests, SERVER_SEED_OWNERS } from './ciPlanRules.js';
import { resolvePlanStages, uncoveredSuites, workflowLintSelected } from './pregateStages.js';
import { OVERFLOW_RUN_LIMIT, PAGE_OWNER_CAP, RELATED_SUITE_CAP, SECOND_HOP_RUN_CAP } from './nearestTests.js';
import { downgradeFullPlan, focusedLocalPlan } from './pregateFocusedPlan.js';

import { planWith, usePregateFixture } from './pregateTestFixtures.js';

describe('downgradeFullPlan', () => {
  it('replaces the full suite with the tracked always-run guards', () => {
    const serverGuards = getAlwaysRunTests().slice(0, 3);
    const clientGuards = [
      'client/src/components/ui/fooPanel.guard.test.jsx',
      'client/src/test/guards/a11y.guard.test.js',
      'client/src/test/guards/ui.guard.test.js',
    ];
    // A convention-sounding name without the suffix is not a tree guard.
    const tracked = [...serverGuards, ...clientGuards,
      'client/src/App.test.jsx', 'client/src/fooConventions.js', 'client/src/fooConventions.test.js',
      'server/fooConventions.test.js',
    ];
    const downgraded = downgradeFullPlan(planWith({ full: true }), tracked);
    expect(downgraded.full).toBe(false);
    expect(downgraded.server).toEqual({ mode: 'files', files: serverGuards });
    expect(downgraded.client).toEqual({ mode: 'files', files: clientGuards });
    const stages = resolvePlanStages(downgraded);
    expect(stages.map((stage) => stage.name)).toContain('client tests');
    expect(stages.find((stage) => stage.name === 'client tests').env).toMatchObject({
      CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(clientGuards),
    });
  });

  it('drops a guard this checkout does not track, so Vitest is never given a missing path', () => {
    // A fork that deleted a guard, or a branch predating one, still has it in
    // getAlwaysRunTests(); passing that path to Vitest is an error, not a skip.
    const downgraded = downgradeFullPlan(planWith({ full: true }), []);
    expect(downgraded.server.files).toEqual([]);
  });

  it('keeps structural guards selected by a large diff when downgrading a full plan', () => {
    const tracked = [...getAlwaysRunTests(), 'server/lib/socketEventInventory.test.js'];
    const changedFiles = Array.from({ length: 31 }, (_, index) => `server/lib/module-${index}.js`);
    const downgraded = downgradeFullPlan(planWith({ full: true }), tracked, changedFiles);

    expect(downgraded.server.files).toContain('server/lib/socketEventInventory.test.js');
  });

  it('selects server/services/bootstrap.test.js for bootstrap phase edits when tracked', async () => {
    const tracked = [
      'server/services/bootstrap.test.js',
      'server/services/bootstrap/schedulersPhase.js',
      'server/services/auth.js',
    ];
    const downgraded = downgradeFullPlan(planWith({ full: false }), tracked, ['server/services/bootstrap/schedulersPhase.js']);
    expect(downgraded.server.files).toContain('server/services/bootstrap.test.js');

    const local = await focusedLocalPlan(planWith({ full: false }), tracked, ['server/services/bootstrap/schedulersPhase.js'], () => null);
    expect(local.server.files).toContain('server/services/bootstrap.test.js');

    const missingTest = downgradeFullPlan(
      planWith({ full: false }),
      ['server/services/bootstrap/schedulersPhase.js'],
      ['server/services/bootstrap/schedulersPhase.js'],
    );
    expect(missingTest.server.files).not.toContain('server/services/bootstrap.test.js');

    const unrelated = downgradeFullPlan(planWith({ full: false }), tracked, ['server/services/auth.js']);
    expect(unrelated.server.files).not.toContain('server/services/bootstrap.test.js');
  });

  it('retains FIXTURE_OWNERS suites for runtime manifests and Python lockfiles when tracked', () => {
    const runtimeOwners = ['scripts/trusted-rebuilds.test.js', 'server/services/messageBridges/bridgeSdk.test.js'];
    const lockOwners = [
      'server/lib/pythonLockProfiles.test.js',
      'server/lib/pythonSetup.install.test.js',
      'server/services/voice/aukRuntime.test.js',
    ];
    const runtimePlan = downgradeFullPlan(
      planWith({ full: false }),
      ['server/runtimes/vivix-live/package.json', ...runtimeOwners],
      ['server/runtimes/vivix-live/package.json'],
    );
    expect(runtimePlan.server.files).toEqual(expect.arrayContaining(runtimeOwners));

    // Missing or deleted owner paths must not be passed to Vitest.
    const partialRuntime = downgradeFullPlan(
      planWith({ full: false }),
      ['server/runtimes/vivix-live/package.json', runtimeOwners[0]],
      ['server/runtimes/vivix-live/package.json'],
    );
    expect(partialRuntime.server.files).toContain(runtimeOwners[0]);
    expect(partialRuntime.server.files).not.toContain(runtimeOwners[1]);

    const lockPlan = downgradeFullPlan(
      planWith({ full: false }),
      ['scripts/ml/requirements/requirements-auk-mlx.lock.txt', ...lockOwners],
      ['scripts/ml/requirements/requirements-auk-mlx.lock.txt'],
    );
    expect(lockPlan.server.files).toEqual(expect.arrayContaining(lockOwners));
  });

  it('retains all SERVER_SEED_OWNERS suites for providers.json and prompt seeds when tracked', () => {
    const providerOwners = SERVER_SEED_OWNERS.find(({ re }) => re.test('data.reference/providers.json')).tests;
    const promptOwners = SERVER_SEED_OWNERS.find(({ re }) => re.test('data.reference/prompts/sample.json')).tests;

    const providersPlan = downgradeFullPlan(
      planWith({ full: false }),
      ['data.reference/providers.json', ...providerOwners],
      ['data.reference/providers.json'],
    );
    expect(providersPlan.server.files).toEqual(expect.arrayContaining(providerOwners));
    expect(providersPlan.server.files).toHaveLength(providerOwners.length);

    const promptPlan = downgradeFullPlan(
      planWith({ full: false }),
      ['data.reference/prompts/sample.json', ...promptOwners],
      ['data.reference/prompts/sample.json'],
    );
    expect(promptPlan.server.files).toEqual(expect.arrayContaining(promptOwners));
  });
});

describe('downgradeFullPlan scoped plans', () => {
  const tracked = [
    'client/src/test/guards/a11y.guard.test.js',
    'client/src/test/guards/ui.guard.test.js',
    'client/src/App.jsx',
    'server/lib/foo.js',
  ];
  const scoped = (lint) => planWith({ full: false, lint });

  it('keeps a scoped plan lint, skips client guards and no actionlint on a server-only diff', () => {
    const lint = { mode: 'files', files: ['server/lib/foo.js'] };
    const downgraded = downgradeFullPlan(scoped(lint), tracked, ['server/lib/foo.js']);
    expect(downgraded.lint).toEqual(lint);
    expect(downgraded.client).toEqual({ mode: 'skip', files: [] });
    expect(workflowLintSelected(downgraded)).toBe(false);
  });

  it('keeps a skipped lint on a docs-only diff', () => {
    const downgraded = downgradeFullPlan(scoped({ mode: 'skip', files: [] }), tracked, ['docs/README.md']);
    expect(downgraded.lint.mode).toBe('skip');
    expect(downgraded.client.mode).toBe('skip');
  });

  it('adds the client guards when a client source changed', () => {
    const downgraded = downgradeFullPlan(scoped({ mode: 'files', files: ['client/src/App.jsx'] }), tracked, ['client/src/App.jsx']);
    expect(downgraded.client.files).toEqual(expect.arrayContaining([
      'client/src/test/guards/a11y.guard.test.js', 'client/src/test/guards/ui.guard.test.js',
    ]));
  });

  it.each([
    'client/src/index.css',
    'client/src/styles/tokens.css',
    'client/src/styles/themes/day.css',
    'client/src/styles/themes/wizardry.css',
  ])('adds both client guards when only %s changed', (cssPath) => {
    const downgraded = downgradeFullPlan(scoped({ mode: 'skip', files: [] }), [...tracked, cssPath], [cssPath]);
    expect(downgraded.client.mode).toBe('files');
    expect(downgraded.client.files).toEqual(expect.arrayContaining([
      'client/src/test/guards/a11y.guard.test.js', 'client/src/test/guards/ui.guard.test.js',
    ]));
  });

  it('still lints everything and runs client guards for a full plan', () => {
    const downgraded = downgradeFullPlan(planWith({ full: true }), tracked, []);
    expect(downgraded.lint).toEqual({ mode: 'full', files: [] });
    expect(downgraded.client.files.length).toBeGreaterThan(0);
    expect(workflowLintSelected(downgraded)).toBe(true);
  });
});

describe('focused local policy', () => {
  it('adds focused tests to the supplied guard plan without changing its original scopes', async () => {
    const guard = 'server/test/guards/existing.guard.test.js';
    const edited = 'server/lib/edited.test.js';
    const plan = planWith();
    const guardPlan = downgradeFullPlan(plan, [guard]);

    const local = await focusedLocalPlan(plan, [edited], [edited], () => null, { basePlan: { ...guardPlan } });

    expect(local.server.files).toEqual([guard, edited]);
    expect(guardPlan.server.files).toEqual([guard]);
  });

  it('runs direct behavior owners and edited unit tests without transitive or resource suites', async () => {
    const tracked = ['server/lib/a.js', 'server/lib/a.test.js', 'server/lib/unrelated.test.js', 'server/lib/a.db.test.js', 'server/lib/a.browser.test.js', 'client/src/Card.jsx', 'client/src/Card.test.jsx', 'scripts/tool.test.js', 'server/services/htmlComposition/index.test.js'];
    const changed = ['server/lib/a.js', 'client/src/Card.jsx', 'scripts/tool.test.js', 'server/lib/a.db.test.js', 'server/lib/a.browser.test.js', 'docs/README.md', 'server/services/htmlComposition/index.test.js'];
    const local = await focusedLocalPlan(planWith({ browser: { files: ['server/services/htmlComposition/index.test.js'] }, server: { mode: 'files', files: ['server/lib/unrelated.test.js'] } }), tracked, changed);
    expect(local.server).toEqual({ mode: 'files', files: ['server/lib/a.test.js', 'scripts/tool.test.js'] });
    expect(local.client.files).toContain('client/src/Card.test.jsx');
    expect(resolvePlanStages(local, { skip: { db: true, browser: true, build: true, smoke: true } }).every(stage => !['db', 'browser', 'build', 'smoke'].includes(stage.suite))).toBe(true);
  });

  it('selects both client guards for CSS-only diffs and skips them for server-only and docs-only diffs', async () => {
    const clientGuards = [
      'client/src/test/guards/a11y.guard.test.js',
      'client/src/test/guards/ui.guard.test.js',
    ];
    const tracked = [
      ...clientGuards,
      'client/src/index.css',
      'client/src/styles/tokens.css',
      'client/src/styles/themes/day.css',
      'client/src/styles/themes/wizardry.css',
      'server/lib/foo.js',
      'docs/README.md',
    ];
    for (const cssPath of [
      'client/src/index.css',
      'client/src/styles/tokens.css',
      'client/src/styles/themes/day.css',
      'client/src/styles/themes/wizardry.css',
    ]) {
      const local = await focusedLocalPlan(planWith({ full: false }), tracked, [cssPath], () => null);
      expect(local.client.mode, cssPath).toBe('files');
      expect(local.client.files, cssPath).toEqual(expect.arrayContaining(clientGuards));
    }

    for (const nonClientPath of ['server/lib/foo.js', 'docs/README.md']) {
      const local = await focusedLocalPlan(planWith({ full: false }), tracked, [nonClientPath], () => null);
      expect(local.client, nonClientPath).toEqual({ mode: 'skip', files: [] });
    }
  });
});

describe('focused local policy: referencing suites within two import hops', () => {
  const plan = () => planWith({ server: { mode: 'files', files: [] } });
  const reader = files => path => files[path] ?? null;
  const plant = (files, extraTracked = []) => ({ tracked: [...new Set([...Object.keys(files), ...extraTracked])], read: reader(files) });

  it('bounds concurrent reads and preserves selection when reads finish out of order', async () => {
    const files = {
      'server/lib/source.js': '',
      'server/lib/mid.js': "import './source.js';",
      'config.json': '{}',
      ...Object.fromEntries(Array.from({ length: 70 }, (_, index) => [
        `server/lib/reader-${String(index).padStart(2, '0')}.test.js`,
        index % 3 === 0 ? "import './mid.js';" : "readFileSync('config.json');",
      ])),
    };
    const { tracked, read } = plant(files);
    const changed = ['server/lib/source.js', 'config.json'];
    const ordered = await focusedLocalPlan(plan(), tracked, changed, read);
    const reads = new Map();
    let active = 0;
    let peak = 0;
    const unordered = await focusedLocalPlan(plan(), tracked, changed, async path => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, path.endsWith('0.test.js') ? 10 : 1));
      active -= 1;
      return read(path);
    });

    expect(peak).toBe(32);
    expect([...reads.values()].every(count => count === 1)).toBe(true);
    expect(unordered).toEqual(ordered);
  });

  it('selects a differently named suite that mocks or imports a changed source, but not an unresolved or lookalike one', async () => {
    const files = {
      'server/routes/x.test.js': "vi.mock('../services/x.js', () => ({}));",
      'server/routes/lazy.test.js': "const m = await import('../services/x');",
      'server/routes/direct.test.js': "import { a } from '../services/x.js';",
      'server/routes/unresolved.test.js': "import { r } from './routeUsingX.js';",
      'server/routes/lookalike.test.js': "import { a } from '../other/x.js';",
    };
    const { tracked, read } = plant(files, ['server/services/x.js', 'server/other/x.js']);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files.sort()).toEqual(['server/routes/direct.test.js', 'server/routes/lazy.test.js', 'server/routes/x.test.js']);
    expect(local.relatedOverflow).toEqual([]);
  });

  it('hands a structural guard check to its runner, never to Vitest directly (#16996)', async () => {
    const runner = 'client/src/test/guards/a11y.guard.test.js';
    const files = {
      'client/src/lib/x.js': 'export const x = 1;',
      'client/src/test/guards/a11y/reader.test.js': "import { x } from '../../../lib/x.js';",
      'client/src/test/guards/a11y/edited.test.js': 'export {};',
      [runner]: 'export {};',
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['client/src/lib/x.js', 'client/src/test/guards/a11y/edited.test.js'], read);
    expect(local.client.files).toContain(runner);
    expect(local.client.files.filter(path => path.startsWith('client/src/test/guards/a11y/'))).toEqual([]);
  });

  // The two pre-fix heads from #16863 whose failing suite sits two imports from the edit.
  it.each([
    ['server/lib/dispatchLabels.js', 'server/lib/quota/quotaBurnPresets.js', 'server/lib/quota/quotaBurnPresets.test.js', "import { LABELS } from '../dispatchLabels.js';", "import { presets } from './quotaBurnPresets.js';"],
    ['server/services/promptSections/prAttribution.js', 'server/services/agent/agentPromptBuilder.js', 'server/services/cos/cosTaskClaimWork.composition.test.js', "import { attribution } from '../promptSections/prAttribution.js';", "import { buildAgentPrompt } from '../agent/agentPromptBuilder.js';"],
  ])('selects the suite two hops from %s through %s', async (source, importer, test, importerText, testText) => {
    const files = { [source]: 'export const x = 1;', [importer]: importerText, [test]: testText };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, [source], read);
    expect(local.server.files).toContain(test);
    expect(local.relatedOverflow).toEqual([]);
  });

  it('follows a non-test helper that mocks or lazily imports the source, and stops at the second hop', async () => {
    const files = {
      'server/lib/a.js': '',
      'server/lib/viaLazy.js': "export const load = () => import('./a.js');",
      'server/lib/viaMock.js': "vi.mock('./a.js');",
      'server/lib/hop3.js': "import { load } from './viaLazy.js';",
      'server/lib/lazy.test.js': "import { load } from './viaLazy.js';",
      'server/lib/mock.test.js': "import './viaMock.js';",
      'server/lib/deep.test.js': "import './hop3.js';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/lib/a.js'], read);
    expect(local.server.files.sort()).toEqual(['server/lib/lazy.test.js', 'server/lib/mock.test.js']);
  });

  it('follows a directory import of a changed index module at both hops', async () => {
    const files = {
      'client/src/components/micrographics/index.js': '',
      'client/src/components/Widget.jsx': "import { Spark } from './micrographics';",
      'client/src/components/Widget.test.jsx': "import Widget from './Widget.jsx';",
      'client/src/components/micrographics/Sub.jsx': "import { Spark } from '.';",
      'client/src/components/micrographics/Sub.test.jsx': "import Sub from './Sub.jsx';",
      'client/src/components/direct.test.jsx': "import { Spark } from './micrographics';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['client/src/components/micrographics/index.js'], read);
    expect(local.client.files.sort()).toEqual(['client/src/components/Widget.test.jsx', 'client/src/components/direct.test.jsx', 'client/src/components/micrographics/Sub.test.jsx']);
  });

  it('leaves a heavy suite out of the second hop but keeps it when it references the source directly', async () => {
    const files = {
      'scripts/lib/tool.js': '',
      'scripts/lib/toolUser.js': "import './tool.js';",
      'scripts/run-ci-tests.test.js': "import './lib/toolUser.js';",
      'scripts/ci-test-plan.test.js': "import './lib/toolUser.js';",
      'scripts/lib/toolUser.test.js': "import './toolUser.js';",
    };
    const { tracked, read } = plant(files);
    expect((await focusedLocalPlan(plan(), tracked, ['scripts/lib/tool.js'], read)).server.files).toEqual(['scripts/lib/toolUser.test.js']);
    const direct = { ...files, 'scripts/run-ci-tests.test.js': "import './lib/tool.js';" };
    const withDirect = plant(direct);
    expect((await focusedLocalPlan(plan(), withDirect.tracked, ['scripts/lib/tool.js'], withDirect.read)).server.files.sort())
      .toEqual(['scripts/lib/toolUser.test.js', 'scripts/run-ci-tests.test.js']);
  });

  it('does not count a suite already selected for another reason against the second hop', async () => {
    const files = {
      'server/lib/a.js': '',
      'server/lib/mid.js': "import './a.js';",
      'server/lib/both.test.js': "import './a.js'; import './mid.js';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/lib/a.js'], read);
    expect(local.server.files).toEqual(['server/lib/both.test.js']);
    expect(local.relatedOverflow).toEqual([]);
  });

  it('caps suites per changed source and reports the overflow as skipped', async () => {
    const files = Object.fromEntries(Array.from({ length: RELATED_SUITE_CAP + OVERFLOW_RUN_LIMIT + 1 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"]));
    const { tracked, read } = plant(files, ['server/services/x.js']);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
    expect(local.relatedOverflow).toEqual([{ source: 'server/services/x.js', count: OVERFLOW_RUN_LIMIT + 1, hop: 1 }]);
    const skipped = uncoveredSuites(local);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ suite: 'related tests' });
    expect(skipped[0].reason).toContain('31 suite(s) referencing server/services/x.js');
  });

  it('runs every suite the caps left out when there are at most OVERFLOW_RUN_LIMIT of them (#25555)', async () => {
    const files = Object.fromEntries(Array.from({ length: RELATED_SUITE_CAP + OVERFLOW_RUN_LIMIT }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"]));
    const { tracked, read } = plant(files, ['server/services/x.js']);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP + OVERFLOW_RUN_LIMIT);
    expect(local.relatedOverflow).toEqual([]);
  });

  it('selects the suites of the pages a client change reaches, at any depth, unless it reaches too many (#25555)', async () => {
    const files = {
      'client/src/components/reel/Deep.jsx': '',
      'client/src/components/reel/Mid.jsx': "import Deep from './Deep';",
      'client/src/components/reel/Outer.jsx': "import Mid from './Mid';",
      'client/src/pages/Reel.jsx': "const Outer = lazy(() => import('../components/reel/Outer'));",
      'client/src/pages/Reel.shot.test.jsx': 'export {};',
      'client/src/pages/Reel.test.jsx': 'export {};',
      'client/src/pages/Reel.browser.test.js': 'export {};',
      'client/src/pages/ReelStock.jsx': '',
      'client/src/pages/ReelStock.test.jsx': 'export {};',
      'client/src/components/ui/Button.jsx': '',
      ...Object.fromEntries(Array.from({ length: PAGE_OWNER_CAP + 1 }, (_, i) => [`client/src/pages/P${i}.jsx`, "import B from '../components/ui/Button';"])),
      ...Object.fromEntries(Array.from({ length: PAGE_OWNER_CAP + 1 }, (_, i) => [`client/src/pages/P${i}.test.jsx`, 'export {};'])),
    };
    const { tracked, read } = plant(files);
    const reel = await focusedLocalPlan(plan(), tracked, ['client/src/components/reel/Deep.jsx'], read);
    expect(reel.client.files.sort()).toEqual(['client/src/pages/Reel.shot.test.jsx', 'client/src/pages/Reel.test.jsx']);
    expect(reel.clientBrowser).toEqual({ edited: [], related: ['client/src/pages/Reel.browser.test.js'] });
    const shared = await focusedLocalPlan(plan(), tracked, ['client/src/components/ui/Button.jsx'], read);
    expect(shared.client.files).toEqual([]);
    // A shared component beside it changes nothing for the component one page owns.
    const both = await focusedLocalPlan(plan(), tracked, ['client/src/components/reel/Deep.jsx', 'client/src/components/ui/Button.jsx'], read);
    expect(both.client.files.sort()).toEqual(['client/src/pages/Reel.shot.test.jsx', 'client/src/pages/Reel.test.jsx']);
    expect(both.clientBrowser.related).toEqual(['client/src/pages/Reel.browser.test.js']);
  });

  it('lists a same-stem client browser suite and separates an edited one (#25554)', async () => {
    const files = {
      'client/src/pages/MoodBoardDetail.jsx': '',
      'client/src/pages/MoodBoardDetail.browser.test.js': 'export {};',
      'client/src/pages/Other.browser.test.js': 'export {};',
    };
    const { tracked, read } = plant(files);
    const source = await focusedLocalPlan(plan(), tracked, ['client/src/pages/MoodBoardDetail.jsx'], read);
    expect(source.clientBrowser).toEqual({ edited: [], related: ['client/src/pages/MoodBoardDetail.browser.test.js'] });
    const [skipped] = uncoveredSuites(source);
    expect(skipped).toMatchObject({ suite: 'client browser suites' });
    expect(skipped.remedy).toContain('cd client && PORTOS_TEST_MEMO=off npx --no-install vitest run --configLoader native src/pages/MoodBoardDetail.browser.test.js');
    const edited = await focusedLocalPlan(plan(), tracked, ['client/src/pages/Other.browser.test.js'], read);
    expect(edited.clientBrowser).toEqual({ edited: ['client/src/pages/Other.browser.test.js'], related: [] });
    expect(edited.client.files).toEqual([]);
  });

  it('selects cross-page client browser suites mounting a changed page or page-owned component via /src/ imports', async () => {
    const sharedPages = Array.from({ length: PAGE_OWNER_CAP + 1 }, (_, i) => `client/src/pages/Shared${i}.jsx`);
    const files = {
      'client/src/components/film/shell/FilmDraftActions.jsx': '',
      'client/src/pages/Film.jsx': "import FilmDraftActions from '../components/film/shell/FilmDraftActions';",
      'client/src/pages/Settings.jsx': '',
      'client/src/lib/router/index.js': '',
      ...Object.fromEntries(sharedPages.map((page) => [page, "import { Link } from '../lib/router';"])),
      'client/src/components/ui/dock/DockWorkspace.browser.test.js': [
        "import { MemoryRouter } from '/src/lib/router/index.js';",
        "import Film from '/src/pages/Film.jsx';",
      ].join('\n'),
      'client/src/lib/router/navigation.browser.test.js': [
        "import { createBrowserRouter } from '/src/lib/router/index.js';",
        "await import('/src/pages/Settings.jsx');",
      ].join('\n'),
    };
    const { tracked, read } = plant(files);

    const filmComponent = await focusedLocalPlan(plan(), tracked, ['client/src/components/film/shell/FilmDraftActions.jsx'], read);
    expect(filmComponent.clientBrowser).toEqual({ edited: [], related: ['client/src/components/ui/dock/DockWorkspace.browser.test.js'] });
    expect(uncoveredSuites(filmComponent)).toContainEqual(expect.objectContaining({ suite: 'client browser suites' }));

    const settingsPage = await focusedLocalPlan(plan(), tracked, ['client/src/pages/Settings.jsx'], read);
    expect(settingsPage.clientBrowser).toEqual({ edited: [], related: ['client/src/lib/router/navigation.browser.test.js'] });

    const sharedRouter = await focusedLocalPlan(plan(), tracked, ['client/src/lib/router/index.js'], read);
    expect(sharedRouter.clientBrowser).toEqual({ edited: [], related: [] });
  });

  it('caps the second hop per source, ranks the importer\'s own suite first and reports the overflow', async () => {
    const files = {
      'server/lib/a.js': '',
      'server/lib/mid.js': "import './a.js';",
      ...Object.fromEntries(Array.from({ length: RELATED_SUITE_CAP + OVERFLOW_RUN_LIMIT }, (_, i) => [`server/aaa/s${String(i).padStart(2, '0')}.test.js`, "import '../lib/mid.js';"])),
      'server/lib/mid.test.js': "import './mid.js';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/lib/a.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
    expect(local.server.files).toContain('server/lib/mid.test.js');
    expect(local.relatedOverflow).toEqual([{ source: 'server/lib/a.js', count: OVERFLOW_RUN_LIMIT + 1, hop: 2 }]);
    const [skipped] = uncoveredSuites(local);
    expect(skipped.reason).toContain('31 suite(s) two imports away from server/lib/a.js');
  });

  it('keeps a suite that factory-mocks a module the changed source imports when the first-hop cap bites', async () => {
    const files = {
      'server/services/x.js': "import { store } from '../lib/fileUtils.js';",
      'server/lib/fileUtils.js': '',
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"])),
    };
    files['server/routes/s59.test.js'] = "vi.mock('../services/x.js');\nvi.mock('../lib/fileUtils.js', () => ({ readJSONFile: vi.fn() }));";
    files['server/routes/s58.test.js'] = "vi.mock('../services/x.js');\nvi.mock('../lib/fileUtils.js');";
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
    expect(local.server.files).toContain('server/routes/s59.test.js');
    expect(local.server.files).not.toContain('server/routes/s58.test.js');
    expect(local.relatedOverflow).toEqual([{ source: 'server/services/x.js', count: 60 - RELATED_SUITE_CAP, hop: 1 }]);
  });

  it('does not rank a passthrough factory (importOriginal spread) as a load-breaking mock', async () => {
    const files = {
      'server/services/x.js': "import { store } from '../lib/fileUtils.js';",
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"])),
    };
    files['server/routes/s59.test.js'] = "vi.mock('../services/x.js');\nvi.mock('../lib/fileUtils.js', async (importOriginal) => ({ ...(await importOriginal()), readJSONFile: vi.fn() }));";
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).not.toContain('server/routes/s59.test.js');
  });

  it('bounds a sealed factory at the next mock call of any shape, so a later passthrough does not hide it', async () => {
    const files = {
      'server/services/x.js': "import { store } from '../lib/fileUtils.js';",
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"])),
    };
    files['server/routes/s59.test.js'] = "vi.mock('../services/x.js');\nvi.mock('../lib/fileUtils.js', () => ({ readJSONFile: vi.fn() }));\nvi.mock(import('../lib/other.js'), async (importOriginal) => ({ ...(await importOriginal()) }));";
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).toContain('server/routes/s59.test.js');
  });

  it('ranks same-directory suites after factory mocks and before the rest', async () => {
    const files = {
      'server/services/x.js': "import { store } from '../lib/fileUtils.js';",
      'server/services/x.test.js': "import './x.js';",
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"])),
      'server/services/zzNeighbor.test.js': "vi.mock('./x.js');",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP + 1);
    expect(local.server.files).toContain('server/services/zzNeighbor.test.js');
  });

  it('selects a suite two imports away that mocks a shared module with a factory ahead of unrelated second-hop suites (#22473)', async () => {
    const files = {
      'server/services/github.js': "import { createCachedStore } from '../lib/fileUtils.js';",
      'server/services/jobs.js': "import './github.js';",
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`server/aaa/s${String(i).padStart(2, '0')}.test.js`, "import '../services/jobs.js';"])),
      'server/zzz/jobs.test.js': "vi.mock('../lib/fileUtils.js', () => ({ readJSONFile: vi.fn() }));\nimport '../services/jobs.js';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/github.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
    expect(local.server.files.length).toBeLessThanOrEqual(SECOND_HOP_RUN_CAP);
    expect(local.server.files).toContain('server/zzz/jobs.test.js');
    expect(local.relatedOverflow).toEqual([{ source: 'server/services/github.js', count: 60 + 1 - RELATED_SUITE_CAP, hop: 2 }]);
  });

  it('names the command that runs the dropped suites from the owning workspace', async () => {
    const overflow = [
      { source: 'server/services/x.js', count: 2, hop: 1 },
      { source: 'scripts/lib/tool.js', count: 1, hop: 2 },
      { source: 'client/src/a.js', count: 1, hop: 1 },
    ];
    const remedies = uncoveredSuites({ ...plan(), relatedOverflow: overflow }).map(entry => entry.remedy);
    expect(remedies[0]).toContain('cd server && PORTOS_TEST_MEMO=off npx --no-install vitest related --run --configLoader native services/x.js');
    expect(remedies[1]).toContain('cd server && PORTOS_TEST_MEMO=off npx --no-install vitest related --run --configLoader native ../scripts/lib/tool.js');
    expect(remedies[2]).toContain('cd client && PORTOS_TEST_MEMO=off npx --no-install vitest related --run --configLoader native src/a.js');
  });

  it('caps the second hop per run across sources and never displaces a first-hop suite', async () => {
    const sources = Array.from({ length: 4 }, (_, i) => `server/lib/src${i}.js`);
    const files = {};
    for (const [i, source] of sources.entries()) {
      files[source] = '';
      files[`server/lib/mid${i}.js`] = `import './src${i}.js';`;
      for (let n = 0; n < RELATED_SUITE_CAP; n += 1) files[`server/hop2/${i}/t${String(n).padStart(2, '0')}.test.js`] = `import '../../lib/mid${i}.js';`;
    }
    files['server/hop1/direct.test.js'] = "import '../lib/src3.js';";
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, sources, read);
    const added = local.server.files.filter(file => file.startsWith('server/hop2/'));
    expect(local.server.files).toContain('server/hop1/direct.test.js');
    expect(added).toHaveLength(SECOND_HOP_RUN_CAP);
    expect(local.relatedOverflow.every(entry => entry.hop === 2)).toBe(true);
    expect(local.relatedOverflow.reduce((sum, entry) => sum + entry.count, 0)).toBe(4 * RELATED_SUITE_CAP - SECOND_HOP_RUN_CAP);
    expect(uncoveredSuites(local).every(entry => entry.reason.includes('-per-run caps'))).toBe(true);
  });

  describe('suites that read a changed non-module file as text', () => {
    it('selects the suite reading package.json and setup.ps1 through a joined path, but not a lookalike or an import-only suite', async () => {
      const files = {
        'scripts/checkNpmVersion.test.js': "const readJson = rel => JSON.parse(readFileSync(join(REPO_ROOT, rel)));\nreadJson('package.json');\nreadFileSync(join(ROOT, \"setup.ps1\"));",
        'scripts/lookalike.test.js': "readFileSync(join(ROOT, 'package.json.bak')); // setup.ps1 in a comment, unquoted",
        'scripts/imports.test.js': "import './lib/tool.js';",
        'server/lib/viaName.test.js': 'readFileSync(`package.json`);',
      };
      const { tracked, read } = plant(files, ['package.json', 'setup.ps1']);
      const local = await focusedLocalPlan(plan(), tracked, ['package.json', 'setup.ps1'], read);
      expect(local.server.files.sort()).toEqual(['scripts/checkNpmVersion.test.js', 'server/lib/viaName.test.js']);
      expect(local.relatedOverflow).toEqual([]);
    });

    it('ignores an untracked or deleted changed file and a heavy suite', async () => {
      const files = { 'scripts/gone.test.js': "readFileSync('gone.json')", 'scripts/pregate.test.js': "readFileSync('package.json')" };
      const { tracked, read } = plant(files, ['package.json']);
      expect((await focusedLocalPlan(plan(), tracked, ['gone.json'], read)).server.files).toEqual([]);
      expect((await focusedLocalPlan(plan(), tracked, ['package.json'], read)).server.files).not.toContain('scripts/pregate.test.js');
    });

    it('caps readers per changed file, prefers suites spelling more changed files, and reports the overflow', async () => {
      const files = Object.fromEntries(Array.from({ length: RELATED_SUITE_CAP + OVERFLOW_RUN_LIMIT },(_, i) => [`server/lib/a${String(i).padStart(2, '0')}.test.js`, "readFileSync('package.json')"]));
      files['server/lib/zz.test.js'] = "readFileSync('package.json'); readFileSync('setup.ps1');";
      const { tracked, read } = plant(files, ['package.json', 'setup.ps1']);
      const local = await focusedLocalPlan(plan(), tracked, ['package.json', 'setup.ps1'], read);
      expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
      expect(local.server.files).toContain('server/lib/zz.test.js');
      expect(local.relatedOverflow).toEqual([{ source: 'package.json', count: OVERFLOW_RUN_LIMIT + 1, hop: 'text' }]);
      const [skipped] = uncoveredSuites(local);
      expect(skipped).toMatchObject({ suite: 'related tests' });
      expect(skipped.reason).toContain('31 suite(s) reading package.json as text');
    });

    it('answers a nested file by its full path, and by base name only while the name is rare', async () => {
      const nested = { 'client/package.json': '' };
      const rare = { ...nested, 'scripts/full.test.js': "readFileSync('client/package.json')", 'scripts/name.test.js': "readFileSync(join(dir, 'package.json'))" };
      const { tracked, read } = plant(rare);
      expect((await focusedLocalPlan(plan(), tracked, ['client/package.json'], read)).server.files.sort()).toEqual(['scripts/full.test.js', 'scripts/name.test.js']);
      const common = { ...nested, 'scripts/full.test.js': "readFileSync('client/package.json')" };
      for (let i = 0; i <= RELATED_SUITE_CAP; i += 1) common[`scripts/n${String(i).padStart(2, '0')}.test.js`] = "readFileSync('package.json')";
      const planted = plant(common);
      expect((await focusedLocalPlan(plan(), planted.tracked, ['client/package.json'], planted.read)).server.files).toEqual(['scripts/full.test.js']);
    });
  });
});

describe('focused CLI selection', () => {
  const fixture = usePregateFixture();
  const { trackedPath, clean, git, write, prepareGuardFixture } = fixture;
  const run = (...args) => fixture.run('--tests', ...args);

  it.each(['tracked', 'untracked'])('plans and runs Python changes with a %s contract', (contractState) => {
    prepareGuardFixture();
    rmSync(join(fixture.root, 'server/lib/helper.js'));
    const script = 'scripts/ml/sample_runner.py';
    const wrapper = 'server/lib/sampleRunner.test.js';
    const clientGuard = 'client/src/ui.guard.test.js';
    mkdirSync(join(fixture.root, 'scripts/ml'), { recursive: true });
    mkdirSync(join(fixture.root, 'client/src'), { recursive: true });
    write(script, 'VALUE = 1\n');
    write(clientGuard, 'export {};\n');
    // The basename appears inside a longer literal, where the generic
    // quoted-path selector would miss the tracked wrapper.
    const wrapperText = 'export const contract = "usage: sample_runner.py --help";\n';
    if (contractState === 'tracked') write(wrapper, wrapperText);
    git('add', '--all');
    git('commit', '-qm', 'python contract fixture');
    fixture.base = git('rev-parse', 'HEAD');
    write(script, 'VALUE = 2\n');
    if (contractState === 'untracked') write(wrapper, wrapperText);

    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const selections = readFileSync(join(fixture.root, '.cache/test-selections'), 'utf8').trim().split('\n').flatMap(JSON.parse);
    if (contractState === 'tracked') {
      expect(existsSync(join(fixture.root, '.cache/lint-mode'))).toBe(false);
    } else {
      expect(readFileSync(join(fixture.root, '.cache/lint-mode'), 'utf8')).toBe('files');
    }
    expect(result.stdout).not.toContain('▶️ client tests');
    expect(selections).toContain(wrapper);
    expect(selections).not.toContain(clientGuard);
  });

  it('lists the tests that name a changed server Python file in --plan-only', () => {
    prepareGuardFixture();
    const script = 'server/services/film/py/world/film.py';
    const owner = 'server/services/film/worldStarter.test.js';
    mkdirSync(dirname(join(fixture.root, script)), { recursive: true });
    write(script, 'VALUE = 1\n');
    write(owner, "export const contract = 'py/world/film.py';\n");
    git('add', '--all');
    git('commit', '-qm', 'server python fixture');
    fixture.base = git('rev-parse', 'HEAD');
    write(script, 'VALUE = 2\n');

    const result = run('--plan-only');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(owner);
  });

  it('runs each focused guard and test once without guard timing advisories', () => {
    prepareGuardFixture();
    for (const path of [
      'server/test/guards/modules.guard.test.js',
      'server/test/guards/repo.guard.test.js',
      'server/test/guards/runtime.guard.test.js',
      'scripts/ensure-deps.test.js',
      'scripts/ensure-deps.js',
      'scripts/generate-prompt-stage-call-sites.test.js',
    ]) {
      mkdirSync(dirname(join(fixture.root, path)), { recursive: true });
      write(path, 'export {};\n');
    }
    mkdirSync(join(fixture.root, 'client/src'));
    const clientGuard = 'client/src/ui.guard.test.js';
    const clientTest = 'client/src/helper.test.js';
    write(clientGuard, 'export {};\n');
    write(clientTest, 'export {};\n');
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    write('scripts/ensure-deps.js', 'export {};\n');
    write('scripts/ensure-deps.js', `${readFileSync(join(fixture.root, 'scripts/ensure-deps.js'), 'utf8')} `);
    write('server/lib/expensive.test.js', 'export const serverFixture = true;\n');
    const slotGuards = ['server/test/guards/modules.guard.test.js', 'server/test/guards/repo.guard.test.js', 'server/test/guards/runtime.guard.test.js'];
    const serverFiles = [
      'scripts/ensure-deps.test.js',
      'scripts/generate-prompt-stage-call-sites.test.js',
      'server/lib/expensive.test.js',
      'server/lib/socketEventInventory.test.js',
    ];
    const clientFiles = [clientTest, clientGuard];
    const sharedSlot = process.platform === 'darwin' && !process.env.CI;
    const expectedSelections = sharedSlot
      ? [slotGuards, serverFiles, clientFiles]
      : [[...serverFiles, ...slotGuards], clientFiles];
    const expectedStages = ['hidden-content scan', 'import case check', 'repository hygiene'];
    if (sharedSlot) expectedStages.push('server structural guards');
    expectedStages.push('client/server lint', 'server tests', 'client tests');

    for (let runNumber = 1; runNumber <= 2; runNumber += 1) {
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`Pregate passed: ${expectedStages.join(', ')}.`);
      expect(result.stdout).not.toContain('🐢');
      const selections = readFileSync(join(fixture.root, '.cache/test-selections'), 'utf8').trim().split('\n').map(JSON.parse);
      expect(selections).toHaveLength(expectedSelections.length * runNumber);
      expect(selections.slice(-expectedSelections.length).map(files => files.sort())).toEqual(
        expectedSelections.map(files => files.toSorted()),
      );
      const slotSelections = sharedSlot
        ? readFileSync(join(fixture.root, '.cache/slot-selections'), 'utf8').trim().split('\n').map(JSON.parse)
        : [];
      expect(slotSelections).toEqual(sharedSlot ? Array.from({ length: runNumber }, () => slotGuards) : []);
      const events = readFileSync(join(fixture.root, '.cache/events'), 'utf8').trim().split('\n');
      expect(events.filter(event => event === 'catalog')).toHaveLength(runNumber);
      expect(events.filter(event => event === 'lint')).toHaveLength(runNumber);
    }
  });

  it.each([false, true])('keeps focused Git work bounded (dirty: %s)', (dirty) => {
    // A test for the name search to read.
    write('server/lib/unrelated.test.js', 'export {};\n');
    git('add', '--all');
    git('commit', '-qm', 'unrelated test');
    git('update-ref', 'refs/remotes/origin/development', 'HEAD');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/development');
    write('client/src/example.js', 'export const example = true;\n');
    git('add', 'client/src/example.js');
    git('commit', '-qm', 'focused source change');
    if (dirty) {
      write(trackedPath, `${clean}worktree change\n`);
      write('docs/untracked note.md', '# Untracked\n');
    }
    const preload = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      for (const name of ['execFileSync', 'spawnSync']) {
        const original = childProcess[name];
        childProcess[name] = (command, args, options) => {
          if (command === 'git') console.log('fixture-git ' + args[0]);
          return original(command, args, options);
        };
      }
      syncBuiltinESMExports();
    `;
    const focused = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--tests', '--skip-lint',
    ], { cwd: fixture.root, encoding: 'utf8' });
    expect(focused.status, focused.stderr).toBe(0);
    expect(focused.stdout).toContain('Planning against origin/development');
    const gitCommands = focused.stdout.split('\n').filter(line => line.startsWith('fixture-git '));
    expect(gitCommands).toHaveLength(dirty ? 9 : 6);
    expect(gitCommands.filter(cmd => cmd === 'fixture-git grep')).toHaveLength(dirty ? 2 : 1);
    expect(gitCommands).not.toContain('fixture-git check-attr');
    expect(gitCommands.filter(cmd => cmd === 'fixture-git write-tree')).toHaveLength(dirty ? 1 : 0);
    git('add', '-A');
    const tree = git('write-tree').slice(0, 12);
    const head = git('rev-parse', 'HEAD').slice(0, 9);
    expect(focused.stdout).toContain(`Validating working tree ${tree} at HEAD ${head}.`);
    expect(focused.stdout).toContain('Pregate passed');
  });

  it.each([false, true])('keeps both import hops with tracked and dirty paths (grep failure: %s)', (grepFailure) => {
    prepareGuardFixture();
    const direct = 'server/lib/direct consumer.test.js';
    const modified = 'server/lib/modified consumer.test.js';
    const modifiedModule = 'server/lib/modified consumer.js';
    const indirect = 'server/lib/indirect consumer.test.js';
    const untrackedConsumer = 'server/lib/untracked consumer.test.js';
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    write(direct, "import './helper.js';\n");
    write(modifiedModule, 'export {};\n');
    write(modified, "import './modified consumer.js';\n");
    write('server/lib/bridge.js', "import './helper.js';\n");
    write(indirect, "import './bridge.js';\n");
    write(untrackedConsumer, "import './untracked.js';\n");
    write('server/lib/unrelated.test.js', 'export {};\n');
    git('add', '--all');
    git('commit', '-qm', 'import inventory fixture');
    fixture.base = git('rev-parse', 'HEAD');
    write('server/lib/helper.js', '// Helper.\nexport const helper = 2;\n');
    write(modifiedModule, "import './helper.js';\n");
    write('server/lib/untracked.js', "import './helper.js';\n");
    const preload = `
      import childProcess from 'node:child_process';
      import fsPromises from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawnSync } = childProcess;
      const { readFile } = fsPromises;
      childProcess.spawnSync = (command, args, ...options) => {
        if (command === 'git' && args[0] === 'grep' && ${grepFailure}) return { status: 128 };
        return spawnSync(command, args, ...options);
      };
      fsPromises.readFile = (path, ...args) => {
        if (path.endsWith('unrelated.test.js')) console.log('fixture-unrelated-read');
        return readFile(path, ...args);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--tests', '--base', fixture.base, '--skip-lint',
    ], { cwd: fixture.root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const selected = readFileSync(join(fixture.root, '.cache/test-selections'), 'utf8').trim().split('\n').flatMap(JSON.parse);
    expect(selected.sort()).toEqual([direct, indirect, 'server/lib/socketEventInventory.test.js', modified, untrackedConsumer].sort());
    expect(result.stdout.includes('fixture-unrelated-read')).toBe(grepFailure);
  });

  it.each([false, true])('keeps git grep prefiltering active for index targets and hop-2 barrel importers (grep failure: %s)', (grepFailure) => {
    prepareGuardFixture();
    rmSync(join(fixture.root, 'server/lib/helper.js'));
    mkdirSync(join(fixture.root, 'server/lib/barrel/sub'), { recursive: true });
    mkdirSync(join(fixture.root, 'server/lib/reexport'), { recursive: true });
    const dirConsumer = 'server/lib/dirConsumer.test.js';
    const dotConsumer = 'server/lib/barrel/dotConsumer.test.js';
    const dotDotConsumer = 'server/lib/barrel/sub/dotDotConsumer.test.js';
    const viaBarrel = 'server/lib/viaBarrel.test.js';
    write('server/lib/barrel/index.js', 'export const barrel = 1;\n');
    write(dirConsumer, "import { barrel } from './barrel';\n");
    write(dotConsumer, "import { barrel } from '.';\n");
    write(dotDotConsumer, 'import { barrel } from "..";\n');
    write('server/lib/leaf.js', 'export const leaf = 1;\n');
    write('server/lib/reexport/index.js', "export { leaf } from '../leaf.js';\n");
    write(viaBarrel, "import { leaf } from './reexport';\n");
    write('server/lib/unrelated.test.js', 'export {};\n');
    git('add', '--all');
    git('commit', '-qm', 'index grep fixture');
    fixture.base = git('rev-parse', 'HEAD');
    write('server/lib/barrel/index.js', 'export const barrel = 2;\n');
    write('server/lib/leaf.js', 'export const leaf = 2;\n');
    const preload = `
      import childProcess from 'node:child_process';
      import fsPromises from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawnSync } = childProcess;
      const { readFile } = fsPromises;
      childProcess.spawnSync = (command, args, ...options) => {
        if (command === 'git' && args[0] === 'grep' && ${grepFailure}) return { status: 128 };
        return spawnSync(command, args, ...options);
      };
      fsPromises.readFile = (path, ...args) => {
        if (path.endsWith('unrelated.test.js')) console.log('fixture-unrelated-read');
        return readFile(path, ...args);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--tests', '--base', fixture.base, '--skip-lint',
    ], { cwd: fixture.root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const selected = readFileSync(join(fixture.root, '.cache/test-selections'), 'utf8').trim().split('\n').flatMap(JSON.parse);
    expect(selected.sort()).toEqual([dirConsumer, dotConsumer, dotDotConsumer, 'server/lib/socketEventInventory.test.js', viaBarrel].sort());
    expect(result.stdout.includes('fixture-unrelated-read')).toBe(grepFailure);
  });

  it.each([false, true])('prefilters textReaders via git grep while keeping dirty readers (grep failure: %s)', (grepFailure) => {
    prepareGuardFixture();
    rmSync(join(fixture.root, 'server/lib/helper.js'));
    const fullReader = 'server/lib/readsFull.test.js';
    const baseReader = 'server/lib/readsBase.test.js';
    const dirtyReader = 'server/lib/dirtyReader.test.js';
    // Non-executable data file so selection exercises nearestTests' textReaders path rather than collectPathContractTests.
    write('docs/settings.txt', 'v=1\n');
    write(fullReader, "readFileSync('docs/settings.txt');\n");
    write(baseReader, "readFileSync('settings.txt');\n");
    write(dirtyReader, 'export {};\n');
    write('server/lib/unrelated.test.js', 'export {};\n');
    git('add', '--all');
    git('commit', '-qm', 'text reader grep fixture');
    fixture.base = git('rev-parse', 'HEAD');
    write('docs/settings.txt', 'v=2\n');
    write(dirtyReader, "readFileSync('settings.txt');\n");
    const preload = `
      import childProcess from 'node:child_process';
      import fsPromises from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawnSync } = childProcess;
      const { readFile } = fsPromises;
      childProcess.spawnSync = (command, args, ...options) => {
        if (command === 'git' && args[0] === 'grep' && ${grepFailure}) return { status: 128 };
        return spawnSync(command, args, ...options);
      };
      fsPromises.readFile = (path, ...args) => {
        if (path.endsWith('unrelated.test.js')) console.log('fixture-unrelated-read');
        return readFile(path, ...args);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--tests', '--base', fixture.base, '--skip-lint',
    ], { cwd: fixture.root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const selected = readFileSync(join(fixture.root, '.cache/test-selections'), 'utf8').trim().split('\n').flatMap(JSON.parse);
    expect(selected.sort()).toEqual([baseReader, dirtyReader, fullReader, 'server/lib/socketEventInventory.test.js'].sort());
    expect(result.stdout.includes('fixture-unrelated-read')).toBe(grepFailure);
  });

});
