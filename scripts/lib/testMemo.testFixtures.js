/** In-memory repository fixtures shared by the test memo analyzer suites. */

import { computeTestMemoKeys } from './testMemo/analyzer.js';

/** An in-memory `fs` for the analyzer: `{ 'repo/relative/path': 'content' }`. */
function memoryFs(files) {
  const names = Object.keys(files);
  return {
    read: (rel) => (rel in files ? Buffer.from(files[rel]) : null),
    kind: (rel) => (rel in files ? 'file' : rel === '' || names.some((name) => name.startsWith(`${rel}/`)) ? 'dir' : null),
    list: (rel) => [...new Set(names.filter((name) => rel === '' || name.startsWith(`${rel}/`))
      .map((name) => name.slice(rel === '' ? 0 : rel.length + 1).split('/')[0]))],
  };
}

const BASE = {
  'server/vitest.config.js': "import { vitestCiPool } from '../scripts/vitestCiPool.js';\nexport default {};\n",
  'server/vitest.setup.js': 'export const setup = true;\n',
  'scripts/vitestCiPool.js': 'export const vitestCiPool = () => ({});\n',
  'server/package.json': '{"name":"server"}',
  'server/package-lock.json': '{}',
  'server/node_modules/vitest/package.json': '{"name":"vitest","version":"5.0.4"}',
  'server/node_modules/zod/package.json': '{"name":"zod","version":"3.0.0"}',
};

const TREE = {
  ...BASE,
  'server/lib/a.js': "import { z } from 'zod';\nexport const a = 1;\n",
  'server/lib/b.js': "export const load = () => import('./lazy.js');\n",
  'server/lib/lazy.js': 'export const lazy = 1;\n',
  'server/lib/mocked.js': 'export const real = 1;\n',
  'server/lib/unrelated.js': 'export const unrelated = 1;\n',
  'server/lib/fixture.txt': 'fixture v1\n',
  'server/lib/a.test.js': [
    "import { it } from 'vitest';",
    "import { a } from './a.js';",
    "import { load } from './b.js';",
    "vi.mock('./mocked.js', () => ({ real: 2 }));",
    "const text = readFileSync(new URL('./fixture.txt', import.meta.url), 'utf8');",
    'it(\'a\', () => {});',
  ].join('\n'),
  'server/lib/plain.test.js': "import { it } from 'vitest';\nimport { unrelated } from './unrelated.js';\nit('plain', () => {});\n",
};

const ENV = { NODE_ENV: 'test', CI: 'true' };

const options = (files, extra = {}) => ({ fs: memoryFs(files), workspace: 'server', env: ENV, platform: 'linux', arch: 'x64', nodeVersion: '24.1.0', ...extra });

const keyOf = (files, test = 'server/lib/a.test.js', extra = {}) => computeTestMemoKeys([test], options(files, extra)).get(test);

export {
  BASE,
  ENV,
  TREE,
  keyOf,
  memoryFs,
  options,
};
