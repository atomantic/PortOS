/** Synthetic repository files, writes and green memo records shared by the runner contract suites. */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordTestMemo as recordObservedTestMemo } from './testMemoRunner.js';

// Synthetic green run results include a worker record of zero repository reads.
export function recordTestMemo(options) {
  const reads = new Map(options.passed.map(test => [test, { files: [], directories: [] }]));
  return recordObservedTestMemo({ reads, ...options });
}

export const FILES = {
  'server/vitest.config.js': 'export default {};\n',
  'server/vitest.setup.js': 'export const setup = true;\n',
  'scripts/vitestCiPool.js': 'export const vitestCiPool = () => ({});\n',
  'server/package.json': '{"name":"server"}',
  'server/package-lock.json': '{}',
  'server/node_modules/vitest/package.json': '{"name":"vitest","version":"5.0.4"}',
  'server/lib/a.js': 'export const a = 1;\n',
  'server/lib/b.js': "export const load = () => import('./lazy.js');\n",
  'server/lib/lazy.js': 'export const lazy = 1;\n',
  'server/lib/a.test.js': "import { it } from 'vitest';\nimport { a } from './a.js';\nit('a', () => {});\n",
  'server/lib/b.test.js': "import { it } from 'vitest';\nimport { load } from './b.js';\nit('b', () => {});\n",
  'server/lib/c.test.js': "import { it } from 'vitest';\nit('c', () => {});\n",
};
export const TESTS = ['lib/a.test.js', 'lib/b.test.js', 'lib/c.test.js'];

export function writeRepo(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}
