/**
 * Dynamic-aware reach (#12285): a lazy `import()` is invisible to the static count but links two modules for
 * Vitest's own related walk, so the report counts it separately.
 */

import { expect, it } from 'vitest';
import { importReach } from './importReach.js';
import { createModuleGraph } from './moduleGraph.js';

const SOURCES = {
  'svc/caller.js': [
    "import { leaf } from './leaf.js';",
    '// await import(\'./ghost.js\') in a comment is not an edge',
    "export const load = (name) => import(`./${name}.js`);",
    "export async function rare() { return (await import('./heavy.js')).run(); }",
    "/* lazy */ export const lazyLeaf = () => import('./lazyLeaf.js');",
    "export const tagged = () => import(/* webpackChunkName: x */ './taggedLeaf.js');",
    "export const gen = {\n  *walk() { return import('./genLeaf.js'); }\n};",
  ].join('\n'),
  'svc/heavy.js': "import { core } from './core.js';\nexport const run = () => core;\n",
  'svc/core.js': 'export const core = 1;\n',
  'svc/leaf.js': 'export const leaf = 1;\n',
  'svc/lazyLeaf.js': 'export const a = 1;\n',
  'svc/taggedLeaf.js': 'export const c = 1;\n',
  'svc/genLeaf.js': 'export const b = 1;\n',
  'svc/ghost.js': 'export const ghost = 1;\n',
  'svc/caller.test.js': "import { load } from './caller.js';\n",
  'svc/core.test.js': "import { core } from './core';\n",
};
const reachOf = (sources, files = SOURCES) => importReach(
  createModuleGraph(Object.keys(files), (path) => files[path] ?? null), sources, (path) => path.endsWith('.test.js'),
);

it('counts a lazy import for selection while the static view stops at it', () => {
  expect(reachOf(['svc/core.js', 'svc/heavy.js', 'svc/ghost.js', 'svc/gone.js'])).toEqual({
    rows: [
      // core.test.js resolves `./core` without an extension, like Vite.
      { source: 'svc/core.js', staticReach: 1, dynamicReach: 2 },
      { source: 'svc/heavy.js', staticReach: 0, dynamicReach: 1 },
      // A comment and a computed specifier add no edge.
      { source: 'svc/ghost.js', staticReach: 0, dynamicReach: 0 },
    ],
    selected: 2,
    uninspected: [],
  });
  for (const lazy of ['svc/lazyLeaf.js', 'svc/taggedLeaf.js', 'svc/genLeaf.js']) {
    expect(reachOf([lazy]).rows, lazy).toEqual([{ source: lazy, staticReach: 0, dynamicReach: 1 }]);
  }
});

it('names a module whose imports it cannot read and still counts the others', () => {
  const files = { ...SOURCES, 'svc/broken.js': "import './core.js';\nconst view = <Unknown>\n" };
  expect(reachOf(['svc/core.js'], files)).toEqual({
    rows: [{ source: 'svc/core.js', staticReach: 1, dynamicReach: 2 }], selected: 2, uninspected: ['svc/broken.js'],
  });
});
