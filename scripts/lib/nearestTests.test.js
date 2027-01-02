import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXCLUSIVE_TESTS } from '../vitestCiPool.js';
import { nearestTests, PAGE_OWNER_CAP, RELATED_SUITE_CAP, SLOW_SUITE_CAP } from './nearestTests.js';
import { CLIENT_HEAVY_SHARD_OWNERS, SERVER_HEAVY_SHARD_OWNERS } from './testMemoSharding.js';
import { toRepoPath } from './workspaceTests.js';

// The import hops, caps and page owners are proven through the local plan in pregateFocusedPlan.test.js.
const select = async (files, changed, options) => {
  const { tests, relatedOverflow } = await nearestTests(Object.keys(files), changed, (path) => files[path] ?? null, options);
  return { tests: tests.sort(), relatedOverflow };
};

describe('nearestTests', () => {
  it('selects what still loads a deleted source, and every part of a split suite', async () => {
    const files = {
      'server/services/reader.test.js': "import './gone.js';",
      'server/services/other.test.js': "import './here.js';",
      'server/services/gone.test.js': '',
      'server/services/gone.edges.test.js': '',
    };
    expect((await select(files, ['server/services/gone.js'])).tests)
      .toEqual(['server/services/gone.edges.test.js', 'server/services/gone.test.js', 'server/services/reader.test.js']);
  });

  describe('a slow suite', () => {
    const leaf = 'server/lib/leaf.js', other = 'server/lib/other.js', middle = 'server/lib/middle.js';
    const serial = EXCLUSIVE_TESTS.map((path) => toRepoPath('server', path));
    const slowIn = (owners, dir) => Object.keys(owners).filter((path) => path.startsWith(dir) && !path.includes('.browser.') && !serial.includes(path));
    const server = slowIn(SERVER_HEAVY_SHARD_OWNERS, 'server/services/');
    const ownModule = (suite) => suite.replace(/(?:\.[^./]+)?\.test\.js$/, '.js');
    const importing = (from, ...targets) => targets.map((target) => `import '${posix.relative(posix.dirname(from), target)}';`).join('\n');

    it('runs for an edit, for its own module, for what it imports and for what its own module imports', async () => {
      const [direct, owned, distant] = [...Map.groupBy(server, ownModule).values()].map(([suite]) => suite);
      const oneAtATime = serial.find((path) => path.startsWith('server/services/') && Object.hasOwn(SERVER_HEAVY_SHARD_OWNERS, path));
      const files = {
        [leaf]: '', [middle]: importing(middle, leaf), [ownModule(owned)]: importing(ownModule(owned), leaf),
        [direct]: importing(direct, leaf), [owned]: '', [distant]: importing(distant, middle), [oneAtATime]: importing(oneAtATime, leaf),
      };
      const run = async (...changed) => (await select(files, changed, { pathContractTests: { [leaf]: [distant] } })).tests;
      expect(await run(leaf)).toEqual([direct, owned].sort());
      expect(await run(ownModule(owned))).toEqual([owned]);
      expect(await run(distant, oneAtATime)).toEqual([distant, oneAtATime].sort());
    });

    it('joins up to a cap per runner, first the ones next to most of the change', async () => {
      const client = slowIn(CLIENT_HEAVY_SHARD_OWNERS, 'client/src/pages/');
      const files = { [leaf]: '', [other]: '', ...Object.fromEntries([...server, ...client].map((suite) => [suite, importing(suite, leaf)])) };
      const last = server.at(-1);
      files[last] = importing(last, leaf, other);
      const { tests } = await select(files, [leaf, other]);
      expect(tests.filter((path) => path.startsWith('client/'))).toHaveLength(SLOW_SUITE_CAP);
      expect(tests.filter((path) => path.startsWith('server/'))).toHaveLength(SLOW_SUITE_CAP);
      expect(tests).toContain(last);
    });
  });

  it('counts a module that only one page uses as part of that page, whose slow suites run ahead of the importers', async () => {
    const slow = Object.keys(CLIENT_HEAVY_SHARD_OWNERS).find((path) => /^client\/src\/pages\/[^/.]+\.test\.jsx$/.test(path));
    const page = slow.replace('.test.jsx', '.jsx');
    const part = 'client/src/components/Part.jsx';
    const importer = 'client/src/components/frame.test.jsx';
    const using = "import Panel from '../components/Panel';";
    const files = {
      [part]: '', [importer]: "import Part from './Part';", 'client/src/components/Panel.jsx': "import Part from './Part';",
      [page]: using, [page.replace('.jsx', '.testFixtures.jsx')]: using, [slow]: '',
    };
    const run = async (tree) => (await nearestTests(Object.keys(tree), [part], (path) => tree[path] ?? null)).tests;
    expect(await run(files)).toEqual([slow, importer]);
    expect(await run({ ...files, 'client/src/pages/SecondPage.jsx': using })).toEqual([importer]);
  });

  it('adds the tests that spell a file without importing it, up to a cap for a module', async () => {
    const readers = Array.from({ length: RELATED_SUITE_CAP + 40 }, (_, i) => `server/lib/reader${String(i).padStart(2, '0')}.test.js`);
    const planner = 'scripts/ci-test-plan.test.js';
    const files = Object.fromEntries([...readers, planner].map((path) => [path, '']));
    const naming = (path) => ({ pathContractTests: { [path]: [planner, ...readers] } });

    // No import edge reaches a script, a template or a hook, so all of them join.
    expect((await select(files, ['.env.example'], naming('.env.example'))).tests).toEqual(readers);
    const module = await select(files, ['server/lib/store.js'], naming('server/lib/store.js'));
    expect(module.tests).toEqual(readers.slice(0, RELATED_SUITE_CAP));
    expect(module.relatedOverflow).toEqual([{ source: 'server/lib/store.js', count: 40, hop: 'name' }]);
    // The planner's own suite names many paths as examples; it joins only for the tooling it tests.
    expect((await select(files, ['scripts/lib/ciPlanRules.js'], naming('scripts/lib/ciPlanRules.js'))).tests).toContain(planner);
  });

  it('adds the tests that read a changed guide or data file by a path from their own folder', async () => {
    const guide = '.agents/skills/film/editing.md';
    const data = 'server/lib/video/fixtures/plan.json';
    const files = {
      [guide]: '', [data]: '',
      'server/lib/film/guide.test.js': "readFileSync(new URL('../../../.agents/skills/film/editing.md', import.meta.url));",
      'client/src/lib/plan.test.js': "readFileSync(join(here, '../../../server/lib/video/fixtures/plan.json'));",
      'server/lib/video/plan.test.js': "readFileSync(new URL('./fixtures/plan.json', import.meta.url));",
      'server/lib/music/other.test.js': "readFileSync(new URL('./fixtures/plan.json', import.meta.url));",
    };
    expect((await select(files, [guide])).tests).toEqual(['server/lib/film/guide.test.js']);
    expect((await select(files, [data])).tests).toEqual(['client/src/lib/plan.test.js', 'server/lib/video/plan.test.js']);

    // A wide change fills the run with importers, so the reader of the exact file goes ahead of them.
    const module = 'server/lib/film/store.js';
    const importer = 'server/lib/film/a.test.js';
    const wide = { ...files, [module]: '', [importer]: "import './store.js';" };
    const { tests } = await nearestTests(Object.keys(wide), [module, guide], (path) => wide[path] ?? null);
    expect(tests).toEqual(['server/lib/film/guide.test.js', importer]);
  });

  it('puts the suites that state wording a change removes ahead of its importers, at any distance, up to a cap', async () => {
    const source = 'server/services/printer.js';
    const suites = (dir, count, text) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`server/${dir}/s${String(i).padStart(2, '0')}.test.js`, text(i)]));
    const stating = suites('far', RELATED_SUITE_CAP + 40, (i) => `toThrow('Tray ${i} is out of paper')`);
    const importing = suites('near', 3, () => "import '../services/printer.js';");
    const files = { [source]: 'export const texts = [];', ...importing, ...stating };
    const previousTexts = new Map([[source, `export const texts = [${Object.keys(stating).map((_, i) => `'Tray ${i} is out of paper'`)}];`]]);
    const run = (options) => nearestTests(Object.keys(files), [source], (path) => files[path] ?? null, options);

    const { tests, relatedOverflow } = await run({ previousTexts });
    expect(tests).toEqual([...Object.keys(stating).slice(0, RELATED_SUITE_CAP), ...Object.keys(importing)]);
    expect(relatedOverflow).toEqual([{ source: 'removed wording', count: 40, hop: 'text' }]);
    expect((await run()).tests).toEqual(Object.keys(importing));
  });

  it('puts the suites whose mock lacks a newly imported name ahead of every other importer', async () => {
    const source = 'server/services/printer.js';
    const mocking = (names, module) => `vi.mock('../lib/store.js', () => ({ ${names} }));\nimport '../services/${module}.js';`;
    const files = {
      [source]: "import { open, save as keep } from '../lib/store.js';",
      'server/services/queue.js': "import './printer.js';",
      ...Object.fromEntries(Array.from({ length: RELATED_SUITE_CAP + 40 }, (_, i) => [`server/near/s${String(i).padStart(2, '0')}.test.js`, mocking('open, save', 'printer')])),
      'server/far/direct.test.js': mocking('open', 'printer'),
      'server/far/throughQueue.test.js': mocking('open', 'queue'),
      'server/far/replacesPrinter.test.js': `vi.mock('../services/printer.js', () => ({}));\n${mocking('open', 'queue')}`,
    };
    const first = async (before) => (await nearestTests(Object.keys(files), [source], (path) => files[path] ?? null, {
      previousTexts: new Map([[source, before]]),
    })).tests.slice(0, 2);

    expect(await first("import { open } from '../lib/store.js';")).toEqual(['server/far/direct.test.js', 'server/far/throughQueue.test.js']);
    // The name was imported before, so the change does not break the mock.
    expect(await first(files[source])).not.toContain('server/far/throughQueue.test.js');
  });

  it('counts the path of a folder as its index module only where it is imported or mocked', async () => {
    const files = {
      'server/index.js': '',
      'server/lib/root.js': "export const ROOT = join(import.meta.dirname, '..');",
      'server/lib/root.test.js': "import './root.js';",
      'server/lib/folder.test.js': "fileURLToPath(new URL('..', import.meta.url));",
      'server/lib/imports.test.js': "import { app } from '..';",
      'server/lib/loads.test.js': "await import('..');",
      'server/lib/mocks.test.js': "vi.mock('..', () => ({}));",
      'server/lib/reads.test.js': "readFileSync(join(import.meta.dirname, '../index.js'));",
    };
    expect((await select(files, ['server/index.js'])).tests)
      .toEqual(['imports', 'loads', 'mocks', 'reads'].map((name) => `server/lib/${name}.test.js`));
  });

  it('selects database suites only on request, and gives them their own share of a cap', async () => {
    const importing = (suffix) => Object.fromEntries(Array.from({ length: RELATED_SUITE_CAP + 40 }, (_, i) => [
      `server/services/s${String(i).padStart(2, '0')}.${suffix}`, "import '../lib/store.js';"]));
    const files = { 'server/lib/store.js': '', ...importing('test.js'), ...importing('db.test.js') };
    const count = ({ tests }, database) => tests.filter((path) => path.endsWith('.db.test.js') === database).length;
    const unit = await select(files, ['server/lib/store.js']);
    expect([count(unit, false), count(unit, true)]).toEqual([RELATED_SUITE_CAP, 0]);
    const both = await select(files, ['server/lib/store.js'], { database: true });
    expect([count(both, false), count(both, true)]).toEqual([RELATED_SUITE_CAP, RELATED_SUITE_CAP]);
  });

  describe('client browser suites mounting /src/ specifiers', () => {
    const browserRelated = async (files, changed) => (
      await nearestTests(Object.keys(files), changed, (path) => files[path] ?? null)
    ).clientBrowser.related;

    it('matches static, dynamic, extensionless and index /src/ mounts and ignores virtual plugin stubs', async () => {
      const files = {
        'client/src/pages/SystemHealthPage.jsx': "import FreeUpSpacePanel from '../components/system-resources/FreeUpSpacePanel';",
        'client/src/components/system-resources/FreeUpSpacePanel.jsx': 'export default function FreeUpSpacePanel() {}',
        'client/src/pages/Settings.jsx': 'export default function Settings() {}',
        'client/src/components/widget/index.js': 'export const Widget = () => null;',
        'client/src/services/socket.js': 'export default {};',
        'client/src/pages/PageLayout.browser.test.js': [
          "if (id.endsWith('/src/services/socket.js')) return 'export default {};';",
          "import SystemHealthPage from '/src/pages/SystemHealthPage.jsx';",
        ].join('\n'),
        'client/src/lib/router/navigation.browser.test.js': "const { default: Settings } = await import('/src/pages/Settings');",
        'client/src/components/widget/WidgetHarness.browser.test.js': "import { Widget } from '/src/components/widget';",
        'client/src/pages/Unrelated.browser.test.js': "import Other from '/src/pages/Other.jsx';",
      };

      expect(await browserRelated(files, ['client/src/pages/SystemHealthPage.jsx']))
        .toEqual(['client/src/pages/PageLayout.browser.test.js']);
      expect(await browserRelated(files, ['client/src/components/system-resources/FreeUpSpacePanel.jsx']))
        .toEqual(['client/src/pages/PageLayout.browser.test.js']);
      expect(await browserRelated(files, ['client/src/pages/Settings.jsx']))
        .toEqual(['client/src/lib/router/navigation.browser.test.js']);
      expect(await browserRelated(files, ['client/src/components/widget/index.js']))
        .toEqual(['client/src/components/widget/WidgetHarness.browser.test.js']);
      // Virtual plugin stub matchers must not claim ownership of a browser suite.
      expect(await browserRelated(files, ['client/src/services/socket.js'])).toEqual([]);
    });

    it('excludes stylesheets and shared modules exceeding PAGE_OWNER_CAP from /src/ mount matching', async () => {
      const pages = Array.from({ length: PAGE_OWNER_CAP + 1 }, (_, i) => `client/src/pages/Page${i}.jsx`);
      const files = {
        'client/src/index.css': 'body {}',
        'client/src/lib/router/index.js': 'export const MemoryRouter = () => null;',
        ...Object.fromEntries(pages.map((page) => [page, "import { MemoryRouter } from '../lib/router';"])),
        'client/src/pages/PageLayout.browser.test.js': [
          "import { MemoryRouter } from '/src/lib/router/index.js';",
          "import Page0 from '/src/pages/Page0.jsx';",
          "import '/src/index.css';",
        ].join('\n'),
      };

      expect(await browserRelated(files, ['client/src/index.css'])).toEqual([]);
      expect(await browserRelated(files, ['client/src/lib/router/index.js'])).toEqual([]);
      expect(await browserRelated(files, ['client/src/pages/Page0.jsx']))
        .toEqual(['client/src/pages/PageLayout.browser.test.js']);
    });

    it('ranks same-stem suites first, then suites matching the most targets, then path order before SLOW_SUITE_CAP', async () => {
      const singleSuites = Array.from({ length: SLOW_SUITE_CAP }, (_, i) => [
        `client/src/pages/aaSingle${i}.browser.test.js`,
        "import Alpha from '/src/pages/Alpha.jsx';",
      ]);
      const files = {
        'client/src/pages/Alpha.jsx': '',
        'client/src/pages/Beta.jsx': '',
        'client/src/pages/Gamma.jsx': '',
        ...Object.fromEntries(singleSuites),
        'client/src/pages/yyPair.browser.test.js': "import Alpha from '/src/pages/Alpha.jsx';\nimport Beta from '/src/pages/Beta.jsx';",
        'client/src/pages/zzMulti.browser.test.js': "import Alpha from '/src/pages/Alpha.jsx';\nimport Beta from '/src/pages/Beta.jsx';\nawait import('/src/pages/Gamma.jsx');",
        'client/src/pages/Alpha.browser.test.js': "import Alpha from '/src/pages/Alpha.jsx';",
      };

      const related = await browserRelated(files, [
        'client/src/pages/Alpha.jsx',
        'client/src/pages/Beta.jsx',
        'client/src/pages/Gamma.jsx',
      ]);
      expect(related.slice(0, SLOW_SUITE_CAP)).toEqual([
        'client/src/pages/Alpha.browser.test.js',
        'client/src/pages/zzMulti.browser.test.js',
        'client/src/pages/yyPair.browser.test.js',
        'client/src/pages/aaSingle0.browser.test.js',
        'client/src/pages/aaSingle1.browser.test.js',
      ]);
    });
  });
});
