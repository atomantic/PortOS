import { BASE, keyOf, memoryFs } from './testMemo.testFixtures.js';
import { describe, expect, it } from 'vitest';
import * as nodeFs from 'node:fs';
import { computeTestMemoKeys } from './testMemo/analyzer.js';
import { extractFileFacts } from './testMemo/fileFacts.js';
import { literalExports } from './testMemo/evaluator.js';
import { tokenize } from './sourceTokens.js';

describe('extractFileFacts', () => {
  it('keys a defaulted path parameter only where every call relies on the default', () => {
    const head = ["import { readdirSync } from 'fs';", "import { join } from 'path';", "const FIXTURES = join(__dirname, 'fixtures');", "const OTHER = join(__dirname, 'other');"];
    const keyed = (...lines) => {
      const facts = extractFileFacts([...head, ...lines].join('\n'), { fileRel: 'server/x.test.js', cwdRel: 'server' });
      return [facts.dirs.map((dir) => dir.rel).sort(), facts.handedDirs.slice().sort()];
    };
    const plain = 'function read(dir = FIXTURES) { return readdirSync(dir); }';
    // Every call omits the argument: the default is keyed, as before.
    expect(keyed(plain, 'read();')).toEqual([['server/fixtures'], []]);
    // Calls that disagree leave the read open (guessed and unbounded), never the default alone as if it were the value.
    const disagreeing = extractFileFacts([...head, plain, 'read(OTHER);', 'read();'].join('\n'), { fileRel: 'server/x.test.js', cwdRel: 'server' });
    expect(disagreeing.dirs).toEqual([expect.objectContaining({ rel: 'server/fixtures', guessed: true, open: true })]);
    // The issue's snippet: the default is never read, the passed path is.
    const swapped = keyed(plain, 'read(OTHER);');
    expect(swapped[0]).toContain('server/other');
    expect(swapped[0]).not.toContain('server/fixtures');
    // Destructured property: same rule per call's object literal.
    const destructured = 'function read({ dir = FIXTURES } = {}) { return readdirSync(dir); }';
    expect(keyed(destructured, 'read({});')).toEqual([['server/fixtures'], []]);
    const other = keyed(destructured, 'read({ dir: OTHER });');
    expect(other[0]).toContain('server/other');
    expect(other[0]).not.toContain('server/fixtures');
  });

  it('reads a module\'s literal string and frozen array exports, and nothing else', () => {
    const exported = literalExports([
      "export const A = 'a.json';",
      'export const B = `b.json`',
      "export const C = Object.freeze(['c0', `c1`,]);",
      "export const D = ['d'];",
      "export const E = 'e' + suffix;",
      'export const F = Object.freeze([]);',
      "export let G = 'g';",
      "const H = 'h';",
    ].join('\n'), 'server/lib/x.js');
    expect(Object.fromEntries(exported)).toEqual({
      A: { k: 'str', v: 'a.json' },
      B: { k: 'str', v: 'b.json' },
      C: { k: 'array', values: ['c0', 'c1'] },
      F: { k: 'array', values: [] },
    });
  });

  it('does not treat an array passed to a local Object.freeze as a frozen export', () => {
    expect(literalExports("const Object = getHelpers();\nexport const NAMES = Object.freeze(['f0.json']);", 'server/lib/x.js').has('NAMES')).toBe(false);
  });

  it('resolves anchored literals, directories, templates and spawned scripts', () => {
    const src = [
      "const here = dirname(fileURLToPath(import.meta.url));",
      "const ROOT = join(here, '..', '..');",
      "const fixtures = new URL('./fixtures/', import.meta.url);",
      "const text = readFileSync(`${ROOT}/docs/API.md`, 'utf8');",
      "const one = readFileSync(join(__dirname, 'x.json'));",
      "const any = readFileSync(join(fixtures.pathname, name));",
      "spawnSync(process.execPath, [join(ROOT, 'scripts', 'tool.js')], { cwd: ROOT });",
      "const tmp = readFileSync(join(tmpdir(), 'scratch.json'));",
      "const data = readFileSync(join(ROOT, 'data', 'settings.json'));",
    ].join('\n');
    const facts = extractFileFacts(src, { fileRel: 'server/lib/x.test.js', cwdRel: 'server' });
    expect(facts.paths).toEqual(expect.arrayContaining([
      { rel: 'docs/API.md', walk: false, read: true },
      { rel: 'server/lib/x.json', walk: false, read: true },
      { rel: 'scripts/tool.js', walk: true, read: false },
      { rel: 'data/settings.json', walk: false, read: true },
    ]));
    expect(facts.paths.map((p) => p.rel)).not.toContain('');
    expect(facts.dirs.map((d) => d.rel)).toContain('server/lib/fixtures');
    expect(facts.unresolvedEdges).toEqual([]);
    expect(facts.unresolvedInputs).toEqual([]);
    expect(facts.git).toBe(false);
  });

  it('reads static edges from tokens, so comments and strings cannot fake or hide one', () => {
    const src = [
      "// import ghost from './ghost.js';",
      "/* export * from './ghost2.js' */",
      "const prose = \"import x from './ghost3.js'\";",
      "import real from './real.js';",
      "export { r } from './reexport.js';",
      "import 'side';",
    ].join('\n');
    expect(extractFileFacts(src, { fileRel: 'server/lib/x.js', cwdRel: 'server' }).edges).toEqual([
      { spec: './real.js', kind: 'static' }, { spec: './reexport.js', kind: 'static' }, { spec: 'side', kind: 'static' },
    ]);
  });

  it('tokenizes JSX prose leniently and still fails closed on a broken template hole', () => {
    expect(() => tokenize("const a = <p>Don't use /sdapi/v1/* here, or `this`</p>;")).not.toThrow();
    expect(() => tokenize('const a = `unterminated ${hole')).toThrow();
  });
});

describe('data-only JS files and bounded dynamic imports (#16902)', () => {
  const analyze = (files, tests = ['server/lib/a.test.js']) => computeTestMemoKeys(tests, {
    fs: memoryFs(files),
    workspace: 'server',
  });

  it('does not walk edges of data-directory JS files with dynamic imports in gather()', () => {
    const baseFiles = {
      ...BASE,
      'server/lib/doc.js': [
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "const TEMPLATES = join(__dirname, 'templates');",
        "export const load = () => readFileSync(join(TEMPLATES, 'world.test.js'), 'utf8');",
      ].join('\n'),
      'server/lib/templates/world.test.js': "const threeUrl = getUrl();\nexport const run = async () => import(threeUrl);\n",
      'server/lib/a.test.js': "import { load } from './doc.js';\nexport const t = load;\n",
    };
    const first = analyze(baseFiles).get('server/lib/a.test.js');
    expect(first.edgesResolved).toBe(true);
    expect(first.floor.memoizable).toBe(true);
    expect(first.floor.key).not.toBeNull();

    const edited = analyze({
      ...baseFiles,
      'server/lib/templates/world.test.js': "const threeUrl = getUrl();\nexport const run = async () => import(threeUrl); // changed\n",
    }).get('server/lib/a.test.js');
    expect(edited.floor.key).not.toBe(first.floor.key);
  });

  it('resolves PATHS.slashdo dynamic imports and fails closed when fileUtils.js is mocked', () => {
    const files = {
      ...BASE,
      'server/lib/fileUtils.js': 'export const PATHS = {};\n',
      'server/lib/slashdoLoader.js': [
        "import { join } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        "import { PATHS } from './fileUtils.js';",
        "export async function render() { return import(pathToFileURL(join(PATHS.slashdo, 'src/transformer.js')).href); }",
      ].join('\n'),
      'lib/slashdo/src/transformer.js': 'export default {};\n',
      'server/lib/a.test.js': "import { render } from './slashdoLoader.js';\nexport const t = render;\n",
    };
    const res = analyze(files).get('server/lib/a.test.js');
    expect(res.edgesResolved).toBe(true);
    expect(res.floor.memoizable).toBe(true);

    const mocked = analyze({
      ...files,
      'server/lib/a.test.js': "import { vi } from 'vitest';\nvi.mock('./fileUtils.js', () => ({ PATHS: { slashdo: '/tmp' } }));\nimport { render } from './slashdoLoader.js';\nexport const t = render;\n",
    }).get('server/lib/a.test.js');
    expect(mocked.floor.memoizable).toBe(false);
  });

  it('walks a recorded mock entry again when native code loads its real implementation', () => {
    const test = 'server/lib/a.test.js';
    const entry = 'scripts/entry.js';
    const reader = 'scripts/reader.js';
    const files = {
      ...BASE,
      [test]: "vi.mock('node:fs', () => ({}));\nvi.mock('../../scripts/entry.js', () => ({}));\nrequire('../../scripts/entry.js');",
      [entry]: "export * from './reader.js';",
      [reader]: "import { readdirSync, readFileSync } from 'node:fs';\nfor (const file of readdirSync(join(__dirname, 'fixtures'))) readFileSync(join(__dirname, 'fixtures', file));",
      'scripts/fixtures/example.txt': 'example',
    };
    const records = new Map([[test, [test, entry]]]);
    expect(keyOf(files, test, { records }).recorded).toMatchObject({
      memoizable: false, reasons: expect.arrayContaining([`${reader}: relies on a directory listing, which ${test} mocks`]),
    });
  });

  it('resolves migration runner dynamic imports using default parameters and scanners while ignoring migration tests', () => {
    const files = {
      ...BASE,
      'scripts/lib/migrationFiles.js': 'export async function scanMigrationFiles() { return []; }\nexport async function scanDatabaseMigrationFiles() { return []; }\n',
      'scripts/lib/migrationLedger.js': [
        "import { join, dirname } from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        "const __dirname = dirname(fileURLToPath(import.meta.url));",
        "export const DEFAULT_MIGRATIONS_DIR = join(__dirname, '..', 'migrations');",
      ].join('\n'),
      'scripts/run-migrations.js': [
        "import { join } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        "import { DEFAULT_MIGRATIONS_DIR } from './lib/migrationLedger.js';",
        "import { scanMigrationFiles } from './lib/migrationFiles.js';",
        "export async function runMigrations({ migrationsDir = DEFAULT_MIGRATIONS_DIR, through = null } = {}) {",
        "  return runPending({ migrationsDir, through });",
        "}",
        "async function runPending({ migrationsDir, through }) {",
        "  const files = await scanMigrationFiles(migrationsDir);",
        "  for (const file of through === null ? files : files.slice(0, files.indexOf(through) + 1)) {",
        "    await import(pathToFileURL(join(migrationsDir, file)).href);",
        "  }",
        "}",
      ].join('\n'),
      'scripts/migrations/001-init.js': 'export async function up() {}\n',
      'scripts/migrations/001-init.test.js': "const u = getUrl();\nexport const t = () => import(u);\n",
      'server/lib/a.test.js': [
        "import { runMigrations } from '../../scripts/run-migrations.js';",
        "export const t = runMigrations;",
      ].join('\n'),
    };
    const first = analyze(files).get('server/lib/a.test.js');
    expect(first.edgesResolved).toBe(true);
    expect(first.floor.memoizable).toBe(true);
    expect(first.floor.key).not.toBeNull();

    const edited = analyze({
      ...files,
      'scripts/migrations/001-init.js': 'export async function up() { return 1; }\n',
    }).get('server/lib/a.test.js');
    expect(edited.floor.key).not.toBe(first.floor.key);

    const test = 'server/lib/a.test.js';
    const withMock = spec => analyze({ ...files, [test]: `vi.mock('${spec}', () => ({}));
${files[test]}` }).get(test);
    expect(withMock('node:fs/promises').floor.memoizable).toBe(true);
    expect(withMock('../../scripts/lib/migrationFiles.js').floor).toMatchObject({
      memoizable: false,
      reasons: expect.arrayContaining(['scripts/run-migrations.js: names a path through scripts/lib/migrationFiles.js, which the test mocks']),
    });
  });

  it('keys shipped SQL and JS migrations even when the recorded run only loads the DB runner', () => {
    const test = 'server/lib/a.test.js';
    const runner = 'server/scripts/run-db-migrations.js';
    const sql = 'server/scripts/db-migrations/001-schema.sql';
    const js = 'server/scripts/db-migrations/002-transform.js';
    const files = {
      ...BASE,
      [runner]: nodeFs.readFileSync(new URL('../../server/scripts/run-db-migrations.js', import.meta.url), 'utf8'),
      [test]: "import { runDbMigrations } from '../scripts/run-db-migrations.js';",
      [sql]: 'SELECT 1;',
      [js]: 'export async function up() {}',
      'server/lib/db.js': 'export const query = () => {};',
      'scripts/lib/migrationFiles.js': 'export async function scanDatabaseMigrationFiles() {}',
      'scripts/lib/directInvocation.js': 'export const isDirectlyInvoked = () => false;',
    };
    const records = new Map([[test, [runner, 'scripts/lib/migrationFiles.js', 'scripts/lib/directInvocation.js']]]);
    const keys = tree => {
      const { floor, recorded } = keyOf(tree, test, { records });
      expect(floor.memoizable).toBe(true);
      expect(recorded.memoizable).toBe(true);
      return [floor.key, recorded.key];
    };

    const baseline = keys(files);
    expect(keys({ ...files, 'server/lib/other.js': 'export const other = true;' })).toEqual(baseline);
    for (const file of [sql, js]) {
      expect(keys({ ...files, [file]: files[file] + '\n' }).every((key, i) => key !== baseline[i])).toBe(true);
    }
    expect(keys({ ...files, 'server/scripts/db-migrations/003-new.sql': 'SELECT 2;' })
      .every((key, i) => key !== baseline[i])).toBe(true);
  });
});
