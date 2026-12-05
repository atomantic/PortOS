// test-memo: never
import { expect, it } from 'vitest';
import { guardCorpus } from '../../../../scripts/lib/guardCorpus.js';
import { moduleSpecifiers } from '../../../../scripts/lib/moduleGraph.js';
import { tokenize } from '../../../../scripts/lib/sourceTokens.js';

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE = /\.(?:test|spec|testFixtures)\./;
const TEST_PACKAGE = /^(?:(?:vitest|supertest)(?:$|\/)|@testing-library\/)/;
const TEST_ENTRY_POINTS = new Set([
  // The test commands and Vitest's setup wiring use these workspace paths.
  'server/vitest.config.js',
  'server/vitest.config.db.js',
  'server/vitest.setup.js',
  // Vitest resolves factory-free Toast mocks from this adjacent directory.
  'client/src/components/ui/__mocks__/Toast.jsx',
]);

function testImports(source, file) {
  if (!/vitest|supertest|testing-library|\\[a-z\r\n]/i.test(source)) return [];
  const { statics, deferred } = moduleSpecifiers(source, file);
  const specifiers = [...statics, ...deferred];
  if (/\brequire\b/.test(source)) {
    const tokens = tokenize(source, new Set(), { jsx: !/\.[cm]?ts$/.test(file) });
    for (const [index, token] of tokens.entries()) {
      if (token.t !== 'id' || token.v !== 'require') continue;
      const previous = tokens[index - 1];
      const [open, argument, close] = tokens.slice(index + 1, index + 4);
      if (previous?.v !== '.' && previous?.v !== '?.'
        && open?.v === '(' && argument?.t === 's' && close?.v === ')') {
        specifiers.push(argument.v);
      }
    }
  }
  return [...new Set(specifiers.filter((specifier) => TEST_PACKAGE.test(specifier)))];
}

it('rejects test-library imports in production modules', async () => {
  const corpus = guardCorpus();
  const files = corpus.indexed(['server/*', 'client/src/*']).map(({ path }) => path)
    .filter((path) => SOURCE.test(path) && !path.includes('/test/') && !TEST_FILE.test(path) && !TEST_ENTRY_POINTS.has(path));
  expect(files.filter((path) => path.startsWith('server/')).length).toBeGreaterThan(100);
  expect(files.filter((path) => path.startsWith('client/src/')).length).toBeGreaterThan(100);
  const violations = [];
  for await (const [file, source] of corpus.readSources(files, { allowMissing: true })) {
    if (source == null) continue;
    for (const specifier of testImports(source, file)) violations.push(`${file} imports ${specifier}`);
  }
  expect(violations, 'Move test-library dependencies to test files or helpers under test/.').toEqual([]);
});

it('detects static, dynamic, re-export and CommonJS imports while skipping inert text', () => {
  const source = `
    import { expect } from 'vitest';
    import '@testing-library/jest-dom/vitest';
    export * from 'vitest/config';
    const lazy = () => import('supertest');
    const request = require('supertest/lib/test');
    const template = "import 'vitest/internal'";
    // import 'vitest/node';
    import 'supertest-double';
  `;
  expect(testImports(source, 'server/example.js')).toEqual([
    'vitest', '@testing-library/jest-dom/vitest', 'vitest/config', 'supertest', 'supertest/lib/test',
  ]);
});
