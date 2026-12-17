/**
 * Runner-side memo contract over a synthetic repository on disk: memoized
 * files leave the launch list, related selection follows the closure, and
 * entries are written only for files a run reported green.
 */

import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOCAL_PRUNE_INTERVAL_MS, MEMO_UNRECORDED_LINE_LIMIT, VITEST_PROJECT_NAMES,
  countServerRelatedTests, listRepositoryFiles, clearVitestDependencies, createToolVersionResolver, fileResultsFromReport, findVitestDependenciesFile, memoSummaryLine, memoUnrecordedLines, passedTestFiles, planTestMemo, prepareMemoRun, pruneTestMemo, readVitestDependencies,
  SERVER_HEAVY_SHARD_OWNERS, recordTestMemo as recordObservedTestMemo, seedVitestDependencies, serverShardSlice, vitestDependenciesPath, vitestShardHashInput, vitestShardRange, vitestShardSlice, writeSelectionFile,
} from './testMemoRunner.js';
import { isClientBrowserSuite } from './importReach.js';
import { CLIENT_HEAVY_BROWSER_OWNERS } from './testMemoSharding.js';
import { readMemoReads } from './testMemo/readCoverage.js';
import { EXCLUSIVE_CAPTURE_TESTS, EXCLUSIVE_TESTS, vitestCaptureProjects } from '../vitestCiPool.js';
import { computeTestMemoKeys } from './testMemo/analyzer.js';
import { createFactsCache } from './testMemo/factsCache.js';
import { createDiskFs } from './testMemo.js';
import { readMemoEntry, readMemoRecord, writeMemoEntry, writeMemoRecord } from './testMemoStore.js';
import { FULL_SUITE_SHARDS, MAX_TARGETED_TEST_FILES, shardIndexes } from './ciPlanOutput.js';
import { buildCiTestPlan } from '../ci-test-plan.js';
import { browserProfileAcceptedVerdicts, browserTestProfileArgs } from './browserTestProfiles.js';
import { BROWSER_SUITES, browserShardSlice } from './browserSuites.js';
import { getAlwaysRunTests } from './ciPlanRules.js';
import { listWorkspaceTests, toRepoPath } from './workspaceTests.js';

// Synthetic green run results include a worker record of zero repository reads.
function recordTestMemo(options) {
  const reads = new Map(options.passed.map(test => [test, { files: [], directories: [] }]));
  return recordObservedTestMemo({ reads, ...options });
}

const FILES = {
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
const TESTS = ['lib/a.test.js', 'lib/b.test.js', 'lib/c.test.js'];

function writeRepo(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

const repoRootDir = fileURLToPath(new URL('../..', import.meta.url));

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
    scope: 'server', mode: 'files', repoFiles: TESTS.map((t) => `server/${t}`), repoSources: [], memoDir, repoRoot: root,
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

  it('runs the CTC contract in strict related CI even when a permissive verdict is available', () => {
    const test = 'scripts/ml/align_lyrics_ctc.test.js';
    const source = 'server/lib/testHelper.js';
    const result = plan({
      repoRoot: repoRootDir, memoDir: 'unused', mode: 'related', repoFiles: [test], repoSources: [source],
      env: { CI: 'true', CI_EXPECT_NUMPY_PYTHON: 'true' }, listTests: () => [`../${test}`],
      readRecord: () => ({ modules: [test, source], digests: null }), readEntry: () => true,
    });
    expect(result.verdicts.get(test).floor.reasons).toContain('test-memo: never marker');
    expect(result.skipped).toEqual([]);
    expect(result.run).toEqual([test]);
  });

  // #17616: a real-Chromium suite's record carries what its fixture served, so an
  // unrelated client page neither selects it nor misses its memo entry.
  it('records what a browser fixture served and narrows the suite to it', () => {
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

    const related = (source) => plan({ mode: 'related', listTests: tests, repoFiles: [], repoSources: [source] });
    writeFileSync(join(root, 'client/src/pages/HtmlPages.jsx'), 'export const HtmlPages = 2;\n');
    expect(related('client/src/pages/HtmlPages.jsx').selected).toEqual([]);
    expect(plan({ listTests: tests, repoFiles: [view] }).skipped).toEqual([{ test: view, via: 'recorded' }]);
    for (const [rel, text] of [['client/src/Panel.jsx', 'export const Panel = 2;\n'], ['client/src/index.css', '@import "tailwindcss";\n.x {}\n']]) {
      writeFileSync(join(root, rel), text);
      expect(related(rel).selected, rel).toEqual([view]);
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
      const memo = plan({ mode: impact.server.mode, repoFiles: impact.server.files, repoSources: impact.server.sources,
        listTests: () => ['lib/layering.guard.test.js'], readRecord: () => ({ modules: [guard], digests: null }), readEntry: () => true });
      expect(memo.selected).toContain(guard);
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

  it('subtracts memoized files, selects related files from the closure, and records only passed files', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-repo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-store-'));
    writeRepo(root, FILES);

    const cold = plan();
    expect(cold.selected).toEqual(['server/lib/a.test.js', 'server/lib/b.test.js', 'server/lib/c.test.js']);
    expect(cold.run).toEqual(cold.selected);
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
    // A v2 record: each loaded module's digest, so related selection can narrow it.
    expect(readMemoRecord(memoDir, 'server', 'server/lib/a.test.js')).toEqual({ modules: ['server/lib/a.js', 'server/lib/a.test.js'],
      digests: ['server/lib/a.js', 'server/lib/a.test.js'].map((rel) => createHash('sha256').update(FILES[rel]).digest('hex').slice(0, 16)), served: null });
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
    expect(shards.every((s) => s.selected.length === 3)).toBe(true);
    expect(shards.flatMap((s) => [...s.run, ...s.skipped.map((x) => x.test)]).sort()).toEqual(TESTS.map((t) => `server/${t}`));

    // The recorded key survives a change to a module the green run never loaded.
    writeFileSync(join(root, 'server/lib/lazy.js'), 'export const lazy = 2;\n');
    expect(plan().skipped).toEqual([{ test: 'server/lib/a.test.js', via: 'recorded' }]);
    // A change to a loaded module invalidates it.
    writeFileSync(join(root, 'server/lib/a.js'), 'export const a = 2;\n');
    expect(plan().skipped).toEqual([]);

    // Related selection follows static and dynamic edges; explicit files are always kept.
    const related = plan({ mode: 'related', repoFiles: ['server/lib/c.test.js'], repoSources: ['server/lib/lazy.js'] });
    expect(related.selected).toEqual(['server/lib/b.test.js', 'server/lib/c.test.js']);
    expect(plan({ mode: 'related', repoFiles: [], repoSources: ['server/lib/a.js'] }).selected).toEqual(['server/lib/a.test.js']);
    // Sibling shards whose memo state selects different related lists still
    // own each test by the candidate set alone, so none falls between them.
    const related2 = (repoFiles, index) => plan({ mode: 'related', repoFiles, repoSources: [], shard: { index, count: 2 } });
    const all = TESTS.map((t) => `server/${t}`);
    const owners = [1, 2].map((index) => related2(all, index).slice);
    expect(owners.flat().sort()).toEqual(all);
    // Each one-test selection lands on the shard that owns it in the wide list.
    for (const test of all) {
      expect([1, 2].map((index) => related2([test], index).slice)).toEqual(owners.map((own) => (own.includes(test) ? [test] : [])));
    }

    // The memo off: nothing is read, nothing is skipped.
    writeMemoEntry(memoDir, plan().verdicts.get('server/lib/c.test.js').floor.key, { test: 'server/lib/c.test.js', workspace: 'server', source: 'local' });
    expect(plan().skipped).toEqual([{ test: 'server/lib/c.test.js', via: 'floor' }]);
    const off = plan({ memoDir: null });
    expect(off.skipped).toEqual([]);
    expect(off.run).toEqual(off.selected);
    // Nothing is analyzed for a files plan with the memo off: the list is the plan.
    expect(off.verdicts.size).toBe(0);
    expect(plan({ memoDir: null, mode: 'related', repoFiles: [], repoSources: ['server/lib/a.js'] }).selected).toEqual(['server/lib/a.test.js']);
  });

  // A gate-tooling test never earns a narrowing record, so its unresolved edge selects it on
  // every diff unless the runner narrows it (#16798). `dynamic.test.js` has the same shape
  // without being a tooling test, which pins that the narrowing is the list's doing.
  it('keeps a gate-tooling test out of a related plan until a changed source reaches its closure', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-tooling-memo-repo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-tooling-memo-store-'));
    const tooling = 'scripts/pregate.test.js';
    const control = 'server/lib/dynamic.test.js';
    const failsClosed = "import { it } from 'vitest';\nimport { a } from '../server/lib/a.js';\nit('x', async () => { await import(process.env.LOAD); });\n";
    writeRepo(root, { ...FILES, [tooling]: failsClosed, [control]: failsClosed.replace('../server/lib/a.js', './a.js') });
    const related = (repoSources, repoFiles = []) => plan({
      mode: 'related', repoFiles, repoSources, listTests: () => [...TESTS, '../scripts/pregate.test.js', 'lib/dynamic.test.js'],
    }).selected;

    const unrelated = related(['server/lib/lazy.js']);
    expect(unrelated).toContain(control);
    expect(unrelated).not.toContain(tooling);
    expect(related(['server/lib/a.js'])).toContain(tooling);
    expect(related(['server/lib/lazy.js'], [tooling])).toContain(tooling);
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
      expect(cold.selected).toEqual(candidates);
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
      'server/test/memoReadObserver.js': readFileSync(join(repoRootDir, 'server/test/memoReadObserver.js'), 'utf8'),
      'server/vitest.setup.js': "import { dirname } from 'node:path'; import { observeMemoReads } from './test/memoReadObserver.js'; const worker = globalThis.__vitest_worker__; afterAll(observeMemoReads(process.env.PORTOS_TEST_MEMO_SERVED_DIR, dirname(worker.config.root), worker));",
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

  // The #16424 probe: real Vitest records what each test loaded, the record
  // narrows related selection, and a deliberately broken lazily imported
  // module is still caught by the tests the narrowed plan selects.
  it('catches a broken lazily imported module through record-narrowed selection, from a real Vitest depfile', () => {
    // realpath: Vitest reports resolved paths, and macOS tmpdir is a symlink.
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-memo-probe-')));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-probe-store-'));
    const probe = {
      ...FILES,
      'server/lib/probeHub.js': "export const load = () => import('./probeLazy.js');\nexport const hub = 1;\n",
      'server/lib/probeLazy.js': 'export const answer = () => 42;\n',
      // Globals, not `import … from 'vitest'`: the fixture's vitest package is a stub.
      'server/lib/user.test.js': "import { load } from './probeHub.js';\nit('reads the lazy answer', async () => { expect((await load()).answer()).toBe(42); });\n",
      'server/lib/bystander.test.js': "import { hub } from './probeHub.js';\nit('never loads the lazy module', () => { expect(hub).toBe(1); });\n",
      'server/vitest.probe.config.mjs': "export default { cacheDir: '.cache/vitest', test: { globals: true, include: ['lib/**/*.test.js'], maxWorkers: 1 } };\n",
    };
    writeRepo(root, probe);
    const tests = ['lib/a.test.js', 'lib/b.test.js', 'lib/bystander.test.js', 'lib/c.test.js', 'lib/user.test.js'];
    const user = 'server/lib/user.test.js';
    const bystander = 'server/lib/bystander.test.js';
    const report = join(root, 'report.json');
    const vitest = (files, extra = []) => spawnSync(process.execPath, [join(import.meta.dirname, '../../server/node_modules/vitest/vitest.mjs'),
      'run', ...files.map((rel) => rel.replace(/^server\//, '')), '--config', 'vitest.probe.config.mjs', '--reporter=json', `--outputFile=${report}`, ...extra], {
      cwd: join(root, 'server'), encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_MEMO: 'off' },
    });

    // A trusted green full run records both suites (v2 records, with digests).
    const full = plan({ listTests: () => tests, repoFiles: [user, bystander] });
    const green = vitest(full.run, ['--experimental.recordDependencies']);
    expect(green.status, green.stderr).toBe(0);
    const dependencies = readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server');
    expect(dependencies?.get(user)).toContain('server/lib/probeLazy.js');
    expect(dependencies.get(bystander)).not.toContain('server/lib/probeLazy.js');
    const passed = passedTestFiles(fileResultsFromReport(report), { repoRoot: root, status: 0, runReport: { reason: 'passed', errorCount: 0 } });
    expect(passed).toEqual(expect.arrayContaining([user, bystander]));
    recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: full, passed, dependencies, source: 'ci', commit: 'abc' });
    expect(readMemoRecord(memoDir, 'server', bystander).digests).toHaveLength(dependencies.get(bystander).length);

    // Break the lazy module. Before #16424 the hub's lazy edge selected every importer.
    writeFileSync(join(root, 'server/lib/probeLazy.js'), 'export const answer = () => 41;\n');
    const related = (overrides = {}) => plan({ mode: 'related', listTests: () => tests, repoFiles: [], repoSources: ['server/lib/probeLazy.js'], ...overrides });
    const unnarrowed = related({ readRecord: (dir, scope, test) => ({ modules: readMemoRecord(dir, scope, test)?.modules ?? null, digests: null }) });
    expect(unnarrowed.selected).toEqual([bystander, user]);
    const narrowed = related();
    expect(narrowed.narrowed).toBeGreaterThanOrEqual(2);
    expect(narrowed.selected).toEqual([user]);
    expect(narrowed.run).toEqual([user]);

    // A restored narrowing record exists only on the bystander's shard.
    // Its absence on siblings cannot change ownership or drop an explicit file.
    const candidates = tests.map((test) => `server/${test}`);
    const count = candidates.length;
    const siblingPlans = (repoFiles) => Array.from({ length: count }, (_, i) => {
      const shard = { index: i + 1, count };
      const owned = vitestShardSlice(candidates, { ...shard, repoRoot: root, scope: 'server' });
      const reads = [];
      const result = related({ repoFiles, shard, readRecord: (dir, scope, test) => {
        reads.push(test);
        return owned.includes(bystander) ? readMemoRecord(dir, scope, test) : null;
      } });
      expect(reads).toEqual(owned);
      return { owned, result };
    });
    expect(siblingPlans([]).flatMap(({ result }) => result.run)).toEqual([user]);
    for (const { owned, result } of siblingPlans([bystander])) {
      expect(result.slice).toEqual(owned.filter((test) => test === user || test === bystander));
    }

    const red = vitest(narrowed.run);
    expect(red.status).toBe(1);
    expect(fileResultsFromReport(report)).toEqual([expect.objectContaining({ file: join(root, user), status: 'failed' })]);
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

  it('keys the backup and bootstrap suites according to whether the migration runner executed', () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-backup-record-')));
    const server = join(repoRootDir, 'server');
    const config = join(root, 'probe.mjs');
    const cacheDir = join(root, 'server/.cache/vitest');
    const mocked = 'server/services/bootstrap.test.js';
    const suite = 'server/services/backup.manifestScope.test.js';
    const reader = 'scripts/lib/fileMigrationRunner.js';
    // Keep the depfile and transform cache in the fixture while both full suites run.
    writeFileSync(config, `import server from ${JSON.stringify(pathToFileURL(join(server, 'vitest.config.js')).href)};
      const { projects, ...test } = server.test;
      export default { ...server, cacheDir: ${JSON.stringify(cacheDir)}, test: { ...test, fsModuleCachePath: ${JSON.stringify(join(cacheDir, 'modules'))} } };`);
    const env = { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_PREGATE_MAX_WORKERS: '1' };
    delete env.PORTOS_TEST_TEMP_ROOT;
    delete env.VITEST_POOL_ID;
    delete env.VITEST_WORKER_ID;
    const result = spawnSync(process.execPath, [join(server, 'node_modules/vitest/vitest.mjs'),
      'run', posix.relative('server', suite), posix.relative('server', mocked), '--configLoader', 'native', '--config', config,
      '--experimental.recordDependencies', '--maxWorkers', '1', '--reporter=dot'], { cwd: server, env, encoding: 'utf8', timeout: 240_000 });
    expect(result.status, [result.error?.message, result.stdout, result.stderr].filter(Boolean).join('\n')).toBe(0);
    const bySuite = readVitestDependencies(vitestDependenciesPath(root, 'server'), 'server');
    expect(bySuite.get(suite)).toContain('scripts/run-migrations.js');
    expect(bySuite.get(suite)).toContain(reader);
    expect(bySuite.get(mocked)).toContain('scripts/run-migrations.js');
    expect(bySuite.get(mocked)).not.toContain(reader);

    const disk = createDiskFs(repoRootDir, nodeFs, nodePath);
    const tracked = listRepositoryFiles(repoRootDir);
    // The cases are overlays on one disk snapshot. Read unchanged inputs once
    // while each analyzer still resolves and validates the overlay's facts.
    const snapshot = readInput => {
      const inputs = new Map();
      return rel => {
        if (!inputs.has(rel)) inputs.set(rel, readInput(rel));
        return inputs.get(rel);
      };
    };
    const read = snapshot(disk.read);
    const list = snapshot(disk.list);
    const kind = snapshot(disk.kind);
    const factsCache = createFactsCache();
    const verdicts = (tests, changed, appended = '\n') => {
      const keys = computeTestMemoKeys(tests, {
        workspace: 'server', listFiles: () => tracked, records: bySuite, factsCache,
        fs: {
          ...disk,
          read: rel => rel === changed ? Buffer.concat([read(rel), Buffer.from(appended)]) : read(rel),
          kind,
          list: rel => [...list(rel)],
        },
      });
      return tests.map(test => keys.get(test).recorded);
    };
    const [baseline, mockedBaseline] = verdicts([suite, mocked]);
    expect(baseline, baseline.reason).toMatchObject({ memoizable: true, key: expect.any(String) });
    expect(verdicts([suite], 'scripts/doctor.js')[0].key).toBe(baseline.key);
    const [changed] = verdicts([suite], 'server/services/backup/restore.js');
    expect(changed.memoizable).toBe(true);
    expect(changed.key).not.toBe(baseline.key);
    const [changedReader, mockedChangedReader] = verdicts([suite, mocked], reader);
    expect(changedReader.key).not.toBe(baseline.key);
    expect(mockedBaseline, mockedBaseline.reason).toMatchObject({ memoizable: true, key: expect.any(String) });
    expect(mockedChangedReader.key).toBe(mockedBaseline.key);

    // Replacing the scanner itself removes the basename guarantee.
    const scannerMock = "\nvi.mock('../../scripts/lib/migrationFiles.js', () => ({}));\n";
    expect(verdicts([suite], suite, scannerMock)[0]).toMatchObject({
      memoizable: false,
      reasons: expect.arrayContaining([`${reader}: names a path through scripts/lib/migrationFiles.js, which the test mocks`]),
    });
  }, 270_000);

  // The cause #16545 found: a browser profile runs under `--testNamePattern`,
  // Vitest calls that run partial and writes no dependency record for a file
  // without a previous one, and the runner clears the depfile before each run.
  // Pinned against the installed Vitest so a release that changes either side
  // fails here instead of silently stopping the records again.
  it.each(['full', 'smoke'])('records only seeded files with complete %s profile coverage from real Vitest reports', (profile) => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-memo-filtered-')));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-filtered-store-'));
    const filtered = 'server/lib/filtered.test.js';
    const capabilityGated = 'server/lib/capabilityGated.test.js';
    const idle = 'server/lib/idle.test.js';
    writeRepo(root, {
      ...FILES,
      'server/lib/onlyFast.js': 'export const fast = 1;\n',
      'server/lib/onlySlow.js': 'export const slow = 1;\n',
      // Globals, not `import … from 'vitest'`: the fixture's vitest package is a stub.
      [filtered]: [
        "it('fast case', async () => { expect((await import('./onlyFast.js')).fast).toBe(1); });",
        "describe('[fidelity] [local-performance]', () => {",
        "  it('slow case', async () => { expect((await import('./onlySlow.js')).slow).toBe(1); });",
        "});",
      ].join('\n'),
      [capabilityGated]: [
        "it('fast case', () => { expect(true).toBe(true); });",
        "it.skipIf(true)('requires a host capability', () => { throw new Error('must be skipped'); });",
      ].join('\n'),
      [idle]: "it('never selected', () => {});\n",
      'server/vitest.probe.config.mjs': "export default { cacheDir: '.cache/vitest', test: { globals: true, include: ['lib/**/*.test.js'], maxWorkers: 1 } };\n",
    });
    const caseFilter = browserTestProfileArgs(profile);
    const report = join(root, 'report.json');
    const vitest = (files) => spawnSync(process.execPath, [join(import.meta.dirname, '../../server/node_modules/vitest/vitest.mjs'),
      'run', ...files.map((rel) => rel.replace(/^server\//, '')), '--config', 'vitest.probe.config.mjs', '--reporter=json', `--outputFile=${report}`,
      '--experimental.recordDependencies', ...caseFilter], {
      cwd: join(root, 'server'), encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_MEMO: 'off' },
    });
    const filteredPlan = () => plan({
      listTests: () => ['lib/filtered.test.js', 'lib/capabilityGated.test.js', 'lib/idle.test.js'],
      repoFiles: [filtered, capabilityGated], caseFilter,
    });
    const record = (planned) => recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: planned, source: 'ci', commit: 'abc',
      passed: passedTestFiles(fileResultsFromReport(report), { repoRoot: root, caseFilter, status: 0, runReport: { reason: 'passed', errorCount: 0 } }),
      dependencies: readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server') });

    // Unseeded: Vitest writes the depfile but no record for the file.
    const unseeded = filteredPlan();
    expect(vitest(unseeded.run).status).toBe(0);
    expect(findVitestDependenciesFile(root, 'server')).toBe(vitestDependenciesPath(root, 'server'));
    expect(readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server').get(filtered)).toBeUndefined();

    // Seeded: the record is what the cases that ran loaded. The seed for a file that never ran stays empty and is dropped.
    clearVitestDependencies(root, 'server');
    const seeded = filteredPlan();
    seedVitestDependencies(root, 'server', [...seeded.run, idle]);
    expect(vitest(seeded.run).status).toBe(0);
    const dependencies = readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server');
    expect(dependencies.get(filtered)).toEqual(['server/lib/filtered.test.js', 'server/lib/onlyFast.js']);
    expect(dependencies.get(capabilityGated)).toEqual([capabilityGated]);
    expect(dependencies.has(idle)).toBe(false);
    expect(record(seeded)).toEqual({ written: 2, unrecorded: [] });
    // Stored without digests: a filtered record must never narrow related selection for a run that skips nothing.
    expect(readMemoRecord(memoDir, 'server', filtered)).toEqual({ modules: ['server/lib/filtered.test.js', 'server/lib/onlyFast.js'], digests: null, served: null });
    expect(filteredPlan().skipped).toEqual([{ test: filtered, via: 'recorded' }]);
    expect(filteredPlan().run).toEqual([capabilityGated]);

    // The entry vouches for this filter only: no filter, or another one, runs the file.
    expect(plan({ listTests: () => ['lib/filtered.test.js'], repoFiles: [filtered] }).skipped).toEqual([]);
    expect(plan({ listTests: () => ['lib/filtered.test.js'], repoFiles: [filtered], caseFilter: ['--testNamePattern=\\[fidelity\\]'] }).skipped).toEqual([]);
    // A module only the skipped case loads is outside this filter's verdict; one a case that ran loads is inside it.
    writeFileSync(join(root, 'server/lib/onlySlow.js'), 'export const slow = 2;\n');
    expect(filteredPlan().skipped).toEqual([{ test: filtered, via: 'recorded' }]);
    writeFileSync(join(root, 'server/lib/onlyFast.js'), 'export const fast = 2;\n');
    expect(filteredPlan().skipped).toEqual([]);
  }, 120000);

  // Pull requests run the smoke profile and only trusted runs, on the full
  // profile, save the memo (#16546). Every key input but the profile's env value
  // and case filter must still match, and the reuse runs one way only.
  it('lets a smoke run skip a file on a trusted full-profile entry, never the reverse', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-profile-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-profile-store-'));
    writeRepo(root, FILES);
    const test = 'server/lib/a.test.js';
    const profilePlan = (profile, overrides = {}) => plan({
      repoFiles: [test], listTests: () => ['lib/a.test.js'],
      env: { NODE_ENV: 'test', PORTOS_BROWSER_TEST_PROFILE: profile }, caseFilter: browserTestProfileArgs(profile),
      acceptVerdictsFrom: browserProfileAcceptedVerdicts(profile), ...overrides,
    });
    const recordGreen = (planned) => recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: planned, passed: [test], source: 'ci', commit: 'abc',
      dependencies: new Map([[test, [test, 'server/lib/a.js']]]) });

    expect(recordGreen(profilePlan('full'))).toEqual({ written: 2, unrecorded: [] });
    expect(profilePlan('full').skipped).toEqual([{ test, via: 'recorded' }]);
    expect(profilePlan('smoke').skipped).toEqual([{ test, via: 'recorded', from: 'full profile' }]);
    expect(profilePlan('smoke', { readRecord: () => null }).skipped).toEqual([{ test, via: 'floor', from: 'full profile' }]);
    // Without the accepted full verdict, the profile line alone keeps smoke from matching.
    expect(profilePlan('smoke', { acceptVerdictsFrom: [] }).skipped).toEqual([]);
    expect(profilePlan('fidelity').skipped).toEqual([]);
    // The rest of the key is this run's: Node, platform, another keyed env var, and the file's bytes.
    expect(profilePlan('smoke', { nodeVersion: '24.2.0' }).skipped).toEqual([]);
    expect(profilePlan('smoke', { platform: 'darwin' }).skipped).toEqual([]);
    expect(profilePlan('smoke', { env: { NODE_ENV: 'test', PORTOS_BROWSER_TEST_PROFILE: 'smoke', CI: 'true' } }).skipped).toEqual([]);
    writeFileSync(join(root, 'server/lib/a.js'), 'export const a = 2;\n');
    expect(profilePlan('smoke').skipped).toEqual([]);
    expect(profilePlan('smoke', { readRecord: () => null }).skipped).toEqual([]);

    // A smoke verdict skipped the fidelity cases, so it never vouches for a full run.
    rmSync(memoDir, { recursive: true, force: true });
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-profile-store-'));
    expect(recordGreen(profilePlan('smoke'))).toEqual({ written: 2, unrecorded: [] });
    expect(profilePlan('smoke').skipped).toEqual([{ test, via: 'recorded' }]);
    expect(profilePlan('full').skipped).toEqual([]);
    expect(profilePlan('full', { readRecord: () => null }).skipped).toEqual([]);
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

    // Related mode still analyzes workspace tests it discovers to resolve reach.
    const related = plan({ mode: 'related', repoFiles: [], repoSources: ['server/lib/a.js'], listTests: () => ['lib/a.test.js', ...listTests()] });
    expect(related.selected).toContain('server/lib/a.test.js');
    expect(related.verdicts.has(marked)).toBe(true);
    expect(related.unanalyzed).toBe(0);
  });

  it('reuses a full-run shard memo in a scoped partition and reruns changed or unseeded files', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-memo-repo-'));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-store-'));
    writeRepo(root, FILES);

    const seed = plan({ shard: { index: 1, count: 2 } });
    recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: seed, passed: seed.slice, source: 'ci' });

    const scoped = plan({ shard: { index: 1, count: 1 } });
    expect(scoped.skipped.map(({ test }) => test).sort()).toEqual([...seed.slice].sort());
    expect(scoped.run).toEqual(scoped.selected.filter(test => !seed.slice.includes(test)));
    expect([...scoped.run, ...scoped.skipped.map(({ test }) => test)].sort()).toEqual(scoped.selected);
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

    // Related selection narrows through records found in any directory: b.js's lazy import of
    // lazy.js is vouched for by b.test.js's record, which only one shard holds.
    const related = (dir) => plan({ memoDir: dir, mode: 'related', repoFiles: [], repoSources: ['server/lib/lazy.js'] });
    expect(related(own).selected).toEqual(['server/lib/b.test.js']);
    expect(related(store).selected).toEqual([]);
    expect(related(store).narrowed).toBe(3);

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

    // Local: age only, never the existence check (another worktree may own the test), then throttled.
    calls.length = 0;
    expect(pruneTestMemo({ memoDir, repoRoot: root, trustedCi: false, now, prune })).not.toBeNull();
    expect(calls).toEqual([{ dir: memoDir, options: { now, maxEntriesPerTest: Number.POSITIVE_INFINITY } }]);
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

  it('hashes the forward-slashed root-relative path on every platform, like Vitest', () => {
    // pathe's resolve slashes before the slice, so a Windows root yields the same tail as a POSIX one.
    expect(vitestShardHashInput('server/lib/x.test.js', { repoRoot: '/repo', scope: 'server', path: posix })).toBe('/lib/x.test.js');
    expect(vitestShardHashInput('scripts/x.test.js', { repoRoot: '/repo', scope: 'server', path: posix })).toBe('s/x.test.js');
    expect(vitestShardHashInput('server/lib/x.test.js', { repoRoot: 'D:\\a\\repo', scope: 'server', path: win32 })).toBe('/lib/x.test.js');
    expect(vitestShardHashInput('scripts/x.test.js', { repoRoot: 'D:\\a\\repo', scope: 'server', path: win32 })).toBe('s/x.test.js');
    // So the partition is the same on both platforms for the same repository layout.
    const files = ['server/lib/a.test.js', 'server/lib/b.test.js', 'server/lib/c.test.js', 'scripts/d.test.js', 'scripts/e.test.js'];
    const slices = (path, repoRoot) => [1, 2].map((index) => vitestShardSlice(files, { repoRoot, scope: 'server', index, count: 2, path }));
    expect(slices(win32, 'D:\\a\\repo')).toEqual(slices(posix, '/repo'));
    expect(slices(posix, '/repo').flat().sort()).toEqual([...files].sort());
  });

  it('pins heavy client browser suites on the full matrix and partitions the client inventory', () => {
    const files = listWorkspaceTests('client', { repoRoot: repoRootDir }).map((file) => toRepoPath('client', file));
    const browser = files.filter(isClientBrowserSuite);
    const plain = files.filter((file) => !isClientBrowserSuite(file));
    const count = FULL_SUITE_SHARDS.client;
    const shardOptions = (index) => ({ repoRoot: '/repo', scope: 'client', index, count });
    const slices = shardIndexes('full', count).map((index) => serverShardSlice(files, shardOptions(index)));
    expect(slices.flat().sort()).toEqual([...files].sort());
    expect(new Set(slices.flat()).size).toBe(files.length);

    const owners = Object.entries(CLIENT_HEAVY_BROWSER_OWNERS);
    expect(owners.map(([, index]) => index).sort()).toEqual(shardIndexes('full', count));
    for (const [file, index] of owners) {
      expect(browser).toContain(file);
      expect(slices[index - 1]).toContain(file);
    }
    const roundRobin = browser.filter((file) => !CLIENT_HEAVY_BROWSER_OWNERS[file]).sort();
    slices.forEach((slice, i) => {
      expect(slice.filter((file) => isClientBrowserSuite(file) && !CLIENT_HEAVY_BROWSER_OWNERS[file]))
        .toEqual(roundRobin.filter((_, pos) => pos % count === i));
    });

    const browserCounts = slices.map((slice) => slice.filter(isClientBrowserSuite).length);
    expect(Math.max(...browserCounts) - Math.min(...browserCounts)).toBeLessThanOrEqual(1);
    slices.forEach((slice, i) => {
      const hashed = vitestShardSlice(files, shardOptions(i + 1)).filter((file) => !isClientBrowserSuite(file));
      expect(slice.filter((file) => !isClientBrowserSuite(file))).toEqual(hashed);
    });

    // Deterministic regardless of input order, and balances arbitrary multi-shard widths.
    const reversed = [...files].reverse();
    for (let index = 1; index <= count; index++) {
      expect(serverShardSlice(reversed, shardOptions(index)).filter(isClientBrowserSuite))
        .toEqual(slices[index - 1].filter(isClientBrowserSuite));
    }
    const sortedBrowser = [...browser].sort();
    [1, 2].forEach((index) => {
      const slice = serverShardSlice(files, { ...shardOptions(index), count: 2 });
      expect(slice.filter(isClientBrowserSuite)).toEqual(sortedBrowser.filter((_, pos) => pos % 2 === index - 1));
    });
    expect(serverShardSlice(plain, shardOptions(1))).toEqual(vitestShardSlice(plain, shardOptions(1)));
  });

  it('pins heavy server suites on the full-width matrix and leaves all other files on their hash slices', () => {
    const heavy = Object.keys(SERVER_HEAVY_SHARD_OWNERS);
    const extras = ['server/lib/a.test.js', 'server/lib/b.test.js', 'scripts/plain.test.js'];
    const files = [...heavy, ...extras];
    const count = FULL_SUITE_SHARDS.server;
    const shardOptions = (index) => ({ repoRoot: '/repo', scope: 'server', index, count });
    const slices = shardIndexes('full', count).map((index) => serverShardSlice(files, shardOptions(index)));
    expect(slices.flat().sort()).toEqual([...files].sort());
    for (const [file, owner] of Object.entries(SERVER_HEAVY_SHARD_OWNERS)) {
      expect(slices[owner - 1], file).toContain(file);
    }
    slices.forEach((slice, i) => {
      const hashed = vitestShardSlice(files, shardOptions(i + 1)).filter((file) => !SERVER_HEAVY_SHARD_OWNERS[file]);
      expect(slice.filter((file) => !SERVER_HEAVY_SHARD_OWNERS[file])).toEqual(hashed);
    });

    const smallerMatrix = { ...shardOptions(2), count: 2 };
    expect(serverShardSlice(files, smallerMatrix)).toEqual(vitestShardSlice(files, smallerMatrix));
    expect(serverShardSlice(extras, shardOptions(1))).toEqual(vitestShardSlice(extras, shardOptions(1)));
  });

  it('balances pinned duration, non-capture serial suites and structural guards in the server CI inventory', () => {
    const scope = 'server';
    const repoRoot = repoRootDir;
    const files = listWorkspaceTests(scope, { repoRoot, env: { PORTOS_CI_BROWSER_OWNER: 'unit' } })
      .map((file) => toRepoPath(scope, file));
    const count = FULL_SUITE_SHARDS.server;
    const slices = shardIndexes('full', count).map((index) => serverShardSlice(files, { repoRoot, scope, index, count }));
    expect(slices.flat().sort()).toEqual([...files].sort());

    const heavy = Object.keys(SERVER_HEAVY_SHARD_OWNERS);
    expect(files).toEqual(expect.arrayContaining(heavy));
    const serial = EXCLUSIVE_TESTS.filter((file) => !EXCLUSIVE_CAPTURE_TESTS.includes(file))
      .map((file) => toRepoPath(scope, file));
    expect(heavy).toEqual(expect.arrayContaining(serial));
    const serialCounts = slices.map((slice) => slice.filter((file) => serial.includes(file)).length);
    expect(Math.max(...serialCounts) - Math.min(...serialCounts)).toBeLessThanOrEqual(1);

    const guards = ['repo', 'runtime', 'modules'].map((name) => `server/test/guards/${name}.guard.test.js`);
    expect(getAlwaysRunTests()).toEqual(expect.arrayContaining(guards));
    guards.forEach((guard, i) => expect(slices[i]).toContain(guard));

    // Keep the slow capture suites apart in both cold and memoized plans.
    const slowCaptureOwners = [
      'scripts/ci-test-plan.test.js',
      'scripts/run-ci-tests.shardIntegration.test.js',
      'scripts/lib/testMemo.disk.test.js',
      'server/services/databaseMaintenanceCutover.test.js',
    ].map((file) => SERVER_HEAVY_SHARD_OWNERS[file]);
    expect([...new Set(slowCaptureOwners)].sort()).toEqual(shardIndexes('full', count));

    const formerlyColocated = [
      'scripts/db-lifecycle-dispatch.test.js',
      'scripts/vitestCiPool.test.js',
      'server/services/backup.authority.test.js',
      'server/services/musicVideo/autonomousService.delivery.test.js',
      'server/services/musicVideo/documentGeneration.test.js',
    ].map((file) => SERVER_HEAVY_SHARD_OWNERS[file]);
    expect([...new Set(formerlyColocated)].sort()).toEqual(shardIndexes('full', count));

    // Hosted cold run 45880186629, mapped onto the current inventory. Use two
    // effective workers for the parallel file timings and count serial files
    // in full. This estimates relative load from the fixed timing sample.
    const seconds = {
      'scripts/ci-test-plan.test.js': 20.78,
      'scripts/db-lifecycle-dispatch.test.js': 17.91,
      // Local pregate measured the serial splits separately (#23430).
      'scripts/lib/testMemo.disk.test.js': 14.31,
      'scripts/lib/testMemoRunner.test.js': 20.02,
      // Local estimate (no hosted timing yet): both spawn a Python boundary check (#23764).
      'scripts/ml/align_lyrics_ctc.test.js': 4,
      'scripts/ml/avatarforcing/avatarforcing.test.js': 4,
      'scripts/ml/generate_ltx2.mlxCache.test.js': 10.08,
      'scripts/pregate.test.js': 22.25,
      'scripts/run-ci-tests.selection.test.js': 10.45,
      'scripts/run-ci-tests.shardIntegration.test.js': 11.23,
      'scripts/run-ci-tests.launcherIntegration.test.js': 15.62,
      'scripts/runCiTestsClientFixture.test.js': 27.77,
      'scripts/setup-voice.ps1.test.js': 17.69,
      // Replace the pre-split updater total with both suite timings from run 49590919312.
      'scripts/update-headless-checkout.test.js': 28.89,
      'scripts/update-headless-recovery.test.js': 13.31,
      'scripts/vitestCiPool.test.js': 11.32,
      'scripts/vitestSiblingSweep.test.js': 9.84,
      'scripts/vitestTempRoot.test.js': 5.79,
      'scripts/workspaceCaches.test.js': 2.66,
      'server/lib/databaseMaintenanceWorker.test.js': 17.59,
      'server/lib/workTracker.trackerInstructions.test.js': 0.41,
      'server/routes/cosAgentRoutes.ownershipResponse.test.js': 0.20,
      'server/routes/musicVideoBlender.test.js': 12.25,
      'server/routes/musicVideoDcp.test.js': 10.14,
      'server/scripts/run-local-code-review.test.js': 5.96,
      'server/services/agent/agentTuiSpawning.test.js': 1.51,
      'server/services/backup.authority.test.js': 9.43,
      'server/services/claimBranchCleanup.integration.test.js': 21.19,
      'server/services/creativeDirector/videoAssembly.test.js': 0.02,
      'server/services/databaseMaintenanceCutover.test.js': 16.48,
      'server/services/eidoverse/eidoverseWorld.runtime.test.js': 9.24,
      'server/services/git.sharedRecovery.test.js': 2.85,
      'server/services/musicVideo/audioAnalysis.test.js': 22.34,
      // Divide the historical 9.15 s total by the split suites' measured runtime shares.
      'server/services/musicVideo/autonomousService.checkpoints.test.js': 2.26,
      'server/services/musicVideo/autonomousService.delivery.test.js': 2.41,
      'server/services/musicVideo/autonomousService.orchestrator.test.js': 1.77,
      'server/services/musicVideo/autonomousService.pipeline.test.js': 2.71,
      'server/services/musicVideo/cast/castAndSetsService.test.js': 30.18,
      'server/services/musicVideo/documentGeneration.test.js': 7.55,
      'server/services/musicVideo/publishKit.test.js': 0.64,
      'server/services/musicVideo/sharingCopy.test.js': 0.22,
      // Receipt-scale sample from hosted run 48981011856, after #22741 added 10,001 rows.
      'server/services/peer/peerUsage.test.js': 5.24,
      'server/services/repoRepairCompletion.test.js': 15.20,
      'server/services/updateExecutor.deferred.test.js': 11.62,
      'server/test/guards/modules.guard.test.js': 3.73,
      'server/test/guards/repo.guard.test.js': 7.54,
      'server/test/guards/runtime.guard.test.js': 7.21,
    };
    expect(Object.keys(seconds).sort()).toEqual([...heavy].sort());
    const unpinnedSeconds = [150.2, 148.6, 126.4, 131.0];
    const smokeBootSeconds = 5;
    const estimates = slices.map((slice, i) => slice.filter((file) => SERVER_HEAVY_SHARD_OWNERS[file])
      .reduce((total, file) => total + seconds[file] / (serial.includes(file) ? 1 : 2),
        unpinnedSeconds[i] + (i === 0 ? smokeBootSeconds : 0)));
    expect(Math.max(...estimates) - Math.min(...estimates)).toBeLessThanOrEqual(25);
  });

  it('partitions all four Windows slices exactly like Vitest\'s sequencer', () => {
    expect([1, 2, 3].map((index) => vitestShardRange(7, index, 3))).toEqual([[0, 3], [3, 5], [5, 7]]);
    expect([1, 2].map((index) => vitestShardRange(1, index, 2))).toEqual([[0, 1], [1, 1]]);
    const fixture = mkdtempSync(join(tmpdir(), 'portos-shard-parity-'));
    try {
      const host = join(fixture, 'host');
      mkdirSync(host);
      const files = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta'].map((name) => `${name}.test.js`);
      for (const file of files) writeFileSync(join(fixture, file), "import { it } from 'vitest';\nit('x', () => {});\n");
      writeFileSync(join(fixture, 'vitest.config.mjs'), 'export default { test: { include: ["*.test.js"], maxWorkers: 1 } };');
      // Vitest's JS entry through node: the .bin shim cannot be started by execFileSync on Windows.
      const vitest = join(import.meta.dirname, '..', '..', 'server', 'node_modules', 'vitest', 'vitest.mjs');
      const env = { ...process.env, NODE_ENV: 'test', TMPDIR: host, TMP: host, TEMP: host, NODE_DISABLE_COMPILE_CACHE: '1', PORTOS_CI_TEST_SELECTION: '' };
      delete env.PORTOS_TEST_TEMP_ROOT;
      for (const index of [1, 2, 3, 4]) {
        const report = join(fixture, `shard${index}.json`);
        execFileSync(process.execPath, [vitest, 'run', `--shard=${index}/4`, '--config', join(fixture, 'vitest.config.mjs'), '--root', fixture, '--reporter=json', `--outputFile=${report}`], { cwd: fixture, env, encoding: 'utf8', timeout: 60_000 });
        const ran = JSON.parse(readFileSync(report, 'utf8')).testResults.map((suite) => suite.name.replace(/\\/g, '/').split('/').pop()).sort();
        expect(ran, `shard ${index}`).toEqual(vitestShardSlice(files, { repoRoot: fixture, scope: '.', index, count: 4 }).sort());
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 120_000);

  it('writes the selection Vitest reads as workspace-relative paths', () => {
    const selection = writeSelectionFile({ scope: 'server', include: ['server/lib/a.test.js', 'scripts/x.test.js'], exclude: [] });
    try {
      expect(JSON.parse(readFileSync(selection.path, 'utf8'))).toEqual({ include: ['lib/a.test.js', '../scripts/x.test.js'], exclude: [] });
    } finally {
      rmSync(selection.dir, { recursive: true, force: true });
    }
    const full = writeSelectionFile({ scope: 'client', include: null, exclude: ['client/src/a.test.jsx'] });
    try {
      expect(JSON.parse(readFileSync(full.path, 'utf8'))).toEqual({ include: null, exclude: ['src/a.test.jsx'] });
    } finally {
      rmSync(full.dir, { recursive: true, force: true });
    }
  });

  it('keeps server/lib/realtime/server.test.js memoizable', () => {
    const disk = createDiskFs(repoRootDir, nodeFs, nodePath);
    const tracked = listRepositoryFiles(repoRootDir);
    const serverSuite = 'server/lib/realtime/server.test.js';
    const serverFloor = computeTestMemoKeys([serverSuite], {
      fs: disk, workspace: 'server', env: {}, listFiles: () => tracked,
    }).get(serverSuite).floor;
    expect(serverFloor, serverFloor.reason).toMatchObject({ memoizable: true, key: expect.any(String), reasons: [] });
  });

  it('counts server related tests by diff-dependent reach without cold open-read inflation (#23360)', () => {
    root = mkdtempSync(join(tmpdir(), 'portos-count-related-'));
    const data = 'server/lib/config.json';
    const leaf = 'server/lib/leaf.js';
    const unimported = 'server/lib/unimported.js';
    const files = {
      ...FILES,
      [data]: '{"ok":true}\n',
      [leaf]: 'export const leaf = 1;\n',
      [unimported]: 'export const orphan = 1;\n',
      'server/lib/leaf.test.js': "import { it } from 'vitest';\nimport './leaf.js';\n",
      'server/lib/mockOnly.test.js': "import { vi } from 'vitest';\nvi.mock('./leaf.js', () => ({ leaf: 2 }));\n",
      'server/lib/dataReader.js': "import { readFileSync } from 'node:fs';\nexport const cfg = readFileSync(new URL('./config.json', import.meta.url), 'utf8');\n",
      'server/lib/dataUser.test.js': "import './dataReader.js';\n",
      'server/lib/openRead.test.js': [
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'export const read = (name) => readFileSync(join(import.meta.dirname, "sub", name), "utf8");',
        'export const load = (spec) => import(spec);',
      ].join('\n'),
      'server/lib/explicit.db.test.js': "import { it } from 'vitest';\n",
    };
    writeRepo(root, files);

    const trackedFiles = Object.keys(files);
    for (const extra of [{}, { trackedFiles }]) {
      expect(countServerRelatedTests({ sources: ['server/lib/__nonexistent__.js'], files: [] }, root, 126, extra)).toBe(0);
      expect(countServerRelatedTests({ sources: [unimported], files: [] }, root, 126, extra)).toBe(0);
      expect(countServerRelatedTests({ sources: [leaf], files: [] }, root, 126, extra)).toBe(2);
      expect(countServerRelatedTests({ sources: [data], files: [] }, root, 126, extra)).toBe(1);
      expect(countServerRelatedTests({ sources: [data], files: ['server/lib/explicit.db.test.js', 'server/lib/c.test.js'] }, root, 126, extra)).toBe(2);
      expect(countServerRelatedTests({ sources: [leaf], files: [] }, root, 1, extra)).toBe(1);
    }

    // Real repository verification: nonexistent=0, leaf=1, non-JS hub and JS hub both cap at 126.
    const cap = MAX_TARGETED_TEST_FILES + 1;
    expect(countServerRelatedTests({ sources: ['server/routes/__nonexistent_leaf__.js'], files: [] }, repoRootDir, cap)).toBe(0);
    expect(countServerRelatedTests({ sources: ['server/routes/agentActivity.js'], files: [] }, repoRootDir, cap)).toBe(1);
    expect(countServerRelatedTests({ sources: ['server/lib/http/mimeTypes.json'], files: [] }, repoRootDir, cap)).toBe(cap);
    expect(countServerRelatedTests({ sources: ['server/lib/jsonIo.js'], files: [] }, repoRootDir, cap)).toBe(cap);
  }, 60_000);
});
