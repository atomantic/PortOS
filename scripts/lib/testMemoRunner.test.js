/** Runner-side memo contracts over synthetic repositories and verified tool identities. */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { moduleSpecifiers } from './moduleGraph.js';
import {
  LOCAL_MAX_ENTRIES_PER_TEST,
  LOCAL_PRUNE_INTERVAL_MS,
  MEMO_UNRECORDED_LINE_LIMIT,
  VITEST_PROJECT_NAMES,
  clearVitestDependencies,
  createToolVersionResolver,
  fileResultsFromReport,
  findVitestDependenciesFile,
  memoSummaryLine,
  memoUnrecordedLines,
  passedTestFiles,
  planTestMemo,
  prepareMemoRun,
  pruneTestMemo,
  readVitestDependencies,
  recordTestMemo as recordObservedTestMemo,
  vitestShardSlice,
} from './testMemoRunner.js';
import { readMemoReads } from './testMemo/readCoverage.js';
import { vitestCaptureProjects } from '../vitestCiPool.js';
import { readMemoEntry, readMemoRecord, writeMemoEntry, writeMemoRecord } from './testMemoStore.js';
import { buildCiTestPlan } from '../ci-test-plan.js';
import { browserTestProfileArgs } from './browserTestProfiles.js';
import { BROWSER_SUITES, browserShardSlice } from './browserSuites.js';
import { FILES, TESTS, recordTestMemo, writeRepo } from './testMemoRunner.testFixtures.js';

const repoRootDir = join(import.meta.dirname, '../..');

it.each([
  ['ffprobe version 6.1.1-3ubuntu5 Copyright (c) 2007-2023 the FFmpeg developers', 0, true],
  ['ffprobe version 6.1.1-3ubuntu4 Copyright (c) 2007-2023 the FFmpeg developers', 0, false],
  ['', 127, false],
])('only uses the ffmpeg fingerprint with a verified companion probe (%s)', (probe, status, matches) => {
  const ffmpeg = 'ffmpeg version 6.1.1-3ubuntu5 Copyright (c) 2000-2023 the FFmpeg developers';
  const resolver = createToolVersionResolver({
    verifyAudioPair: true,
    run: (program) => ({ status: program === 'ffmpeg' ? 0 : status, stdout: program === 'ffmpeg' ? ffmpeg : probe, stderr: '' }),
  });
  expect(resolver('ffmpeg')).toBe(matches ? ffmpeg : null);
});

// #24828: the OS jail a suite probes is `darwin` with Seatbelt, `linux` with bubblewrap, else none.
it.each([
  ['darwin', ['/usr/bin/sandbox-exec'], 'darwin /usr/bin/sandbox-exec'],
  ['darwin', ['/usr/bin/bwrap'], 'none'],
  ['darwin', [], 'none'],
  ['linux', ['/usr/bin/bwrap'], 'linux /usr/bin/bwrap'],
  ['linux', ['/usr/bin/sandbox-exec'], 'none'],
  ['win32', ['/usr/bin/sandbox-exec', '/usr/bin/bwrap'], 'none'],
])('resolves the osJail tool on %s with %j present as %s', (platform, present, identity) => {
  const resolver = createToolVersionResolver({ platform, exists: (file) => present.includes(file) });
  expect(resolver('osJail')).toBe(identity);
});

// What a git-fixture suite runs against besides its sources (#18634): the git
// binary and everything a repository made on this machine inherits.
describe('git tool identity', () => {
  const HOME = '/home/example';
  const GLOBAL = join(HOME, '.gitconfig');
  const LIST = '--includes --show-origin --null --list';
  // Settings as git lists them under --show-origin --null: origin, then key and value.
  const listing = (settings, origin) => settings.map(([key, value, from = origin]) => `${from}\0${key}\n${value}\0`).join('');
  /**
   * A machine: `settings` is what git lists outside a repository (null: the listing fails), `included`
   * the conditional include targets by path (null: git cannot list that one), `files` what can be read.
   */
  const machine = ({ settings = [['core.autocrlf', 'false', 'file:/etc/gitconfig'], ['user.name', 'Example']], included = {}, files = {}, unreadable = [], enclosing = 128, version = 'git version 2.50.1', systemAttributes = { status: 0, stdout: '/etc/gitattributes\n' }, env = { HOME } } = {}) => {
    const calls = [];
    const run = (program, args, options) => {
      calls.push({ program, args, options });
      if (args[0] === '--version') return version === null ? { status: 127, stdout: '', stderr: '' } : { status: 0, stdout: `${version}\n`, stderr: '' };
      if (args[0] === 'rev-parse') return { status: enclosing, stdout: enclosing === 0 ? '.git\n' : '', stderr: '' };
      if (args[0] === 'var') return { stderr: '', stdout: '', ...systemAttributes };
      const listed = args[1] === '--file' ? included[args[2]] ?? null : settings;
      return listed === null ? { status: 128, stdout: '', stderr: 'fatal: bad config' } : { status: 0, stdout: listing(listed, `file:${args[1] === '--file' ? args[2] : GLOBAL}`), stderr: '' };
    };
    const read = (path) => {
      if (unreadable.includes(path)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (path in files) return files[path];
      if (path in included) return 'listed by git';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    return { calls, identity: createToolVersionResolver({ env, run, scratch: '/scratch', read })('git') };
  };
  const IDENTITY = /^git version 2\.50\.1 settings [0-9a-f]{16}$/;
  const base = [['core.autocrlf', 'false', 'file:/etc/gitconfig'], ['user.name', 'Example']];
  const work = join(HOME, 'work.inc');
  const conditional = [...base, ['includeif.gitdir:/work/.path', 'work.inc']];

  it('is the version and a digest of the settings, and nothing of their content', () => {
    const secret = { settings: [...base, ['http.extraheader', 'AUTHORIZATION: example-secret']] };
    const { identity, calls } = machine(secret);
    expect(identity).toMatch(IDENTITY);
    expect(machine(secret).identity).toBe(identity);
    // Every probe runs where the fixtures are made, never in the checkout.
    expect(calls.every(({ program, options }) => program === 'git' && options.cwd === '/scratch')).toBe(true);
    expect(calls.map(({ args }) => args.join(' '))).toEqual(['--version', 'rev-parse --git-dir', 'var GIT_ATTR_SYSTEM', `config ${LIST}`]);
  });

  it('moves with every setting a new repository inherits', () => {
    const variants = {
      'system configuration': machine({ settings: [['core.autocrlf', 'true', 'file:/etc/gitconfig'], ['user.name', 'Example']] }),
      'global configuration': machine({ settings: [...base, ['init.defaultbranch', 'trunk']] }),
      'no configuration': machine({ settings: [] }),
      'default global ignore file': machine({ files: { [join(HOME, '.config', 'git', 'ignore')]: '*.log\n' } }),
      'configured ignore file': machine({ settings: [...base, ['core.excludesfile', '~/ignored']], files: { [join(HOME, 'ignored')]: 'dist/\n' } }),
      'system-wide attributes file': machine({ files: { '/etc/gitattributes': '*.txt -diff\n' } }),
      'system-wide attributes switched off': machine({ systemAttributes: { status: 1 }, env: { HOME, GIT_ATTR_NOSYSTEM: '1' } }),
      'configured attributes file': machine({ settings: [...base, ['core.attributesfile', '/etc/example-attributes']], files: { '/etc/example-attributes': '* text=auto\n' } }),
      // GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS settings are listed with the rest, from no file.
      'ignore file the environment names': machine({ settings: [...base, ['core.excludesfile', '/etc/example-ignore', 'command line:']], files: { '/etc/example-ignore': 'README.md\n' } }),
      'ignore file the environment names, changed': machine({ settings: [...base, ['core.excludesfile', '/etc/example-ignore', 'command line:']], files: { '/etc/example-ignore': '*.md\n' } }),
      'git environment': machine({ env: { HOME, GIT_CONFIG_GLOBAL: '/dev/null' } }),
      // A conditional include is read whatever its condition: the probe is in no repository, the fixtures are.
      'conditional include, target missing': machine({ settings: conditional }),
      'conditional include': machine({ settings: conditional, included: { [work]: [['commit.gpgsign', 'false']] } }),
      'conditional include, target changed': machine({ settings: conditional, included: { [work]: [['commit.gpgsign', 'true']] } }),
      'conditional include of a conditional include': machine({ settings: conditional,
        included: { [work]: [['commit.gpgsign', 'true'], ['includeif.onbranch:main.path', '/etc/example-nested.inc']], '/etc/example-nested.inc': [['user.signingkey', 'EXAMPLE']] } }),
      'ignore file a conditional include names': machine({ settings: conditional,
        included: { [work]: [['commit.gpgsign', 'true'], ['core.excludesfile', '~/work-ignore']] }, files: { [join(HOME, 'work-ignore')]: 'build/\n' } }),
    };
    const seen = new Set([machine().identity]);
    for (const [label, { identity }] of Object.entries(variants)) {
      expect(identity, label).toMatch(IDENTITY);
      expect(seen.has(identity), label).toBe(false);
      seen.add(identity);
    }
    // Only git's own variables count, and a missing include is never handed to git to fail on.
    expect(machine({ env: { HOME, EDITOR: 'example' } }).identity).toBe(machine().identity);
    expect(variants['conditional include, target missing'].calls.map(({ args }) => args.join(' '))).not.toContain(`config --file ${work} ${LIST}`);
    expect(variants['conditional include'].calls.map(({ args }) => args.join(' '))).toContain(`config --file ${work} ${LIST}`);
  });

  // A failed probe is never an empty answer: the suite would keep a key its git no longer earns.
  it.each([
    ['git cannot run', { version: null }],
    ['the fixtures would be made inside a repository', { enclosing: 0 }],
    ['git predates --show-origin', { version: 'git version 2.7.4' }],
    ['the configuration cannot be listed', { settings: null }],
    ['a conditional include cannot be listed', { settings: conditional, included: { [work]: null }, files: { [work]: '[commit' } }],
    ['a conditional include cannot be read', { settings: conditional, included: { [work]: [['commit.gpgsign', 'true']] }, unreadable: [work] }],
    ['an ignore file cannot be read', { settings: [...base, ['core.excludesfile', '/etc/example-ignore']], unreadable: ['/etc/example-ignore'] }],
    ['an ignore file is named relative to each repository', { settings: [...base, ['core.excludesfile', 'ignored']] }],
    ['an include is named relative to no file', { settings: [...base, ['includeif.gitdir:/work/.path', 'work.inc', 'command line:']] }],
    ['a path is in another home directory', { settings: [...base, ['core.attributesfile', '~other/attributes']] }],
    ['an include is under git\'s own install prefix', { settings: [...base, ['includeif.gitdir:/work/.path', '%(prefix)/etc/example.inc']] }],
    ['git cannot say where its system-wide attributes are', { systemAttributes: { status: 129 } }],
    ['git has no system-wide attributes file and nothing switched it off', { systemAttributes: { status: 1 } }],
    ['the include chain does not end', { settings: [...base, ['includeif.gitdir:/work/.path', '/etc/example.inc']],
      included: new Proxy({}, { has: () => true, get: (_, path) => [['includeif.gitdir:/work/.path', `${String(path)}x`]] }) }],
  ])('is unresolved when %s', (_label, state) => {
    expect(machine(state).identity).toBeNull();
  });

  it('resolves from the first git that can say where a setting came from, and when nothing can be spawned at all', () => {
    expect(machine({ version: 'git version 2.8.0' }).identity).toMatch(/^git version 2\.8\.0 settings /);
    expect(createToolVersionResolver({ run: () => ({ error: new Error('spawn git ENOENT') }), scratch: '/scratch' })('git')).toBeNull();
  });

  it('reads a conditional include of the real git, which a probe outside any repository does not expand', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'portos-git-identity-'));
    try {
      const home = join(scratch, 'home');
      const fixtures = join(scratch, 'fixtures');
      for (const dir of [home, fixtures]) mkdirSync(dir);
      writeFileSync(join(home, '.gitconfig'), '[includeIf "gitdir:/example/elsewhere/"]\n\tpath = conditional.inc\n');
      writeFileSync(join(home, 'conditional.inc'), '[commit]\n\tgpgsign = false\n');
      const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1' };
      for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[name];
      const identity = () => createToolVersionResolver({ env, scratch: fixtures })('git');
      // A machine whose temp directory already sits inside a repository gets no identity at all.
      const enclosed = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: fixtures, env }).status === 0;
      const before = identity();
      if (enclosed) expect(before).toBeNull();
      else {
        expect(before).toMatch(/^git version \S+.* settings [0-9a-f]{16}$/);
        expect(identity()).toBe(before);
        writeFileSync(join(home, 'conditional.inc'), '[commit]\n\tgpgsign = true\n');
        const changed = identity();
        expect(changed).not.toBe(before);
        // An ignore file only the environment names is read too.
        const ignore = join(scratch, 'example-ignore');
        writeFileSync(ignore, 'README.md\n');
        Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: ignore });
        const withIgnore = identity();
        expect(withIgnore).toMatch(/ settings [0-9a-f]{16}$/);
        writeFileSync(ignore, '*.md\n');
        expect(identity()).not.toBe(withIgnore);
        // Configuration git cannot parse is no identity, not an empty one.
        writeFileSync(join(home, 'conditional.inc'), '[commit\n');
        expect(identity()).toBeNull();
        writeFileSync(join(home, 'conditional.inc'), '[commit]\n\tgpgsign = true\n');
        writeFileSync(join(home, '.gitconfig'), '[user\n');
        expect(identity()).toBeNull();
        writeFileSync(join(home, '.gitconfig'), '[includeIf "gitdir:/example/elsewhere/"]\n\tpath = conditional.inc\n');
      }
      execFileSync('git', ['init', '-q'], { cwd: fixtures, env });
      expect(identity()).toBeNull();
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });
});

describe('planTestMemo and recordTestMemo', () => {
  let root;
  let memoDir;
  afterEach(() => { for (const dir of [root, memoDir]) if (dir) rmSync(dir, { recursive: true, force: true }); });

  const plan = (overrides = {}) => planTestMemo({
    scope: 'server', mode: 'files', repoFiles: TESTS.map((t) => `server/${t}`), memoDir, repoRoot: root,
    env: { NODE_ENV: 'test' }, platform: 'linux', arch: 'x64', nodeVersion: '24.1.0', listTests: () => TESTS, ...overrides,
  });

  it('records only unchanged inputs from the preplanned run after setup', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-resume-repo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-resume-store-'));
    writeRepo(root, FILES);
    const changed = 'server/lib/a.test.js';
    const unchanged = 'server/lib/c.test.js';
    const prepared = prepareMemoRun([changed, unchanged], {
      scope: 'server', memoDir, repoRoot: root,
    });
    writeRepo(root, { 'server/lib/a.js': 'export const a = 2;\n' });

    const { written, unrecorded } = recordTestMemo({
      scope: 'server', repoRoot: root, memoDir, plan: prepared, passed: prepared.run,
      dependencies: new Map([[changed, [changed, 'server/lib/a.js']], [unchanged, [unchanged]]]), source: 'ci',
    });
    expect(written).toBe(2);
    expect(unrecorded).toEqual([{
      test: changed, declared: false,
      reason: 'floor key: an input changed while the run was in flight; recorded key: an input changed while the run was in flight',
    }]);
    expect(readMemoRecord(memoDir, 'server', changed)).toBeNull();
    expect(readMemoRecord(memoDir, 'server', unchanged).modules).toEqual([unchanged]);
    expect(plan({ env: process.env, platform: process.platform, arch: process.arch, nodeVersion: process.versions.node,
      repoFiles: [changed, unchanged] }).run).toEqual([changed]);
  });

  // #18634, the safety property of a `test-memo: git-fixture` suite: it is
  // skipped only while every input it has is what the green run saw.
  it('skips a git-fixture suite only while its sources, its git and its declaration are unchanged', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-git-fixture-plan-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-git-fixture-memo-'));
    const fixture = 'server/lib/repo.test.js';
    const unmarked = 'server/lib/a.test.js';
    const source = [
      '// test-memo: git-fixture',
      "import { it } from 'vitest';",
      "import { execFileSync } from 'node:child_process';",
      "import { mkdtempSync } from 'node:fs';",
      "import { tmpdir } from 'node:os';",
      "import { describeRepo } from './repoHelper.js';",
      "const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });",
      "it('describes a repository it made', () => { const repo = mkdtempSync(tmpdir()); git(repo, 'init', '-q'); describeRepo(repo); });",
    ].join('\n');
    writeRepo(root, { ...FILES, [fixture]: source, 'server/lib/repoHelper.js': 'export const describeRepo = (dir) => dir;\n' });
    const git = (identity) => (tool) => (tool === 'git' ? identity : null);
    const GIT = 'git version 2.50.1 settings 0123456789abcdef';
    const check = (overrides = {}) => plan({ repoFiles: [fixture, unmarked], toolVersion: git(GIT), ...overrides });
    const record = (prepared) => recordTestMemo({
      scope: 'server', repoRoot: root, memoDir, plan: prepared, passed: prepared.run,
      dependencies: new Map(prepared.run.map((file) => [file, file === fixture ? [fixture, 'server/lib/repoHelper.js'] : [file, 'server/lib/a.js']])), source: 'ci',
    });

    expect(check().run).toEqual([unmarked, fixture]);
    expect(record(check()).unrecorded).toEqual([]);
    expect(check()).toMatchObject({ run: [], skipped: [{ test: unmarked, via: 'recorded' }, { test: fixture, via: 'recorded' }] });

    // Another git, or other settings under the same git: only the suite that uses git runs again.
    for (const identity of ['git version 2.51.0 settings 0123456789abcdef', 'git version 2.50.1 settings fedcba9876543210']) {
      expect(check({ toolVersion: git(identity) }).run, identity).toEqual([fixture]);
    }
    // A git the runner cannot identify is never a hit, and never a new entry.
    const unidentified = check({ toolVersion: git(null) });
    expect(unidentified.run).toEqual([fixture]);
    expect(record(unidentified).unrecorded).toEqual([{ test: fixture, reason: 'floor key: unverified tool: git; recorded key: unverified tool: git', declared: false }]);

    // A source it loads.
    writeRepo(root, { 'server/lib/repoHelper.js': 'export const describeRepo = (dir) => String(dir);\n' });
    expect(check().run).toEqual([fixture]);
    expect(record(check()).unrecorded).toEqual([]);
    expect(check().run).toEqual([]);

    // A direct spawn from the checkout contradicts the declaration and prevents recording a new entry.
    writeRepo(root, { [fixture]: `${source}\nit('reads the checkout', () => { execFileSync('git', ['rev-parse', 'HEAD'], { cwd: process.cwd() }); });\n` });
    const contradicted = check();
    expect(contradicted.run).toEqual([fixture]);
    const refused = 'spawns git (git-fixture declaration refused: hands git a path in this repository (server))';
    expect(record(contradicted).unrecorded).toEqual([{ test: fixture, reason: `floor key: ${refused}; recorded key: ${refused}`, declared: false }]);
    expect(check().run).toEqual([fixture]);

    // Without the declaration it is the suite it always was.
    writeRepo(root, { [fixture]: source.replace('// test-memo: git-fixture\n', '') });
    expect(record(check()).unrecorded).toEqual([{ test: fixture, reason: 'floor key: spawns git; recorded key: spawns git', declared: false }]);
    expect(check().run).toEqual([fixture]);
  });

  it('retains unverified audio suites until the runtime fingerprint proves coverage', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-audio-memo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-audio-memo-store-'));
    const audio = 'server/lib/audio.test.js';
    const independent = 'server/lib/c.test.js';
    writeRepo(root, {
      ...FILES,
      [audio]: "import { execFileSync } from 'node:child_process';\nconst ffmpeg = await findFfmpeg();\nexecFileSync(ffmpeg, ['-version']);\n",
    });
    const inputs = { repoFiles: [audio] };
    const version = (value) => (tool) => tool === 'ffmpeg' ? value : null;
    const record = (prepared) => recordTestMemo({
      scope: 'server', repoRoot: root, memoDir, plan: prepared,
      passed: [audio], dependencies: new Map([[audio, [audio]]]), source: 'ci',
    }).written;
    expect(record(plan(inputs))).toBe(2); // Legacy coverage with an absent tool.
    const installed = { ...inputs, requireToolVersions: true, toolVersion: version('ffmpeg version 6') };
    expect(record(plan(installed))).toBe(2);
    const check = (fingerprint, overrides = {}) => plan({
      ...installed, provisionableTool: 'ffmpeg', toolVersion: version(fingerprint), ...overrides,
    });
    expect(check('ffmpeg version 6')).toMatchObject({ run: [], unsettled: 0 });
    expect(check(null)).toMatchObject({ run: [audio], unsettled: 1 });
    expect(check('ffmpeg version 5')).toMatchObject({ run: [audio], unsettled: 1 });
    expect(check('ffmpeg version 5', { repoFiles: [audio, independent] }))
      .toMatchObject({ run: [audio, independent], unsettled: 1 });
    expect(check('ffmpeg version 5', { provisionableTool: undefined }))
      .toMatchObject({ run: [audio], unsettled: 0 });
    expect(record(check(null))).toBe(0);
    expect(record(check('ffmpeg version 5', { freshToolVersion: version('ffmpeg version 7') }))).toBe(0);
  });

  it('reuses a client browser fixture verdict before installing its exact locked packages', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-browser-lock-plan-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-browser-lock-memo-'));
    const test = 'server/lib/view.test.js';
    const panel = 'client/src/Panel.jsx';
    const lock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/react': { version: '19.2.0', integrity: 'sha512-example' } } };
    const manifest = 'client/node_modules/react/package.json';
    writeRepo(root, {
      ...FILES,
      'client/package.json': '{"name":"client"}',
      'client/package-lock.json': JSON.stringify(lock),
      'server/node_modules/playwright-core/package.json': '{"name":"playwright-core","version":"1.0.0"}',
      [manifest]: '{"version":"19.2.0"}',
      [panel]: "import { createElement } from 'react';\nexport const Panel = () => createElement('div');\n",
      [test]: "import { it } from 'vitest';\nimport { chromium } from 'playwright-core';\nconst client = join(import.meta.dirname, '../../client');\n"
        + 'fixture = await startBrowserFixture({ createServer, chromium, viteConfig: () => ({ configFile: false, root: client }) });\n',
    });
    const check = (planBeforeClientSetup = false) => plan({ repoFiles: [test], planBeforeClientSetup, toolVersion: () => 'Chrome test build' });
    const served = new Map([[test, { roots: ['client'], files: [panel] }]]);
    expect(recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: check(), passed: [test],
      dependencies: new Map([[test, [test]]]), served, source: 'ci' }).written).toBeGreaterThan(0);
    rmSync(join(root, 'client/node_modules'), { recursive: true });
    expect(check().run).toEqual([test]);
    expect(check(true).skipped).toEqual([{ test, via: 'recorded' }]);
    writeRepo(root, { [manifest]: '{"version":"19.3.0"}' });
    expect(check(true).run).toEqual([test]);
    rmSync(join(root, 'client/node_modules'), { recursive: true });
    writeRepo(root, { 'client/package-lock.json': JSON.stringify({ ...lock, name: 'changed' }) });
    expect(check(true).run).toEqual([test]);
  });

  it('does not change coverage for a test that reads client source without resolving client packages', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-browser-source-plan-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-browser-source-memo-'));
    const test = 'server/lib/view.test.js';
    writeRepo(root, {
      ...FILES,
      'client/package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}',
      'client/src/plain.js': 'export const plain = true;\n',
      [test]: "import { plain } from '../../client/src/plain.js';\n",
    });
    const installed = plan({ repoFiles: [test] });
    expect(recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: installed, passed: [test], source: 'ci' }).written).toBe(1);
    expect(plan({ repoFiles: [test], planBeforeClientSetup: true }).run).toEqual([]);
  });

  it('runs the CTC contract in strict CI even when a permissive verdict is available', () => {
    const test = 'scripts/ml/align_lyrics_ctc.test.js';
    const result = plan({
      repoRoot: repoRootDir, memoDir: 'unused', repoFiles: [test],
      env: { CI: 'true', CI_EXPECT_NUMPY_PYTHON: 'true' },
      readRecord: () => ({ modules: [test, 'server/lib/testHelper.js'] }), readEntry: () => true,
    });
    expect([...result.unmemoizable]).toEqual([test]);
    expect(result.skipped).toEqual([]);
    expect(result.run).toEqual([test]);
  });

  // #17616: a real-Chromium suite's record carries what its fixture served, so an
  // edit to another client page keeps its memo entry.
  it('records what a browser fixture served and keys the suite by it', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-served-memo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-served-memo-store-'));
    const view = 'server/lib/view.test.js';
    writeRepo(root, {
      ...FILES,
      'server/node_modules/playwright-core/package.json': '{"name":"playwright-core","version":"1.0.0"}',
      'client/package.json': '{"name":"client"}',
      'client/src/index.css': '@import "tailwindcss";\n',
      'client/src/Panel.jsx': 'export const Panel = 1;\n',
      'client/src/pages/HtmlPages.jsx': 'export const HtmlPages = 1;\n',
      [view]: ["import { it } from 'vitest';", "import { chromium } from 'playwright-core';",
        "const client = join(import.meta.dirname, '../../client');",
        'fixture = await startBrowserFixture({ createServer, chromium, viteConfig: () => ({ configFile: false, root: client }) });',
        "it('renders', () => {});"].join('\n'),
    });
    const tests = () => ['lib/view.test.js'];
    const full = plan({ listTests: tests, repoFiles: [view] });
    const served = new Map([[view, { roots: ['client'], files: ['client/src/Panel.jsx'] }]]);
    const { written } = recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: full, passed: [view],
      dependencies: new Map([[view, [view]]]), served, source: 'ci', commit: 'abc' });
    expect(written).toBeGreaterThanOrEqual(1);
    expect(readMemoRecord(memoDir, 'server', view).served).toEqual(served.get(view));

    writeFileSync(join(root, 'client/src/pages/HtmlPages.jsx'), 'export const HtmlPages = 2;\n');
    expect(plan({ listTests: tests, repoFiles: [view] }).skipped).toEqual([{ test: view, via: 'recorded' }]);
    for (const [rel, text] of [['client/src/Panel.jsx', 'export const Panel = 2;\n'], ['client/src/index.css', '@import "tailwindcss";\n.x {}\n']]) {
      writeFileSync(join(root, rel), text);
      expect(plan({ listTests: tests, repoFiles: [view] }).run, rel).toEqual([view]);
    }
  });

  it('keeps the layering guard selected and executable after a cached pass when an unrelated lib file gains an upward import', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-layering-memo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-layering-memo-store-'));
    writeRepo(root, FILES);
    const guard = 'server/lib/layering.guard.test.js';
    const source = 'server/lib/unrelated.js';
    const rootSource = 'lib/unrelated.js';
    // Keep the real scanner and assertions; this standalone Vitest fixture
    // supplies globals instead of resolving its intentionally stubbed package,
    // and roots the check at the fixture instead of at this repository.
    const original = readFileSync(new URL('../../server/test/guards/modules/libLayering.test.js', import.meta.url), 'utf8');
    const scanner = original.replace(/^import \{ describe, it, expect \} from 'vitest';\n/m, '')
      .replace(/^import \{[^}]*\} from '[^']*guardCorpus\.js';\n/m, [
        "import { readFileSync as readFixtureText } from 'node:fs';",
        "import { createGuardCorpus } from '../../lib/guardCorpus.js';",
        `const REPO_ROOT = ${JSON.stringify(root)};`,
        "const readText = (path) => readFixtureText(path, 'utf8');",
        "const guardCorpus = () => createGuardCorpus(REPO_ROOT);",
        '',
      ].join('\n'))
      .replace('../../../../scripts/lib/sourceTokens.js', '../../scripts/lib/sourceTokens.js');
    writeRepo(root, {
      [guard]: scanner,
      [source]: 'export const unrelated = true;\n',
      [rootSource]: 'export const unrelated = true;\n',
      'scripts/lib/sourceTokens.js': readFileSync(new URL('./sourceTokens.js', import.meta.url), 'utf8'),
    });
    for (const file of ['lib/guardCorpus.js', 'lib/gitWorktree.js', 'lib/trackedFiles.js']) {
      writeFileSync(join(root, file), readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
    }
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '--', 'lib'], { cwd: root });
    const config = join(root, 'vitest.config.mjs');
    writeFileSync(config, 'export default { test: { globals: true, include: ["server/lib/layering.guard.test.js"], maxWorkers: 1 } };\n');
    const planned = (changed = source) => {
      const impact = buildCiTestPlan([changed], { trackedFiles: [guard, source, rootSource] });
      expect(impact.full).toBe(false);
      const memo = plan({ mode: impact.server.mode, repoFiles: impact.server.files,
        listTests: () => ['lib/layering.guard.test.js'], readRecord: () => ({ modules: [guard] }), readEntry: () => true });
      expect(memo.slice).toContain(guard);
      expect(memo.skipped).toEqual([]);
      expect(memo.run).toContain(guard);
      return memo;
    };
    const run = (memo) => spawnSync(process.execPath, [join(import.meta.dirname, '../../server/node_modules/vitest/vitest.mjs'),
      'run', ...memo.run, '--root', root, '--config', config], {
      cwd: root, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_MEMO: 'off' },
    });
    const clean = run(planned());
    expect(clean.status, clean.stderr).toBe(0);
    for (const statement of ["import { feature } from '../services/new-feature.js';", "const feature = () => import('../services/new-feature.js');", "import '../services/new-feature.js';"]) {
      writeFileSync(join(root, source), `${statement}\n`);
      const dirty = run(planned());
      expect(dirty.status, statement).toBe(1);
      expect(`${dirty.stdout}\n${dirty.stderr}`).toContain('unrelated.js');
      expect(`${dirty.stdout}\n${dirty.stderr}`).toContain('server/lib modules importing upward into services');
    }

    writeFileSync(join(root, source), 'export const unrelated = true;\n');
    const forbidden = ['server', 'client', 'scripts', 'autofixer', 'browser'];
    writeFileSync(join(root, rootSource), forbidden.map(layer => `import '../${layer}/feature.js';`).join('\n'));
    const dirty = run(planned(rootSource));
    expect(dirty.status, dirty.stderr).toBe(1);
    for (const layer of forbidden) {
      expect(`${dirty.stdout}\n${dirty.stderr}`).toContain(`${rootSource} imports '../${layer}/feature.js'`);
    }
  }, 120000);

  it('subtracts memoized files and records only passed files', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-repo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-store-'));
    writeRepo(root, FILES);

    const cold = plan();
    expect(cold.slice).toEqual(['server/lib/a.test.js', 'server/lib/b.test.js', 'server/lib/c.test.js']);
    expect(cold.run).toEqual(cold.slice);
    expect(cold.skipped).toEqual([]);

    const passedReport = {
      testResults: [
        { name: join(root, 'server/lib/a.test.js'), status: 'passed', assertionResults: [{ status: 'passed' }] },
        { name: join(root, 'server/lib/b.test.js'), status: 'failed', assertionResults: [{ status: 'failed' }] },
        { name: join(root, 'server/lib/c.test.js'), status: 'passed', assertionResults: [{ status: 'passed' }, { status: 'skipped' }] },
      ],
    };
    const reportPath = join(root, 'report.json');
    writeFileSync(reportPath, JSON.stringify(passedReport));
    const clean = { repoRoot: root, status: 0, runReport: { reason: 'passed', errorCount: 0 } };
    const passed = passedTestFiles(fileResultsFromReport(reportPath), clean);
    expect(passed).toEqual(['server/lib/a.test.js']);
    expect(passedTestFiles(fileResultsFromReport(reportPath), { ...clean, caseFilter: browserTestProfileArgs('full') })).toEqual(['server/lib/a.test.js']);
    // Failed tests leave the other files proven, when nothing outside the tests went wrong.
    const red = { ...clean, status: 1, runReport: { reason: 'failed', errorCount: 0, settled: true } };
    expect(passedTestFiles(fileResultsFromReport(reportPath), red)).toEqual(['server/lib/a.test.js']);
    for (const outside of [{ errorCount: 1 }, { settled: false }, { reason: 'interrupted' }, { reason: 'passed' }]) {
      expect(passedTestFiles(fileResultsFromReport(reportPath), { ...red, runReport: { ...red.runReport, ...outside } })).toEqual([]);
    }
    for (const status of [0, 130, 143]) expect(passedTestFiles(fileResultsFromReport(reportPath), { ...red, status })).toEqual([]);
    expect(passedTestFiles(fileResultsFromReport(reportPath), { ...red, runReport: null })).toEqual([]);
    // A red process, a late unhandled error, or a missing run report proves nothing for any file.
    expect(passedTestFiles(fileResultsFromReport(reportPath), { ...clean, status: 1 })).toEqual([]);
    expect(passedTestFiles(fileResultsFromReport(reportPath), { ...clean, runReport: { reason: 'passed', errorCount: 1 } })).toEqual([]);
    expect(passedTestFiles(fileResultsFromReport(reportPath), { ...clean, runReport: null })).toEqual([]);

    expect(findVitestDependenciesFile(root, 'server')).toBeNull();
    const dependenciesPath = join(root, 'server', '.cache', 'vitest', 'vitest', 'confighash', 'dependencies.json');
    mkdirSync(join(dependenciesPath, '..'), { recursive: true });
    writeFileSync(dependenciesPath, JSON.stringify({ version: 1, projects: { parallel: {
      modules: ['lib/a.test.js', 'lib/a.js', 'lib/b.test.js', 'lib/b.js'], globalSetup: [],
      files: { 'lib/a.test.js': [0, 1], 'lib/b.test.js': [2, 3] },
    } } }));
    expect(findVitestDependenciesFile(root, 'server')).toBe(dependenciesPath);
    const dependencies = readVitestDependencies(dependenciesPath, 'server');
    expect(readVitestDependencies(null, 'server')).toBeNull();
    // Two projects recording one file (a stale entry from the other group) union rather than overwrite.
    const twice = join(root, 'twice.json');
    writeFileSync(twice, JSON.stringify({ version: 1, projects: {
      capture: { modules: ['lib/x.test.js', 'lib/x.js', 'lib/newDep.js'], files: { 'lib/x.test.js': [0, 1, 2] } },
      parallel: { modules: ['lib/x.test.js', 'lib/x.js'], files: { 'lib/x.test.js': [0, 1] } },
    } }));
    expect(readVitestDependencies(twice, 'server').get('server/lib/x.test.js')).toEqual(['server/lib/newDep.js', 'server/lib/x.js', 'server/lib/x.test.js']);
    // Vitest 5.1 writes version 2: each file maps to `{ at, deps }`; an unknown version is no records at all.
    const v2 = join(root, 'v2.json');
    writeFileSync(v2, JSON.stringify({ version: 2, projects: { parallel: {
      modules: ['lib/x.test.js', 'lib/x.js'], config: { at: 1, deps: [] }, files: { 'lib/x.test.js': { at: 1, deps: [0, 1] } },
    } } }));
    expect(readVitestDependencies(v2, 'server').get('server/lib/x.test.js')).toEqual(['server/lib/x.js', 'server/lib/x.test.js']);
    writeFileSync(v2, JSON.stringify({ version: 3, projects: {} }));
    expect(readVitestDependencies(v2, 'server')).toBeNull();
    expect(dependencies.get('server/lib/a.test.js')).toEqual(['server/lib/a.js', 'server/lib/a.test.js']);

    const { written } = recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: cold, passed, dependencies, source: 'local', commit: 'abc' });
    expect(written).toBe(2);
    expect(readMemoRecord(memoDir, 'server', 'server/lib/a.test.js')).toEqual({ modules: ['server/lib/a.js', 'server/lib/a.test.js'], served: null });
    expect(readMemoRecord(memoDir, 'server', 'server/lib/b.test.js')).toBeNull();
    expect(readMemoEntry(memoDir, cold.verdicts.get('server/lib/a.test.js').floor.key, { test: 'server/lib/a.test.js', workspace: 'server' })).toMatchObject({ source: 'local', commit: 'abc' });
    expect(readMemoEntry(memoDir, cold.verdicts.get('server/lib/b.test.js').floor.key, { test: 'server/lib/b.test.js', workspace: 'server' })).toBeNull();

    const warm = plan();
    expect(warm.skipped).toEqual([{ test: 'server/lib/a.test.js', via: 'recorded' }]);
    expect(warm.run).toEqual(['server/lib/b.test.js', 'server/lib/c.test.js']);

    // A file edited while the run was in flight is not attributed to its verdict.
    const midRun = plan();
    writeFileSync(join(root, 'server/lib/b.js'), "export const load = () => import('./lazy.js'); // edited mid-run\n");
    const bPassed = { testResults: [{ name: join(root, 'server/lib/b.test.js'), status: 'passed', assertionResults: [{ status: 'passed' }] }] };
    writeFileSync(reportPath, JSON.stringify(bPassed));
    expect(recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: midRun, passed: passedTestFiles(fileResultsFromReport(reportPath), clean), dependencies, source: 'local', commit: 'abc' }).written).toBe(0);
    expect(readMemoRecord(memoDir, 'server', 'server/lib/b.test.js')).toBeNull();
    clearVitestDependencies(root, 'server');
    expect(findVitestDependenciesFile(root, 'server')).toBeNull();

    // A shard takes its slice of the full selection before the memo subtracts anything.
    const shards = [1, 2].map((index) => plan({ shard: { index, count: 2 } }));
    expect(shards.flatMap((s) => s.slice).sort()).toEqual(TESTS.map((t) => `server/${t}`));
    expect(shards.flatMap((s) => [...s.run, ...s.skipped.map((x) => x.test)]).sort()).toEqual(TESTS.map((t) => `server/${t}`));

    // The recorded key survives a change to a module the green run never loaded.
    writeFileSync(join(root, 'server/lib/lazy.js'), 'export const lazy = 2;\n');
    expect(plan().skipped).toEqual([{ test: 'server/lib/a.test.js', via: 'recorded' }]);
    // A change to a loaded module invalidates it.
    writeFileSync(join(root, 'server/lib/a.js'), 'export const a = 2;\n');
    expect(plan().skipped).toEqual([]);

    // The memo off: nothing is read, nothing is skipped.
    writeMemoEntry(memoDir, plan().verdicts.get('server/lib/c.test.js').floor.key, { test: 'server/lib/c.test.js', workspace: 'server', source: 'local' });
    expect(plan().skipped).toEqual([{ test: 'server/lib/c.test.js', via: 'floor' }]);
    const off = plan({ memoDir: null });
    expect(off.skipped).toEqual([]);
    expect(off.run).toEqual(off.slice);
    // Nothing is analyzed for a files plan with the memo off: the list is the plan.
    expect(off.verdicts.size).toBe(0);
  });

  it.each([
    { mode: 'full', partition: 'unit' },
    { mode: 'files', partition: 'unit' },
    { mode: 'full', partition: 'browser' },
    { mode: 'files', partition: 'browser' },
  ])('analyzes only owned files in a $partition $mode plan and still verifies green keys', ({ mode, partition }) => {
    root = mkdtempSync(join(tmpdir(), 'portos-shard-memo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-shard-memo-store-'));
    const candidates = (partition === 'browser' ? BROWSER_SUITES.slice(0, 4) : TESTS.map((test) => `server/${test}`)).sort();
    const explicit = candidates.at(-1);
    const listTests = () => candidates.slice(0, -1).map((test) => test.slice('server/'.length));
    const repoFiles = mode === 'full' ? [explicit] : candidates;
    writeRepo(root, { ...FILES, ...Object.fromEntries(candidates.map((test) => [test, FILES['server/lib/c.test.js']])) });
    const shardSlice = partition === 'browser' ? browserShardSlice : vitestShardSlice;

    for (const index of [1, 2]) {
      const shard = { index, count: 2 };
      const owned = shardSlice(candidates, { ...shard, repoRoot: root, scope: 'server' });
      const recordReads = [];
      const makePlan = () => plan({ mode, repoFiles, listTests, shard, shardSlice, readRecord: (dir, scope, test) => {
        recordReads.push(test);
        return readMemoRecord(dir, scope, test);
      } });
      const cold = makePlan();
      expect(recordReads).toEqual(owned);
      expect([...cold.verdicts.keys()]).toEqual(owned);
      expect(cold.run).toEqual(owned);
      expect(cold.skipped).toEqual([]);

      const [green] = owned;
      const dependencies = new Map([[green, [green]]]);
      expect(recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: cold, passed: [green], dependencies, source: 'ci' }).written).toBe(2);

      recordReads.length = 0;
      const warm = makePlan();
      expect(recordReads).toEqual(owned);
      expect(warm.run).toEqual(owned.slice(1));
      expect(warm.skipped).toEqual([{ test: green, via: 'recorded' }]);

      // A changed owned file still cannot be recorded under its pre-run key.
      for (const test of warm.run) {
        writeFileSync(join(root, test), `${FILES['server/lib/c.test.js']}// changed during run\n`);
        expect(recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: warm, passed: [test], dependencies: new Map([[test, [test]]]), source: 'ci' }).written).toBe(0);
      }
    }
  });

  it('refuses unkeyed runtime reads while recording keyed directories, temporary inputs and whole mocks', () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memo-read-probe-')));
    memoDir = mkdtempSync(join(tmpdir(), 'memo-read-records-'));
    const use = helper => `import { inventory } from './${helper}.js'; it('lists', async () => expect(await inventory()).toContain('value.txt'));`;
    const imports = "import { readdir } from 'node:fs/promises'; import { dirname, resolve, join } from 'node:path'; import { fileURLToPath } from 'node:url';";
    const rootFromModule = "resolve(dirname(fileURLToPath(import.meta.url)), '../..')";
    writeRepo(root, {
      ...FILES,
      'client/src/value.txt': 'tracked',
      'server/lib/escaping.js': `${imports} const DEFAULT_ROOT = ${rootFromModule}; const directory = root => join(root, 'client', 'src'); export function inventory({ repoRoot = DEFAULT_ROOT } = {}) { return readdir(directory(repoRoot)); }`,
      'server/lib/keyed.js': `${imports} const ROOT = ${rootFromModule}; export function inventory() { return readdir(join(ROOT, 'client/src')); }`,
      'server/lib/escaping.test.js': use('escaping'),
      'server/lib/keyed.test.js': use('keyed'),
      'server/lib/temporary.test.js': "import { readdirSync } from 'node:fs'; import { tmpdir } from 'node:os'; it('lists', () => expect(readdirSync(tmpdir())).toBeInstanceOf(Array));",
      'server/lib/whole.test.js': "vi.mock('node:fs', () => ({ readFile: vi.fn() })); it('works', () => {});",
      'server/lib/partial.test.js': "vi.mock('node:fs', async original => ({ ...await original(), readFile: vi.fn() })); it('works', () => {});",
      'scripts/lib/testMemo/readObserver.js': readFileSync(join(repoRootDir, 'scripts/lib/testMemo/readObserver.js'), 'utf8'),
      'server/vitest.setup.js': "import { dirname } from 'node:path'; import { observeMemoReads } from '../scripts/lib/testMemo/readObserver.js'; const worker = globalThis.__vitest_worker__; afterAll(observeMemoReads(process.env.PORTOS_TEST_MEMO_SERVED_DIR, dirname(worker.config.root), worker));",
      'server/vitest.config.js': "export default { cacheDir: '.cache/vitest', test: { globals: true, setupFiles: ['./vitest.setup.js'], maxWorkers: 1 } };",
    });
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    const names = ['escaping', 'keyed', 'temporary', 'whole', 'partial'];
    const files = names.map(name => `server/lib/${name}.test.js`);
    const prepared = plan({ repoFiles: files, listTests: () => files.map(file => file.slice(7)) });
    const run = spawnSync(process.execPath, [join(repoRootDir, 'server/node_modules/vitest/vitest.mjs'),
      'run', ...files.map(file => file.slice(7)), '--experimental.recordDependencies'], {
      cwd: join(root, 'server'), encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_MEMO_SERVED_DIR: memoDir },
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const dependencies = readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server');
    const reads = readMemoReads(memoDir);
    expect(reads.get(files[0]).directories).toContain('client/src');
    expect(reads.get(files[1]).directories).toContain('client/src');
    expect(reads.get(files[0]).files).not.toContain('server/lib/escaping.js');
    // A missing observer record is a safe exception only for the wholesale mock.
    reads.delete(files[3]);
    reads.delete(files[4]);
    const options = { scope: 'server', repoRoot: root, memoDir, plan: prepared, passed: files, dependencies, reads };
    const { unrecorded } = recordObservedTestMemo(options);
    expect(unrecorded.map(({ test }) => test)).toEqual([files[0], files[4]]);
    expect(unrecorded[0].reason).toContain('read outside key: client/src');
    expect(unrecorded[1].reason).toContain('missing worker read record');
    for (const file of [files[1], files[2], files[3]]) expect(readMemoRecord(memoDir, 'server', file)).toBeTruthy();
    const recordTemporary = observation => recordObservedTestMemo({ ...options, passed: [files[2]],
      reads: new Map(observation ? [[files[2], observation]] : []) });
    expect(recordTemporary(null).written).toBe(0);
    expect(recordTemporary({ files: ['client/src/value.txt'], directories: [] }).unrecorded[0].reason).toContain('read outside key: client/src/value.txt');
    writeRepo(root, { 'untracked/input.txt': 'temporary', '.git/info/exclude': '/ignored/\n', 'ignored/input.txt': 'ignored' });
    expect(recordTemporary({ files: ['untracked/input.txt', 'ignored/input.txt'], directories: ['untracked', 'ignored'] }).written).toBe(2);
  });

  it('enforces runtime read-coverage checks for db and client scopes including happy-dom workers', () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memo-read-scopes-')));
    memoDir = mkdtempSync(join(tmpdir(), 'memo-read-scopes-store-'));
    const dbReadsDir = join(memoDir, 'db-reads');
    const clientReadsDir = join(memoDir, 'client-reads');
    const nestedReadsDir = join(memoDir, 'nested-reads');
    for (const dir of [dbReadsDir, clientReadsDir, nestedReadsDir]) mkdirSync(dir, { recursive: true });
    const observerSource = readFileSync(join(repoRootDir, 'scripts/lib/testMemo/readObserver.js'), 'utf8');
    const setupBody = (observerRel) => [
      "import { afterAll, inject } from 'vitest';",
      "import { dirname } from 'node:path';",
      `import { observeMemoReads } from '${observerRel}';`,
      "const readDirectory = inject('memoReadDirectory');",
      'const worker = globalThis.__vitest_worker__;',
      'if (readDirectory && worker.dependencies) {',
      '  afterAll(observeMemoReads(readDirectory, dirname(worker.config.root), worker));',
      '}',
    ].join('\n');
    const imports = "import { readFileSync } from 'node:fs'; import { dirname, join, resolve } from 'node:path'; import { fileURLToPath } from 'node:url';";
    const rootFromModule = "resolve(dirname(fileURLToPath(import.meta.url)), '../..')";
    const dbFiles = ['server/lib/escaping.db.test.js', 'server/lib/keyed.db.test.js', 'server/lib/whole.db.test.js'];
    const clientFiles = ['client/src/escaping.test.js', 'client/src/keyed.test.js', 'client/src/whole.test.js'];
    writeRepo(root, {
      ...FILES,
      'docker-compose.yml': `services:\n  db:\n    image: pgvector/pgvector:pg17@sha256:${'a'.repeat(64)}\n`,
      'server/scripts/init-db.sql': 'SELECT 1;\n',
      'server/scripts/setup-db-test.mjs': 'export const ok = true;\n',
      'server/fixtures/tracked.sql': 'SELECT 42;\n',
      'client/fixtures/tracked.css': '.tracked { color: red; }\n',
      'scripts/lib/cosWorkerBudget.js': 'export const cosWorkerBudget = ({ maxWorkers = 4 } = {}) => maxWorkers;\n',
      'scripts/vitestCiPool.js': readFileSync(join(repoRootDir, 'scripts/vitestCiPool.js'), 'utf8'),
      'scripts/lib/testMemo/readObserver.js': observerSource,
      'server/vitest.setup.js': setupBody('../scripts/lib/testMemo/readObserver.js'),
      'server/vitest.config.db.js': [
        'export default {',
        "  cacheDir: '.cache/vitest-db',",
        '  test: {',
        '    globals: true,',
        '    provide: { memoReadDirectory: process.env.PORTOS_CI_TEST_SELECTION ? process.env.PORTOS_TEST_MEMO_SERVED_DIR : undefined },',
        "    setupFiles: ['./vitest.setup.js'],",
        '    fileParallelism: false,',
        '  },',
        '};',
      ].join('\n'),
      'server/lib/escapingDb.js': `${imports} const DEFAULT_ROOT = ${rootFromModule}; const target = r => join(r, 'server', 'fixtures', 'tracked.sql'); export function readSql({ repoRoot = DEFAULT_ROOT } = {}) { return readFileSync(target(repoRoot), 'utf8'); }`,
      'server/lib/keyedDb.js': `${imports} const ROOT = ${rootFromModule}; export function readSql() { return readFileSync(join(ROOT, 'server/fixtures/tracked.sql'), 'utf8'); }`,
      [dbFiles[0]]: "import { readSql } from './escapingDb.js'; it('reads', () => expect(readSql()).toContain('42'));",
      [dbFiles[1]]: "import { readSql } from './keyedDb.js'; it('reads', () => expect(readSql()).toContain('42'));",
      [dbFiles[2]]: "vi.mock('node:fs', () => ({ readFileSync: vi.fn() })); it('mocks', () => {});",
      'client/package.json': '{"name":"client","type":"module"}',
      'client/package-lock.json': '{}',
      'client/node_modules/vitest/package.json': '{"name":"vitest","version":"5.0.4"}',
      'client/src/test/setup.js': setupBody('../../../scripts/lib/testMemo/readObserver.js'),
      'client/vitest.config.js': [
        "import { vitestCaptureProjects } from '../scripts/vitestCiPool.js';",
        'const test = {',
        '  globals: true,',
        "  environment: 'happy-dom',",
        '  provide: { memoReadDirectory: process.env.PORTOS_CI_TEST_SELECTION ? process.env.PORTOS_TEST_MEMO_SERVED_DIR : undefined },',
        "  setupFiles: ['./src/test/setup.js'],",
        "  include: ['src/**/*.test.js'],",
        '  exclude: [],',
        '  maxWorkers: 1,',
        '};',
        "test.projects = vitestCaptureProjects(test, { cacheDir: '.cache/vitest', exclusiveTests: [] });",
        "export default { cacheDir: '.cache/vitest', test };",
      ].join('\n'),
      'client/src/escapingClient.js': `${imports} const DEFAULT_ROOT = ${rootFromModule}; const target = r => join(r, 'client', 'fixtures', 'tracked.css'); export function readCss({ repoRoot = DEFAULT_ROOT } = {}) { return readFileSync(target(repoRoot), 'utf8'); }`,
      'client/src/keyedClient.js': `${imports} const ROOT = ${rootFromModule}; export function readCss() { return readFileSync(join(ROOT, 'client/fixtures/tracked.css'), 'utf8'); }`,
      [clientFiles[0]]: "import { readCss } from './escapingClient.js'; it('reads in happy-dom', () => { expect(typeof document).toBe('object'); expect(readCss()).toContain('red'); });",
      [clientFiles[1]]: "import { readCss } from './keyedClient.js'; it('reads in happy-dom', () => { expect(typeof document).toBe('object'); expect(readCss()).toContain('red'); });",
      [clientFiles[2]]: "vi.mock('node:fs', () => ({ readFileSync: vi.fn() })); it('mocks in happy-dom', () => { expect(typeof document).toBe('object'); });",
    });
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });

    // DB scope: collects worker reads, refuses unkeyed tracked read, records keyed and whole-mock tests.
    const dbPrepared = plan({
      scope: 'db', repoFiles: dbFiles, listTests: () => dbFiles.map(file => file.slice('server/'.length)),
    });
    const dbRun = spawnSync(process.execPath, [join(repoRootDir, 'server/node_modules/vitest/vitest.mjs'),
      'run', '--config', 'vitest.config.db.js', ...dbFiles.map(file => file.slice('server/'.length)), '--experimental.recordDependencies'], {
      cwd: join(root, 'server'), encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PORTOS_CI_TEST_SELECTION: 'active', PORTOS_TEST_MEMO_SERVED_DIR: dbReadsDir },
    });
    expect(dbRun.status, dbRun.stdout + dbRun.stderr).toBe(0);
    const dbDeps = readVitestDependencies(findVitestDependenciesFile(root, 'db'), 'db');
    const dbReads = readMemoReads(dbReadsDir);
    expect(dbReads.get(dbFiles[0]).files).toContain('server/fixtures/tracked.sql');
    expect(dbReads.get(dbFiles[1]).files).toContain('server/fixtures/tracked.sql');
    dbReads.delete(dbFiles[2]); // Wholesale fs mock survives missing worker read record.
    const dbRecorded = recordObservedTestMemo({
      scope: 'db', repoRoot: root, memoDir, plan: dbPrepared, passed: dbFiles, dependencies: dbDeps, reads: dbReads,
    });
    expect(dbRecorded.unrecorded.map(({ test }) => test)).toEqual([dbFiles[0]]);
    expect(dbRecorded.unrecorded[0].reason).toContain('read outside key: server/fixtures/tracked.sql');
    expect(readMemoRecord(memoDir, 'db', dbFiles[0])).toBeNull();
    for (const file of [dbFiles[1], dbFiles[2]]) expect(readMemoRecord(memoDir, 'db', file)).toBeTruthy();

    // Client scope (happy-dom + vitestCaptureProjects): collects worker reads, refuses unkeyed tracked read, records keyed and whole-mock tests.
    const clientPrepared = plan({
      scope: 'client', repoFiles: clientFiles, listTests: () => clientFiles.map(file => file.slice('client/'.length)),
    });
    const clientRun = spawnSync(process.execPath, [join(repoRootDir, 'client/node_modules/vitest/vitest.mjs'),
      'run', ...clientFiles.map(file => file.slice('client/'.length)), '--experimental.recordDependencies'], {
      cwd: join(root, 'client'), encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PORTOS_CI_TEST_SELECTION: 'active', PORTOS_TEST_MEMO_SERVED_DIR: clientReadsDir },
    });
    expect(clientRun.status, clientRun.stdout + clientRun.stderr).toBe(0);
    const clientDeps = readVitestDependencies(findVitestDependenciesFile(root, 'client'), 'client');
    const clientReads = readMemoReads(clientReadsDir);
    expect(clientReads.get(clientFiles[0]).files).toContain('client/fixtures/tracked.css');
    expect(clientReads.get(clientFiles[1]).files).toContain('client/fixtures/tracked.css');
    clientReads.delete(clientFiles[2]); // Wholesale fs mock survives missing worker read record.
    const clientRecorded = recordObservedTestMemo({
      scope: 'client', repoRoot: root, memoDir, plan: clientPrepared, passed: clientFiles, dependencies: clientDeps, reads: clientReads,
    });
    expect(clientRecorded.unrecorded.map(({ test }) => test)).toEqual([clientFiles[0]]);
    expect(clientRecorded.unrecorded[0].reason).toContain('read outside key: client/fixtures/tracked.css');
    expect(readMemoRecord(memoDir, 'client', clientFiles[0])).toBeNull();
    for (const file of [clientFiles[1], clientFiles[2]]) expect(readMemoRecord(memoDir, 'client', file)).toBeTruthy();

    // Nested Vitest isolation: clearing PORTOS_CI_TEST_SELECTION keeps memoReadDirectory undefined.
    const nestedRun = spawnSync(process.execPath, [join(repoRootDir, 'client/node_modules/vitest/vitest.mjs'),
      'run', clientFiles[1].slice('client/'.length), '--experimental.recordDependencies'], {
      cwd: join(root, 'client'), encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_MEMO_SERVED_DIR: nestedReadsDir },
    });
    expect(nestedRun.status, nestedRun.stdout + nestedRun.stderr).toBe(0);
    expect(readMemoReads(nestedReadsDir).size).toBe(0);
  }, 120000);

  // #16545: a passed file that stores nothing re-runs on every trusted run,
  // and the only trace used to be a lower count in one summary line.
  it('names every passed file it could not record, with the reason each key was refused', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-unrecorded-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-unrecorded-store-'));
    const guard = 'server/lib/layering.guard.test.js'; // always-run guard: never analyzed in a files plan
    const dynamic = 'server/lib/dynamic.test.js';
    const marked = 'server/lib/markedMember.test.js';
    writeRepo(root, {
      ...FILES,
      [guard]: "import { it } from 'vitest';\nit('g', () => {});\n",
      [dynamic]: "import { it } from 'vitest';\nconst load = (name) => import(name);\nit('d', () => {});\n",
      'server/lib/markedMember.js': '// test-memo: never\nexport const m = 1;\n',
      [marked]: "import { it } from 'vitest';\nimport { m } from './markedMember.js';\nit('m', () => {});\n",
    });
    const a = 'server/lib/a.test.js';
    const c = 'server/lib/c.test.js';
    const files = [a, c, dynamic, guard, marked];
    const cold = plan({ repoFiles: files });
    // Vitest recorded modules for a.test.js and marked; c is edited during the run.
    const dependencies = new Map([[a, ['server/lib/a.js', a]], [marked, [marked, 'server/lib/markedMember.js']]]);
    const refreshed = [];
    const freshAnalyze = cold.freshAnalyze;
    cold.freshAnalyze = (test, modules) => {
      refreshed.push(test);
      return freshAnalyze(test, modules);
    };
    writeFileSync(join(root, c), `${FILES[c]}// edited mid-run\n`);
    const { written, unrecorded } = recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: cold, passed: files, dependencies, source: 'ci', commit: 'abc' });
    expect(written).toBe(2);
    expect(refreshed).toEqual([a, c]);
    expect(unrecorded).toEqual([
      { test: c, declared: false, reason: 'floor key: an input changed while the run was in flight; recorded key: Vitest recorded no modules for this file' },
      { test: dynamic, declared: false, reason: `floor key: ${dynamic}: import() with a non-literal specifier; recorded key: Vitest recorded no modules for this file` },
      { test: guard, declared: true, reason: 'never memoized by declaration (tree guard or always-run test, TEST_MEMO_NEVER or the test-memo: never marker)' },
      { test: marked, declared: true, reason: 'floor key: test-memo: never marker; recorded key: test-memo: never marker' },
    ]);
    // No depfile at all (a Vitest that stopped writing one) is a different cause from a file missing in it.
    const none = recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: plan({ repoFiles: [dynamic] }), passed: [dynamic], dependencies: null, source: 'ci' });
    expect(none).toEqual({ written: 0, unrecorded: [{ test: dynamic, declared: false, reason: `floor key: ${dynamic}: import() with a non-literal specifier; recorded key: no readable Vitest dependency file` }] });
    // A file stored under one key is recorded; the other key's refusal is not reported.
    const recordedOnly = recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: plan({ repoFiles: [dynamic] }), passed: [dynamic], dependencies: new Map([[dynamic, [dynamic]]]), source: 'ci' });
    expect(recordedOnly).toEqual({ written: 1, unrecorded: [] });

    // One line per file the memo should have taken, then one count for the declared ones.
    expect(memoUnrecordedLines(unrecorded)).toEqual([
      `🧠   not recorded: ${c} (${unrecorded[0].reason})`,
      `🧠   not recorded: ${dynamic} (${unrecorded[1].reason})`,
      '🧠   not recorded: 2 files never memoized by declaration (tree guard or always-run test, TEST_MEMO_NEVER or the test-memo: never marker).',
    ]);
    expect(memoUnrecordedLines([])).toEqual([]);
    const many = Array.from({ length: MEMO_UNRECORDED_LINE_LIMIT + 3 }, (_, index) => ({ test: `server/lib/t${index}.test.js`, reason: 'floor key: x; recorded key: y', declared: false }));
    const lines = memoUnrecordedLines(many);
    expect(MEMO_UNRECORDED_LINE_LIMIT).toBe(40);
    expect(lines).toHaveLength(MEMO_UNRECORDED_LINE_LIMIT + 1);
    expect(lines.at(-1)).toBe('🧠   not recorded: 3 more files not listed.');
    expect(lines.at(-2)).toContain(`server/lib/t${MEMO_UNRECORDED_LINE_LIMIT - 1}.test.js`);
  });

  // Smoke leaves out the fidelity cases, so its verdict must never vouch for a full run.
  it('skips a file only on an entry of its own browser profile', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-profile-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-profile-store-'));
    writeRepo(root, FILES);
    const test = 'server/lib/a.test.js';
    const profilePlan = (profile, overrides = {}) => plan({
      repoFiles: [test], listTests: () => ['lib/a.test.js'],
      env: { NODE_ENV: 'test', PORTOS_BROWSER_TEST_PROFILE: profile }, caseFilter: browserTestProfileArgs(profile), ...overrides,
    });
    expect(recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: profilePlan('smoke'), passed: [test], source: 'ci', commit: 'abc',
      dependencies: new Map([[test, [test, 'server/lib/a.js']]]) })).toEqual({ written: 2, unrecorded: [] });
    expect(profilePlan('smoke').skipped).toEqual([{ test, via: 'recorded' }]);
    expect(profilePlan('smoke', { readRecord: () => null }).skipped).toEqual([{ test, via: 'floor' }]);
    for (const profile of ['full', 'fidelity']) {
      expect(profilePlan(profile).skipped).toEqual([]);
      expect(profilePlan(profile, { readRecord: () => null }).skipped).toEqual([]);
    }
  });

  it('seeds every project name the workspace configs run files under', () => {
    const projects = vitestCaptureProjects({ include: [], exclude: [] }, { cacheDir: 'x' }).map((project) => project.test.name);
    expect(VITEST_PROJECT_NAMES).toEqual(['', ...projects]);
  });

  it('skips closure analysis for a files plan member that can never be memoized but still memoizes ordinary suites', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-never-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-never-store-'));
    const guard = 'server/lib/layering.guard.test.js'; // always-run guard
    const listed = 'server/lib/promptSystemStages.test.js'; // TEST_MEMO_NEVER entry
    const marked = 'server/lib/marked.test.js';
    const ordinary = 'server/lib/c.test.js';
    writeRepo(root, {
      ...FILES,
      [guard]: "import { it } from 'vitest';\nit('g', () => {});\n",
      [listed]: "import { it } from 'vitest';\nit('l', () => {});\n",
      [marked]: "// test-memo: never\nimport { it } from 'vitest';\nit('m', () => {});\n",
    });
    const files = [guard, listed, marked, ordinary];
    const mixed = plan({ repoFiles: files });
    expect(mixed.unanalyzed).toBe(3);
    for (const test of [guard, listed, marked]) expect(mixed.verdicts.has(test)).toBe(false);
    expect(mixed.verdicts.has(ordinary)).toBe(true);
    expect(mixed.run).toEqual([guard, listed, marked, ordinary].sort());

    writeMemoEntry(memoDir, mixed.verdicts.get(ordinary).floor.key, { test: ordinary, workspace: 'server', source: 'local' });
    const warm = plan({ repoFiles: files });
    expect(warm.skipped).toEqual([{ test: ordinary, via: 'floor' }]);
    expect(warm.run).toEqual([guard, listed, marked].sort());

    // A plan made only of never-memoized files analyzes nothing and says so.
    const only = plan({ repoFiles: [guard, marked], listTests: () => { throw new Error('Files mode already has its inventory'); } });
    expect(only.verdicts.size).toBe(0);
    expect(only.run).toEqual([guard, marked].sort());
    expect(memoSummaryLine(only)).toContain('2 never-memoized guards not analyzed.');
    const listTests = () => [guard, listed, marked].map(test => test.slice('server/'.length));
    const full = plan({ mode: 'full', repoFiles: [], listTests, readRecord: () => { throw new Error('Declared never tests have no memo'); } });
    expect(full.run).toEqual([guard, listed, marked].sort());
    expect(full.verdicts.size).toBe(0);
    const recorded = recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: full, passed: full.run, dependencies: null, source: 'ci' });
    expect(recorded.written).toBe(0);
    expect(recorded.unrecorded.map(({ test, declared }) => [test, declared])).toEqual(full.run.map(test => [test, true]));
  });

  it('inspects preflight suites using complete shard ownership and the normal memo verdicts', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-preflight-repo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-preflight-store-'));
    writeRepo(root, FILES);
    const inspectOnly = ['server/lib/a.test.js', 'server/lib/b.test.js'];
    const seed = plan();
    recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: seed, passed: ['server/lib/a.test.js'], source: 'ci' });
    for (const mode of ['full', 'files']) {
      for (const index of [1, 2]) {
        const options = { mode, shard: { index, count: 2 }, repoFiles: ['server/lib/a.test.js', 'server/lib/b.test.js', 'server/lib/c.test.js'] };
        const full = plan(options);
        const scoped = plan({ ...options, inspectOnly });
        expect(scoped.run).toEqual(full.run.filter(test => inspectOnly.includes(test)));
        expect(scoped.skipped).toEqual(full.skipped.filter(({ test }) => inspectOnly.includes(test)));
        expect([...scoped.verdicts.keys()]).toEqual([...full.verdicts.keys()].filter(test => inspectOnly.includes(test)));
      }
    }
  });

  it('reuses a full-run shard memo in a scoped partition and reruns changed or unseeded files', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-repo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-store-'));
    writeRepo(root, FILES);

    const seed = plan({ shard: { index: 1, count: 2 } });
    recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: seed, passed: seed.slice, source: 'ci' });

    const scoped = plan({ shard: { index: 1, count: 1 } });
    expect(scoped.skipped.map(({ test }) => test).sort()).toEqual([...seed.slice].sort());
    expect(scoped.run).toEqual(scoped.slice.filter(test => !seed.slice.includes(test)));
    expect([...scoped.run, ...scoped.skipped.map(({ test }) => test)].sort()).toEqual(scoped.slice);
    expect(plan({ nodeVersion: '24.2.0' }).skipped).toEqual([]);

    const changed = seed.slice[0];
    writeFileSync(join(root, changed), `${FILES[changed]}\n// Changed after the trusted full run.\n`);
    const after = plan({ shard: { index: 1, count: 1 } });
    expect(after.run).toContain(changed);
    expect(after.skipped.map(({ test }) => test).sort()).toEqual(seed.slice.filter(test => test !== changed).sort());
  });

  // A pull request reads every parked shard lineage in place instead of merging them (#17617).
  it('plans from several read-only shard directories as it did from their merge, consulting the floor only on a recorded miss', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-repo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-dirs-'));
    writeRepo(root, FILES);
    const [own, shard1, shard2] = ['own', '1', '2'].map((name) => join(memoDir, name));
    const dependencies = new Map([
      ['server/lib/a.test.js', ['server/lib/a.js', 'server/lib/a.test.js']],
      ['server/lib/b.test.js', ['server/lib/b.js', 'server/lib/b.test.js']],
      ['server/lib/c.test.js', ['server/lib/c.test.js']],
    ]);
    for (const [index, dir] of [[1, shard1], [2, shard2]]) {
      const seed = plan({ memoDir: dir, shard: { index, count: 2 } });
      recordTestMemo({ scope: 'server', repoRoot: root, memoDir: dir, plan: seed, passed: seed.slice, dependencies, source: 'ci' });
    }
    const all = TESTS.map((t) => `server/${t}`);
    const store = [own, shard1, shard2];
    const looked = [];
    const readEntry = (dir, key, meta) => { looked.push(key); return readMemoEntry(dir, key, meta); };
    const warm = plan({ memoDir: store, readEntry });
    expect(warm.skipped).toEqual(all.map((test) => ({ test, via: 'recorded' })));
    // Every file hit its recorded key, so no floor key was computed or looked up.
    expect(looked).toEqual(all.map((test) => warm.verdicts.get(test).recorded.key));
    expect(plan({ memoDir: own }).skipped).toEqual([]);

    // The newest record wins across directories. Here it names a module set no entry was
    // written under, so the recorded key misses and the floor key, computed now, still hits.
    writeMemoRecord(own, 'server', 'server/lib/a.test.js', ['server/lib/a.js', 'server/lib/a.test.js', 'server/lib/lazy.js']);
    expect(plan({ memoDir: store }).skipped.find(({ test }) => test === 'server/lib/a.test.js')).toEqual({ test: 'server/lib/a.test.js', via: 'floor' });
  });

  it('prunes a trusted CI store to live tests and recent entries, and the shared local store only of expired entries, daily', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-repo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-prune-'));
    writeRepo(root, FILES);
    const calls = [];
    const prune = (dir, options) => { calls.push({ dir, options }); return { entries: 0, records: 0, removedEntries: 0, removedRecords: 0 }; };
    const now = Date.parse('2026-11-23T12:00:00.000Z');

    expect(pruneTestMemo({ memoDir, repoRoot: root, trustedCi: true, now, prune })).not.toBeNull();
    const [trusted] = calls;
    expect(trusted.dir).toBe(memoDir);
    expect(trusted.options.maxEntriesPerTest).toBeUndefined();
    expect(trusted.options.testExists('server', 'server/lib/a.test.js')).toBe(true);
    expect(trusted.options.testExists('server', 'server/lib/deleted.test.js')).toBe(false);

    // Local: age + bounded per-test cap, never the existence check (another worktree may own the test), then throttled.
    calls.length = 0;
    expect(pruneTestMemo({ memoDir, repoRoot: root, trustedCi: false, now, prune })).not.toBeNull();
    expect(calls).toEqual([{ dir: memoDir, options: { now, maxEntriesPerTest: LOCAL_MAX_ENTRIES_PER_TEST } }]);
    expect(readFileSync(join(memoDir, 'pruned-at'), 'utf8')).toBe(new Date(now).toISOString());
    expect(pruneTestMemo({ memoDir, repoRoot: root, trustedCi: false, now: now + LOCAL_PRUNE_INTERVAL_MS - 1, prune })).toBeNull();
    expect(pruneTestMemo({ memoDir, repoRoot: root, trustedCi: false, now: now + LOCAL_PRUNE_INTERVAL_MS, prune })).not.toBeNull();
    // A stamp from the future (a clock that moved back) does not stop pruning forever.
    expect(pruneTestMemo({ memoDir, repoRoot: root, trustedCi: false, now: now - 1000, prune })).not.toBeNull();
    expect(calls).toHaveLength(3);
    expect(pruneTestMemo({ memoDir: null, repoRoot: root, trustedCi: true, now, prune })).toBeNull();

    // The real prune: a trusted run forgets an entry for a test file this checkout no longer has.
    writeMemoEntry(memoDir, 'd'.repeat(64), { test: 'server/lib/deleted.test.js', workspace: 'server', source: 'ci' });
    writeMemoEntry(memoDir, 'e'.repeat(64), { test: 'server/lib/a.test.js', workspace: 'server', source: 'ci' });
    expect(pruneTestMemo({ memoDir, repoRoot: root, trustedCi: true })).toMatchObject({ entries: 1, removedEntries: 1 });
    expect(readMemoEntry(memoDir, 'e'.repeat(64), { test: 'server/lib/a.test.js', workspace: 'server' })).not.toBeNull();
  });

  // Regression guard: importing the memo runner/analyzer in an isolated checkout
  // whose docker-compose.yml is missing or malformed must never throw at module load,
  // must keep memo-off and non-DB scopes stable, and must fall back to unmemoizable for DB.
  it('loads and plans cleanly in an isolated checkout with missing or malformed docker-compose.yml', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-isolated-compose-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-isolated-store-'));

    // Copy the real transitive module graph of testMemoRunner.js into the isolated root
    // so import.meta.dirname resolves inside `root` rather than the host checkout.
    const copied = new Set();
    const copyReachable = (rel) => {
      const normalized = rel.split(sep).join('/');
      if (copied.has(normalized)) return;
      copied.add(normalized);
      const src = join(repoRootDir, normalized);
      const text = readFileSync(src, 'utf8');
      const dst = join(root, normalized);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, text);
      for (const specifier of moduleSpecifiers(text).statics) {
        if (!specifier.startsWith('.')) continue;
        copyReachable(relative(repoRootDir, resolve(dirname(src), specifier)));
      }
    };

    const clientTest = 'client/src/a.test.js';
    const dbTest = 'server/lib/a.db.test.js';
    writeRepo(root, {
      ...FILES,
      'package.json': '{"type":"module"}\n',
      'server/package.json': '{"name":"server","type":"module"}',
      'server/vitest.config.db.js': "import { vitestCiPool } from '../scripts/vitestCiPool.js';\nexport default {};\n",
      'server/scripts/init-db.sql': 'CREATE EXTENSION IF NOT EXISTS vector;\n',
      'server/scripts/setup-db-test.mjs': 'export const ok = true;\n',
      [dbTest]: "import { it } from 'vitest';\nimport { a } from './a.js';\nit('db', () => {});\n",
      'client/vitest.config.js': "import { vitestCiPool } from '../scripts/vitestCiPool.js';\nexport default {};\n",
      'client/src/test/setup.js': 'export const setup = true;\n',
      'client/package.json': '{"name":"client","type":"module"}',
      'client/package-lock.json': '{}',
      'client/node_modules/vitest/package.json': '{"name":"vitest","version":"5.0.4"}',
      [clientTest]: "import { it } from 'vitest';\nit('c', () => {});\n",
    });
    copyReachable('scripts/lib/testMemoRunner.js');
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeMemoRecord(memoDir, 'db', dbTest, [dbTest, 'server/lib/a.js']);

    const probeScript = [
      "const { pathToFileURL } = await import('node:url');",
      "const { join } = await import('node:path');",
      'const root = process.env.PROBE_ROOT;',
      'const memoDir = process.env.PROBE_MEMO_DIR;',
      "const runner = await import(pathToFileURL(join(root, 'scripts/lib/testMemoRunner.js')).href);",
      "const memoOff = runner.prepareMemoRun(['server/lib/a.test.js'], { memoDir: null, scope: 'server', repoRoot: root });",
      "const common = { repoRoot: root, memoDir, mode: 'files', nodeVersion: '24.0.0', platform: 'linux', arch: 'x64', toolVersion: () => null, listFiles: () => [] };",
      "const server = runner.planTestMemo({ ...common, scope: 'server', repoFiles: ['server/lib/a.test.js'] });",
      "const client = runner.planTestMemo({ ...common, scope: 'client', repoFiles: ['client/src/a.test.js'] });",
      "const db = runner.planTestMemo({ ...common, scope: 'db', repoFiles: ['server/lib/a.db.test.js'] });",
      'console.log(JSON.stringify({',
      '  memoOffRun: memoOff.run,',
      "  serverFloor: server.verdicts.get('server/lib/a.test.js').floor,",
      "  clientFloor: client.verdicts.get('client/src/a.test.js').floor,",
      '  dbRun: db.run,',
      '  dbSkipped: db.skipped,',
      "  dbFloor: db.verdicts.get('server/lib/a.db.test.js').floor,",
      "  dbRecorded: db.verdicts.get('server/lib/a.db.test.js').recorded,",
      '}));',
    ].join('\n');

    const runProbe = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PROBE_ROOT: root, PROBE_MEMO_DIR: memoDir },
    }));

    // 1. Missing docker-compose.yml: memo-off, server, and client stay healthy; db falls back to unmemoizable.
    const missing = runProbe();
    expect(missing.memoOffRun).toEqual(['server/lib/a.test.js']);
    expect(missing.serverFloor).toMatchObject({ memoizable: true });
    expect(missing.serverFloor.key).toMatch(/^[0-9a-f]{64}$/);
    expect(missing.clientFloor).toMatchObject({ memoizable: true });
    expect(missing.clientFloor.key).toMatch(/^[0-9a-f]{64}$/);
    expect(missing.dbRun).toEqual([dbTest]);
    expect(missing.dbSkipped).toEqual([]);
    expect(missing.dbFloor).toMatchObject({ memoizable: false, key: null, declared: false });
    expect(missing.dbFloor.reason).toContain('missing docker-compose.yml');
    expect(missing.dbRecorded).toMatchObject({ memoizable: false, key: null, declared: false });

    // 2. Malformed docker-compose.yml (no pgvector image): same non-DB stability and DB unmemoizable fallback.
    writeFileSync(join(root, 'docker-compose.yml'), 'services:\n  db:\n    image: postgres:17\n');
    const malformed = runProbe();
    expect(malformed.memoOffRun).toEqual(['server/lib/a.test.js']);
    expect(malformed.serverFloor.key).toBe(missing.serverFloor.key);
    expect(malformed.clientFloor.key).toBe(missing.clientFloor.key);
    expect(malformed.dbRun).toEqual([dbTest]);
    expect(malformed.dbSkipped).toEqual([]);
    expect(malformed.dbFloor).toMatchObject({ memoizable: false, key: null, declared: false });
    expect(malformed.dbFloor.reason).toContain('no pgvector/pgvector image line');
    expect(malformed.dbRecorded).toMatchObject({ memoizable: false, key: null, declared: false });

    // 3. Valid pinned docker-compose.yml: db becomes memoizable while server/client keys stay unchanged.
    writeFileSync(join(root, 'docker-compose.yml'), `services:\n  db:\n    image: pgvector/pgvector:pg17@sha256:${'a'.repeat(64)}\n`);
    const valid = runProbe();
    expect(valid.serverFloor.key).toBe(missing.serverFloor.key);
    expect(valid.clientFloor.key).toBe(missing.clientFloor.key);
    expect(valid.dbFloor).toMatchObject({ memoizable: true });
    expect(valid.dbFloor.key).toMatch(/^[0-9a-f]{64}$/);
  });

});
