import { TREE, keyOf, options } from './testMemo.testFixtures.js';
import { describe, expect, it } from 'vitest';
import { WORKSPACE_BASE_INPUTS, WORKSPACE_SETUP_ENTRIES, createTestMemoAnalyzer, relatedTests } from './testMemo.js';

// #18634: a suite that spawns git was refused whatever it did with it, since
// repository state is in no key. One that only drives git inside repositories
// it creates declares that with `// test-memo: git-fixture`; git itself
// then becomes a keyed tool. The checker looks for contradictions in direct calls.
describe('git-fixture declaration', () => {
  const test = 'server/lib/repo.test.js';
  const HEAD = [
    "import { it } from 'vitest';",
    "import { execFileSync, execSync } from 'node:child_process';",
    "import { mkdtempSync } from 'node:fs';",
    "import { homedir, tmpdir } from 'node:os';",
    "import { join } from 'node:path';",
  ];
  const WRAPPER = "const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });";
  const suite = (...lines) => ['// test-memo: git-fixture', ...HEAD, ...lines].join('\n');
  const FIXTURE = suite(
    WRAPPER,
    "it('commits in a repository of its own', () => {",
    // SKIP: mkdtemp cleanup — fixture source text, not a real call.
    "  const repo = mkdtempSync(join(tmpdir(), 'fixture-'));",
    "  git(repo, 'init', '-q');",
    "  execFileSync('git', ['-C', repo, 'status', '--porcelain'], { stdio: 'pipe' });",
    "  execFileSync('git', ['add', '.'], { cwd: join(repo, 'nested'), env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });",
    '});',
  );
  const GIT = 'git version 2.50.1 settings 0123456789abcdef';
  const floorOf = (source, extra = {}, files = TREE) => keyOf({ ...files, [test]: source }, test, { toolVersion: (tool) => (tool === 'git' ? GIT : null), ...extra }).floor;
  const refusal = (source, files) => floorOf(source, {}, files).reason;

  it('keys a declared suite by its closure and the git it runs against, and leaves every other key alone', () => {
    const floor = floorOf(FIXTURE);
    expect(floor).toMatchObject({ memoizable: true, reasons: [] });
    expect([...floor.tools]).toEqual(['git']);
    // The safety property: each input of the suite moves its key.
    expect(floorOf(FIXTURE, { toolVersion: () => 'git version 2.51.0 settings 0123456789abcdef' }).key).not.toBe(floor.key);
    expect(floorOf(FIXTURE, { toolVersion: () => 'git version 2.50.1 settings fedcba9876543210' }).key).not.toBe(floor.key);
    expect(floorOf(FIXTURE.replace("'status'", "'diff'")).key).not.toBe(floor.key);
    // No version the runner could not establish is ever keyed: the suite cannot pass without git.
    expect(floorOf(FIXTURE, { toolVersion: () => null })).toMatchObject({ memoizable: false, reason: 'unverified tool: git' });
    // A file that does not use git has no git line, whatever the runner reports for it.
    const plain = (toolVersion) => keyOf(TREE, 'server/lib/plain.test.js', { toolVersion }).floor.key;
    expect(plain(() => GIT)).toBe(plain(() => null));
    expect(plain(() => GIT)).toBe(keyOf(TREE, 'server/lib/plain.test.js').floor.key);
  });

  it('requires a verified Git identity even when a declaring test also reaches product Git', () => {
    const product = 'server/lib/gitProduct.js';
    const files = {
      ...TREE,
      [product]: "import { execFileSync } from 'node:child_process';\nexport const status = (cwd) => execFileSync('git', ['status'], { cwd });\n",
      [test]: `${FIXTURE}\nimport './gitProduct.js';\n`,
    };
    const { floor, recorded } = keyOf(files, test, { records: new Map([[test, [test, product]]]), toolVersion: () => null });
    for (const verdict of [floor, recorded]) expect(verdict).toMatchObject({ memoizable: false, reason: 'unverified tool: git' });
  });

  it('changes nothing for a suite that does not declare, or whose marker is not a comment', () => {
    const undeclared = FIXTURE.replace('// test-memo: git-fixture\n', '');
    expect(floorOf(undeclared)).toMatchObject({ memoizable: false, reason: 'spawns git' });
    expect(floorOf(`${undeclared}\nconst fixtureSource = '// test-memo: git-fixture';\n`)).toMatchObject({ memoizable: false, reason: 'spawns git' });
    expect(floorOf(`${undeclared}\nconst fixtureSource = \`\n// test-memo: git-fixture\n\`;\n`)).toMatchObject({ memoizable: false, reason: 'spawns git' });
    // A mention inside another comment declares nothing.
    for (const mention of ['/**\n * Not a `// test-memo: git-fixture` suite: it reads the checkout.\n */', "const kind = 'plain'; // test-memo: git-fixture"]) {
      expect(floorOf(`${mention}\n${undeclared}`), mention).toMatchObject({ memoizable: false, reason: 'spawns git' });
    }
    // Marker text a string also carries is no proof the comment is the declaration.
    expect(refusal(`${FIXTURE}\nconst quoted = '// test-memo: git-fixture';\n`)).toBe('spawns git');
  });

  it.each([
    ['no directory', "execFileSync('git', ['status']);", /starts git without naming the directory/],
    ['an overridable directory', "execFileSync('git', ['status'], { cwd: fixture, ...extra });", /starts git without naming the directory/],
    ['a command line', "execSync('git status', { cwd: fixture });", /runs git through a command line/],
    ['a checkout directory', "execFileSync('git', ['-C', process.cwd(), 'status'], { cwd: '/example/fixture' });", /hands git a path in this repository/],
    ['a home directory', "execFileSync('git', ['status'], { cwd: homedir() });", /hands git a path in the home directory/],
    ['a relative directory', "execFileSync('git', ['status'], { cwd: '.' });", /relative to the test process/],
    ['a nullish directory', "execFileSync('git', ['status'], { cwd: null });", /nullish directory/],
  ])('refuses a direct Git call with %s', (_label, call, reason) => {
    const verdict = floorOf(suite(call, "it('x', () => {});"));
    expect(verdict).toMatchObject({ memoizable: false, reason: expect.stringMatching(/^spawns git \(git-fixture declaration refused: /) });
    expect(verdict.reason).toMatch(reason);
  });

  it('never extends the declaration past the test file itself', () => {
    const tool = "import { execFileSync } from 'node:child_process';\nexport const listed = (dir) => execFileSync('git', ['ls-files'], { cwd: dir });\n";
    const importing = (spec) => FIXTURE.replace(HEAD[0], `${HEAD[0]}\nimport { listed } from '${spec}';`);
    // A scripts/ module's git use is repository tooling, whatever the test declares, even carrying the marker itself.
    for (const source of [tool, `// test-memo: git-fixture\n${tool}`]) {
      expect(refusal(importing('../../scripts/tool.js'), { ...TREE, 'scripts/tool.js': source }))
        .toBe("spawns git (through scripts/tool.js, which the test's git-fixture declaration does not cover)");
    }
    // A product module's git use was never the refusal: the test controls where it runs.
    expect(floorOf(importing('./listed.js'), {}, { ...TREE, 'server/lib/listed.js': tool })).toMatchObject({ memoizable: true });
    // A git library takes its directory wherever its API says.
    const files = { ...TREE, 'server/node_modules/simple-git/package.json': '{"name":"simple-git","version":"3.0.0"}' };
    expect(refusal(FIXTURE.replace(HEAD[0], `${HEAD[0]}\nimport { simpleGit } from 'simple-git';`), files))
      .toBe('spawns git (git-fixture declaration refused: imports the git library simple-git)');
  });

  it('refuses an undeclared file that starts git through a name or a runner', () => {
    const runner = "import { spawnSync } from 'node:child_process';\nexport const capture = (command, args) => spawnSync(command, args, { encoding: 'utf8' });\n";
    const reading = `${runner}export const head = () => capture('git', ['rev-parse', 'HEAD']);\n`;
    const importing = (spec) => `import { it } from 'vitest';\nimport { head } from '${spec}';\nit('x', () => {});\n`;
    for (const [label, source] of Object.entries({
      'a constant': "import { it } from 'vitest';\nimport { execFileSync } from 'node:child_process';\nconst command = 'git';\nexecFileSync(command, ['status']);\nit('x', () => {});\n",
      'a runner': `import { it } from 'vitest';\n${reading}it('x', () => {});\n`,
    })) expect(floorOf(source), label).toMatchObject({ memoizable: false, reason: 'spawns git' });
    expect(floorOf(importing('../../scripts/tool.js'), {}, { ...TREE, 'scripts/tool.js': reading })).toMatchObject({ memoizable: false, reason: 'spawns git' });
    // A product module's git use was never the refusal, and a runner nobody hands git is no git call.
    expect(floorOf(importing('./tool.js'), {}, { ...TREE, 'server/lib/tool.js': reading })).toMatchObject({ memoizable: true });
    expect(floorOf(`import { it } from 'vitest';\n${runner}capture(process.execPath, ['-e', '']);\nit('x', () => {});\n`)).toMatchObject({ memoizable: true });
    // An alias of a spawn callee is one.
    expect(floorOf("import { it } from 'vitest';\nimport { promisify } from 'node:util';\nimport { execFile } from 'node:child_process';\nconst run = promisify(execFile);\nawait run('git', ['status']);\nit('x', () => {});\n"))
      .toMatchObject({ memoizable: false, reason: 'spawns git' });
  });

  it('keeps the recorded key under the same rule', () => {
    const recorded = (source, toolVersion = () => GIT) => keyOf({ ...TREE, [test]: source }, test, { toolVersion, records: new Map([[test, [test]]]) }).recorded;
    const verdict = recorded(FIXTURE);
    expect(verdict.memoizable).toBe(true);
    expect(recorded(FIXTURE, () => 'git version 2.51.0 settings 0123456789abcdef').key).not.toBe(verdict.key);
    expect(recorded(suite("execFileSync('git', ['status']);"))).toMatchObject({ memoizable: false });
  });
});

describe('non-literal native require() in a product module', () => {
  const test = ["import { it } from 'vitest';", "import { start } from './boot.js';", "it('b', () => start());"].join('\n');
  const tree = (boot) => ({
    ...TREE,
    'server/lib/boot.js': boot,
    'server/lib/boot.test.js': test,
    'ecosystem.config.cjs': 'module.exports = { apps: [] };\n',
    'sub/ecosystem.config.cjs': 'module.exports = { apps: [1] };\n',
    'server/node_modules/native-driver/package.json': '{"name":"native-driver","version":"1.0.0"}',
  });
  const floor = (files) => keyOf(files, 'server/lib/boot.test.js').floor;

  it('keys every tracked file of the basename when the directory is unknown', () => {
    const boot = ["import { createRequire } from 'node:module';", "import { join } from 'node:path';", 'const require = createRequire(import.meta.url);', "const NAME = 'ecosystem.config.cjs';",
      'export const start = (root) => { const configPath = join(root.dir, NAME); return require(configPath); };'].join('\n');
    const base = floor(tree(boot));
    expect(base.memoizable).toBe(true);
    expect(floor({ ...tree(boot), 'ecosystem.config.cjs': 'module.exports = { apps: [2] };\n' }).key).not.toBe(base.key);
    expect(floor({ ...tree(boot), 'sub/ecosystem.config.cjs': 'module.exports = { apps: [2] };\n' }).key).not.toBe(base.key);
    // A non-literal basename is still unknown.
    expect(floor(tree(boot.replace("join(root.dir, NAME)", 'join(root.dir, root.name)')))).toMatchObject({ memoizable: false, reason: expect.stringContaining('non-literal') });
    // A bare name may be a directory Node loads via index.js or package.json main: not provably a file.
    expect(floor(tree(boot.replace("'ecosystem.config.cjs'", "'plugin'")))).toMatchObject({ memoizable: false, reason: expect.stringContaining('non-literal') });
  });

  it('keys a package-name constant by the installed package version', () => {
    const boot = ["import { createRequire } from 'node:module';", 'const require = createRequire(import.meta.url);', "const DRIVER = 'native-driver';", 'export const start = () => require(DRIVER);'].join('\n');
    const base = floor(tree(boot));
    expect(base.memoizable).toBe(true);
    expect(floor({ ...tree(boot), 'server/node_modules/native-driver/package.json': '{"name":"native-driver","version":"2.0.0"}' }).key).not.toBe(base.key);
  });
});

describe('python sidecars, external tools and machine-local state', () => {
  it('hashes a python sidecar and its resolvable sibling imports, and keys the python version', () => {
    const files = {
      ...TREE,
      'scripts/tool.py': 'import os\nfrom _common import run\nimport _pins\n',
      'scripts/_common.py': 'def run(): pass\n',
      'scripts/_pins.py': 'PINS = 1\n',
      'scripts/tool.test.js': ["import { it } from 'vitest';", "import { spawnSync } from 'node:child_process';", "it('p', () => spawnSync(process.env.PORTOS_TEST_PYTHON || 'python3', [new URL('./tool.py', import.meta.url).pathname]));"].join('\n'),
    };
    const versions = { python: 'Python 3.12.1' };
    const key = (tree, extra = {}) => keyOf(tree, 'scripts/tool.test.js', { toolVersion: (tool) => versions[tool] ?? null, ...extra }).floor;
    const base = key(files);
    expect(base.memoizable).toBe(true);
    expect(key({ ...files, 'scripts/_common.py': 'def run(): return 1\n' }).key).not.toBe(base.key);
    expect(key({ ...files, 'scripts/_pins.py': 'PINS = 2\n' }).key).not.toBe(base.key);
    expect(key(files, { toolVersion: () => 'Python 3.13.0' }).key).not.toBe(base.key);
    expect(key({ ...files, 'scripts/tool.py': 'from .missing import x\n' }).memoizable).toBe(false);
    // `import a, b` names two siblings.
    expect(key({ ...files, 'scripts/tool.py': 'import _common, _pins\n', 'scripts/_pins.py': 'PINS = 3\n' }).key).not.toBe(key({ ...files, 'scripts/tool.py': 'import _common, _pins\n' }).key);
    // A test that never reaches python does not carry its version.
    expect(keyOf(TREE, 'server/lib/a.test.js', { toolVersion: () => 'Python 3.13.0' }).floor.key).toBe(keyOf(TREE).floor.key);
    // The interpreter resolved through the shared helper is python too; an unknown program given a .py file is not memoizable.
    const viaHelper = { ...files, 'server/lib/testHelper.js': "export const resolveTestPython = () => 'python3';\n",
      'scripts/tool.test.js': ["import { it } from 'vitest';", "import { spawnSync } from 'node:child_process';", "import { resolveTestPython } from '../server/lib/testHelper.js';", 'const pyBin = resolveTestPython();', "it('p', () => spawnSync(pyBin, [new URL('./tool.py', import.meta.url).pathname]));"].join('\n') };
    expect(key(viaHelper).key).not.toBe(key(viaHelper, { toolVersion: () => 'Python 3.13.0' }).key);
    const unknownProgram = { ...files, 'scripts/tool.test.js': ["import { it } from 'vitest';", "import { spawnSync } from 'node:child_process';", "it('p', () => spawnSync(process.env.INTERPRETER, [new URL('./tool.py', import.meta.url).pathname]));"].join('\n') };
    expect(key(unknownProgram)).toMatchObject({ memoizable: false, reason: expect.stringContaining('unknown program') });
  });

  // #24828: a suite that probes the OS jail before choosing its path runs a different path per host.
  it('keys the OS jail for a suite or product module naming its executables, and not for one that does not', () => {
    const probe = (path) => `import { existsSync } from 'node:fs';\nexport const jailed = existsSync('${path}');\n`;
    const suite = (extra = '') => ["import { it } from 'vitest';", "import { jailed } from './jail.js';", extra, "it('j', () => jailed);"].join('\n');
    const files = { ...TREE, 'server/lib/jail.js': probe('/usr/bin/sandbox-exec'), 'server/lib/jail.test.js': suite() };
    const versions = { osJail: 'darwin /usr/bin/sandbox-exec' };
    const key = (tree, toolVersion = (tool) => versions[tool] ?? null) => keyOf(tree, 'server/lib/jail.test.js', { toolVersion }).floor;
    const base = key(files);
    expect(base).toMatchObject({ memoizable: true, tools: new Set(['osJail']) });
    expect(key(files, () => 'none').key).not.toBe(base.key);
    expect(key(files, () => 'linux /usr/bin/bwrap').key).not.toBe(base.key);
    // Either executable, named in the suite itself, reaches the jail.
    const named = { ...files, 'server/lib/jail.js': 'export const jailed = false;\n', 'server/lib/jail.test.js': suite("const bwrap = '/usr/bin/bwrap';") };
    expect(key(named, () => 'none').key).not.toBe(key(named, () => 'linux /usr/bin/bwrap').key);
    // A suite that names neither executable does not carry the jail.
    const plain = { ...files, 'server/lib/jail.js': probe('/usr/bin/true') };
    expect(key(plain).tools).toEqual(new Set());
    expect(key(plain, () => 'none').key).toBe(key(plain, () => 'linux /usr/bin/bwrap').key);
  });

  it('follows importlib.import_module with a literal name and fails closed on a computed one', () => {
    const files = {
      ...TREE,
      'scripts/tool.py': "import importlib\nmod = importlib.import_module('_pins')\n",
      'scripts/_pins.py': 'PINS = 1\n',
      'scripts/tool.test.js': ["import { it } from 'vitest';", "import { spawnSync } from 'node:child_process';", "it('p', () => spawnSync('python3', [new URL('./tool.py', import.meta.url).pathname]));"].join('\n'),
    };
    const key = (tree) => keyOf(tree, 'scripts/tool.test.js', { toolVersion: () => 'Python 3.12.1' }).floor;
    expect(key(files).memoizable).toBe(true);
    expect(key({ ...files, 'scripts/_pins.py': 'PINS = 2\n' }).key).not.toBe(key(files).key);
    expect(key({ ...files, 'scripts/tool.py': 'import importlib\nmod = importlib.import_module(name)\n' })).toMatchObject({ memoizable: false, reason: expect.stringContaining('import_module') });
    // A literal prefix of a computed name is not the whole argument.
    expect(key({ ...files, 'scripts/tool.py': "import importlib\nmod = importlib.import_module('_pins' + suffix)\n" })).toMatchObject({ memoizable: false, reason: expect.stringContaining('import_module') });
    // Whitespace between the name and '(' is valid Python and must not bypass either path.
    const spaced = { ...files, 'scripts/tool.py': "import importlib\nmod = importlib.import_module ('_pins')\n" };
    expect(key({ ...spaced, 'scripts/_pins.py': 'PINS = 2\n' }).key).not.toBe(key(spaced).key);
    expect(key({ ...files, 'scripts/tool.py': 'import importlib\nmod = importlib.import_module (name)\n' })).toMatchObject({ memoizable: false, reason: expect.stringContaining('import_module') });
  });

  it('fails closed when the test or repository tooling reads the install data tree or the home directory, and ignores a product module doing so', () => {
    // The fixture sources spell the data directory from pieces so this file
    // does not itself trip server/test/guards/repo/testDataIsolation.test.js.
    const DATA = ['da', 'ta'].join('');
    const read = (rel) => ["import { it } from 'vitest';", "import { readFileSync } from 'node:fs';", "import { join } from 'node:path';", "import { homedir } from 'node:os';", `it('d', () => readFileSync(${rel}));`].join('\n');
    expect(keyOf({ ...TREE, 'server/lib/a.test.js': read(`join(__dirname, '../../${DATA}/settings.json')`) }).floor).toMatchObject({ memoizable: false, reason: expect.stringContaining('machine-local') });
    expect(keyOf({ ...TREE, 'server/lib/a.test.js': read("join(homedir(), '.portos', 'agent-key.json')") }).floor).toMatchObject({ memoizable: false, reason: expect.stringContaining('machine-local') });
    expect(keyOf({ ...TREE, 'server/lib/a.test.js': read("join(process.env.HOME, '.portos')") }).floor.memoizable).toBe(false);
    const product = { ...TREE, 'server/lib/a.js': `import { readFileSync } from 'node:fs';\nimport { join } from 'node:path';\nexport const a = () => readFileSync(join(__dirname, '..', '..', '${DATA}', 'settings.json'));\n` };
    expect(keyOf(product).floor.memoizable).toBe(true);
  });

  // The run-wide data/ leak guard is in every suite's workspace base: refusing its listing would turn the memo off (#25683).
  it('lets only the global-setup leak guard list the data tree, and still refuses its other machine-local reads', () => {
    const DATA = ['da', 'ta'].join('');
    const floorWith = (script, read) => keyOf({
      ...TREE,
      'server/vitest.config.js': `export default { globalSetup: [new URL('../scripts/${script}', import.meta.url).href] };\n`,
      [`scripts/${script}`]: `import { readdirSync } from 'node:fs';\nimport { homedir } from 'node:os';\nimport { join } from 'node:path';\nexport const setup = () => readdirSync(${read});\n`,
    }).floor;
    const dataTree = `join(import.meta.dirname, '../${DATA}')`;
    expect(floorWith('vitestTempRootSetup.js', dataTree).memoizable).toBe(true);
    expect(floorWith('otherSetup.js', dataTree)).toMatchObject({ memoizable: false, reason: expect.stringContaining(`machine-local state (${DATA})`) });
    expect(floorWith('vitestTempRootSetup.js', "join(homedir(), '.portos')")).toMatchObject({ memoizable: false, reason: expect.stringContaining('machine-local state (~)') });
  });
});

describe('Git reached through a product module', () => {
  const test = 'server/lib/a.test.js';
  const gitModule = 'server/lib/lazy.js';
  const files = {
    ...TREE,
    [gitModule]: "import { execFileSync } from 'node:child_process';\nexport const status = (cwd) => execFileSync('git', ['status'], { cwd });\n",
  };
  const analyze = (identity, { recorded = [test, gitModule], tree = files } = {}) => {
    const analyzer = createTestMemoAnalyzer({
      ...options(tree), workspaceRel: 'server', requireToolVersions: true,
      toolVersion: (tool) => tool === 'git' ? identity : null,
    });
    const baseClosure = analyzer.workspaceBase(WORKSPACE_BASE_INPUTS.server, WORKSPACE_SETUP_ENTRIES.server);
    return analyzer.analyzeTest(test, { baseClosure, recorded });
  };

  it('keys the resolved Git identity in both keys and can key an unresolved identity', () => {
    const first = analyze('git version 2.52.0 settings config-a');
    const changed = analyze('git version 2.52.0 settings config-b');
    const absent = analyze(null);
    const absentLine = analyze('absent');
    for (const kind of ['floor', 'recorded']) {
      expect(first[kind]).toMatchObject({ memoizable: true, tools: new Set(['git']) });
      expect(changed[kind].key).not.toBe(first[kind].key);
      expect(absent[kind]).toMatchObject({ memoizable: true, tools: new Set(['git']) });
      expect(absent[kind].key).not.toBe(first[kind].key);
      expect(absent[kind].key).toBe(absentLine[kind].key);
    }
  });

  it('leaves Git out of the recorded key when the run did not load the spawner', () => {
    const recorded = [test];
    const first = analyze('git version 2.52.0 settings config-a', { recorded });
    const changed = analyze('git version 2.53.0 settings config-a', { recorded });
    expect(first.floor.tools.has('git')).toBe(true);
    expect(changed.floor.key).not.toBe(first.floor.key);
    expect(first.recorded).toMatchObject({ memoizable: true, tools: new Set() });
    expect(changed.recorded.key).toBe(first.recorded.key);
  });

  it('leaves both keys unchanged for a test that reaches no Git spawner', () => {
    const first = analyze('git version 2.52.0 settings config-a', { tree: TREE });
    const absent = analyze(null, { tree: TREE });
    for (const kind of ['floor', 'recorded']) {
      expect(first[kind]).toMatchObject({ memoizable: true, tools: new Set() });
      expect(absent[kind].key).toBe(first[kind].key);
    }
  });

  it('keeps the refusal for a Git-spawning scripts member', () => {
    const script = 'scripts/tool.js';
    const tree = { ...files, [script]: files[gitModule], [test]: `import '../../${script}';\n${files[test]}` };
    const { floor, recorded } = analyze('git version 2.52.0 settings config-a', { tree, recorded: [test, gitModule, script] });
    for (const verdict of [floor, recorded]) expect(verdict).toMatchObject({ memoizable: false, reason: 'spawns git' });
  });
});

// #24827: a git pathspec naming a JS file is not a spawned module.
describe('git pathspec literals', () => {
  const test = 'server/lib/pathspec.test.js';
  const app = 'client/src/App.jsx';
  const selected = (call) => {
    const tree = { ...TREE, [app]: 'export default 1;\n', [test]: ["// test-memo: git-fixture", "import { execFileSync } from 'node:child_process';", call].join('\n') };
    const analyzer = createTestMemoAnalyzer({ ...options(tree), workspaceRel: 'server', toolVersion: () => 'git version 2.50.1' });
    const baseClosure = analyzer.workspaceBase(WORKSPACE_BASE_INPUTS.server, WORKSPACE_SETUP_ENTRIES.server);
    return relatedTests(new Map([[test, analyzer.analyzeTest(test, { baseClosure })]]), [app]);
  };

  it('does not pull the named JS file into the closure of a git call', () => {
    expect(selected("execFileSync('git', ['diff', '--', 'client/src/App.jsx'], { cwd: '.' });")).toEqual([]);
  });

  it('still treats the same literal as a spawned module for a JS runner', () => {
    expect(selected("execFileSync('node', ['client/src/App.jsx'], { cwd: '.' });")).toEqual([test]);
  });
});
