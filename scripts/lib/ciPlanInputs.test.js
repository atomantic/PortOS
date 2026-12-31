import { afterAll, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectPathContractTests, collectPlanInputs, TEST_REFERENCE_GREP_MIN } from './ciPlanInputs.js';

const scratchDirs = [];
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

/** A scratch repository; `commit(files)` writes them and returns the new commit. */
const createRepo = () => {
  const scratch = mkdtempSync(join(tmpdir(), 'portos-ci-inputs-'));
  scratchDirs.push(scratch);
  const root = join(scratch, 'repo');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Example Contributor', '-c', 'user.email=contributor@example.com',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.hooksPath', join(scratch, 'empty-hooks'));
  const commit = (files) => {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    git('add', '--all');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  return { root, git, commit, trace: join(scratch, 'git-trace') };
};

it('narrows a shared basename to tests that can mean the changed copy, and keeps a unique one by name (#11870)', () => {
  const { root, commit } = createRepo();
  const alpha = 'server/alpha/index.js', mirror = 'client/src/lib/mirrorOnly.js';
  const baseSha = commit({
    [alpha]: 'export const value = 1;\n',
    'server/beta/index.js': 'export const value = 1;\n',
    [mirror]: 'export const value = 1;\n',
    'server/alpha/local.test.js': "readFileSync(new URL('./index.js', import.meta.url));\n",
    'server/alpha/nested/deep.test.js': "readFileSync(new URL('../index.js', import.meta.url));\n",
    'server/other/namesAlpha.test.js': "readFileSync(join(root, 'alpha', 'index.js'));\n",
    'server/other/namesBeta.test.js': "readFileSync(join(root, 'beta', 'index.js'));\n",
    'server/other/mirror.test.js': "readFileSync(join(clientLib, 'mirrorOnly.js'));\n",
  });
  commit({ [alpha]: 'export const value = 2;\n', [mirror]: 'export const value = 2;\n' });

  expect(collectPlanInputs({ ciTier: 'pr', baseSha, cwd: root }).pathContractTests).toEqual({
    [alpha]: ['server/alpha/local.test.js', 'server/alpha/nested/deep.test.js', 'server/other/namesAlpha.test.js'],
    // A unique basename keeps the #6363 lookup: the mirror test names no directory.
    [mirror]: ['server/other/mirror.test.js'],
  });
});

it('prefilters small diffs with one Git search and reads every test for a large diff (#14866)', () => {
  const { root, commit, trace } = createRepo();
  const baseSha = commit({
    'server/lib/uniqueHelper.test.js': "readFileSync(join(lib, 'uniqueHelper.js'));\n",
    'client/src/mirror.spec.jsx': 'const mirrored = "uniqueHelper.js";\n',
    'server/x.test.d/helper.js': "'file-name[2]+.js'\n",
    'server/lib/punctuated.test.js': "path.join('lib', 'file-name[2]+.js')\n",
    'scripts/render.test.js': "readFileSync('scripts/render_clip.py', 'utf8');\n",
    // Names that only look similar: wrong boundary on either side, or another extension.
    'server/lib/prefixed.test.js': "'myuniqueHelper.js' 'uniqueHelper.json' 'file-name-2.js' 'file-name[2]+xjs'\n",
    'server/lib/uniqueHelper.notes.js': "'uniqueHelper.js'\n",
  });
  const naming = {
    'server/lib/uniqueHelper.js': ['client/src/mirror.spec.jsx', 'server/lib/uniqueHelper.test.js'],
    'server/lib/file-name[2]+.js': ['server/lib/punctuated.test.js', 'server/x.test.d/helper.js'],
    'scripts/render_clip.py': ['scripts/render.test.js'],
    'server/lib/neverNamed.js': [],
  };
  /** The lookup for the whole diff, and the Git commands it ran. */
  const traced = () => {
    writeFileSync(trace, '');
    vi.stubEnv('GIT_TRACE', trace);
    try {
      return { ...collectPlanInputs({ ciTier: 'pr', baseSha, cwd: root }), commands: readFileSync(trace, 'utf8') };
    } finally {
      vi.unstubAllEnvs();
    }
  };

  commit(Object.fromEntries(Object.keys(naming).map((path) => [path, 'export const value = 1;\n'])));
  const small = traced();
  expect(small.pathContractTests).toEqual(naming);
  expect(small.commands.match(/built-in: git grep\b/g)).toHaveLength(1);

  commit(Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`scripts/extra${index}.js`, 'export {};'])));
  const large = traced();
  expect(large.pathContractTests).toMatchObject(naming);
  expect(large.commands).not.toMatch(/built-in: git grep\b/);
});

it('compares a push with the last green tree, listing a renamed file under both paths', () => {
  const { root, git, commit } = createRepo();
  const green = commit({ 'server/lib/old.js': 'export const a = "a long enough body to be detected as a rename";\n' });
  git('mv', 'server/lib/old.js', 'server/lib/new.js');
  commit({});
  const trackedFiles = ['server/lib/new.js'];
  expect(collectPlanInputs({ ciTier: 'push', gatedBaseSha: green, cwd: root })).toEqual({
    changedFiles: [],
    trackedFiles,
    gatedChangedFiles: ['server/lib/new.js', 'server/lib/old.js'],
    vitestHarness: { server: new Set(), client: new Set(), db: new Set(), incomplete: new Set() },
  });
  expect(collectPlanInputs({ ciTier: 'push', cwd: root })).toEqual({ changedFiles: [], trackedFiles, gatedChangedFiles: null });
});

it('resolves vitestHarness on push when gatedChangedFiles is non-null and skips it for null diffs or full tier', () => {
  const { root, commit } = createRepo();
  const green = commit({
    'server/vitest.config.db.js': "export default { test: { setupFiles: ['vitest.setup.js'] } };\n",
    'server/vitest.setup.js': "import './test/dbHarnessHelper.js';\n",
    'server/test/dbHarnessHelper.js': 'export const helper = 1;\n',
  });
  commit({ 'server/test/dbHarnessHelper.js': 'export const helper = 2;\n' });

  const pushWithBase = collectPlanInputs({ ciTier: 'push', gatedBaseSha: green, cwd: root });
  expect(pushWithBase.gatedChangedFiles).toEqual(['server/test/dbHarnessHelper.js']);
  expect(pushWithBase.vitestHarness?.db).toEqual(new Set([
    'server/vitest.config.db.js',
    'server/vitest.setup.js',
    'server/test/dbHarnessHelper.js',
  ]));
  expect(pushWithBase.vitestHarness?.incomplete).toEqual(new Set());

  const pushWithoutBase = collectPlanInputs({ ciTier: 'push', cwd: root });
  expect(pushWithoutBase.gatedChangedFiles).toBeNull();
  expect(pushWithoutBase).not.toHaveProperty('vitestHarness');

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const pushUnreadableBase = collectPlanInputs({ ciTier: 'push', gatedBaseSha: '0'.repeat(40), cwd: root });
    expect(pushUnreadableBase.gatedChangedFiles).toBeNull();
    expect(pushUnreadableBase).not.toHaveProperty('vitestHarness');
  } finally {
    warn.mockRestore();
  }

  const fullWithBase = collectPlanInputs({ ciTier: 'full', gatedBaseSha: green, cwd: root });
  expect(fullWithBase).not.toHaveProperty('vitestHarness');
});

it('prefilters local testFiles via git grep above TEST_REFERENCE_GREP_MIN while keeping dirty and untracked contracts', () => {
  const { root, commit, trace } = createRepo();
  const filler = Object.fromEntries(
    Array.from({ length: TEST_REFERENCE_GREP_MIN + 2 }, (_, index) => [`server/lib/filler-${index}.test.js`, 'export {};\n']),
  );
  commit({
    ...filler,
    'data.reference/providers.json': '{"providers":[]}\n',
    'server/lib/trackedContract.test.js': "readFileSync('data.reference/providers.json');\n",
    'server/lib/dirtyContract.test.js': 'export {};\n',
  });
  writeFileSync(join(root, 'server/lib/dirtyContract.test.js'), "readFileSync('providers.json');\n");
  writeFileSync(join(root, 'server/lib/untrackedContract.test.js'), "readFileSync('providers.json');\n");
  const testFiles = [
    ...Object.keys(filler),
    'server/lib/trackedContract.test.js',
    'server/lib/dirtyContract.test.js',
    'server/lib/untrackedContract.test.js',
  ].sort();
  const presentFiles = ['data.reference/providers.json', ...testFiles];
  const workingTreeFiles = ['server/lib/dirtyContract.test.js', 'server/lib/untrackedContract.test.js'];

  writeFileSync(trace, '');
  vi.stubEnv('GIT_TRACE', trace);
  let found;
  try {
    found = collectPathContractTests(['data.reference/providers.json'], presentFiles, {
      cwd: root, testFiles, workingTreeFiles,
    });
  } finally {
    vi.unstubAllEnvs();
  }
  const commands = readFileSync(trace, 'utf8');
  expect(commands.match(/built-in: git grep\b/g)).toHaveLength(1);
  expect(commands).not.toMatch(/built-in: git ls-files\b/);
  expect(found).toEqual({
    'data.reference/providers.json': [
      'server/lib/dirtyContract.test.js',
      'server/lib/trackedContract.test.js',
      'server/lib/untrackedContract.test.js',
    ],
  });
});
