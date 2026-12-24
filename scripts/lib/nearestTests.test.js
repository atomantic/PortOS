import { describe, expect, it } from 'vitest';
import { nearestTests, RELATED_SUITE_CAP } from './nearestTests.js';
import { SERVER_HEAVY_SHARD_OWNERS } from './testMemoSharding.js';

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
