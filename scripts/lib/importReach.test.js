/**
 * Dynamic-aware reach contract (#12285): a lazy `import()` is invisible to the
 * static proxy but links modules for `vitest related` selection, so the report
 * must count it — and the CI plan summary must show it without changing what
 * runs.
 */

import { describe, expect, it } from 'vitest';
import {
  clientBrowserSuiteReach, formatReachSummary, importEdges, importReachReport, measureRepoImportReach,
} from './importReach.js';
import { createModuleGraph } from './moduleGraph.js';
import { buildCiTestPlan } from '../ci-test-plan.js';

const SOURCES = new Map([
  ['svc/caller.js', [
    "import { leaf } from './leaf.js';",
    '// await import(\'./ghost.js\') in a comment is not an edge',
    "export const load = (name) => import(`./${name}.js`);",
    "export async function rare() { return (await import('./heavy.js')).run(); }",
    "/* lazy */ export const lazyLeaf = () => import('./lazyLeaf.js');",
    "export const tagged = () => import(/* webpackChunkName: x */ './taggedLeaf.js');",
    "export const gen = {\n  *walk() { return import('./genLeaf.js'); }\n};",
  ].join('\n')],
  ['svc/heavy.js', "import { core } from './core.js';\nexport const run = () => core;\n"],
  ['svc/core.js', 'export const core = 1;\n'],
  ['svc/leaf.js', 'export const leaf = 1;\n'],
  ['svc/lazyLeaf.js', 'export const a = 1;\n'],
  ['svc/taggedLeaf.js', 'export const c = 1;\n'],
  ['svc/genLeaf.js', 'export const b = 1;\n'],
  ['svc/ghost.js', 'export const ghost = 1;\n'],
  ['svc/caller.test.js', "import { load } from './caller.js';\n"],
  ['svc/core.test.js', "import { core } from './core';\n"],
]);
const isTest = (rel) => rel.endsWith('.test.js');
const { edges: graph } = importEdges(createModuleGraph([...SOURCES.keys()], (rel) => SOURCES.get(rel) ?? null));

it('reuses the inspected edges within a graph and inspects a new graph independently', () => {
  const moduleGraph = createModuleGraph([...SOURCES.keys()], (rel) => SOURCES.get(rel) ?? null);
  const inspected = importEdges(moduleGraph);
  expect(importEdges(moduleGraph)).toBe(inspected);

  const otherGraph = createModuleGraph(['other.js'], () => 'export {};');
  expect([...importEdges(otherGraph).edges.keys()]).toEqual(['other.js']);
});

it('filters inspected modules by workspace predicate without reading excluded files and caches per filter (#21766)', () => {
  const readLog = [];
  const files = new Map([
    ['client/src/a.js', "import { shared } from '../../server/lib/shared.js';\nexport const a = shared;\n"],
    ['server/lib/shared.js', 'export const shared = 1;\n'],
    ['server/services/onlyServer.js', 'export const s = 2;\n'],
    ['scripts/migrations/001-init.js', 'export const m = 3;\n'],
  ]);
  const moduleGraph = createModuleGraph([...files.keys()], (rel) => {
    readLog.push(rel);
    return files.get(rel) ?? null;
  });
  const clientFilter = (path) => path.startsWith('client/') || path.startsWith('server/lib/');
  const serverFilter = (path) => !path.startsWith('client/');

  const clientEdges = importEdges(moduleGraph, clientFilter);
  expect([...clientEdges.edges.keys()].sort()).toEqual(['client/src/a.js', 'server/lib/shared.js']);
  expect(readLog).not.toContain('server/services/onlyServer.js');
  expect(readLog).not.toContain('scripts/migrations/001-init.js');
  expect(importEdges(moduleGraph, clientFilter)).toBe(clientEdges);

  const serverEdges = importEdges(moduleGraph, serverFilter);
  expect([...serverEdges.edges.keys()].sort()).toEqual([
    'scripts/migrations/001-init.js', 'server/lib/shared.js', 'server/services/onlyServer.js',
  ]);
  expect(importEdges(moduleGraph, serverFilter)).toBe(serverEdges);
  expect(serverEdges).not.toBe(clientEdges);
});

describe('clientBrowserSuiteReach', () => {
  it('matches rendered closures without spreading and treats direct client manifests as shared inputs', () => {
    const files = new Map([
      ['client/package.json', '{"name":"client"}\n'],
      ['client/src/Menu.jsx', 'export const Menu = () => null;\n'],
      ['client/src/Other.jsx', 'export const Other = () => null;\n'],
      ['client/src/Menu.browser.test.js', "const entry = '/src/Menu.jsx';\n"],
      ['client/src/Other.browser.test.js', "const entry = '/src/Other.jsx';\n"],
      ['server/services/ignored.js', 'const broken = <Unknown>\n'],
    ]);
    const moduleGraph = createModuleGraph([...files.keys()], (rel) => files.get(rel) ?? null);
    const filter = (path) => path.startsWith('client/');
    const read = (path) => files.get(path) ?? '';

    expect(clientBrowserSuiteReach({ graph: moduleGraph, changedFiles: ['client/package.json'], read, filter }))
      .toEqual({ selected: 2, suites: ['client/src/Menu.browser.test.js', 'client/src/Other.browser.test.js'] });
    expect(clientBrowserSuiteReach({ graph: moduleGraph, changedFiles: ['client/src/Menu.jsx'], read, filter }))
      .toEqual({ selected: 1, suites: ['client/src/Menu.browser.test.js'] });
    expect(clientBrowserSuiteReach({ graph: moduleGraph, changedFiles: ['server/services/ignored.js'], read, filter }))
      .toEqual({ selected: 0, suites: [] });
  });

  it('follows the entries a shared fixture helper renders', () => {
    const files = new Map([
      ['client/src/Menu.jsx', 'export const Menu = () => null;\n'],
      ['client/src/test/menu.testFixtures.js', "export const entry = '/src/Menu.jsx';\n"],
      ['client/src/Menu.browser.test.js', "import { entry } from './test/menu.testFixtures.js';\n"],
    ]);
    const moduleGraph = createModuleGraph([...files.keys()], (rel) => files.get(rel) ?? null);
    const reach = clientBrowserSuiteReach({ graph: moduleGraph, changedFiles: ['client/src/Menu.jsx'], read: (path) => files.get(path) ?? '' });

    expect(reach).toEqual({ selected: 1, suites: ['client/src/Menu.browser.test.js'] });
  });
});

describe('importReachReport', () => {
  it('counts a dynamic edge for selection while the static view stops at it', () => {
    expect([...graph.get('svc/caller.js').dynamic]).toEqual(['svc/heavy.js', 'svc/lazyLeaf.js', 'svc/taggedLeaf.js', 'svc/genLeaf.js']);
    const { rows, selected } = importReachReport(graph, ['svc/core.js', 'svc/heavy.js', 'svc/ghost.js'], isTest);
    expect(rows).toEqual([
      // core.test.js resolves `./core` without an extension, like Vite.
      { source: 'svc/core.js', staticReach: 1, dynamicReach: 2 },
      { source: 'svc/heavy.js', staticReach: 0, dynamicReach: 1 },
      // A comment-only line and a computed specifier add no edge.
      { source: 'svc/ghost.js', staticReach: 0, dynamicReach: 0 },
    ]);
    expect(selected).toBe(2);
  });
});

describe('measureRepoImportReach', () => {
  it('assumes the widest selection when a module cannot be inspected, so the plan fans out', () => {
    const sources = new Map([
      ['server/services/core.js', 'export const core = 1;\n'],
      ['server/services/broken.js', "import './core.js';\nconst view = <Unknown>\n"],
      ...Array.from({ length: 130 }, (_, index) => [`server/services/s${index}.test.js`, 'export {};\n']),
    ]);
    const graph = createModuleGraph([...sources.keys()], (rel) => sources.get(rel) ?? null);
    const report = measureRepoImportReach({ graph, sources: ['server/services/core.js'], isTest });
    expect(report.uninspected).toEqual(['server/services/broken.js']);
    expect(report.selected).toBe(130);
    expect(formatReachSummary(report)).toMatch(/; reach unknown: server\/services\/broken\.js could not be read$/);
    const plan = buildCiTestPlan(['server/services/core.js'], { trackedFiles: [...sources.keys()], serverReach: report });
    expect(plan.shards.server.length).toBeGreaterThan(1);
  });
});

describe('CI plan summary', () => {
  const serverReach = importReachReport(graph, ['svc/core.js'], isTest);
  const trackedFiles = ['server/services/core.js', 'server/services/core.test.js', 'server/index.js'];

  it('appends the widest changed source to a related server plan', () => {
    expect(formatReachSummary(serverReach)).toBe('dynamic-aware fan-out 2 suite(s): svc/core.js 2 (static 1)');
    const plan = buildCiTestPlan(['server/services/core.js'], { trackedFiles, serverReach });
    expect(plan.server.mode).toBe('related');
    expect(plan.suiteReasons.server).toMatch(/; dynamic-aware fan-out 2 suite\(s\): svc\/core\.js 2 \(static 1\)$/);
    const without = buildCiTestPlan(['server/services/core.js'], { trackedFiles });
    expect(plan.server).toEqual(without.server);
  });

  it('leaves a full plan reason alone', () => {
    const plan = buildCiTestPlan(['server/services/core.js'], { trackedFiles, serverReach, forceFull: true });
    expect(plan.suiteReasons.server).not.toContain('dynamic-aware');
  });
});
