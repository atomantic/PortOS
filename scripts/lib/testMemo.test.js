import { BASE, ENV, TREE, keyOf, options } from './testMemo.testFixtures.js';
import { describe, expect, it } from 'vitest';
import { getAlwaysRunTests } from './ciPlanRules.js';
import { DIRECTORY_INPUT_LIMIT } from './testMemo/constants.js';
import { TEST_MEMO_NEVER } from './testMemo.js';
import { computeTestMemoKeys } from './testMemo/analyzer.js';
import { extractFileFacts } from './testMemo/fileFacts.js';

describe('floor key', () => {
  const baseline = keyOf(TREE);

  it('is stable, memoizable, and invariant to an unrelated file', () => {
    expect(baseline.floor.memoizable).toBe(true);
    expect(keyOf(TREE).floor.key).toBe(baseline.floor.key);
    expect(keyOf({ ...TREE, 'server/lib/unrelated.js': 'export const unrelated = 2;\n' }).floor.key).toBe(baseline.floor.key);
  });

  it('changes with a static, dynamic or mocked closure member, a fixture, a package version, or a gating env var', () => {
    const variants = {
      'static member': { ...TREE, 'server/lib/a.js': "import { z } from 'zod';\nexport const a = 2;\n" },
      'dynamic member': { ...TREE, 'server/lib/lazy.js': 'export const lazy = 2;\n' },
      'mocked member': { ...TREE, 'server/lib/mocked.js': 'export const real = 3;\n' },
      fixture: { ...TREE, 'server/lib/fixture.txt': 'fixture v2\n' },
      'package version': { ...TREE, 'server/node_modules/zod/package.json': '{"name":"zod","version":"3.1.0"}' },
      'workspace config': { ...TREE, 'server/vitest.setup.js': 'export const setup = false;\n' },
    };
    const keys = new Set([baseline.floor.key]);
    for (const [label, files] of Object.entries(variants)) {
      const key = keyOf(files).floor.key;
      expect(key, label).not.toBe(baseline.floor.key);
      keys.add(key);
    }
    expect(keys.size).toBe(Object.keys(variants).length + 1);
    expect(keyOf(TREE, 'server/lib/a.test.js', { env: { ...ENV, PORTOS_TEST_QUIET: '1' } }).floor.key).not.toBe(baseline.floor.key);
    expect(keyOf(TREE, 'server/lib/a.test.js', { platform: 'win32' }).floor.key).not.toBe(baseline.floor.key);
    expect(keyOf(TREE, 'server/lib/a.test.js', { nodeVersion: '24.1.1' }).floor.key).not.toBe(baseline.floor.key);
  });

  it('keys a JSON file a module imports, also when the recorded run does not name it', () => {
    const test = 'server/lib/a.test.js';
    const tree = { ...TREE, 'server/lib/a.js': "import manifest from './manifest.json';\nexport const a = manifest;\n", 'server/lib/manifest.json': '{}' };
    const keys = (files) => keyOf(files, test, { records: new Map([[test, [test, 'server/lib/a.js']]]) });
    const before = keys(tree);
    const after = keys({ ...tree, 'server/lib/manifest.json': '{"v":2}' });
    expect(before.floor.memoizable && before.recorded.memoizable).toBe(true);
    expect(after.floor.key).not.toBe(before.floor.key);
    expect(after.recorded.key).not.toBe(before.recorded.key);
  });

  it('keys PORTOS_TEST_PYTHON only for a suite that reaches python (#24007)', () => {
    const py = 'server/lib/py.test.js';
    const tree = { ...TREE, [py]: "import { it } from 'vitest';\nimport { spawnSync } from 'node:child_process';\nit('p', () => spawnSync('python3', ['-V']));\n" };
    const keys = (test, python) => keyOf(tree, test, { env: { ...ENV, ...(python ? { PORTOS_TEST_PYTHON: python } : {}) }, toolVersion: () => 'Python 3' }).floor.key;
    expect(keys('server/lib/plain.test.js', '/venv/bin/python')).toBe(keys('server/lib/plain.test.js'));
    expect(keys(py, '/venv/bin/python')).not.toBe(keys(py));
  });

  it('scans readFileSync(new URL(..., import.meta.url)) and pathWithin calls nested inside template-literal expressions (#22053)', () => {
    const templateUrl = [
      "import { it } from 'vitest';",
      "import { readFileSync } from 'node:fs';",
      "const dataUrl = `data:text/plain;base64,${readFileSync(new URL('./fixture.txt', import.meta.url)).toString('base64')}`;",
      "it('embeds fixture', () => { void dataUrl; });",
    ].join('\n');
    const facts = extractFileFacts(templateUrl, { fileRel: 'server/lib/a.test.js', cwdRel: 'server' });
    expect(facts.paths.some((p) => p.rel === 'server/lib/fixture.txt')).toBe(true);
    const urlBase = keyOf({ ...TREE, 'server/lib/a.test.js': templateUrl });
    expect(urlBase.floor.memoizable).toBe(true);
    expect(keyOf({ ...TREE, 'server/lib/a.test.js': templateUrl, 'server/lib/fixture.txt': 'fixture v2\n' }).floor.key).not.toBe(urlBase.floor.key);

    const templateGuarded = [
      "import { it } from 'vitest';",
      "import { readFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { pathWithin } from '../../lib/pathWithin.js';",
      "const FONTS = join(import.meta.dirname, 'fonts');",
      "const embed = (file) => `data:font/woff2;base64,${readFileSync(pathWithin(FONTS, file)).toString('base64')}`;",
      "it('embeds font', () => { void embed('a.woff2'); });",
    ].join('\n');
    const fontTree = {
      ...TREE,
      'lib/pathWithin.js': 'export const pathWithin = (dir, name) => `${dir}/${name}`;\n',
      'server/lib/fonts/a.woff2': 'font v1',
      'server/lib/a.test.js': templateGuarded,
    };
    const fontBase = keyOf(fontTree);
    expect(fontBase.floor.memoizable).toBe(true);
    expect(keyOf({ ...fontTree, 'server/lib/fonts/a.woff2': 'font v2' }).floor.key).not.toBe(fontBase.floor.key);
  });

  it('fails closed on a non-literal import, a git spawn, the never marker, a missing package, and the curated lists', () => {
    const cases = {
      'import(variable)': ["import { it } from 'vitest';", 'const m = await import(process.env.MODULE);', 'it(\'x\', () => {});'],
      'git spawn': ["import { it } from 'vitest';", "import { execFileSync } from 'node:child_process';", "execFileSync('git', ['status']);", 'it(\'x\', () => {});'],
      marker: ["import { it } from 'vitest';", '// test-memo: never', 'it(\'x\', () => {});'],
      'missing package': ["import { it } from 'vitest';", "import nope from 'not-installed';", 'it(\'x\', () => {});'],
      'import.meta.glob': ["import { it } from 'vitest';", "const all = import.meta.glob('./*.js');", 'it(\'x\', () => {});'],
      'repository state': ["import { it } from 'vitest';", "const head = readFileSync(new URL('../../.git/HEAD', import.meta.url));", 'it(\'x\', () => {});'],
    };
    for (const [label, lines] of Object.entries(cases)) {
      const info = keyOf({ ...TREE, 'server/lib/a.test.js': lines.join('\n') });
      expect(info.floor.memoizable, label).toBe(false);
      expect(info.floor.key, label).toBeNull();
    }
    // JSDoc or prose citing `// test-memo: never` must not poison importing tests.
    const jsdocOnly = keyOf({
      ...TREE,
      'server/lib/a.js': '/**\n * Documents `// test-memo: never` without declaring it.\n */\nexport const a = 1;\n',
    });
    expect(jsdocOnly.floor.memoizable).toBe(true);
    const alwaysRun = getAlwaysRunTests().find((path) => path.startsWith('server/'));
    expect(keyOf({ ...TREE, [alwaysRun]: "import { it } from 'vitest';\nit('x', () => {});\n" }, alwaysRun).floor).toMatchObject({ memoizable: false, reason: 'always-run guard' });
    const never = Object.keys(TEST_MEMO_NEVER).find((path) => path.startsWith('server/') && !getAlwaysRunTests().includes(path));
    expect(keyOf({ ...TREE, [never]: "import { it } from 'vitest';\nit('x', () => {});\n" }, never).floor).toMatchObject({ memoizable: false, reason: TEST_MEMO_NEVER[never] });
  });

  it('keeps tree scanners out of the memo', () => {
    const treeScanners = [
      'server/lib/apiRouteParity.test.js',
      'server/lib/apiAccessPolicy.guard.test.js',
      'server/lib/creativeLatitude.sources.guard.test.js',
      'server/lib/dispatchLabels.audit.guard.test.js',
      'server/lib/dynamicImportGlob.guard.test.js',
      'server/lib/promptSystemStages.test.js',
    ];
    for (const test of treeScanners) {
      const info = keyOf({ ...TREE, [test]: "import { it } from 'vitest';\nit('tree guard', () => {});\n" }, test);
      expect(info.floor.memoizable, test).toBe(false);
      expect(info.floor.key, test).toBeNull();
    }
  });

  it('fails closed on a directory input past the limit and accepts one under it', () => {
    const fixtures = {};
    for (let i = 0; i <= DIRECTORY_INPUT_LIMIT; i += 1) fixtures[`server/lib/fixtures/f${i}.json`] = '{}';
    // The helper is called with the directory's own entry names: a helper nothing calls reads nothing (#16602).
    const test = ["import { it } from 'vitest';", "import { readdirSync, readFileSync } from 'node:fs';", "const read = (name) => readFileSync(join(__dirname, 'fixtures', name), 'utf8');", "const all = readdirSync(join(__dirname, 'fixtures')).map(read);", 'it(\'x\', () => {});'].join('\n');
    expect(keyOf({ ...TREE, ...fixtures, 'server/lib/a.test.js': test }).floor).toMatchObject({ memoizable: false, reason: expect.stringContaining('directory input too large') });
    const small = { ...TREE, 'server/lib/fixtures/f0.json': '{}', 'server/lib/a.test.js': test };
    const before = keyOf(small).floor;
    expect(before.memoizable).toBe(true);
    expect(keyOf({ ...small, 'server/lib/fixtures/f0.json': '{"v":2}' }).floor.key).not.toBe(before.key);
  });

  // #16545: a suite that hands `client/` to Vite as its root reads the whole
  // tree. "Too large" kept it out of the memo forever; the repository listing
  // names the tree's files instead, and the key still moves with every one.
  describe('a directory past the limit that the repository listing can enumerate', () => {
    const CLIENT = {
      ...BASE,
      'client/vitest.config.js': 'export default {};\n',
      'client/src/test/setup.js': 'export const setup = true;\n',
      'client/package.json': '{"name":"client"}',
      'client/package-lock.json': '{}',
      'client/node_modules/vitest/package.json': '{"name":"vitest","version":"5.0.4"}',
      'client/src/App.jsx': "import { NAV } from '../../server/lib/nav.js';\nexport const App = () => NAV;\n",
      'client/src/index.css': 'body { margin: 0; }\n',
      'client/src/notes.md': 'notes\n',
      'client/src/guard.test.js': "// test-memo: never\nimport { execFileSync } from 'node:child_process';\nexecFileSync('git', ['status']);\n",
      'server/lib/nav.js': "export { NAV } from './navData.js';\n",
      'server/lib/navData.js': 'export const NAV = 1;\n',
      'server/lib/unrelated.js': 'export const unrelated = 1;\n',
    };
    for (let i = 0; i <= DIRECTORY_INPUT_LIMIT; i += 1) CLIENT[`client/src/components/C${i}.jsx`] = `export const C${i} = ${i};\n`;
    const suite = (name) => [
      "import { it } from 'vitest';",
      "const root = fileURLToPath(new URL('../..', import.meta.url));",
      `it('${name}', async () => { await createServer({ configFile: false, root, readdir: readdirSync(root) }); });`,
    ].join('\n');
    const one = 'client/src/pages/One.browser.test.js';
    const two = 'client/src/pages/Two.browser.test.js';
    const files = { ...CLIENT, [one]: suite('one'), [two]: suite('two') };
    const tracked = (tree) => Object.keys(tree).filter((rel) => !rel.includes('node_modules/'));
    const floorOf = (tree, test = one, extra = {}) => computeTestMemoKeys([test], options(tree, { workspace: 'client', listFiles: () => tracked(tree), ...extra })).get(test).floor;
    const baseline = floorOf(files);

    it('keys the suite instead of failing closed, and still fails closed without a listing', () => {
      expect(baseline.memoizable).toBe(true);
      expect(floorOf(files).key).toBe(baseline.key);
      for (const listFiles of [undefined, null, () => null]) {
        expect(floorOf(files, one, { listFiles })).toMatchObject({ memoizable: false, reason: `${one}: directory input too large: client` });
      }
    });

    it('moves the key when any file under client/src changes, appears or disappears', () => {
      // Every file, not a sample: a served tree has no file the suite provably cannot reach.
      const sources = tracked(files).filter((rel) => rel.startsWith('client/src/'));
      expect(sources.length).toBeGreaterThan(DIRECTORY_INPUT_LIMIT);
      const unmoved = sources.filter((rel) => floorOf({ ...files, [rel]: `${files[rel]}\n/* edited */\n` }).key === baseline.key);
      expect(unmoved).toEqual([]);
      expect(floorOf({ ...files, 'client/src/components/New.jsx': 'export const New = 1;\n' }).key).not.toBe(baseline.key);
      const { 'client/src/notes.md': removed, ...without } = files;
      expect(floorOf(without).key).not.toBe(baseline.key);
      // Still listed but gone from the working tree (an unstaged deletion): the set changed all the same.
      expect(floorOf(without, one, { listFiles: () => tracked(files) }).key).toBe(floorOf(without).key);
    });

    it('follows what the tree imports from outside it, and nothing else outside it', () => {
      expect(floorOf({ ...files, 'server/lib/nav.js': "export { NAV } from './navData.js'; // edited\n" }).key).not.toBe(baseline.key);
      expect(floorOf({ ...files, 'server/lib/navData.js': 'export const NAV = 2;\n' }).key).not.toBe(baseline.key);
      expect(floorOf({ ...files, 'server/lib/unrelated.js': 'export const unrelated = 2;\n' }).key).toBe(baseline.key);
    });

    it('leaves a file git ignores out of the key', () => {
      const listed = () => tracked(files);
      expect(floorOf({ ...files, 'client/src/scratch.log': 'one\n' }, one, { listFiles: listed }).key).toBe(baseline.key);
      expect(floorOf({ ...files, 'client/src/scratch.log': 'two\n' }, one, { listFiles: listed }).key).toBe(baseline.key);
    });

    it('gives two suites inside the same tree different keys', () => {
      // Their file sets are identical; an entry names one test, so a shared key would let only one of them ever hit.
      expect(floorOf(files, two).memoizable).toBe(true);
      expect(floorOf(files, two).key).not.toBe(baseline.key);
    });

    it('keeps failing closed when the directory is only the prefix of a path with a variable segment', () => {
      // Past the limit a prefix is never keyed from the listing. An unbounded read may land anywhere
      // (`read('../../server/lib/nav.js')` leaves the prefix, and a template URL names another
      // directory altogether), and a listed name is refused there as it always was.
      const HERE = 'const HERE = dirname(fileURLToPath(import.meta.url));';
      for (const read of [
        `${HERE}\nconst read = (p) => readFileSync(join(HERE, p), 'utf8');\nread(process.argv[2]);`,
        'const shipped = (name) => readFileSync(new URL(`../../../server/lib/${name}`, import.meta.url));\nshipped(process.argv[2]);',
        `${HERE}\nfor (const name of readdirSync(HERE)) readFileSync(join(HERE, name), 'utf8');`,
      ]) {
        const guessed = { ...files };
        for (let i = 0; i <= DIRECTORY_INPUT_LIMIT; i += 1) guessed[`client/src/pages/p${i}.json`] = '{}';
        guessed[one] = `import { it } from 'vitest';\nimport { readdirSync, readFileSync } from 'node:fs';\n${read}\nit('one', () => {});\n`;
        expect(floorOf(guessed), read).toMatchObject({ memoizable: false, reason: `${one}: directory input too large: client/src/pages` });
      }
    });

    it('keeps failing closed on the repository root, a nested repository, a spawned tree and a reader that can load it natively', () => {
      const rootReader = { ...files, [one]: suite('one').replace("'../..'", "'../../..'") };
      expect(floorOf(rootReader)).toMatchObject({ memoizable: false, reason: `${one}: directory input too large: <repo root>` });
      // A submodule is one listed entry whatever it holds, so the listing cannot vouch for the tree.
      const nested = { ...files, 'client/vendor/lib/index.js': 'export const vendored = 1;\n' };
      expect(floorOf(nested, one, { listFiles: () => [...tracked(files), 'client/vendor'] })).toMatchObject({ memoizable: false, reason: `${one}: directory input too large: client` });
      const spawned = { ...files, [one]: "import { it } from 'vitest';\nconst root = fileURLToPath(new URL('../../', import.meta.url));\nit('one', () => { spawnSync(root); });\n" };
      expect(floorOf(spawned)).toMatchObject({ memoizable: false, reason: `${one}: directory input too large: client` });
      const native = { ...files, [one]: `${suite('one')}\nconst load = createRequire(import.meta.url);\nconst plugin = load(pluginPath());\n` };
      const recordedNative = computeTestMemoKeys([one], options(native, { workspace: 'client', listFiles: () => tracked(native), records: new Map([[one, [one]]]) })).get(one).recorded;
      expect(recordedNative).toMatchObject({ memoizable: false, reason: `${one}: directory input too large: client` });
    });

    it('keys the tree for the test and for repository tooling, never for a product module the test imports', () => {
      // A library walker reads such a tree only when a tree-scanning guard calls it, and those are always-run.
      const reader = (up) => `export const list = () => readdirSync(fileURLToPath(new URL('${up}/client', import.meta.url)));\n`;
      const importer = (spec) => `import { it } from 'vitest';\nimport { list } from '${spec}';\nit('x', () => {});\n`;
      const test = 'server/lib/reader.test.js';
      const floor = (tree) => computeTestMemoKeys([test], options(tree, { listFiles: () => tracked(tree) })).get(test).floor;
      const product = { ...files, 'server/lib/reader.js': reader('../..'), [test]: importer('./reader.js') };
      const tooling = { ...files, 'scripts/reader.js': reader('..'), [test]: importer('../../scripts/reader.js') };
      const edited = { 'client/src/index.css': 'body { margin: 1px; }\n' };
      expect(floor(product).memoizable).toBe(true);
      expect(floor({ ...product, ...edited }).key).toBe(floor(product).key);
      expect(floor(tooling).memoizable).toBe(true);
      expect(floor({ ...tooling, ...edited }).key).not.toBe(floor(tooling).key);
    });

    it('moves the recorded key with the tree as well', () => {
      const recordedKey = (extra = {}) => {
        const tree = { ...files, ...extra };
        return computeTestMemoKeys([one], options(tree, { workspace: 'client', listFiles: () => tracked(tree), records: new Map([[one, [one]]]) })).get(one).recorded.key;
      };
      const before = recordedKey();
      expect(before).not.toBeNull();
      expect(recordedKey({ 'client/src/components/C7.jsx': 'export const C7 = 8;\n' })).not.toBe(before);
      expect(recordedKey({ 'server/lib/navData.js': 'export const NAV = 2;\n' })).not.toBe(before);
      expect(recordedKey({ 'server/lib/unrelated.js': 'export const unrelated = 2;\n' })).toBe(before);
    });
  });

  // A real-browser suite renders what a dev server, bundler or static server
  // reads on its behalf, none of which the module runner records. Before
  // #16545 a directory handed to such a tool was "a value", so a suite that
  // wrote `root: clientDir` was skipped after the component it renders changed.
  describe('a directory a real-browser test hands to a tool', () => {
    const SERVED = {
      ...TREE,
      'client/package.json': '{"name":"client"}',
      'client/package-lock.json': '{"lockfileVersion":3}',
      'client/src/Panel.jsx': 'export const Panel = 1;\n',
      'client/public/font.woff2': 'font v1\n',
      'server/lib/static/player.js': 'export const play = 1;\n',
      'server/node_modules/playwright-core/package.json': '{"name":"playwright-core","version":"1.0.0"}',
    };
    const preamble = ["import { it } from 'vitest';", "const repo = resolve(import.meta.dirname, '../..');", "const client = join(repo, 'client');"];
    const browserTest = (body) => [...preamble, "import { chromium } from 'playwright-core';", body, "it('renders', () => {});"].join('\n');
    const nodeTest = (body) => [...preamble, body, "it('renders', () => {});"].join('\n');
    const test = 'server/lib/a.test.js';
    const floorOf = (body, tree = SERVED, extra = {}) => keyOf({ ...tree, [test]: browserTest(body) }, test, extra).floor;
    const handing = "const server = await createServer({ configFile: false, root: client, css: { postcss: { plugins: [tailwind({ base: client })] } } });\napp.use(express.static(join(__dirname, 'static')));";

    it('keys the tree behind a root: option, a static server and an object-literal value', () => {
      const baseline = floorOf(handing);
      expect(baseline.memoizable).toBe(true);
      for (const rel of ['client/src/Panel.jsx', 'client/public/font.woff2', 'client/package-lock.json', 'server/lib/static/player.js']) {
        expect(floorOf(handing, { ...SERVED, [rel]: `${SERVED[rel]} ` }).key, rel).not.toBe(baseline.key);
      }
      expect(floorOf(handing, { ...SERVED, 'client/src/New.jsx': 'export const New = 1;\n' }).key).not.toBe(baseline.key);
      const publicDir = "await build({ configFile: false, publicDir: join(client, 'public') });";
      expect(floorOf(publicDir, { ...SERVED, 'client/public/font.woff2': 'font v2\n' }).key).not.toBe(floorOf(publicDir).key);
      expect(floorOf(publicDir, { ...SERVED, 'client/src/Panel.jsx': 'export const Panel = 2;\n' }).key).toBe(floorOf(publicDir).key);
      const shorthand = 'await serve({ port: 0, client });';
      expect(floorOf(shorthand, { ...SERVED, 'client/src/Panel.jsx': 'export const Panel = 2;\n' }).key).not.toBe(floorOf(shorthand).key);
    });

    it.each(['root', 'dir', '"base"'])('keys a bounded variable %s and rejects an unbounded one only for browsers', (option) => {
      const optionPath = (path) => `createServer({ ${option}: ${path} });`;
      const open = optionPath('(join(client, pick()))');
      expect(floorOf(open)).toMatchObject({ memoizable: false, reason: `${test}: reads a path with a variable segment that can leave client` });
      expect(keyOf({ ...SERVED, [test]: nodeTest(open) }, test).floor.memoizable).toBe(true);
      const contained = "import { pathWithin } from '../../scripts/lib/pathWithin.js';\n" + optionPath('pathWithin(client, pick())');
      const tree = { ...SERVED, 'scripts/lib/pathWithin.js': 'export const pathWithin = (dir, name) => join(dir, name);\n' };
      const baseline = floorOf(contained, tree);
      expect(baseline.memoizable).toBe(true);
      expect(floorOf(contained, { ...tree, 'client/src/Panel.jsx': 'export const Panel = 2;\n' }).key).not.toBe(baseline.key);
    });

    it('keys an install directory by its manifest and lockfile', () => {
      for (const body of ["await symlink(join(client, 'node_modules'), link, 'dir');", 'const bundler = resolveClientBundler(repo);']) {
        const tree = { ...SERVED, 'client/node_modules/vite/package.json': '{"name":"vite","version":"8.0.0"}' };
        const baseline = floorOf(body, tree);
        expect(baseline.memoizable, body).toBe(true);
        expect(floorOf(body, { ...tree, 'client/package-lock.json': '{"lockfileVersion":4}' }).key, body).not.toBe(baseline.key);
        expect(floorOf(body, { ...tree, 'client/src/Panel.jsx': 'export const Panel = 2;\n' }).key, body).toBe(baseline.key);
      }
    });

    it('fails closed on the repository root, the install data tree, build output, a tree past the limit and a native non-literal require', () => {
      expect(floorOf("app.use(express.static(join(client, 'dist')));", { ...SERVED, 'client/dist/index.html': '<html></html>' }))
        .toMatchObject({ memoizable: false, reason: `${test}: hands build output or a cache to a tool: client/dist` });
      expect(floorOf('const server = await createServer({ root: repo });')).toMatchObject({ memoizable: false, reason: `${test}: hands the repository root to a tool` });
      // The same root spelled with a trailing slash.
      expect(floorOf("app.use(express.static(fileURLToPath(new URL('../../', import.meta.url))));")).toMatchObject({ memoizable: false, reason: `${test}: hands the repository root to a tool` });
      expect(floorOf("app.use(express.static(join(repo, 'data')));", { ...SERVED, 'data/x.json': '{}' })).toMatchObject({ memoizable: false, reason: `${test}: reads machine-local state (data)` });
      const big = { ...SERVED };
      for (let i = 0; i <= DIRECTORY_INPUT_LIMIT; i += 1) big[`client/src/big/f${i}.js`] = 'export {};\n';
      expect(floorOf(handing, big)).toMatchObject({ memoizable: false, reason: `${test}: directory input too large: client` });
      expect(floorOf(handing, big, { listFiles: () => Object.keys(big) }).memoizable).toBe(true);
      const native = `${handing}\nconst load = createRequire(import.meta.url);\nconst plugin = load(pluginPath());`;
      const recorded = computeTestMemoKeys([test], options({ ...SERVED, [test]: browserTest(native) }, { records: new Map([[test, [test]]]) })).get(test).recorded;
      expect(recorded).toMatchObject({ memoizable: false, reason: `${test}: hands client to a tool and has a non-literal require()` });
    });

    it('does not mistake a property key for the binding of the same name, or a block for an object literal', () => {
      // `root: client` beside `const root = <repo root>`: the key is not a use of the binding.
      const body = "const root = resolve(import.meta.dirname, '../..');\nconst server = await createServer({ configFile: false, root: client });";
      expect(floorOf(body).memoizable).toBe(true);
      // A directory returned from a block or chosen by a ternary there is handed to nothing.
      const blocks = 'const where = () => { return repo; };\nif (flag) { const picked = flag ? client : repo; }';
      expect(floorOf(blocks).memoizable).toBe(true);
      expect(floorOf(blocks, { ...SERVED, 'client/src/Panel.jsx': 'export const Panel = 2;\n' }).key).toBe(floorOf(blocks).key);
    });

    it('leaves a Node test that passes the same directories along exactly as it was', () => {
      const key = (body, tree = SERVED) => keyOf({ ...tree, [test]: nodeTest(body) }).floor;
      expect(key(`${handing}\nhelper({ root: repo });`).memoizable).toBe(true);
      expect(key(handing, { ...SERVED, 'client/src/Panel.jsx': 'export const Panel = 2;\n' }).key).toBe(key(handing).key);
    });

    it('treats a test as real-browser through what it runs, not through browser tests a member only lists', () => {
      const lister = "export const templates = () => readdirSync(join(__dirname, 'templates'));\n";
      const sibling = "import { chromium } from 'playwright-core';\nit('a browser test in the listed directory', () => {});\n";
      const tree = { ...SERVED, 'server/lib/lister.js': lister, 'server/lib/templates/engine.browser.test.js': sibling };
      const body = `import { templates } from './lister.js';\n${handing}`;
      const listed = keyOf({ ...tree, [test]: nodeTest(body) }).floor;
      expect(listed.memoizable).toBe(true);
      expect(keyOf({ ...tree, 'client/src/Panel.jsx': 'export const Panel = 2;\n', [test]: nodeTest(body) }).floor.key).toBe(listed.key);
      // A helper the test imports, or a script it spawns, that drives Chrome does make it one.
      const helper = { ...SERVED, 'server/lib/driver.js': "export const chrome = process.env.CHROME_PATH;\n" };
      for (const reach of ["import { chrome } from './driver.js';", "spawn(process.execPath, [join(__dirname, 'driver.js')]);"]) {
        const before = keyOf({ ...helper, [test]: nodeTest(`${reach}\n${handing}`) }).floor;
        expect(before.memoizable, reach).toBe(true);
        expect(keyOf({ ...helper, 'client/src/Panel.jsx': 'export const Panel = 2;\n', [test]: nodeTest(`${reach}\n${handing}`) }).floor.key, reach).not.toBe(before.key);
      }
    });

    it('moves the recorded key with a handed tree as well', () => {
      const recordedKey = (extra = {}) => keyOf({ ...SERVED, ...extra, [test]: browserTest(handing) }, test, { records: new Map([[test, [test]]]) }).recorded.key;
      const before = recordedKey();
      expect(before).not.toBeNull();
      expect(recordedKey({ 'client/src/Panel.jsx': 'export const Panel = 2;\n' })).not.toBe(before);
      expect(recordedKey({ 'server/lib/static/player.js': 'export const play = 2;\n' })).not.toBe(before);
      expect(recordedKey({ 'server/lib/unrelated.js': 'export const unrelated = 2;\n' })).toBe(before);
    });

    // #17616: a record of what the fixture's Vite server served stands in for the whole root,
    // so an edit to a page the fixture never rendered does not move its key.
    describe('narrowed to what a recorded fixture served', () => {
      const FIXTURE = 'fixture = await startBrowserFixture({ createServer, chromium, viteConfig: (temp) => ({ configFile: false, root: client }) });';
      const tree = {
        ...SERVED,
        'client/src/Panel.jsx': "import './Panel.css';\nimport { nav } from '../../server/lib/nav.js';\nexport const Panel = nav;\n",
        'client/src/Panel.css': "@import './panelTokens.css';\n@import url(./panelLayout.css);\n.panel { color: red; }\n",
        'client/src/panelTokens.css': '.token { color: blue; }\n',
        'client/src/panelLayout.css': '.layout { display: grid; }\n',
        'client/src/index.css': '@import "tailwindcss";\n',
        'client/src/themes/tokens.js': "import { palette } from '../palette.js';\nexport const tokens = palette;\n",
        'client/src/palette.js': 'export const palette = 1;\n',
        'client/postcss.config.js': "import plugins from './postcssPlugins.js';\nexport default { plugins };\n",
        'client/postcssPlugins.js': 'export default {};\n',
        'client/src/pages/HtmlPages.jsx': 'export const HtmlPages = 1;\n',
        'server/lib/nav.js': 'export const nav = 1;\n',
        [test]: browserTest(FIXTURE),
      };
      const served = { roots: ['client'], files: ['client/src/Panel.jsx', 'client/src/Panel.css', 'server/lib/nav.js'] };
      const recordedKey = (files, record = served, body = FIXTURE) => keyOf({ ...files, [test]: browserTest(body) }, test, {
        records: new Map([[test, [test]]]), served: new Map(record ? [[test, record]] : []),
      }).recorded;
      const edit = (rel) => ({ ...tree, [rel]: `${tree[rel] ?? ''}/* edited */\n` });

      it('keys the served graph and shared style inputs, and nothing else under the root', () => {
        const baseline = recordedKey(tree);
        expect(baseline.memoizable).toBe(true);
        // An unrelated page, a new file and an unrelated server module leave the key alone.
        for (const rel of ['client/src/pages/HtmlPages.jsx', 'client/src/New.jsx', 'server/lib/unrelated.js']) {
          expect(recordedKey(edit(rel)).key, rel).toBe(baseline.key);
        }
        // The served component, its CSS and what that CSS imports, a module served from outside
        // the root, the global stylesheet, theme tokens, the PostCSS config and the lockfile move it.
        // So do the never-served modules a theme module or the PostCSS config imports.
        for (const rel of ['client/src/Panel.jsx', 'client/src/Panel.css', 'client/src/panelTokens.css', 'client/src/panelLayout.css', 'server/lib/nav.js',
          'client/src/index.css', 'client/src/themes/tokens.js', 'client/src/palette.js', 'client/postcss.config.js', 'client/postcssPlugins.js', 'client/package-lock.json']) {
          expect(recordedKey(edit(rel)).key, rel).not.toBe(baseline.key);
        }
        // Never the whole-tree key of the same suite.
        expect(baseline.key).not.toBe(recordedKey(tree, null).key);
      });

      // #17893: ES6 shorthand `{ root }` is the same tool-rooting option as `{ root: root }`.
      it('narrows a shorthand { root } like root: root', () => {
        const SHORT = "const root = fileURLToPath(new URL('../../client', import.meta.url));\n" + FIXTURE.replace('root: client', 'root');
        expect(SHORT).toContain('configFile: false, root })');
        const baseline = recordedKey(tree, served, SHORT);
        expect(baseline.memoizable).toBe(true);
        expect(recordedKey(edit('client/src/pages/HtmlPages.jsx'), served, SHORT).key).toBe(baseline.key);
        expect(recordedKey(edit('client/src/Panel.jsx'), served, SHORT).key).not.toBe(baseline.key);
      });

      it('narrows suites using instrumented buildRecordedViteFixture, startRecordedViteServer and createRecordedStaticServer (#17894)', () => {
        const buildSuite = [
          "const dir = '/tmp/staging';",
          'await buildRecordedViteFixture({ build, recordedRoot: client, temp: dir, config: { configFile: false, root: dir, css: { postcss: { plugins: [tailwind({ base: client })] } } } });',
          'const staticFiles = createRecordedStaticServer(express);',
          "app.use(staticFiles.serve(join(dir, 'dist')));",
          'server = await staticFiles.start(app);',
        ].join('\n');
        const viteServerSuite = 'server = await startRecordedViteServer({ createServer, config: { configFile: false, root: client } });';
        for (const [label, body] of [['buildRecordedViteFixture + createRecordedStaticServer', buildSuite], ['startRecordedViteServer', viteServerSuite]]) {
          const baseline = recordedKey(tree, served, body);
          expect(baseline.memoizable, label).toBe(true);
          expect(recordedKey(edit('client/src/pages/HtmlPages.jsx'), served, body).key, label).toBe(baseline.key);
          expect(recordedKey(edit('client/src/Panel.jsx'), served, body).key, label).not.toBe(baseline.key);
        }
      });

      it('falls back to the whole root without a record, for a root it does not name, a path outside the repository, or a server of the test\'s own', () => {
        const wholeTree = recordedKey(tree, null);
        const fallbacks = {
          'no served record': [null, FIXTURE],
          'another root': [{ roots: ['server/lib/static'], files: served.files }, FIXTURE],
          'a served path outside the repository': [{ roots: ['client'], files: [...served.files, '../elsewhere/x.js'] }, FIXTURE],
          'an uninstrumented createServer()': [served, `${FIXTURE}\nconst other = await createServer({ configFile: false, root: client });`],
          'an uninstrumented build()': [served, `${FIXTURE}\nawait build({ configFile: false, root: client });`],
          'an uninstrumented express.static()': [served, `${FIXTURE}\napp.use(express.static(client));`],
          'an uninstrumented .listen()': [served, `${FIXTURE}\napp.listen(0, '127.0.0.1');`],
          'a served import.meta.glob': [{ ...served, files: [...served.files, 'client/src/routes.js'] }, FIXTURE],
        };
        for (const [label, [record, body]] of Object.entries(fallbacks)) {
          const globbed = { ...tree, 'client/src/routes.js': "export const pages = import.meta.glob('./pages/*.jsx');\n" };
          const changed = recordedKey({ ...globbed, 'client/src/pages/HtmlPages.jsx': 'export const HtmlPages = 2;\n' }, record, body);
          expect(changed.key, label).not.toBe(recordedKey(globbed, record, body).key);
        }
        expect(wholeTree.memoizable).toBe(true);
      });

      it('collects handedDirs, ancestor manifests and servedRoots from imported *.fixture.js helpers (#22053)', () => {
        const fixtureRel = 'server/lib/view.browser.test.fixture.js';
        const fixtureSrc = [
          "import { chromium } from 'playwright-core';",
          "const repo = resolve(import.meta.dirname, '../..');",
          "const client = join(repo, 'client');",
          'export async function startViewFixture() {',
          `  ${FIXTURE}`,
          '  return fixture;',
          '}',
        ].join('\n');
        const delegatingTest = [
          "import { it } from 'vitest';",
          "import { startViewFixture } from './view.browser.test.fixture.js';",
          "it('renders via fixture', async () => { await startViewFixture(); });",
        ].join('\n');
        const withFixture = {
          ...tree,
          'package.json': '{"name":"portos-root"}',
          [fixtureRel]: fixtureSrc,
          [test]: delegatingTest,
        };
        const recordedModules = [test, fixtureRel];
        const analyze = (files) => keyOf(files, test, {
          records: new Map([[test, recordedModules]]), served: new Map([[test, served]]), readCoverage: true,
        });
        const editedKey = (files, rel) => analyze({ ...files, [rel]: `${files[rel]}/* edited */\n` }).recorded.key;
        const info = analyze(withFixture);
        expect(info.floor.memoizable).toBe(true);
        expect(info.floor.files.has('package.json')).toBe(true);
        expect(info.floor.directories.has('client')).toBe(true);
        expect(info.recorded.memoizable).toBe(true);
        expect(info.recorded.directories.has('client')).toBe(true);
        expect(editedKey(withFixture, 'client/src/Panel.jsx')).not.toBe(info.recorded.key);
        expect(editedKey(withFixture, 'client/src/pages/HtmlPages.jsx')).toBe(info.recorded.key);

        // An uninstrumented server call inside the fixture helper forces fallback to the whole root.
        const unrecordedFixture = {
          ...withFixture,
          [fixtureRel]: `${fixtureSrc}\napp.use(express.static(client));\n`,
        };
        expect(editedKey(unrecordedFixture, 'client/src/pages/HtmlPages.jsx')).not.toBe(analyze(unrecordedFixture).recorded.key);
      });
    });
  });

  it('keys the arguments that select which cases run', () => {
    const plain = keyOf(TREE).floor.key;
    const full = keyOf(TREE, 'server/lib/a.test.js', { caseFilter: ['--testNamePattern=^(?!.*\\[local-performance\\]).*$'] }).floor.key;
    expect(keyOf(TREE, 'server/lib/a.test.js', { caseFilter: [] }).floor.key).toBe(plain);
    expect(full).not.toBe(plain);
    expect(keyOf(TREE, 'server/lib/a.test.js', { caseFilter: ['--testNamePattern=\\[fidelity\\]'] }).floor.key).not.toBe(full);
  });

  it('marks a verdict that was declared rather than discovered', () => {
    const marked = { ...TREE, 'server/lib/a.js': `// test-memo: never\n${TREE['server/lib/a.js']}` };
    expect(keyOf(marked).floor).toMatchObject({ memoizable: false, declared: true });
    const [guard] = getAlwaysRunTests();
    expect(computeTestMemoKeys([guard], options({ ...TREE, [guard]: "import { it } from 'vitest';\nit('g', () => {});\n" })).get(guard).floor).toMatchObject({ memoizable: false, declared: true });
    const dynamic = { ...TREE, 'server/lib/a.js': 'export const a = (name) => import(name);\n' };
    expect(keyOf(dynamic).floor).toMatchObject({ memoizable: false, declared: false });
  });

  it('keeps the git rule off product modules the test merely imports', () => {
    const files = { ...TREE, 'server/lib/a.js': "import { execFileSync } from 'node:child_process';\nexport const a = () => execFileSync('git', ['status']);\n" };
    expect(keyOf(files).floor.memoizable).toBe(true);
    expect(keyOf({ ...files, 'scripts/tool.js': files['server/lib/a.js'], 'server/lib/a.test.js': "import { it } from 'vitest';\nimport '../../scripts/tool.js';\nit('x', () => {});\n" }).floor)
      .toMatchObject({ memoizable: false, reason: 'spawns git' });
  });

  it('keys the pinned Postgres image from docker-compose.yml for db scope only', () => {
    const digestA = `sha256:${'a'.repeat(64)}`;
    const digestB = `sha256:${'b'.repeat(64)}`;
    const compose = (image, extra = '') => [
      'services:',
      '  db:',
      `    image: ${image}`,
      '    container_name: portos-db',
      '    ports:',
      '      - "127.0.0.1:5561:5432"',
      extra,
    ].filter(Boolean).join('\n');
    const dbTest = 'server/lib/a.test.js';
    const dbTree = {
      ...TREE,
      'server/vitest.config.db.js': "import { vitestCiPool } from '../scripts/vitestCiPool.js';\nexport default {};\n",
      'server/scripts/init-db.sql': 'CREATE EXTENSION IF NOT EXISTS vector;\n',
      'server/scripts/setup-db-test.mjs': 'export const ok = true;\n',
      'docker-compose.yml': compose(`pgvector/pgvector:pg17@${digestA}`),
    };
    const records = new Map([[dbTest, [dbTest, 'server/lib/a.js']]]);
    const dbKeys = (files) => keyOf(files, dbTest, { workspace: 'db', records });

    const baselineDb = dbKeys(dbTree);
    expect(baselineDb.floor.memoizable).toBe(true);
    expect(baselineDb.recorded.memoizable).toBe(true);

    // Changing the pgvector tag invalidates both floor and recorded keys.
    const bumpedTag = dbKeys({ ...dbTree, 'docker-compose.yml': compose(`pgvector/pgvector:pg18@${digestA}`) });
    expect(bumpedTag.floor.memoizable).toBe(true);
    expect(bumpedTag.recorded.memoizable).toBe(true);
    expect(bumpedTag.floor.key).not.toBe(baselineDb.floor.key);
    expect(bumpedTag.recorded.key).not.toBe(baselineDb.recorded.key);

    // Changing only the @sha256 digest invalidates both floor and recorded keys.
    const bumpedDigest = dbKeys({ ...dbTree, 'docker-compose.yml': compose(`pgvector/pgvector:pg17@${digestB}`) });
    expect(bumpedDigest.floor.memoizable).toBe(true);
    expect(bumpedDigest.recorded.memoizable).toBe(true);
    expect(bumpedDigest.floor.key).not.toBe(baselineDb.floor.key);
    expect(bumpedDigest.recorded.key).not.toBe(baselineDb.recorded.key);
    expect(bumpedDigest.floor.key).not.toBe(bumpedTag.floor.key);

    // Non-image edits (comments, container name, ports, healthcheck) keep both keys identical.
    const nonImageEdit = dbKeys({
      ...dbTree,
      'docker-compose.yml': [
        '# local dev comment',
        'services:',
        '  db:',
        `    image: pgvector/pgvector:pg17@${digestA}`,
        '    container_name: portos-db-custom',
        '    ports:',
        '      - "127.0.0.1:5599:5432"',
        '    healthcheck:',
        '      test: ["CMD-SHELL", "pg_isready"]',
      ].join('\n'),
    });
    expect(nonImageEdit.floor.key).toBe(baselineDb.floor.key);
    expect(nonImageEdit.recorded.key).toBe(baselineDb.recorded.key);

    // Missing or invalid docker-compose.yml fails closed for both floor and recorded keys.
    const { 'docker-compose.yml': _omitted, ...withoutCompose } = dbTree;
    const missing = dbKeys(withoutCompose);
    expect(missing.floor).toMatchObject({ memoizable: false, key: null, declared: false });
    expect(missing.recorded).toMatchObject({ memoizable: false, key: null, declared: false });

    const invalid = dbKeys({ ...dbTree, 'docker-compose.yml': 'services:\n  db:\n    image: postgres:17\n' });
    expect(invalid.floor).toMatchObject({ memoizable: false, key: null, declared: false });
    expect(invalid.recorded).toMatchObject({ memoizable: false, key: null, declared: false });

    // Server and client keys do not change when docker-compose.yml changes or is absent.
    const serverBase = keyOf(withoutCompose, dbTest, { workspace: 'server', records });
    const serverWithCompose = keyOf(dbTree, dbTest, { workspace: 'server', records });
    const serverBumped = keyOf({ ...dbTree, 'docker-compose.yml': compose(`pgvector/pgvector:pg18@${digestB}`) }, dbTest, { workspace: 'server', records });
    expect(serverWithCompose.floor.key).toBe(serverBase.floor.key);
    expect(serverWithCompose.recorded.key).toBe(serverBase.recorded.key);
    expect(serverBumped.floor.key).toBe(serverBase.floor.key);
    expect(serverBumped.recorded.key).toBe(serverBase.recorded.key);

    const clientTest = 'client/src/a.test.js';
    const clientBaseTree = {
      'client/vitest.config.js': "import { vitestCiPool } from '../scripts/vitestCiPool.js';\nexport default {};\n",
      'client/src/test/setup.js': 'export const setup = true;\n',
      'scripts/vitestCiPool.js': 'export const vitestCiPool = () => ({});\n',
      'client/package.json': '{"name":"client"}',
      'client/package-lock.json': '{}',
      'client/node_modules/vitest/package.json': '{"name":"vitest","version":"5.0.4"}',
      [clientTest]: "import { it } from 'vitest';\nit('c', () => {});\n",
    };
    const clientRecords = new Map([[clientTest, [clientTest]]]);
    const clientBase = keyOf(clientBaseTree, clientTest, { workspace: 'client', records: clientRecords });
    const clientWithCompose = keyOf({ ...clientBaseTree, 'docker-compose.yml': compose(`pgvector/pgvector:pg18@${digestB}`) }, clientTest, { workspace: 'client', records: clientRecords });
    expect(clientBase.floor.memoizable).toBe(true);
    expect(clientWithCompose.floor.key).toBe(clientBase.floor.key);
    expect(clientWithCompose.recorded.key).toBe(clientBase.recorded.key);
  });

  it('keys deterministic env gates and refuses TEST_MEMO_NEVER_ENV flags in floor and recorded verdicts', async () => {
    const { TEST_MEMO_NEVER_ENV } = await import('./testMemo.js');

    // Deterministic env gate stays memoizable with a distinct key.
    const benchmark = keyOf(TREE, 'server/lib/a.test.js', { env: { ...ENV, PORTOS_INBOX_BENCHMARK: '1' } });
    expect(benchmark.floor.memoizable).toBe(true);
    expect(benchmark.floor.key).not.toBe(baseline.floor.key);

    // Every TEST_MEMO_NEVER_ENV flag stays memoizable when empty and refuses both floor and recorded verdicts when set.
    const neverEnvSamples = {
      ASSET_REFERENCE_TEST_WEBKIT: '/usr/bin/webkit',
      PORTOS_AUDIT_CDP: 'http://127.0.0.1:9222',
      PORTOS_H3_TEST_PYTHON: '/tmp/torch-venv/bin/python3',
      PORTOS_LTX25_TEST_PYTHON: '/tmp/ltx25-venv/bin/python3',
      PORTOS_TEST_AVATAR_PORT: '5599',
      PORTOS_TEST_AVATAR_WAV: '/tmp/avatar.wav',
      SPRITE_WALK_PARITY_RUN: '/tmp/parity-run',
    };
    expect(Object.keys(neverEnvSamples).sort()).toEqual(Object.keys(TEST_MEMO_NEVER_ENV).sort());
    const syntheticRecords = new Map([['server/lib/a.test.js', ['server/lib/a.js']]]);
    for (const [name, value] of Object.entries(neverEnvSamples)) {
      const empty = keyOf(TREE, 'server/lib/a.test.js', { env: { ...ENV, [name]: '' }, records: syntheticRecords });
      expect(empty.floor.memoizable, `${name} empty floor`).toBe(true);
      expect(empty.floor.key, `${name} empty key`).toBe(baseline.floor.key);
      const active = keyOf(TREE, 'server/lib/a.test.js', { env: { ...ENV, [name]: value }, records: syntheticRecords });
      const expected = { key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV[name], declared: true };
      expect(active.floor, `${name} active floor`).toMatchObject(expected);
      expect(active.recorded, `${name} active recorded`).toMatchObject(expected);
    }
  });

  it('opts out live suites and refuses live/external opt-in env gates on real repository suites', async () => {
    const nodeFs = await import('node:fs');
    const nodePath = await import('node:path');
    const { createDiskFs, createTestMemoAnalyzer, TEST_MEMO_NEVER_ENV } = await import('./testMemo.js');
    const { WORKSPACE_BASE_INPUTS, WORKSPACE_SETUP_ENTRIES } = await import('./testMemo/constants.js');
    const { createFactsCache } = await import('./testMemo/factsCache.js');
    const { listRepositoryFiles } = await import('./testMemoRunner.js');
    const { workspaceOf } = await import('./workspaceTests.js');

    const repoRoot = nodePath.resolve(import.meta.dirname, '..', '..');
    const fs = createDiskFs(repoRoot, nodeFs, nodePath);
    const repoFiles = listRepositoryFiles(repoRoot);
    const listFiles = () => repoFiles;
    const factsCache = createFactsCache();
    const analyzeGroup = (scope, files, env = {}, { withRecorded = false } = {}) => {
      const analyzer = createTestMemoAnalyzer({
        fs,
        scope,
        workspaceRel: workspaceOf(scope),
        env,
        listFiles,
        factsCache,
        planBeforeClientSetup: true,
      });
      const baseClosure = analyzer.workspaceBase(WORKSPACE_BASE_INPUTS[scope], WORKSPACE_SETUP_ENTRIES[scope]);
      return Object.fromEntries(files.map((file) => {
        const result = analyzer.analyzeTest(file, { baseClosure, recorded: withRecorded ? [] : null });
        return [file, { floor: result.floor, recorded: result.recorded }];
      }));
    };

    // Unconditionally opted-out live, smoke, benchmark, and crash-recovery suites.
    const serverOptedOut = [
      'server/lib/nativeTrash.smoke.test.js',
      'server/services/superColliderRender.live.test.js',
    ];
    const dbOptedOut = [
      'server/services/memory/memoryDB.graphBenchmark.db.test.js',
      'server/routes/dawBundleCrash.db.test.js',
      'server/routes/filmBundleCrash.db.test.js',
      'server/routes/musicVideoBundleCrash.db.test.js',
      'server/routes/productionFilmBundleCrash.db.test.js',
    ];
    for (const verdicts of [
      analyzeGroup('server', serverOptedOut, {}),
      analyzeGroup('server', serverOptedOut, { PORTOS_NATIVE_TRASH_SMOKE: '1', PORTOS_SUPERCOLLIDER_LIVE: '1' }),
    ]) {
      for (const file of serverOptedOut) {
        expect(verdicts[file].floor, file).toMatchObject({ memoizable: false, reason: 'test-memo: never marker' });
      }
    }
    for (const verdicts of [
      analyzeGroup('db', dbOptedOut, {}),
      analyzeGroup('db', dbOptedOut, { MEMORY_GRAPH_BENCHMARK: '1', PORTOS_BUNDLE_CRASH_PHASE: 'kill' }),
    ]) {
      for (const file of dbOptedOut) {
        expect(verdicts[file].floor, file).toMatchObject({ memoizable: false, reason: 'test-memo: never marker' });
      }
    }

    // Actual analyzer verdicts for mixed suites whose opt-in mode reaches live runtimes or external inputs.
    const cdpSuites = [
      'client/src/components/ui/OverflowMenu.browser.test.js',
      'client/src/components/Drawer.browser.test.js',
      'client/src/components/cos/tabs/RunsTab.browser.test.js',
    ];
    const clientMixed = [
      ...cdpSuites,
      'client/src/pages/VoiceCall.browser.test.js',
      'client/src/components/media/AssetReferences.browser.test.js',
    ];
    const clientDefault = analyzeGroup('client', clientMixed, {});
    for (const file of clientMixed) {
      expect(clientDefault[file].floor.memoizable, `${file} default`).toBe(true);
    }

    const cdpActive = analyzeGroup('client', cdpSuites, { PORTOS_AUDIT_CDP: 'http://127.0.0.1:9222' }, { withRecorded: true });
    for (const file of cdpSuites) {
      const expected = { key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV.PORTOS_AUDIT_CDP, declared: true };
      expect(cdpActive[file].floor, `${file} active CDP floor`).toMatchObject(expected);
      expect(cdpActive[file].recorded, `${file} active CDP recorded`).toMatchObject(expected);
    }

    for (const [env, expectedReason] of [
      [{ PORTOS_TEST_AVATAR_PORT: '5599' }, TEST_MEMO_NEVER_ENV.PORTOS_TEST_AVATAR_PORT],
      [{ PORTOS_TEST_AVATAR_WAV: '/tmp/avatar.wav' }, TEST_MEMO_NEVER_ENV.PORTOS_TEST_AVATAR_WAV],
      [{ PORTOS_TEST_AVATAR_PORT: '5599', PORTOS_TEST_AVATAR_WAV: '/tmp/avatar.wav' }, TEST_MEMO_NEVER_ENV.PORTOS_TEST_AVATAR_PORT],
    ]) {
      const voice = analyzeGroup('client', ['client/src/pages/VoiceCall.browser.test.js'], env, { withRecorded: true })['client/src/pages/VoiceCall.browser.test.js'];
      const expected = { key: null, memoizable: false, reason: expectedReason, declared: true };
      expect(voice.floor, JSON.stringify(env)).toMatchObject(expected);
      expect(voice.recorded, JSON.stringify(env)).toMatchObject(expected);
    }

    const webkitActive = analyzeGroup('client', ['client/src/components/media/AssetReferences.browser.test.js'], { ASSET_REFERENCE_TEST_WEBKIT: '/usr/bin/webkit' }, { withRecorded: true })['client/src/components/media/AssetReferences.browser.test.js'];
    expect(webkitActive.floor).toMatchObject({ key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV.ASSET_REFERENCE_TEST_WEBKIT, declared: true });
    expect(webkitActive.recorded).toMatchObject({ key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV.ASSET_REFERENCE_TEST_WEBKIT, declared: true });

    const serverMixed = [
      'server/services/sprites/walkPostprocess.e2e.test.js',
      'server/routes/messageInboxRead.test.js',
      'scripts/ml/minimax_h3_cuda_lora.test.js',
      'scripts/ml/ltx25_guard_probe.test.js',
    ];
    const serverDefault = analyzeGroup('server', serverMixed, {});
    for (const file of serverMixed) {
      expect(serverDefault[file].floor.memoizable, `${file} default`).toBe(true);
    }

    const walkParity = analyzeGroup('server', ['server/services/sprites/walkPostprocess.e2e.test.js'], { SPRITE_WALK_PARITY_RUN: '/tmp/parity-run' }, { withRecorded: true })['server/services/sprites/walkPostprocess.e2e.test.js'];
    expect(walkParity.floor).toMatchObject({ key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV.SPRITE_WALK_PARITY_RUN, declared: true });
    expect(walkParity.recorded).toMatchObject({ key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV.SPRITE_WALK_PARITY_RUN, declared: true });

    const h3Active = analyzeGroup('server', ['scripts/ml/minimax_h3_cuda_lora.test.js'], { PORTOS_H3_TEST_PYTHON: '/tmp/torch-venv/bin/python3' }, { withRecorded: true })['scripts/ml/minimax_h3_cuda_lora.test.js'];
    expect(h3Active.floor).toMatchObject({ key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV.PORTOS_H3_TEST_PYTHON, declared: true });
    expect(h3Active.recorded).toMatchObject({ key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV.PORTOS_H3_TEST_PYTHON, declared: true });

    const ltxActive = analyzeGroup('server', ['scripts/ml/ltx25_guard_probe.test.js'], { PORTOS_LTX25_TEST_PYTHON: '/tmp/ltx25-venv/bin/python3' }, { withRecorded: true })['scripts/ml/ltx25_guard_probe.test.js'];
    expect(ltxActive.floor).toMatchObject({ key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV.PORTOS_LTX25_TEST_PYTHON, declared: true });
    expect(ltxActive.recorded).toMatchObject({ key: null, memoizable: false, reason: TEST_MEMO_NEVER_ENV.PORTOS_LTX25_TEST_PYTHON, declared: true });

    const inboxBench = analyzeGroup('server', ['server/routes/messageInboxRead.test.js'], { PORTOS_INBOX_BENCHMARK: '1' })['server/routes/messageInboxRead.test.js'];
    expect(inboxBench.floor.memoizable).toBe(true);
    expect(inboxBench.floor.key).not.toBe(serverDefault['server/routes/messageInboxRead.test.js'].floor.key);
  }, 120_000);
});
