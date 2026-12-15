import { TREE, keyOf } from './testMemo.testFixtures.js';
import { describe, expect, it } from 'vitest';
import { extractFileFacts } from './testMemo/fileFacts.js';

// #16602: a path with a variable segment was keyed as the directory the source
// still names, as if the read had to land inside it. A helper called with
// '../../client/src/limits.js' leaves that directory, so the key held a tree the
// test never read and missed the file it did. A variable segment now has to be
// resolved to its literal values, proven to stay under the prefix, or the test
// (or the `scripts/` member) is refused.
describe('a read whose variable segment can leave the directory the source names', () => {
  const test = 'server/lib/a.test.js';
  const EXTRA = {
    'client/src/limits.js': 'export const LIMIT = 1;\n',
    'data.reference/templates/a.png': 'png v1\n',
    'data.reference/templates/b.png': 'png v1\n',
    'server/lib/fixtures/f0.json': '{}',
    'server/lib/fixtures/f1.json': '{}',
    'server/lib/fixtures/LICENSE': 'license v1\n',
    'server/lib/fixtures/mod.js': 'export const mod = 1;\n',
    'server/lib/space name.txt': 'spaced v1\n',
    'scripts/lib/pathWithin.js': 'export const pathWithin = (dir, ...segments) => join(dir, ...segments);\n',
  };
  const PREAMBLE = [
    "import { it } from 'vitest';",
    "import { existsSync, readdirSync, readFileSync } from 'node:fs';",
    "import { readdir } from 'node:fs/promises';",
    "import * as fs from 'node:fs';",
    "import { randomUUID } from 'node:crypto';",
    "import { pathWithin } from '../../scripts/lib/pathWithin.js';",
    'const HERE = dirname(fileURLToPath(import.meta.url));',
    "const FIXTURES = join(HERE, 'fixtures');",
  ].join('\n');
  const tree = (body, extra = {}) => ({ ...TREE, ...EXTRA, ...extra, [test]: `${PREAMBLE}\n${body}\nit('x', () => {});\n` });
  const floorOf = (body, extra) => keyOf(tree(body, extra), test).floor;
  /** True when the test is keyed and its key moves with `rel`. */
  const keyedOn = (body, rel) => {
    const before = floorOf(body);
    return before.memoizable && floorOf(body, { [rel]: 'changed\n' }).key !== before.key;
  };
  const refusal = (body) => floorOf(body).reason;
  const leaves = (dir) => `${test}: reads a path with a variable segment that can leave ${dir}`;
  const through = (helper, dir) => `${test}: reads a path through ${helper}() that the analyzer cannot resolve (under ${dir})`;

  it('does not key on gitignored __pycache__ bytecode under a keyed tree', () => {
    const body = "for (const name of readdirSync(FIXTURES)) readFileSync(join(FIXTURES, name));";
    const base = floorOf(body, { 'server/lib/fixtures/x.py': 'x = 1\n' });
    const cached = floorOf(body, { 'server/lib/fixtures/x.py': 'x = 1\n', 'server/lib/fixtures/__pycache__/x.cpython-313.pyc': 'bytecode\n' });
    expect(base.memoizable).toBe(true);
    expect(cached.key).toBe(base.key);
    expect(floorOf(body, { 'server/lib/fixtures/x.py': 'x = 2\n' }).key).not.toBe(base.key);
  });

  it('keeps slash normalization and refuses another member operation only when its result can be read', () => {
    const path = "join(FIXTURES, 'f0.json')";
    const rel = 'server/lib/fixtures/f0.json';
    for (const suffix of [String.raw`.replaceAll('\\', '/')`, String.raw`.replace(/\\/g, '/')`, '.normalize()', '.toString()']) {
      expect(keyedOn(`readFileSync(${path}${suffix});`, rel), suffix).toBe(true);
    }
    const changed = `${path}.replace('.json', '.txt')`;
    const reason = 'reads a path the analyzer cannot follow through .replace()';
    for (const body of [`readFileSync(${changed});`, `execFileSync('bash', [${changed}]);`,
      `const target = ${changed}; load(normalize(target));`, `load(join(HERE, ${changed}));`,
      `load((${changed}));`, `load({ options: [${changed}] });`]) {
      expect(refusal(body), body).toBe(`${test}: ${reason}`);
    }
    for (const suffix of ['[key]', '?.[key]']) {
      expect(refusal(`readFileSync(${path}${suffix});`)).toBe(`${test}: reads a path the analyzer cannot follow through []`);
    }
    expect(floorOf(`expect({ paths: [${changed}] }).toContain('.txt');`).memoizable).toBe(true);
    const script = 'scripts/load-fixture.js';
    const scriptBody = `export const load = () => readFileSync(join(import.meta.dirname, 'f0.json').replace('.json', '.txt'));`;
    expect(floorOf("import '../../scripts/load-fixture.js';", { [script]: scriptBody }).reason).toBe(`${script}: ${reason}`);
  });

  it('refuses normalization that changes the spelling of a complete literal path', () => {
    const slashPath = String.raw`join(FIXTURES, 'sub\\f0.json')`;
    const decomposedPath = String.raw`join(FIXTURES, 'cafe\u0301.json')`;
    const normalizations = [
      [slashPath, String.raw`.replaceAll('\\', '/')`, '.replaceAll()'],
      [slashPath, String.raw`.replace(/\\/g, '/')`, '.replace()'],
      [decomposedPath, '.normalize()', '.normalize()'],
    ];
    for (const [path, operation, method] of normalizations) {
      expect(refusal(`readFileSync(${path}${operation});`)).toBe(`${test}: reads a path the analyzer cannot follow through ${method}`);
    }
  });

  it('refuses slash normalization of a guarded dynamic path unless a later guard re-bounds the normalized value', () => {
    const makeName = "const makeName = () => ['foo', '..', '..', 'outside.json'].join('\\\\');";
    for (const [operation, method] of [
      [String.raw`.replaceAll('\\', '/')`, '.replaceAll()'],
      [String.raw`.replace(/\\/g, '/')`, '.replace()'],
    ]) {
      expect(refusal(`${makeName}\nreadFileSync(pathWithin(FIXTURES, makeName())${operation});`), method)
        .toBe(`${test}: reads a path the analyzer cannot follow through ${method}`);
    }
    expect(refusal(String.raw`readFileSync(join(FIXTURES, readdirSync(FIXTURES)[0]).replaceAll('\\', '/'));`))
      .toBe(`${test}: reads a path the analyzer cannot follow through .replaceAll()`);
    // A guard on the pre-normalized path or using the normalized path as the base does not re-bound it.
    expect(refusal(`${makeName}\nconst raw = pathWithin(FIXTURES, makeName());\nconst norm = raw.replaceAll('\\\\', '/');\npathWithin(FIXTURES, raw);\nreadFileSync(norm);`))
      .toBe(`${test}: reads a path the analyzer cannot follow through .replaceAll()`);
    expect(refusal(`${makeName}\nconst norm = pathWithin(FIXTURES, makeName()).replaceAll('\\\\', '/');\nreadFileSync(pathWithin(norm, 'f0.json'));`))
      .toBe(`${test}: reads a path the analyzer cannot follow through .replaceAll()`);

    // Canonical literals, resolvable literal loops, and guards applied after normalization keep working.
    expect(keyedOn(String.raw`readFileSync(pathWithin(FIXTURES, 'f0.json').replaceAll('\\', '/'));`, 'server/lib/fixtures/f0.json')).toBe(true);
    expect(keyedOn(String.raw`for (const name of ['f0.json', 'f1.json']) readFileSync(join(FIXTURES, name).replaceAll('\\', '/'));`, 'server/lib/fixtures/f0.json')).toBe(true);
    expect(floorOf(`${makeName}\nreadFileSync(pathWithin(FIXTURES, makeName().replaceAll('\\\\', '/')));`).memoizable).toBe(true);
    expect(floorOf(`${makeName}\nconst norm = pathWithin(FIXTURES, makeName()).replaceAll('\\\\', '/');\nreadFileSync(pathWithin(FIXTURES, norm));`).memoizable).toBe(true);
  });

  it('refuses an environment-derived segment under an anchor but keeps genuinely external paths', () => {
    for (const expr of ['process.env.FIXTURE', 'process.env[envKey]', 'process.env.HOME']) {
      expect(refusal(`readFileSync(join(FIXTURES, ${expr}));`), expr).toBe(leaves('server/lib/fixtures'));
    }
    expect(refusal("const segment = process.env.FIXTURE; readFileSync(resolve(FIXTURES, segment));")).toBe(leaves('server/lib/fixtures'));
    for (const expr of ['tmpdir()', 'mkdtempSync(tmpdir())', "'/tmp/fixture.json'"]) {
      expect(floorOf(`readFileSync(resolve(FIXTURES, ${expr}));`).memoizable, expr).toBe(true);
    }
  });

  it('restarts resolve() at the rightmost proven absolute anchor and keeps join() left-to-right', () => {
    // Regression: environment-derived arguments to the left of a proven absolute anchor
    // are ignored by Node's resolve(), so the known fixture after HERE/FIXTURES is still keyed.
    const anchoredResolve = "readFileSync(resolve(process.env.FIXTURE_ROOT, FIXTURES, 'f0.json'));";
    expect(keyedOn(anchoredResolve, 'server/lib/fixtures/f0.json')).toBe(true);
    expect(keyedOn("readFileSync(resolve(join(HERE, process.argv[2]), FIXTURES, 'f0.json'));", 'server/lib/fixtures/f0.json')).toBe(true);

    // An unresolved suffix or unfollowed anchor after/without a right-side proven anchor still fails closed.
    expect(refusal("readFileSync(resolve(process.env.FIXTURE_ROOT, FIXTURES, process.env.SUB, 'f0.json'));")).toBe(leaves('server/lib/fixtures'));
    expect(refusal("readFileSync(resolve(process.env.FIXTURE_ROOT, FIXTURES, process.env.HOME));")).toBe(leaves('server/lib/fixtures'));
    expect(refusal("readFileSync(resolve(process.env.FIXTURE_ROOT, HERE.replace('a', 'b'), 'f0.json'));")).toBe(`${test}: reads a path the analyzer cannot follow through .replace()`);
    // A later external absolute value still overrides the repo anchor and remains memoizable.
    expect(floorOf("readFileSync(resolve(process.env.FIXTURE_ROOT, FIXTURES, '/tmp/fixture.json'));").memoizable).toBe(true);

    // join() does not reset at a later absolute anchor.
    const joined = [
      "import { readFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'const HERE = import.meta.dirname;',
      "readFileSync(join(process.env.FIXTURE_ROOT, HERE, 'fixture.json'));",
    ].join('\n');
    expect(extractFileFacts(joined, { fileRel: test, cwdRel: 'server' }).paths).toEqual([]);
  });

  it('keys the file a helper is called with, not the directory the helper names', () => {
    const helper = "const read = (p) => readFileSync(join(HERE, p), 'utf8');\nconst limits = read('../../client/src/limits.js');";
    expect(keyedOn(helper, 'client/src/limits.js')).toBe(true);
    // The directory guess is gone: a neighbour the helper is never called with is not an input.
    expect(floorOf(helper).memoizable).toBe(true);
    expect(keyedOn(helper, 'server/lib/unrelated.js')).toBe(false);
    const template = 'const template = (name) => readFileSync(new URL(`../../data.reference/templates/${name}`, import.meta.url));\nconst png = template(\'a.png\');';
    expect(keyedOn(template, 'data.reference/templates/a.png')).toBe(true);
    expect(keyedOn(template, 'data.reference/templates/b.png')).toBe(false);
  });

  it('refuses a helper called with anything but a literal, naming the helper and the literal directory it kept', () => {
    expect(floorOf("const read = (p) => readFileSync(join(HERE, p), 'utf8');\nread(process.argv[2]);")).toMatchObject({ memoizable: false, key: null, reason: through('read', 'server/lib') });
    // The template's literal directories are kept, where the importing file's directory used to stand in for them.
    expect(refusal('const template = (name) => readFileSync(new URL(`../../data.reference/templates/${name}`, import.meta.url));\ntemplate(process.env.TEMPLATE);'))
      .toBe(through('template', 'data.reference/templates'));
    expect(refusal("function load(name) { return readFileSync(join(FIXTURES, `${name}.json`), 'utf8'); }\nload('f0'); load(pick());")).toBe(through('load', 'server/lib/fixtures'));
  });

  it('resolves every call of a helper, every row of a literal table and every pair of two variables', () => {
    const cases = {
      'two calls': "const read = (p) => readFileSync(join(FIXTURES, p), 'utf8');\nread('f0.json'); read('f1.json');",
      'a function declaration': "function read(p) { return readFileSync(join(FIXTURES, p), 'utf8'); }\nread('f0.json'); read('f1.json');",
      'a literal table': "it.each(['f0.json', 'f1.json'])('%s', (name) => { readFileSync(join(FIXTURES, name)); });",
      'a constant array': "const NAMES = ['f0.json', 'f1.json'];\nfor (const name of NAMES) readFileSync(`${FIXTURES}/${name}`);",
      'a frozen array handed on': "const NAMES = Object.freeze(['f0', 'f1']);\nregister(NAMES);\nNAMES.forEach((name) => readFileSync(join(FIXTURES, name + '.json')));",
      'two variables': "const read = (dir, name) => readFileSync(join(HERE, dir, name));\nread('fixtures', 'f0.json'); read('.', 'fixtures/f1.json');",
      'a constant array iterated with its index': "const NAMES = ['f0.json', 'f1.json'];\nNAMES.forEach((name, i) => readFileSync(join(FIXTURES, name)));",
      'a constant array handed a one-parameter helper': "const NAMES = ['f0.json', 'f1.json'];\nconst read = (name) => readFileSync(join(FIXTURES, name));\nNAMES.forEach(read);",
      'a suffix after the variable': "for (const stem of ['f0', 'f1']) readFileSync(`${FIXTURES}/${stem}.json`);",
      'a parameter named like the directory every call passes': "const read = (FIXTURES) => [readFileSync(join(FIXTURES, 'f0.json')), readFileSync(join(FIXTURES, 'f1.json'))];\nread(FIXTURES);",
      'a function parameter named like the directory every call passes': "function read(HERE, name) { return readFileSync(join(HERE, 'fixtures', name)); }\nread(HERE, 'f0.json'); read(HERE, 'f1.json');",
      'a parameter named like one directory and passed another': "const read = (HERE) => [readFileSync(join(HERE, 'f0.json')), readFileSync(join(HERE, 'f1.json'))];\nread(FIXTURES); read(join(HERE, 'fixtures'));",
      'a constant array compared by a matcher': "const NAMES = ['f0.json', 'f1.json'];\nexpect(NAMES).toHaveLength(2);\nexpect(NAMES).not.toContain('x');\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));",
      'a suffix after a helper parameter': "const read = (stem) => readFileSync(HERE + '/fixtures/' + stem + '.json');\nread('f0'); read('f1');",
      'a helper called by another helper': "const read = (name) => readFileSync(join(FIXTURES, name));\nconst both = (stem) => read(`${stem}.json`);\nboth('f0'); both('f1');",
      'a binding inside the helper': "const read = (name) => { const file = join(FIXTURES, name); return readFileSync(file); };\nread('f0.json'); read('f1.json');",
      'dynamic scope identifiers only outside the helper': "eval('');\nfunction read(name) { /* eval */ const text = 'arguments'; return readFileSync(join(FIXTURES, name)); }\nread('f0.json'); read('f1.json');\nother.arguments;",
    };
    for (const [label, body] of Object.entries(cases)) {
      expect(keyedOn(body, 'server/lib/fixtures/f0.json'), label).toBe(true);
      expect(keyedOn(body, 'server/lib/fixtures/f1.json'), label).toBe(true);
      // Exact files, no directory: a new neighbour is not an input.
      expect(floorOf(body, { 'server/lib/fixtures/f2.json': '{}' }).key, label).toBe(floorOf(body).key);
    }
    // A name with no extension is a file all the same, and a URL is read as the URL parser reads it.
    for (const [body, read] of [
      ["const read = (p) => readFileSync(join(FIXTURES, p));\nread('LICENSE');", 'server/lib/fixtures/LICENSE'],
      ["readFileSync(join(FIXTURES, 'LICENSE'));", 'server/lib/fixtures/LICENSE'],
      ["const read = (name) => readFileSync(new URL(name, import.meta.url));\nread('space%20name.txt');", 'server/lib/space name.txt'],
      ["const read = (name) => readFileSync(new URL(name, import.meta.url));\nread('./fixture.txt?raw');", 'server/lib/fixture.txt'],
      // String concatenation continues the last segment unless a separator is written, and only join() keeps a trailing one.
      ["readFileSync(`${join(FIXTURES, 'f0')}.json`);", 'server/lib/fixtures/f0.json'],
      ["readFileSync(join(HERE, 'fixtures/') + 'f0.json');", 'server/lib/fixtures/f0.json'],
      // A URL resolves beside a base that does not end in a separator, inside one that does.
      ["readFileSync(new URL('fixture.txt', pathToFileURL(FIXTURES)));", 'server/lib/fixture.txt'],
      ["readFileSync(new URL('f0.json', pathToFileURL(FIXTURES + '/')));", 'server/lib/fixtures/f0.json'],
      // join() reads a leading separator as a plain segment.
      ["const read = (p) => readFileSync(join(HERE, p));\nread('/fixture.txt');", 'server/lib/fixture.txt'],
      ["readFileSync(join(HERE, '/fixture.txt'));", 'server/lib/fixture.txt'],
      // A helper that only builds the path: what it returns is read, whoever reads it.
      ["const dirOf = (name) => join(HERE, name);\nfor (const f of readdirSync(dirOf('fixtures'))) readFileSync(join(dirOf('fixtures'), f));", 'server/lib/fixtures/f0.json'],
      ["const fixture = (name) => join(FIXTURES, name);\nreadFileSync(fixture('LICENSE'));", 'server/lib/fixtures/LICENSE'],
      // A second declarator is a binding too, and a module path is completed the way the loader completes it.
      ["const read = (name) => { const a = 1, file = join(FIXTURES, name); return readFileSync(file); };\nread('f0.json');", 'server/lib/fixtures/f0.json'],
      ["const load = (name) => import(join(FIXTURES, name));\nawait load('mod');", 'server/lib/fixtures/mod.js'],
      ["readFileSync(join(FIXTURES, '\\x66\\u0030.json'));", 'server/lib/fixtures/f0.json'],
    ]) expect(keyedOn(body, read), body).toBe(true);
    expect(keyedOn("readFileSync(resolve(HERE, 'fixtures/') + 'f0.json');", 'server/lib/fixtures/f0.json')).toBe(false);
    // A glob pattern, resolved or literal, is every match under its directory: a new one moves the key.
    for (const glob of ["const list = (pattern) => globSync(join(FIXTURES, pattern));\nexpect(list('*.json')).toHaveLength(2);", "expect(globSync(join(FIXTURES, '*.json'))).toHaveLength(2);"]) {
      expect(floorOf(glob).memoizable, glob).toBe(true);
      expect(floorOf(glob, { 'server/lib/fixtures/new.json': '{}' }).key, glob).not.toBe(floorOf(glob).key);
    }
    // A helper nothing calls reads nothing.
    expect(keyedOn("const read = (p) => readFileSync(join(FIXTURES, p), 'utf8');", 'server/lib/fixtures/f0.json')).toBe(false);
    expect(floorOf("const read = (p) => readFileSync(join(FIXTURES, p), 'utf8');").memoizable).toBe(true);
  });

  it('keys the directory for a name that provably stays inside it', () => {
    const cases = {
      'a listing mapped over': "const all = readdirSync(FIXTURES).filter((f) => f.endsWith('.json')).map((f) => readFileSync(join(FIXTURES, f), 'utf8'));",
      'a listing kept in a constant': "const FILES = readdirSync(FIXTURES).filter((f) => f.endsWith('.json')).sort();\nexpect(FILES.length).toBeGreaterThan(0);\nfor (const file of FILES) readFileSync(join(FIXTURES, file));",
      'a helper handed to the listing': "const read = (f) => readFileSync(join(FIXTURES, f));\nconst all = readdirSync(FIXTURES).map(read);",
      'a helper called with a listed name': "const read = (f) => readFileSync(join(FIXTURES, f));\nfor (const f of fs.readdirSync(FIXTURES)) read(f);",
      'an awaited listing': "for (const f of (await readdir(FIXTURES)).slice(0, 5)) readFileSync(`${HERE}/fixtures/${f}`);",
      'a literal directory in the joined text': "readdirSync(FIXTURES).forEach((f) => readFileSync(join(HERE, `fixtures/${f}`)));",
      'a literal directory concatenated': "readdirSync(FIXTURES).forEach((f) => readFileSync(HERE + '/fixtures/' + f));",
      'a generated name': "const probe = existsSync(join(FIXTURES, `${randomUUID()}.json`));",
      'a guarded join': "const read = (...parts) => readFileSync(pathWithin(FIXTURES, ...parts));\nread(process.argv[2]);",
      'a guarded join handed on': "const read = (name) => load(pathWithin(FIXTURES, name));\nread(process.argv[2]);",
    };
    for (const [label, body] of Object.entries(cases)) {
      expect(keyedOn(body, 'server/lib/fixtures/f0.json'), label).toBe(true);
      expect(floorOf(body, { 'server/lib/fixtures/new.json': '{}' }).key, label).not.toBe(floorOf(body).key);
      // The directory keyed is the one the literal text names, not the file's own.
      expect(keyedOn(body, 'server/lib/unrelated.js'), label).toBe(false);
    }
    // All literal, a guarded join is the one file.
    const literal = "readFileSync(pathWithin(FIXTURES, 'f0.json'));";
    expect(keyedOn(literal, 'server/lib/fixtures/f0.json')).toBe(true);
    expect(keyedOn(literal, 'server/lib/fixtures/f1.json')).toBe(false);
    // It joins as path.join does: a leading separator is a plain segment.
    expect(keyedOn("readFileSync(pathWithin(HERE, '/fixtures/f0.json'));", 'server/lib/fixtures/f0.json')).toBe(true);
  });

  it('refuses every shape that only looks bounded', () => {
    const listed = (use) => `readdirSync(FIXTURES).forEach((f) => ${use});`;
    const cases = {
      // The helper has callers this file does not show.
      'an exported helper': ["export const read = (p) => readFileSync(join(FIXTURES, p));\nread('f0.json');", leaves('server/lib/fixtures')],
      'a helper handed on': ["const read = (p) => readFileSync(join(FIXTURES, p));\nread('f0.json'); register(read);", through('read', 'server/lib/fixtures')],
      'a helper stored': ["const read = (p) => readFileSync(join(FIXTURES, p));\nconst api = { read };\nread('f0.json');", through('read', 'server/lib/fixtures')],
      'a helper declared twice': ["let read = (p) => readFileSync(join(FIXTURES, p));\nread('f0.json');\nif (flag) { const read = other; }", through('read', 'server/lib/fixtures')],
      'a spread call': ["const read = (p) => readFileSync(join(FIXTURES, p));\nread(...args);", through('read', 'server/lib/fixtures')],
      'a call with no argument': ["const read = (p) => readFileSync(join(FIXTURES, p));\nread();", through('read', 'server/lib/fixtures')],
      'a default parameter': ["const read = (name, dir = 'fixtures') => readFileSync(join(HERE, dir, name));\nread('f0.json');", leaves('server/lib')],
      'a destructured parameter': ["const read = ({ name }) => readFileSync(join(FIXTURES, name));\nread({ name: 'f0.json' });", leaves('server/lib/fixtures')],
      'a parameter reassigned by an inner declaration': ["const read = (p) => { if (flag) { const p = pick(); return readFileSync(join(FIXTURES, p)); } };\nread('f0.json');", through('read', 'server/lib/fixtures')],
      'a parameter assigned in the body': ["const read = (p) => { p = pick(); return readFileSync(join(FIXTURES, p)); };\nread('f0.json');", through('read', 'server/lib/fixtures')],
      'a parameter appended to in the body': ["const read = (p) => { p += '/../../a.js'; return readFileSync(join(FIXTURES, p)); };\nread('f0.json');", through('read', 'server/lib/fixtures')],
      'a parameter overwritten by an object pattern': ["const read = (p) => { ({ p } = pick()); return readFileSync(join(FIXTURES, p)); };\nread('f0.json');", through('read', 'server/lib/fixtures')],
      'a parameter overwritten by an array pattern': ["const read = (p) => { [p] = pick(); return readFileSync(join(FIXTURES, p)); };\nread('f0.json');", through('read', 'server/lib/fixtures')],
      'an argument bound by let and assigned again': ["let name = 'f0.json';\nname = 'f1.json';\nconst read = (p) => readFileSync(join(FIXTURES, p));\nread(name);", through('read', 'server/lib/fixtures')],
      'an argument whose name an inner scope declares again': ["const NAME = 'f0.json';\nconst read = (p) => readFileSync(join(FIXTURES, p));\nfunction run(row) { const { NAME } = row; read(NAME); }", through('read', 'server/lib/fixtures')],
      'a segment assigned by a loop head': ["let name = 'f0.json';\nfor (name of [process.argv[2]]) { if (ok(name)) break; }\nreadFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a segment assigned by a pattern in a loop head': ["let name = 'f0.json';\nfor ({ name } of rows) { if (ok(name)) break; }\nreadFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a segment assigned in parentheses': ["let name = 'f0.json';\n(name) = process.argv[2];\nreadFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a segment a second declarator declares again': ["const name = 'f0.json';\nit('y', () => { const a = 1, name = process.argv[2]; readFileSync(join(FIXTURES, name)); });", leaves('server/lib/fixtures')],
      'a segment an import also names': ["import { name } from './names.js';\nit('a', () => { const name = 'f0.json'; use(name); });\nit('b', () => { readFileSync(join(FIXTURES, name)); });", leaves('server/lib/fixtures')],
      'a literal discarded by a comma': ["readFileSync(join(FIXTURES, ('f0.json', process.argv[2])));", leaves('server/lib/fixtures')],
      'a module constant under a loop variable of its name': ["const name = 'f0.json';\nfor (const name of [process.argv[2]]) if (true) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a call the tokenizer reads as text': ["function read(name) { return readFileSync(join(FIXTURES, name)); }\nif (x) { read('f0.json'); }\n/[`]/.test(s) && read(process.argv[2]); const t = `x`;", through('read', 'server/lib/fixtures')],
      'a call through .call inside an eval': ["const read = (n) => readFileSync(join(FIXTURES, n));\nread('f0.json');\neval(\"read.call(null, process.argv[2])\");", through('read', 'server/lib/fixtures')],
      // The price of not trusting the tokenizer with comments: one that spells a call costs the resolution.
      'a call spelled in a comment': ["const read = (n) => readFileSync(join(FIXTURES, n));\nread('f0.json');\n// read(process.argv[2]) is what the tokenizer could have missed", through('read', 'server/lib/fixtures')],
      'a call inside an eval': ["const read = (n) => readFileSync(join(FIXTURES, n));\nread('f0.json');\neval(\"read(process.argv[2])\");", through('read', 'server/lib/fixtures')],
      'a segment assigned by a parenthesized loop target': ["let name = 'f0.json';\nfor ((name) of [process.argv[2]]);\nreadFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a segment assigned inside an eval': ["let name = 'f0.json';\neval(\"name = process.argv[2]\");\nreadFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a segment declared again after a tagged template': ["const name = 'f0.json';\nit('y', () => { const a = String.raw`x`, name = process.argv[2]; readFileSync(join(FIXTURES, name)); });", leaves('server/lib/fixtures')],
      'a block after an arrow with no semicolon': ["const name = process.argv[2]\nconst read = (name) => readFileSync(join(FIXTURES, name))\n{\n  readFileSync(join(FIXTURES, name))\n}\nread('f0.json')", leaves('server/lib/fixtures')],
      'a call the tokenizer reads as a comment': ["function read(name) { return readFileSync(join(FIXTURES, name)); }\nif (x) { read('f0.json'); }\n/a\\//.test(s) || read(process.argv[2]);", through('read', 'server/lib/fixtures')],
      'a call through an escaped identifier': ["const read = (n) => readFileSync(join(FIXTURES, n));\nread('f0.json');\nr\\u0065ad(process.argv[2]);", through('read', 'server/lib/fixtures')],
      'a segment bound by let and assigned again': ["let name = 'f0.json';\nname = process.argv[2];\nreadFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a parameter of a function that touches arguments': ["function read(p) { arguments[0] = pick(); return readFileSync(join(FIXTURES, p)); }\nread('f0.json');", through('read', 'server/lib/fixtures')],
      'a parameter of a function with eval in a nested template': ["function read(p) { const value = `outer ${`inner ${eval(code)}`}`; return readFileSync(join(FIXTURES, p)); }\nread('f0.json');\nother.eval;", through('read', 'server/lib/fixtures')],
      'a literal with a method call on it': ["readFileSync(join(FIXTURES, 'F0.JSON'.toLowerCase()));", leaves('server/lib/fixtures')],
      'the same name bound twice, one inside the other': ["const read = (f) => ['f1.json'].map((f) => readFileSync(join(FIXTURES, f)));\nread('f0.json');", leaves('server/lib/fixtures')],
      'a parameter redeclared by an inner pattern': ["const read = (p) => { if (flag) { const { p } = pick(); return readFileSync(join(FIXTURES, p)); } };\nread('f0.json');", through('read', 'server/lib/fixtures')],
      'a spread before the argument': ["const read = (label, name) => readFileSync(join(FIXTURES, name));\nread(...labels, 'f0.json');", through('read', 'server/lib/fixtures')],
      'a literal argument with a method call on it': ["const read = (p) => readFileSync(join(FIXTURES, p));\nread('xf0.json'.slice(1));", through('read', 'server/lib/fixtures')],
      'a literal row with a method call on it': ["for (const name of ['xf0.json'.slice(1)]) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      // Not a literal and not a listed name.
      'a property of something': ["readFileSync(join(FIXTURES, entry.file));", leaves('server/lib/fixtures')],
      'a call result': ["readFileSync(join(FIXTURES, pick()));", leaves('server/lib/fixtures')],
      'a table row that is not a string': ["it.each([['f0.json', 1]])('%s', (name) => { readFileSync(join(FIXTURES, name)); });", leaves('server/lib/fixtures')],
      'a table of something that is not the test API': ["rows.each(['f0.json'])('%s', (name) => { readFileSync(join(FIXTURES, name)); });", leaves('server/lib/fixtures')],
      'the index a callback is given, not the element': ["['f0.json'].forEach((name, other) => readFileSync(join(FIXTURES, other)));", leaves('server/lib/fixtures')],
      'a table with a computed row': ["for (const name of ['f0.json', pick()]) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array that gains an element': ["const NAMES = ['f0.json'];\nNAMES.push(process.argv[2]);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array with an element assigned': ["const NAMES = ['f0.json'];\nNAMES[0] = process.argv[2];\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array literal with an empty slot': ["for (const name of ['f0', , 'f1']) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'a const array with an empty slot': ["const NAMES = ['f0', , 'f1'];\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'a const array with a leading empty slot': ["const NAMES = [, 'f1'];\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'a frozen array with an empty slot': ["const NAMES = Object.freeze(['f0', , 'f1']);\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'a table with an empty slot': ["it.each(['f0', , 'f1'])('x', (name) => { readFileSync(join(FIXTURES, `${name}.json`)); });", leaves('server/lib/fixtures')],
      'an array with an element deleted': ["const NAMES = ['f0', 'f1'];\ndelete NAMES[1];\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array with an element deleted in parentheses': ["const NAMES = ['f0', 'f1'];\ndelete (NAMES[1]);\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array with an element deleted for its value': ["const NAMES = ['f0', 'f1'];\nvoid delete NAMES[0];\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array with an element incremented in parentheses': ["const NAMES = ['f0', 'f1'];\n++(NAMES[5]);\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array lengthened by an update': ["const NAMES = ['f0', 'f1'];\nNAMES.length++;\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array lengthened by a prefix update': ["const NAMES = ['f0', 'f1'];\n++NAMES.length;\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array lengthened in parentheses': ["const NAMES = ['f0', 'f1'];\n++(NAMES.length);\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array whose length is assigned in parentheses': ["const NAMES = ['f0', 'f1'];\n(NAMES.length) = 5;\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array element assigned by a loop head': ["const NAMES = ['f0', 'f1'];\nfor (NAMES[0] of other) {}\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array element assigned by a loop head in parentheses': ["const NAMES = ['f0', 'f1'];\nfor ((NAMES[0]) of other) {}\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array lengthened by a loop head': ["const NAMES = ['f0', 'f1'];\nfor (NAMES.length of sizes) {}\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array lengthened by a loop head in parentheses': ["const NAMES = ['f0', 'f1'];\nfor ((NAMES.length) of sizes) {}\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'an array element assigned through a parenthesized pattern': ["const NAMES = ['f0', 'f1'];\n[(NAMES[0])] = pair;\nfor (const name of NAMES) readFileSync(join(FIXTURES, `${name}.json`));", leaves('server/lib/fixtures')],
      'a parameter updated in parentheses': ["const read = (p) => { (p)++; return readFileSync(join(FIXTURES, `${p}.json`)); };\nread('f0');", through('read', 'server/lib/fixtures')],
      'a parameter updated by a prefix in parentheses': ["const read = (p) => { ++(p); return readFileSync(join(FIXTURES, `${p}.json`)); };\nread('f0');", through('read', 'server/lib/fixtures')],
      'a parameter assigned through a parenthesized pattern': ["const read = (p) => { [(p)] = ['zz']; return readFileSync(join(FIXTURES, `${p}.json`)); };\nread('f0');", through('read', 'server/lib/fixtures')],
      'a parameter assigned through a parenthesized property': ["const read = (p) => { ({ a: (p) } = { a: 'zz' }); return readFileSync(join(FIXTURES, `${p}.json`)); };\nread('f0');", through('read', 'server/lib/fixtures')],
      'an array whose iteration callback takes every argument': ["const NAMES = ['f0.json'];\nNAMES.forEach((...all) => all[2].push(process.argv[2]));\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array whose iteration callback takes the array': ["const NAMES = ['f0.json'];\nNAMES.forEach((name, i, all) => all.push(process.argv[2]));\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array iterated by a function with its own arguments': ["const NAMES = ['f0.json'];\nNAMES.forEach(function () { arguments[2].push(process.argv[2]); });\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array iterated by a helper that takes the array': ["const grow = (name, i, all) => all.push(process.argv[2]);\nconst NAMES = ['f0.json'];\nNAMES.forEach(grow);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array reduced by a callback that takes the array': ["const NAMES = ['f0.json'];\nNAMES.reduce((sum, name, i, all) => all.push(process.argv[2]), 0);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a listed array whose iteration callback takes the array': ["const FILES = readdirSync(FIXTURES);\nFILES.some((f, i, all) => all.push(process.argv[2]));\nfor (const f of FILES) readFileSync(join(FIXTURES, f));", leaves('server/lib/fixtures')],
      'an array written through the array a method returns': ["const NAMES = ['f0.json'];\nNAMES.sort().push(process.argv[2]);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array aliased by valueOf': ["const NAMES = ['f0.json'];\nconst same = NAMES.valueOf();\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a frozen array an inner scope declares again': ["const NAMES = Object.freeze(['f0.json']);\nfunction run(row) { const { NAMES } = row; for (const name of NAMES) readFileSync(join(FIXTURES, name)); }", leaves('server/lib/fixtures')],
      'a value with a windows separator': ["const read = (p) => readFileSync(join(FIXTURES, p));\nread('sub\\\\f0.json');", leaves('server/lib/fixtures')],
      'an array filtered by a callback that takes the array': ["['f0.json', 'f1.json'].filter((n, i, all) => { all[1] = process.argv[2]; return true; }).forEach((name) => readFileSync(join(FIXTURES, name)));", leaves('server/lib/fixtures')],
      'an array iterated by a callback that takes the array': ["['f0.json', 'f1.json'].forEach((name, i, all) => { all[1] = process.argv[2]; readFileSync(join(FIXTURES, name)); });", leaves('server/lib/fixtures')],
      'an array iterated by a function, which has arguments': ["['f0.json'].forEach(function (name) { arguments[2][1] = process.argv[2]; readFileSync(join(FIXTURES, name)); });", leaves('server/lib/fixtures')],
      'a listing mapped by a helper that takes the array': ["const read = (f, i, all) => { all[i + 1] = process.argv[2]; return readFileSync(join(FIXTURES, f)); };\nconst texts = readdirSync(FIXTURES).map(read);", through('read', 'server/lib/fixtures')],
      'an element assigned through a pattern': ["const NAMES = ['f0.json'];\n([NAMES[0]] = [process.argv[2]]);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an adding method called by computed name': ["const NAMES = ['f0.json'];\nNAMES['push'](process.argv[2]);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array handed alone to an each that is not the test API': ["const NAMES = ['f0.json'];\nrows.each(NAMES);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array handed to an each that is not the test API': ["const NAMES = ['f0.json'];\nrows.each(NAMES, grow);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an unfrozen copy of a frozen array': ["const NAMES = Object.freeze(['f0.json']).slice();\nNAMES.push(process.argv[2]);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an optional call of an iteration method': ["const NAMES = ['f0.json'];\nNAMES.forEach?.((n, i, all) => { all.push(process.argv[2]); });\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an optional call by computed name': ["const NAMES = ['f0.json'];\nNAMES['push']?.(process.argv[2]);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a callback that was given another function': ["const NAMES = ['f0.json'];\nlet cb = (n) => n;\ncb = (n, i, all) => { all.push(process.argv[2]); };\nNAMES.forEach(cb);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a replacer bound to the array': ["const NAMES = ['f0.json'];\nJSON.stringify(NAMES, function (k, v) { this.push?.(process.argv[2]); return v; });\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a mapper bound to the array': ["const NAMES = ['f0.json'];\nArray.from(NAMES, function () { this.push(process.argv[2]); }, NAMES);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a local function named expect': ["const NAMES = ['f0.json'];\nfunction expect(list) { list.push(process.argv[2]); return { toHaveLength() {} }; }\nexpect(NAMES).toHaveLength(2);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array whose method was replaced': ["const NAMES = ['f0.json'];\nNAMES.map = (cb) => cb(process.argv[2]);\nNAMES.map((name) => readFileSync(join(FIXTURES, name)));", leaves('server/lib/fixtures')],
      'an index into an object that only looks like an array': ["const table = { 'f0.json': [process.argv[2]] }\n['f0.json'].forEach((name) => readFileSync(join(FIXTURES, name)))", leaves('server/lib/fixtures')],
      'an array handed to a matcher that calls back': ["const NAMES = ['f0.json'];\nexpect(NAMES).toSatisfy((list) => list.push(process.argv[2]));\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an array handed to expect and kept': ["const NAMES = ['f0.json'];\nconst held = expect(NAMES);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a var loop variable assigned after the loop': ["for (var name of ['f0.json']) { it('reads', () => readFileSync(join(FIXTURES, name))); }\nname = process.argv[2];", leaves('server/lib/fixtures')],
      'a loop variable with no declaration': ["let name;\nfor (name of ['f0.json']) { it('reads', () => readFileSync(join(FIXTURES, name))); }\nname = process.argv[2];", leaves('server/lib/fixtures')],
      'an array frozen by a local Object': ["const Object = { freeze: (xs) => [...xs, process.argv[2]] };\nconst NAMES = Object.freeze(['f0.json']);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a literal frozen by a local Object': ["const Object = { freeze: (xs) => [...xs, process.argv[2]] };\nfor (const name of Object.freeze(['f0.json'])) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      // A parameter or loop variable named like a module-level directory is that directory only when every call passes it.
      'a directory parameter called with two directories': ["const read = (FIXTURES) => readFileSync(join(FIXTURES, 'f0.json'));\nread(FIXTURES); read(HERE);", through('read', 'server/lib/fixtures')],
      'a directory parameter called with an unknown directory': ["const read = (FIXTURES) => readFileSync(join(FIXTURES, 'f0.json'));\nread(process.argv[2]);", through('read', 'server/lib/fixtures')],
      'a directory parameter of an exported helper': ["export const read = (FIXTURES) => readFileSync(join(FIXTURES, 'f0.json'));\nread(FIXTURES);", leaves('server/lib/fixtures')],
      'a directory parameter assigned in the body': ["const read = (FIXTURES) => { FIXTURES = pick(); return readFileSync(join(FIXTURES, 'f0.json')); };\nread(FIXTURES);", through('read', 'server/lib/fixtures')],
      'a directory parameter of a helper handed on': ["const read = (FIXTURES) => readFileSync(join(FIXTURES, 'f0.json'));\nread(FIXTURES); register(read);", through('read', 'server/lib/fixtures')],
      'a directory parameter after a spread argument': ["const read = (skip, FIXTURES) => readFileSync(join(FIXTURES, 'f0.json'));\nread(...none, FIXTURES);", through('read', 'server/lib/fixtures')],
      'a directory parameter called with a listed directory': ["const read = (FIXTURES) => readFileSync(join(FIXTURES, 'f0.json'));\nfor (const d of readdirSync(HERE)) read(join(HERE, d));", through('read', 'server/lib/fixtures')],
      'a directory parameter of a callback': ["dirs.forEach((FIXTURES) => readFileSync(join(FIXTURES, 'f0.json')));", leaves('server/lib/fixtures')],
      'a directory loop variable': ["for (const FIXTURES of dirs) readFileSync(join(FIXTURES, 'f0.json'));", leaves('server/lib/fixtures')],
      'a directory parameter of a method': ["const api = { read(FIXTURES) { return readFileSync(join(FIXTURES, 'f0.json')); } };\napi.read(FIXTURES);", leaves('server/lib/fixtures')],
      'a local arrow named expect': ["const NAMES = ['f0.json'];\nconst expect = (list) => { list.push(process.argv[2]); return { toHaveLength() {} }; };\nexpect(NAMES).toHaveLength(2);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a local arrow named Boolean': ["const NAMES = ['f0.json'];\nconst Boolean = (v, i, all) => { all.push(process.argv[2]); return true; };\nNAMES.filter(Boolean);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an element assigned in parentheses': ["const NAMES = ['f0.json'];\n(NAMES[1]) = process.argv[2];\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a method replaced through a pattern': ["const NAMES = ['f0.json'];\n({ map: NAMES.map } = { map: (cb) => cb(process.argv[2]) });\nNAMES.map((name) => readFileSync(join(FIXTURES, name)));", leaves('server/lib/fixtures')],
      'an array handed to unknown code': ["const NAMES = ['f0.json'];\nfill(NAMES);\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'an exported array': ["export const NAMES = ['f0.json'];\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'a rebindable array': ["let NAMES = ['f0.json'];\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));", leaves('server/lib/fixtures')],
      'more values than are worth resolving': [`const NAMES = [${Array.from({ length: 65 }, (_, i) => `'f${i}.json'`).join(', ')}];\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));`, leaves('server/lib/fixtures')],
      // A listed name that is changed, replaced or followed by a climb.
      'a listed name rewritten': [listed("readFileSync(join(FIXTURES, f.replace('a', '../')))"), leaves('server/lib/fixtures')],
      'a listed name indexed': [listed('readFileSync(join(FIXTURES, f[0]))'), leaves('server/lib/fixtures')],
      'a listed name in a ternary': [listed("readFileSync(join(FIXTURES, f === 'f0.json' ? '../../a.js' : f))"), leaves('server/lib/fixtures')],
      'a listed name and-ed away': [listed('readFileSync(join(FIXTURES, f && other))'), leaves('server/lib/fixtures')],
      'a listed name discarded by a comma': [listed('readFileSync(join(FIXTURES, (f, other)))'), leaves('server/lib/fixtures')],
      'a listed name discarded by a comma in a template hole': [listed('readFileSync(`${FIXTURES}/${f, other}`)'), leaves('server/lib/fixtures')],
      'a listed name in a template hole with more in it': [listed('readFileSync(`${FIXTURES}/${f || other}`)'), leaves('server/lib/fixtures')],
      'a climb after a listed name': [listed("readFileSync(join(FIXTURES, f, '..', '..', 'a.js'))"), leaves('server/lib/fixtures')],
      'a climb written into the template': [listed('readFileSync(`${FIXTURES}/${f}/../../a.js`)'), leaves('server/lib/fixtures')],
      'a climb split across two literals': [listed("readFileSync(join(FIXTURES, f + '/.' + './../a.js'))"), leaves('server/lib/fixtures')],
      'a windows climb after a listed name': [listed("readFileSync(join(FIXTURES, f + '\\\\..\\\\..\\\\a.js'))"), leaves('server/lib/fixtures')],
      'a windows climb written before a listed name': [listed("readFileSync(join(HERE, 'fixtures\\\\..\\\\..\\\\' + f))"), leaves('server/lib')],
      'a listed name assigned in its loop': ["for (let f of readdirSync(FIXTURES)) { f = process.argv[2]; readFileSync(join(FIXTURES, f)); }", leaves('server/lib/fixtures')],
      'a listed name after an unknown directory': [listed('readFileSync(join(FIXTURES, entry.dir, f))'), leaves('server/lib/fixtures')],
      'a climbing URL relative to a listed entry': [listed("readFileSync(new URL('../../a.js', pathToFileURL(join(FIXTURES, f))))"), leaves('server/lib/fixtures')],
      'the parent of a listed entry': [listed('readdirSync(dirname(join(FIXTURES, f)))'), leaves('server/lib/fixtures')],
      'the grandparent of a listed entry': [listed("readFileSync(join(dirname(dirname(join(FIXTURES, f))), 'a.js'))"), leaves('server/lib/fixtures')],
      'the parent of a guarded join': ["readFileSync(join(dirname(pathWithin(FIXTURES, pick())), 'a.js'));", leaves('server/lib/fixtures')],
      'a URL beside a guarded join': ["readFileSync(new URL('a.js', pathToFileURL(pathWithin(FIXTURES, pick()))));", leaves('server/lib/fixtures')],
      'an encoded climb relative to a listed entry': [listed("readFileSync(new URL('%2e%2e/a.js', pathToFileURL(join(FIXTURES, f))))"), leaves('server/lib/fixtures')],
      'a climb spelled across three literals': [listed("readFileSync(join(FIXTURES, f) + '/.' + './.' + './a.js')"), leaves('server/lib/fixtures')],
      'a listing by a second declarator of the imported name': ["it('y', () => { const a = 1, readdirSync = () => [pick()]; for (const f of readdirSync(FIXTURES)) readFileSync(join(FIXTURES, f)); });", leaves('server/lib/fixtures')],
      'a listing through a namespace that was written to': ["fs.readdirSync = () => [pick()];\nfor (const f of fs.readdirSync(FIXTURES)) readFileSync(join(FIXTURES, f));", leaves('server/lib/fixtures')],
      'a listing through a namespace that was handed on': ["Object.assign(fs, { readdirSync: () => [pick()] });\nfor (const f of fs.readdirSync(FIXTURES)) readFileSync(join(FIXTURES, f));", leaves('server/lib/fixtures')],
      'a suffix glued onto a guarded join': ["readFileSync(pathWithin(FIXTURES, pick()) + '.json');", leaves('server/lib/fixtures')],
      'a URL built from text with URL syntax in it': ["const read = (n) => readFileSync(new URL(pathToFileURL(FIXTURES).href + '/' + n));\nread('f0.json?raw');", leaves('server/lib/fixtures')],
      'a URL of a path with a hash in its name': ["readFileSync(new URL(pathToFileURL(join(FIXTURES, 'a#b.json'))));", leaves('server/lib/fixtures')],
      'a listing through a namespace member that was written to': ["fs.promises.readdir = async () => [pick()];\nfor (const f of await fs.promises.readdir(FIXTURES)) readFileSync(join(FIXTURES, f));", leaves('server/lib/fixtures')],
      'a listing through a namespace that was aliased': ["const p = fs.promises;\np.readdir = async () => [pick()];\nfor (const f of await fs.promises.readdir(FIXTURES)) readFileSync(join(FIXTURES, f));", leaves('server/lib/fixtures')],
      'a listing by a declarator after a function expression': ["it('y', () => { const a = function f() {}, readdirSync = () => [pick()]; for (const f of readdirSync(FIXTURES)) readFileSync(join(FIXTURES, f)); });", leaves('server/lib/fixtures')],
      'a guard declared after a class expression': ["it('y', () => { const A = class A {}, pathWithin = (d, s) => join(d, s); readFileSync(pathWithin(FIXTURES, pick())); });", leaves('server/lib/fixtures')],
      'a guard the file mocks': ["vi.mock('../../scripts/lib/pathWithin.js', () => ({ pathWithin: (d, s) => join(d, s) }));\nreadFileSync(pathWithin(FIXTURES, pick()));", leaves('server/lib/fixtures')],
      'a listed name glued to the directory': [listed('readFileSync(`${FIXTURES}${f}`)'), leaves('server/lib/fixtures')],
      'a listed name as a URL': [listed('readFileSync(new URL(f, import.meta.url))'), leaves('server/lib')],
      'a listed name under a URL directory': [listed('readFileSync(new URL(`./fixtures/${f}`, import.meta.url))'), leaves('server/lib/fixtures')],
      'mapped names': ["readdirSync(FIXTURES).map((f) => f.slice(1)).forEach((f) => readFileSync(join(FIXTURES, f)));", leaves('server/lib/fixtures')],
      'directory entries, not names': ["for (const f of readdirSync(FIXTURES, { withFileTypes: true })) readFileSync(join(FIXTURES, f));", leaves('server/lib/fixtures')],
      'a listing by some other readdir': ["for (const f of store.readdir()) readFileSync(join(FIXTURES, f));", leaves('server/lib/fixtures')],
      'a listing by a local of the imported name': ["function run(list) { const readdirSync = list; for (const f of readdirSync(FIXTURES)) readFileSync(join(FIXTURES, f)); }", leaves('server/lib/fixtures')],
      'an id from a parameter named randomUUID': ["const read = (randomUUID) => readFileSync(join(HERE, `fixtures/${randomUUID()}`));\nread(() => '../a.js');", leaves('server/lib/fixtures')],
      'a join through a parameter named pathWithin': ["function run(pathWithin) { return readFileSync(pathWithin(FIXTURES, process.argv[2])); }", leaves('server/lib/fixtures')],
      'a listing by a shadowed readdirSync': ["function listAll(readdirSync) { for (const f of readdirSync(FIXTURES)) readFileSync(join(FIXTURES, f)); }", leaves('server/lib/fixtures')],
      'a listed array that gains an element': ["const FILES = readdirSync(FIXTURES);\nFILES.unshift(process.argv[2]);\nfor (const f of FILES) readFileSync(join(FIXTURES, f));", leaves('server/lib/fixtures')],
      // A guard is trusted only around the directory it guards.
      'a guarded join under an unknown directory': ["readFileSync(pathWithin(join(FIXTURES, entry.dir), 'f0.json'));", leaves('server/lib/fixtures')],
      'a guarded join with a climb after it': ["readFileSync(join(pathWithin(FIXTURES, process.argv[2]), '..', '..', 'a.js'));", leaves('server/lib/fixtures')],
    };
    for (const [label, [body, reason]] of Object.entries(cases)) {
      expect(floorOf(body), label).toMatchObject({ memoizable: false, key: null });
      expect(floorOf(body).reasons, label).toContain(reason);
    }
  });

  it('trusts readdir, randomUUID and pathWithin only as imported from the modules that define them', () => {
    const guessed = (...lines) => [...new Set(extractFileFacts(lines.join('\n'), { fileRel: test, cwdRel: 'server' }).dirs
      .filter((dir) => dir.guessed).map((dir) => `${dir.rel}: ${dir.open ? 'unbounded' : 'contained'}`))];
    const contained = ['server/lib/fixtures: contained'];
    const unbounded = ['server/lib/fixtures: unbounded'];
    const listing = "for (const f of readdirSync(join(__dirname, 'fixtures'))) readFileSync(join(__dirname, 'fixtures', f));";
    expect(guessed("import { readdirSync, readFileSync } from 'node:fs';", listing)).toEqual(contained);
    expect(guessed("import { readdirSync as list } from 'fs';", listing.replace('readdirSync(', 'list('))).toEqual(contained);
    expect(guessed("const { readdirSync } = require('node:fs');", listing)).toEqual(contained);
    expect(guessed("import { promises as fsp } from 'node:fs';", listing.replace('readdirSync(', 'await fsp.readdir('))).toEqual(contained);
    expect(guessed(listing)).toEqual(unbounded);
    expect(guessed("import { readdirSync } from './fakeFs.js';", listing)).toEqual(unbounded);
    expect(guessed("import { readdirSync } from 'node:fs';", listing.replace('readdirSync(', 'store.readdirSync('))).toEqual(unbounded);
    const named = "const probe = existsSync(join(__dirname, 'fixtures', `${randomUUID()}.json`));";
    expect(guessed("import { randomUUID } from 'node:crypto';", named)).toEqual(contained);
    expect(guessed("import { randomUUID } from './ids.js';", named)).toEqual(unbounded);
    expect(guessed("import { randomUUID as id } from 'node:crypto';", named)).toEqual(unbounded);
    expect(guessed("import * as nodeCrypto from 'node:crypto';", "import { randomUUID } from 'node:crypto';", "vi.spyOn(nodeCrypto, 'randomUUID').mockReturnValue('../../a');", named)).toEqual(unbounded);
    const guard = "const read = (name) => readFileSync(pathWithin(join(__dirname, 'fixtures'), name));\nread(process.argv[2]);";
    expect(guessed("import { pathWithin } from '../../scripts/lib/pathWithin.js';", guard)).toEqual(contained);
    // The guard imported without its extension is the guard; mocked, it is refused (above).
    expect(guessed("import { pathWithin } from '../../scripts/lib/pathWithin';", guard)).toEqual(contained);
    // Any other function of that name is an unknown call, as it always was: no directory is claimed for it.
    // A module the file mocks or spies on returns what the test tells it to.
    expect(guessed("import { readdirSync, readFileSync } from 'node:fs';", "vi.mock('node:fs', () => ({ readdirSync: () => ['../../a.js'] }));", listing)).toEqual(unbounded);
    expect(guessed("import fs, { readdirSync } from 'node:fs';", "vi.spyOn(fs, 'readdirSync').mockReturnValue(['../../a.js']);", listing)).toEqual(unbounded);
    expect(guessed("import { randomUUID } from 'node:crypto';", "vi.mock('node:crypto', () => ({ randomUUID: () => '../../a' }));", named)).toEqual(unbounded);
    expect(guessed("import { pathWithin } from '../../scripts/lib/pathWithin.js';", "vi.mock('../../scripts/lib/pathWithin.js', () => ({ pathWithin: (dir, name) => join(dir, name) }));", guard)).toEqual(unbounded);
    // However the module is named: an import() promise, a template, a path with no extension.
    expect(guessed("import { readdirSync, readFileSync } from 'node:fs';", "vi.mock(import('node:fs'), async (original) => ({ ...(await original()), readdirSync: () => ['../../a.js'] }));", listing)).toEqual(unbounded);
    expect(guessed("import { randomUUID } from 'node:crypto';", "vi.mock(`node:crypto`, () => ({ randomUUID: () => '../../a' }));", named)).toEqual(unbounded);
    expect(guessed("import { pathWithin } from '../../scripts/lib/pathWithin.js';", "vi.mock('../../scripts/lib/pathWithin', () => ({ pathWithin: (dir, name) => join(dir, name) }));", guard)).toEqual(unbounded);
    for (const imported of ["import { pathWithin } from './pathWithin.js';", "import { join as pathWithin } from '../../scripts/lib/pathWithin.js';", 'const pathWithin = (dir, name) => join(dir, name);']) {
      expect(guessed(imported, guard), imported).toEqual([]);
    }
  });

  it('trusts nothing a setup file or an imported helper mocks', () => {
    const generated = "const probe = existsSync(join(FIXTURES, `${randomUUID()}.json`));";
    const mock = "vi.mock('node:crypto', () => ({ randomUUID: () => '../../a' }));\n";
    expect(floorOf(generated).memoizable).toBe(true);
    // The workspace setup file, or a module it imports: mocked for every test.
    expect(floorOf(generated, { 'server/vitest.setup.js': mock })).toMatchObject({ memoizable: false, reason: leaves('server/lib/fixtures') });
    expect(floorOf(generated, { 'server/vitest.setup.js': "import './test/mocks.js';\n", 'server/test/mocks.js': mock }))
      .toMatchObject({ memoizable: false, reason: leaves('server/lib/fixtures') });
    // A helper the test imports registers its mock for the test as well.
    expect(floorOf(`import './mocks.js';\n${generated}`, { 'server/lib/mocks.js': mock }))
      .toMatchObject({ memoizable: false, reason: `${test}: relies on randomUUID(), which server/lib/mocks.js mocks` });
    expect(floorOf(`import './mocks.js';\n${generated}`, { 'server/lib/mocks.js': 'export const unrelated = 1;\n' }).memoizable).toBe(true);
    // A replaced guard returns what it likes, whatever it is handed: literal segments, a listed
    // directory, a result that is joined on. Each is a path this file only has the guard's word for.
    const guardMock = "vi.mock('../../scripts/lib/pathWithin.js', () => ({ pathWithin: () => '/elsewhere/a.js' }));\n";
    for (const read of [
      "readFileSync(pathWithin(FIXTURES, 'f0.json'));",
      "readFileSync(join(pathWithin(HERE, 'fixtures'), 'f0.json'));",
      'for (const d of readdirSync(HERE)) readFileSync(pathWithin(join(HERE, d), process.argv[2]));',
      'readFileSync(pathWithin(FIXTURES, process.argv[2]));',
    ]) {
      expect(floorOf(`import './mocks.js';\n${read}`, { 'server/lib/mocks.js': guardMock }), read)
        .toMatchObject({ memoizable: false, reason: `${test}: relies on pathWithin(), which server/lib/mocks.js mocks` });
      expect(floorOf(`import './mocks.js';\n${read}`, { 'server/lib/mocks.js': 'export const unrelated = 1;\n' }).memoizable, read).toBe(true);
    }
  });

  it('never drops a read the scope rules took the constant away from', () => {
    // A text constant is unknown where a parameter or a loop variable has its name. Read as a whole
    // path, unknown text is runtime data and no input, so the file the constant names stays keyed.
    const text = "const FILE = 'lib/fixtures/f0.json';\n";
    for (const body of [
      `${text}items.forEach((FILE) => FILE);\nreadFileSync(FILE);`,
      `${text}const read = (FILE) => readFileSync(FILE);\nread(FILE);`,
      `${text}const read = (FILE) => readFileSync(resolve(FILE));\nread(FILE);`,
      `${text}for (const FILE of items) readFileSync(FILE);`,
      "const STEM = 'lib/fixtures/f0';\nitems.forEach((STEM) => STEM);\nreadFileSync(`${STEM}.json`);",
      "const STEM = 'lib/fixtures/f0';\nconst read = (STEM) => readFileSync(`${STEM}.json`);\nread(STEM);",
    ]) {
      expect(keyedOn(body, 'server/lib/fixtures/f0.json'), body).toBe(true);
    }
    // Machine-local state stays what it was read as, too.
    const home = "const STATE = join(homedir(), '.state');\nconst read = (STATE) => readFileSync(join(STATE, 'a.json'));\nread(STATE);";
    expect(floorOf(home).memoizable).toBe(false);
  });

  it('counts a mock only against a read that relies on it, from a member that runs', () => {
    const generated = "const probe = existsSync(join(FIXTURES, `${randomUUID()}.json`));";
    const mock = "vi.mock('node:crypto', () => ({ randomUUID: () => '../../a' }));\n";
    // A script that names a lock file with a UUID reads nothing by it: the mock of a helper beside it takes no proof away.
    const tool = { 'scripts/tool.js': "import { randomUUID } from 'node:crypto';\nimport { renameSync } from 'node:fs';\nexport function retire(lockDir) {\n  const retired = `${lockDir}.retired-${randomUUID()}`;\n  renameSync(lockDir, retired);\n  return randomUUID();\n}\n" };
    expect(floorOf("import './mocks.js';\nimport { retire } from '../../scripts/tool.js';", { ...tool, 'server/lib/mocks.js': mock }).memoizable).toBe(true);
    // A test file this one only reads as text never runs here, so its mock is registered for nobody.
    const sibling = { 'server/lib/sibling.test.js': `import { vi } from 'vitest';\n${mock}` };
    expect(floorOf(`const text = readFileSync(join(HERE, 'sibling.test.js'), 'utf8');\n${generated}`, sibling).memoizable).toBe(true);
    expect(floorOf(`import './sibling.test.js';\n${generated}`, sibling))
      .toMatchObject({ memoizable: false, reason: `${test}: relies on randomUUID(), which server/lib/sibling.test.js mocks` });
  });

  it('refuses the recorded key too, a script the test imports, and a product module', () => {
    const open = "const read = (p) => readFileSync(join(HERE, p), 'utf8');\nread(process.argv[2]);";
    const recorded = keyOf(tree(open), test, { records: new Map([[test, [test]]]) }).recorded;
    expect(recorded).toMatchObject({ memoizable: false, reason: through('read', 'server/lib') });
    const member = (rel) => ({ [rel]: "export const read = (p) => readFileSync(new URL(`./fixtures/${p}`, import.meta.url));\n" });
    const tooling = floorOf("import { read } from '../../scripts/tool.js';", { ...member('scripts/tool.js'), 'scripts/fixtures/s0.json': '{}' });
    expect(tooling).toMatchObject({ memoizable: false, reason: 'scripts/tool.js: reads a path with a variable segment that can leave scripts/fixtures' });
    // A library module reads such a path wherever its caller's name or its own data lands, which no
    // key line follows: until #16660 it kept the prefix as a guess, so a test was skipped after the
    // file the module really read changed.
    const library = "import { read } from './reader.js';";
    expect(floorOf(library, member('server/lib/reader.js'))).toMatchObject({ memoizable: false, reason: 'server/lib/reader.js: reads a path with a variable segment that can leave server/lib/fixtures' });
    const recordedLibrary = keyOf(tree(library, member('server/lib/reader.js')), test, { records: new Map([[test, [test, 'server/lib/reader.js']]]) }).recorded;
    expect(recordedLibrary).toMatchObject({ memoizable: false, reason: 'server/lib/reader.js: reads a path with a variable segment that can leave server/lib/fixtures' });
    // An unresolved path in a helper still fails closed when its parameter shadows a directory constant.
    const shadowing = { 'server/lib/reader.js': "const HERE = dirname(fileURLToPath(import.meta.url));\nexport function read(HERE) { return readFileSync(join(HERE, 'fixtures/f0.json')); }\n" };
    expect(floorOf(library, shadowing)).toMatchObject({ memoizable: false, reason: 'server/lib/reader.js: reads a path with a variable segment that can leave server/lib' });
  });

  it('follows a variable module path only as far as it is bounded', () => {
    const load = (call) => `const load = (f) => import(pathToFileURL(join(HERE, 'mods', f)).href);\n${call}`;
    const mods = { 'server/lib/mods/m0.js': 'export const m = 0;\n' };
    const listed = load("await Promise.all(readdirSync(join(HERE, 'mods')).map(load));");
    expect(floorOf(listed, mods).memoizable).toBe(true);
    expect(floorOf(listed, { 'server/lib/mods/m0.js': 'export const m = 1;\n' }).key).not.toBe(floorOf(listed, mods).key);
    // Unbounded, the module may be anywhere: an edge the floor key does not know.
    expect(floorOf(load('load(process.argv[2]);'), mods)).toMatchObject({ memoizable: false, reason: `${test}: import() with a non-literal specifier` });
  });

  // #16660: a library module's unbounded read now refuses its importers too, so each shape a module
  // names a file with must be read exactly: another module's literal, a guarded join, a search path.
  describe('a name from another module, and the rule for every closure member', () => {
    const NAMES = 'server/lib/names.js';
    const READER = 'server/lib/reader.js';
    const importNames = "import { NAME, NAMES } from './names.js';";

    it('reads an imported string constant and an imported frozen array as the files they name', () => {
      const names = { [NAMES]: "export const NAME = 'f0.json';\nexport const NAMES = Object.freeze(['f0.json', `f1.json`]);\n" };
      for (const body of [`${importNames}\nreadFileSync(join(FIXTURES, NAME));`, `${importNames}\nconst read = (p) => readFileSync(join(FIXTURES, p));\nread(NAME);`]) {
        // Without the exporting module the name is unknown, as any other import is.
        expect(floorOf(body).reasons, body).toContain(body.includes('read(') ? through('read', 'server/lib/fixtures') : leaves('server/lib/fixtures'));
        expect(floorOf(body, names), body).toMatchObject({ memoizable: true });
        expect(floorOf(body, { ...names, 'server/lib/fixtures/f0.json': 'changed\n' }).key, body).not.toBe(floorOf(body, names).key);
        expect(floorOf(body, { ...names, 'server/lib/fixtures/f1.json': 'changed\n' }).key, body).toBe(floorOf(body, names).key);
      }
      const each = `${importNames}\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));`;
      for (const file of ['server/lib/fixtures/f0.json', 'server/lib/fixtures/f1.json']) {
        expect(floorOf(each, { ...names, [file]: 'changed\n' }).key, file).not.toBe(floorOf(each, names).key);
      }
      // Exact files: a new neighbour is not an input.
      expect(floorOf(each, { ...names, 'server/lib/fixtures/f2.json': '{}' }).key).toBe(floorOf(each, names).key);
      // A library module the test imports names the file it reads the same way.
      const reader = { ...names, [READER]: "import { NAME } from './names.js';\nexport const read = () => readFileSync(new URL(`./fixtures/${NAME}`, import.meta.url));\n" };
      const library = "import { read } from './reader.js';";
      expect(floorOf(library, reader).memoizable).toBe(true);
      expect(floorOf(library, { ...reader, 'server/lib/fixtures/f0.json': 'changed\n' }).key).not.toBe(floorOf(library, reader).key);
    });

    it('refuses an exported array that is not frozen and any initializer that is not the literal alone', () => {
      const cases = {
        'an exported array that is not frozen': "export const NAMES = ['f0.json'];\n",
        'a frozen array with a computed element': "export const NAMES = Object.freeze(['f0.json', pick()]);\n",
        'a frozen array with a hole': "export const NAMES = Object.freeze(['f0.json', , 'f1.json']);\n",
        'a frozen array of something more': "export const NAMES = Object.freeze(['f0.json']).concat(extra);\n",
        'a frozen variable': 'export const NAMES = Object.freeze(names);\n',
        'a re-export': "export { NAMES } from './other.js';\n",
      };
      const body = `${importNames}\nfor (const name of NAMES) readFileSync(join(FIXTURES, name));`;
      for (const [label, module] of Object.entries(cases)) {
        expect(floorOf(body, { [NAMES]: module }).reasons, label).toContain(leaves('server/lib/fixtures'));
      }
      const one = `${importNames}\nreadFileSync(join(FIXTURES, NAME));`;
      for (const module of ["export const NAME = 'f0' + '.json';\n", "export const NAME = 'xf0.json'.slice(1);\n", "export let NAME = 'f0.json';\n", 'export const NAME = `${stem}.json`;\n']) {
        expect(floorOf(one, { [NAMES]: module }).reasons, module).toContain(leaves('server/lib/fixtures'));
      }
      // A name the file binds again, and a module the file mocks, are not the export.
      const names = { [NAMES]: "export const NAME = 'f0.json';\n" };
      expect(floorOf(`${importNames}\nfunction run(NAME) { return readFileSync(join(FIXTURES, NAME)); }\nrun(pick());`, names).reasons).toContain(through('run', 'server/lib/fixtures'));
      expect(floorOf(`${importNames}\nvi.mock('./names.js', () => ({ NAME: '../../a.js' }));\nreadFileSync(join(FIXTURES, NAME));`, names).reasons).toContain(leaves('server/lib/fixtures'));
    });

    it('voids a library module\'s reading when the test mocks the module it relied on', () => {
      const reads = {
        'an imported constant': { [NAMES]: "export const NAME = 'f0.json';\n", [READER]: "import { NAME } from './names.js';\nexport const read = () => readFileSync(join(import.meta.dirname, 'fixtures', NAME));\n" },
        'a guarded join': {
          'lib/pathWithin.js': 'export const pathWithin = (dir, ...segments) => join(dir, ...segments);\n',
          [READER]: "import { pathWithin } from '../../lib/pathWithin.js';\nexport const read = (p) => readFileSync(pathWithin(join(import.meta.dirname, 'fixtures'), p));\n",
        },
      };
      const mocks = { 'an imported constant': ['./names.js', 'server/lib/names.js'], 'a guarded join': ['../../lib/pathWithin.js', 'lib/pathWithin.js'] };
      for (const [label, files] of Object.entries(reads)) {
        const library = "import { read } from './reader.js';";
        expect(floorOf(library, files), label).toMatchObject({ memoizable: true });
        expect(floorOf(library, { ...files, 'server/lib/fixtures/f0.json': 'changed\n' }).key, label).not.toBe(floorOf(library, files).key);
        const [spec, target] = mocks[label];
        expect(floorOf(`${library}\nvi.mock('${spec}', () => ({}));`, files).reasons, label).toContain(label === 'a guarded join'
          ? `${READER}: relies on pathWithin(), which ${test} mocks`
          : `${READER}: names a path through ${target}, which the test mocks`);
      }
      const setup = {
        ...reads['an imported constant'],
        'server/vitest.setup.js': "vi.mock('./lib/names', () => ({ NAME: 'f1.json' }));",
      };
      expect(floorOf("import { read } from './reader.js';", setup).reasons).toContain(
        `${READER}: names a path through ${NAMES}, which the test mocks`,
      );
      // A module the test mocks that names no read is no reason: only a keyed value depends on it.
      const unrelated = { [NAMES]: "export const NAME = 'f0.json';\n", [READER]: "import { NAME } from './names.js';\nexport const label = () => NAME.toUpperCase();\n" };
      expect(floorOf("import { label } from './reader.js';\nvi.mock('./names.js', () => ({}));", unrelated).memoizable).toBe(true);
    });

    it('keys a directory put on a search path, and refuses one glued to anything else', () => {
      const guard = (delimiter) => ({
        'server/lib/bin/tool': 'tool v1\n',
        [READER]: [`${delimiter}`, 'const HERE = dirname(fileURLToPath(import.meta.url));', "export const BIN = join(HERE, 'bin');", 'export const env = (base) => ({ PATH: `${BIN}${delimiter}${base}` });', ''].join('\n'),
      });
      const imported = guard("import { delimiter, dirname, join } from 'node:path';");
      const library = "import { env } from './reader.js';";
      expect(floorOf(library, imported).memoizable).toBe(true);
      expect(floorOf(library, { ...imported, 'server/lib/bin/tool': 'tool v2\n' }).key).not.toBe(floorOf(library, imported).key);
      const multiple = {
        ...imported,
        [READER]: imported[READER].replace('${delimiter}${base}', "${delimiter}${join(HERE, 'tools')}${delimiter}${base}"),
        'server/lib/tools/other': 'tool v1\n',
      };
      expect(floorOf(library, multiple).memoizable).toBe(true);
      expect(floorOf(library, { ...multiple, 'server/lib/tools/other': 'tool v2\n' }).key).not.toBe(floorOf(library, multiple).key);
      // Any other `delimiter` may be a separator that continues the directory's path.
      expect(floorOf(library, guard('const delimiter = pick();')).reasons).toContain(`${READER}: reads a path with a variable segment that can leave server/lib/bin`);
    });

    it('takes a source reader\'s read from its callers, and refuses a reader that is not called by name', () => {
      const helper = { 'server/lib/testHelper.js': [
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "const SERVER_DIR = join(import.meta.dirname, '..');",
        'export function readServerSource(rel) {',
        "  return readFileSync(join(SERVER_DIR, rel), 'utf8');",
        '}',
        '',
      ].join('\n') };
      const imported = "import { readServerSource } from './testHelper.js';";
      const called = `${imported}\nreadServerSource('lib/fixtures/f0.json');`;
      expect(floorOf(called, helper).memoizable).toBe(true);
      expect(floorOf(called, { ...helper, 'server/lib/fixtures/f0.json': 'changed\n' }).key).not.toBe(floorOf(called, helper).key);
      expect(floorOf(called, { ...helper, 'server/lib/fixtures/f1.json': 'changed\n' }).key).toBe(floorOf(called, helper).key);
      const templated = imported + "\nconst message = `source: ${readServerSource('lib/fixtures/f0.json')}`;";
      expect(floorOf(templated, { ...helper, 'server/lib/fixtures/f0.json': 'changed\n' }).key).not.toBe(floorOf(templated, helper).key);
      expect(floorOf(imported + '\nconst message = `source: ${readServerSource(pick())}`;', helper).reasons)
        .toContain(`${test}: readServerSource() with a non-literal path`);

      // The same body anywhere else is an ordinary unbounded read.
      const elsewhere = { 'server/lib/reader.js': helper['server/lib/testHelper.js'] };
      expect(floorOf("import { readServerSource } from './reader.js';", elsewhere).reasons).toContain('server/lib/reader.js: reads a path with a variable segment that can leave server');
      for (const body of [`${imported}\nconst all = ['lib/fixtures/f0.json'].map(readServerSource);`, "import { readServerSource as read } from './testHelper.js';\nread('lib/fixtures/f0.json');"]) {
        expect(floorOf(body, helper).reasons, body).toContain(`${test}: readServerSource used other than by a direct call`);
      }
    });
  });
});
