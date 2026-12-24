import { describe, expect, it } from 'vitest';
import { nearestTests, RELATED_SUITE_CAP } from './nearestTests.js';
import { CLIENT_HEAVY_SHARD_OWNERS, SERVER_HEAVY_SHARD_OWNERS } from './testMemoSharding.js';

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

  it('runs a suite that takes seconds only for an edit or for the module it is named after', async () => {
    const slow = Object.keys(SERVER_HEAVY_SHARD_OWNERS).find((path) => /^server\/services\/.*\.test\.js$/.test(path));
    const owner = slow.replace(/(?:\.[^./]+)?\.test\.js$/, '.js');
    const files = { [owner]: '', 'server/lib/leaf.js': '', [slow]: "import '../../../lib/leaf.js'; import '../../lib/leaf.js'; import '../lib/leaf.js';" };
    expect((await select(files, ['server/lib/leaf.js'], { pathContractTests: { 'server/lib/leaf.js': [slow] } })).tests).toEqual([]);
    expect((await select(files, [slow])).tests).toEqual([slow]);
    expect((await select(files, [owner])).tests).toEqual([slow]);
  });

  it('counts a module that only one page uses as part of that page, whose slow suites run ahead of the importers', async () => {
    const slow = Object.keys(CLIENT_HEAVY_SHARD_OWNERS).find((path) => /^client\/src\/pages\/[^/.]+\.test\.jsx$/.test(path));
    const page = slow.replace('.test.jsx', '.jsx');
    const part = 'client/src/components/Part.jsx';
    const importer = 'client/src/components/frame.test.jsx';
    const using = "import Part from '../components/Part';";
    const files = { [part]: '', [importer]: "import Part from './Part';", [page]: using, [page.replace('.jsx', '.testFixtures.jsx')]: using, [slow]: '' };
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
});
