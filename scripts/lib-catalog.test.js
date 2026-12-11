import { describe, it, expect } from 'vitest';
import { moduleSummaryTestPath } from './lib/moduleCatalog.js';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG_DIRS, catalogModuleNames, discoverSearchDirs, discoverServicesDirs, exportedNames, moduleSummary, searchCatalog, summaryProblems, SUMMARY_MAX } from './lib-catalog.js';

const SCRIPT = fileURLToPath(new URL('./lib-catalog.js', import.meta.url));

describe('moduleSummary', () => {
  it.each([
    ['a JSDoc block, stopping at the first blank line', '/**\n * Does one thing\n * well.\n *\n * Rationale.\n */\nexport const a = 1;\n', 'Does one thing well.'],
    ['text on the opening line of a block', '/** Inline summary. */\nexport const a = 1;\n', 'Inline summary.'],
    ['a line-comment run', '// First line\n// continues.\n//\n// Rationale.\nimport x from "y";\n', 'First line continues.'],
    ['a block that stops at a JSDoc tag', '/**\n * Summary.\n * @param {string} a\n */\n', 'Summary.'],
    ['a header after a shebang and tool directives', `#!/usr/bin/env node\n// @${'vitest'}-environment node\n\n// Real summary.\n`, 'Real summary.'],
    ['a file with no leading comment', 'import x from "y";\n// later comment\n', ''],
    ['an empty header', '/**\n *\n */\nexport {};\n', ''],
  ])('reads %s', (_label, source, expected) => {
    expect(moduleSummary(source)).toBe(expected);
  });
});

it('lists declared, re-exported, aliased and default exports once each', () => {
  const source = [
    'export async function load() {}',
    'export const A = 1, B = 2;',
    'export class Store {}',
    'export { a, b as renamed };',
    "export * as ns from './ns.js';",
    "export * from './flat.js';",
    'export default load;',
    'export const A2 = A;',
  ].join('\n');
  expect(exportedNames(source)).toEqual(['load', 'A', 'Store', 'A2', 'default', 'a', 'renamed', 'ns', '* from ./flat.js']);
});

describe('catalog over a directory', () => {
  const withTree = (files, fn) => {
    const root = mkdtempSync(join(tmpdir(), 'lib-catalog-'));
    try {
      mkdirSync(join(root, 'server/lib'), { recursive: true });
      for (const [name, body] of Object.entries(files)) writeFileSync(join(root, 'server/lib', name), body);
      return fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('reports missing and over-length summaries but ignores tests and fixtures', () => withTree({
    'good.js': '// Fine.\nexport const good = 1;\n',
    'bare.js': 'export const bare = 1;\n',
    'long.js': `// ${'x'.repeat(SUMMARY_MAX + 1)}\nexport const long = 1;\n`,
    'bare.test.js': 'export {};\n',
    'bare.spec.js': 'export {};\n',
    'bare.test.fixture.js': 'export {};\n',
    'bare.fixture.jsx': 'export {};\n',
  }, (root) => {
    const problems = summaryProblems('server/lib', root);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^server\/lib\/bare\.js: missing header/);
    expect(problems[1]).toMatch(new RegExp(`^server/lib/long\\.js: summary is ${SUMMARY_MAX + 1} chars`));
  }));

  it('matches every term against path, exports and the whole header', () => withTree({
    'alpha.js': '/**\n * Alpha summary.\n *\n * Mentions retries deep in the rationale.\n */\nexport const runAlpha = 1;\n',
    'beta.js': '// Beta summary.\nexport const runBeta = 1;\n',
  }, (root) => {
    const paths = (terms) => searchCatalog(terms, { dirs: ['server/lib'], root }).map((entry) => entry.path);
    expect(paths(['RETRIES'])).toEqual(['server/lib/alpha.js']);
    expect(paths(['run'])).toEqual(['server/lib/alpha.js', 'server/lib/beta.js']);
    expect(paths(['run', 'beta'])).toEqual(['server/lib/beta.js']);
  }));
});

it('prints `path — summary — exports` from the CLI and exits 1 on no match', () => {
  const found = spawnSync(process.execPath, [SCRIPT, 'libCatalogCliProbe-no-such-term'], { encoding: 'utf8' });
  expect(found.status).toBe(1);
  expect(found.stdout).toBe('');
  const hit = spawnSync(process.execPath, [SCRIPT, 'abortTimeout', '--dir', 'server/lib'], { encoding: 'utf8' });
  expect(hit.status, hit.stderr).toBe(0);
  expect(hit.stdout).toMatch(/^server\/lib\/abortTimeout\.js — .+ — .*withAbortTimeout/m);
  const bad = spawnSync(process.execPath, [SCRIPT, 'x', '--dir', 'server/nope'], { encoding: 'utf8' });
  expect(bad.status).toBe(2);
  const noFlag = spawnSync(process.execPath, [SCRIPT, 'x', '--dir', 'server/services'], { encoding: 'utf8' });
  expect(noFlag.status).toBe(2);
});

describe('repository discovery from the CLI', () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  it('finds a mounted route by method and path, including its source file', () => {
    const hit = run('--routes', 'get', '/API/AUTH/STATUS');
    expect(hit.status, hit.stderr).toBe(0);
    expect(hit.stdout.trim()).toBe('GET /api/auth/status — server/routes/auth.js');
  });

  it('finds navigation commands by label and section and lists them without a filter', () => {
    const hit = run('--nav', 'Review Hub', 'main');
    expect(hit.status, hit.stderr).toBe(0);
    expect(hit.stdout.trim()).toBe('nav.review-hub — /review — Main — Review Hub');
    const all = run('--nav');
    expect(all.status, all.stderr).toBe(0);
    expect(all.stdout).toContain('nav.dashboard — / — Main — Dashboard');
    expect(all.stdout).toContain(hit.stdout);
  });

  it('finds navigation commands by shared aliases and keywords while printing the usual row', () => {
    const hit = run('--nav', 'slack');
    expect(hit.status, hit.stderr).toBe(0);
    expect(hit.stdout.trim()).toBe('nav.messages.config — /messages/config — Comms — Config');
  });

  it('prints the same ownership patterns for an area ID and a file it owns', () => {
    const byId = run('--area', 'post');
    const byFile = run('--area', '.\\client\\src\\pages\\Post.jsx');
    expect(byId.status, byId.stderr).toBe(0);
    expect(byFile.status, byFile.stderr).toBe(0);
    expect(byId.stdout).toMatch(/^post — POST\n/);
    expect(byId.stdout).toContain('  client/src/pages/Post.jsx\n');
    expect(byFile.stdout).toBe(byId.stdout);
  });

  it.each([['--routes', 'catalogCliMissingProbe'], ['--nav', 'catalogCliMissingProbe']])(
    'exits 1 when %s finds no match',
    (...args) => {
      const result = run(...args);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe('');
    },
  );

  it.each([
    ['server/services/xSaved.js', 'x — X'],
    ['server/services/persistent/persistentMindAdapter.js', 'cos — Chief of Staff'],
  ])('prints the owner of %s', (file, owner) => {
    const result = run('--area', file);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split('\n')[0]).toBe(owner);
  });

  it('identifies tracked files shared across feature areas', () => {
    const result = run('--area', 'AGENTS.md');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('shared code: no feature area (server/lib/featureAreas.js)');
  });

  it.each(['server/services/xSavedNotTracked.js', 'server/services/persistent', 'server/services/xSaved*', '../outside.js'])(
    'reports %s as an invalid tracked-file lookup',
    (file) => {
      const result = run('--area', file);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.trim()).toBe(`Not a tracked file: ${JSON.stringify(file)}`);
    },
  );

  it.each([['--area'], ['--area', 'post', 'extra'], ['--routes', '--nav'], ['term', '--nav']])(
    'exits 2 for invalid discovery arguments starting with %s',
    (...args) => {
      const result = run(...args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('Usage:');
    },
  );
});

describe('auto-discovery', () => {
  const dirs = discoverSearchDirs();

  it('walks shared and nested lib dirs but skips internals, vendored code, and fixture dirs', () => {
    expect(dirs).toEqual(expect.arrayContaining([
      'server/lib', 'server/lib/editorial', 'server/lib/db/schema', 'server/lib/agentGuard',
      'server/lib/skills', 'server/lib/aiToolkit', 'scripts/lib', 'client/src/hooks', 'lib',
    ]));
    expect(dirs).not.toContain('server/lib/aiToolkit/internal');
    expect(dirs).not.toContain('lib/slashdo');
    expect(dirs.some((dir) => /(^|\/)(fixtures|__fixtures__|node_modules)(\/|$)/.test(dir))).toBe(false);
    expect(dirs.some((dir) => dir.startsWith('server/services'))).toBe(false);
  });

  it('requires a summary guard for every discovered directory containing modules', () => {
    for (const dir of dirs.filter((dir) => catalogModuleNames(dir).length)) {
      expect(CATALOG_DIRS, dir).toContain(dir);
    }
    for (const dir of CATALOG_DIRS) {
      expect(existsSync(new URL(`../${moduleSummaryTestPath(dir)}`, import.meta.url)), dir).toBe(true);
    }
  });

  it('searchCatalog defaults dirs from the given root', () => {
    const root = mkdtempSync(join(tmpdir(), 'lib-catalog-'));
    try {
      mkdirSync(join(root, 'server/lib/nested'), { recursive: true });
      mkdirSync(join(root, 'lib/slashdo/lib'), { recursive: true });
      writeFileSync(join(root, 'server/lib/nested/deep.js'), '// Deep.\nexport const deepThing = 1;\n');
      writeFileSync(join(root, 'lib/shared.js'), '// Shared helper.\nexport const sharedThing = 1;\n');
      writeFileSync(join(root, 'lib/slashdo/lib/vendor.js'), '// Vendored.\nexport const vendorThing = 1;\n');
      expect(searchCatalog(['thing'], { root }).map((entry) => entry.path))
        .toEqual(['lib/shared.js', 'server/lib/nested/deep.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds modules in root lib, nested dirs, and scripts/lib from the CLI', () => {
    const shared = spawnSync(process.execPath, [SCRIPT, 'sidecarAuthGate'], { encoding: 'utf8' });
    expect(shared.status, shared.stderr).toBe(0);
    expect(shared.stdout).toMatch(/^lib\/sidecarAuthGate\.js — /m);
    const hit = spawnSync(process.execPath, [SCRIPT, 'directInvocation', '--dir', 'scripts/lib'], { encoding: 'utf8' });
    expect(hit.status, hit.stderr).toBe(0);
    expect(hit.stdout).toMatch(/^scripts\/lib\/directInvocation\.js — /m);
    const nested = spawnSync(process.execPath, [SCRIPT, '', '--dir', 'server/lib/editorial'], { encoding: 'utf8' });
    expect(nested.status, nested.stderr).toBe(0);
    expect(nested.stdout).toMatch(/^server\/lib\/editorial\//m);
  });

  it('searches server/services only with --services', () => {
    expect(discoverServicesDirs()).toContain('server/services');
    const without = spawnSync(process.execPath, [SCRIPT, 'cos', '--dir', 'server/services'], { encoding: 'utf8' });
    expect(without.status).toBe(2);
    const withFlag = spawnSync(process.execPath, [SCRIPT, 'cos', '--services'], { encoding: 'utf8' });
    expect(withFlag.status, withFlag.stderr).toBe(0);
    expect(withFlag.stdout).toMatch(/^server\/services\//m);
    const scoped = spawnSync(process.execPath, [SCRIPT, 'cos', '--services', '--dir', 'server/services'], { encoding: 'utf8' });
    expect(scoped.status, scoped.stderr).toBe(0);
  });
});
