/**
 * The module-move tool is exercised end to end on a throwaway git repository holding every specifier kind it must rewrite, including a `vi.mock`
 * of the moved module from a test in another directory and a dynamic import with a `.then` chain. A move that misses one specifier is the failure
 * this tool exists to prevent, so the suite also proves the verification pass catches a dangling specifier.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { formatReport, parseArgs } from './move-module.js';
import { applyModuleMoves, planModuleMoves, summarizePlan, verifySpecifiers } from './lib/moduleMove.js';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'move-module.js');

const FIXTURE = {
  'server/lib/video.js': "import { helper } from './helper.js';\nimport { svc } from '../services/svc.js';\nconst data = new URL('./video.data.json', import.meta.url);\nconst gen = () => import('./generated.js');\n// Lives at server/lib/video.js\nexport const video = helper + svc;\n",
  'server/lib/video.test.js': "import { video } from './video.js';\nimport { it } from 'vitest';\n// pinned at server/lib/video.js\nit('x', () => video);\n",
  'server/lib/__snapshots__/video.test.js.snap': 'exports[`video`] = `1`;\n',
  'server/lib/video.data.json': '{}\n',
  'server/lib/helper.js': 'export const helper = 1;\n',
  'server/lib/sibling.js': "import { video } from './video.js';\nexport { video as again } from './video';\nexport * from \"./video.js\";\nexport const sibling = video;\n",
  'server/lib/lazy.js': "export const load = () => import('./video.js').then((m) => m.video);\nexport const raw = `${1}`;\n",
  'server/lib/untouched.js': "import { helper } from './helper.js';\nexport const untouched = helper;\n",
  'server/lib/featureAreas.js': "export const AREAS = [{ id: 'video', codeGlobs: ['server/lib/video*'], pins: ['server/lib/video.js', 'server/lib/video.test.js'] }];\n",
  'server/services/svc.js': "import { video } from '../lib/video.js';\nexport const svc = video;\n",
  'server/services/svc.test.js': [
    "import { vi, it } from 'vitest';",
    "vi.mock('../lib/video.js', () => ({ video: 1 }));",
    "vi.doMock('../lib/video', () => ({}));",
    "vi.unmock('../lib/video.js');",
    "it('x', async () => { await vi.importActual('../lib/video.js'); await vi.importMock(\"../lib/video.js\"); });",
    '',
  ].join('\n'),
  'scripts/tool.cjs': "const video = require('../server/lib/video.js');\nconst asset = new URL('../server/lib/video.js', import.meta.url);\nmodule.exports = { video, asset };\n",
  'client/src/view.jsx': "import { video } from '../../server/lib/video.js';\nexport const View = () => <p>{video}</p>;\n",
  'docs/guide.md': 'See `server/lib/video.js` and [the module](../server/lib/video.js).\nAlso server/lib/videos.js stays.\n',
  '.agents/skills/x/SKILL.md': 'Edit server/lib/video.test.js first.\n',
  'docs/decisions/2020-01-01-history.md': 'We chose server/lib/video.js back then.\n',
};

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createRepo(files = FIXTURE) {
  const root = mkdtempSync(join(tmpdir(), 'portos-move-module-'));
  roots.push(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=ci@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'core.hooksPath', join(root, 'empty-hooks'));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  git('add', '--all');
  git('commit', '-qm', 'fixture');
  return { root, git, read: (path) => readFileSync(join(root, path), 'utf8') };
}

const MOVE = [['server/lib/video.js', 'server/lib/video/video.js']];

describe('module move on a fixture tree', () => {
  it('moves the module with its test, snapshot and rewrites every specifier kind and repo path', () => {
    const { root, git, read } = createRepo();
    const plan = planModuleMoves({ root, requested: MOVE });
    const verification = applyModuleMoves(plan);

    expect(verification.dangling).toEqual([]);
    expect(git('status', '--porcelain').split('\n').filter((line) => line.startsWith('R'))).toHaveLength(3);
    expect(existsSync(join(root, 'server/lib/video.js'))).toBe(false);
    expect(read('server/lib/video/__snapshots__/video.test.js.snap')).toBe('exports[`video`] = `1`;\n');
    expect(existsSync(join(root, 'server/lib/video.data.json'))).toBe(true);

    // The moved file's own relative specifiers; an untracked-target specifier keeps pointing at the same place.
    expect(read('server/lib/video/video.js')).toBe("import { helper } from '../helper.js';\nimport { svc } from '../../services/svc.js';\nconst data = new URL('../video.data.json', import.meta.url);\nconst gen = () => import('../generated.js');\n// Lives at server/lib/video/video.js\nexport const video = helper + svc;\n");
    expect(read('server/lib/video/video.test.js')).toBe("import { video } from './video.js';\nimport { it } from 'vitest';\n// pinned at server/lib/video/video.js\nit('x', () => video);\n");
    // static import, extensionless export-from and a double-quoted export * keep their style.
    expect(read('server/lib/sibling.js')).toBe("import { video } from './video/video.js';\nexport { video as again } from './video/video';\nexport * from \"./video/video.js\";\nexport const sibling = video;\n");
    // dynamic import with a .then chain
    expect(read('server/lib/lazy.js')).toBe("export const load = () => import('./video/video.js').then((m) => m.video);\nexport const raw = `${1}`;\n");
    // vi.mock family from a test in another directory
    expect(read('server/services/svc.test.js')).toBe([
      "import { vi, it } from 'vitest';",
      "vi.mock('../lib/video/video.js', () => ({ video: 1 }));",
      "vi.doMock('../lib/video/video', () => ({}));",
      "vi.unmock('../lib/video/video.js');",
      "it('x', async () => { await vi.importActual('../lib/video/video.js'); await vi.importMock(\"../lib/video/video.js\"); });",
      '',
    ].join('\n'));
    expect(read('server/services/svc.js')).toBe("import { video } from '../lib/video/video.js';\nexport const svc = video;\n");
    expect(read('scripts/tool.cjs')).toBe("const video = require('../server/lib/video/video.js');\nconst asset = new URL('../server/lib/video/video.js', import.meta.url);\nmodule.exports = { video, asset };\n");
    expect(read('client/src/view.jsx')).toBe("import { video } from '../../server/lib/video/video.js';\nexport const View = () => <p>{video}</p>;\n");
    // rule tables and docs, but never a look-alike name or a historical record
    expect(read('server/lib/featureAreas.js')).toContain("pins: ['server/lib/video/video.js', 'server/lib/video/video.test.js']");
    expect(read('docs/guide.md')).toBe('See `server/lib/video/video.js` and [the module](../server/lib/video/video.js).\nAlso server/lib/videos.js stays.\n');
    expect(read('.agents/skills/x/SKILL.md')).toBe('Edit server/lib/video/video.test.js first.\n');
    expect(read('docs/decisions/2020-01-01-history.md')).toBe('We chose server/lib/video.js back then.\n');
    expect(read('server/lib/untouched.js')).toBe(FIXTURE['server/lib/untouched.js']);
  });

  it('reports the rewrites by kind, the leftovers and an outgrown glob for a human to judge', () => {
    const { root } = createRepo();
    const plan = planModuleMoves({ root, requested: MOVE });
    const summary = summarizePlan(plan);
    expect(Object.fromEntries(summary.specifiersByKind)).toEqual({
      import: 5, 'export-from': 2, 'dynamic-import': 2, require: 1, 'new-url': 2, 'vi.mock': 1, 'vi.doMock': 1, 'vi.unmock': 1, 'vi.importActual': 1, 'vi.importMock': 1,
    });
    expect(plan.review.leftovers).toEqual([{ file: 'docs/decisions/2020-01-01-history.md', lines: [1] }]);
    expect(plan.review.outgrownGlobs).toEqual([{ file: 'server/lib/featureAreas.js', glob: 'server/lib/video*', path: 'server/lib/video.js' }]);
    expect(plan.review.locationRelative).toEqual([]);
    const lines = formatReport(plan, { dryRun: true });
    expect(lines).toContain('🔎 Dry run: would move 3 file(s)');
    expect(lines.some((line) => line.startsWith('✅ Verification passed'))).toBe(true);
    expect(lines.some((line) => line.startsWith('🔍 Review: glob'))).toBe(true);
  });

  it('writes nothing in a dry run and prints the same summary as a real run', () => {
    const { root, git } = createRepo();
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
    const dry = run('server/lib/video.js', 'server/lib/video/video.js', '--dry-run');
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('📊 Diff stat');
    expect(git('status', '--porcelain')).toBe('');
    expect(existsSync(join(root, 'server/lib/video.js'))).toBe(true);

    const real = run('server/lib/video.js', 'server/lib/video/video.js');
    expect(real.status).toBe(0);
    const summaryOf = (stdout) => stdout.split('\n').filter((line) => /^[🧭📝]/u.test(line));
    expect(summaryOf(real.stdout)).toEqual(summaryOf(dry.stdout));
    expect(real.stdout).toContain('✅ Verification passed');
    expect(existsSync(join(root, 'server/lib/video/video.js'))).toBe(true);
  });

  it('moves a family from a --map file and renames while moving', () => {
    const { root, read } = createRepo();
    writeFileSync(join(root, 'moves.json'), JSON.stringify({ 'server/lib/video.js': 'server/media/clip.js', 'server/lib/helper.js': 'server/media/' }));
    const result = spawnSync(process.execPath, [SCRIPT, '--map', 'moves.json'], { cwd: root, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(read('server/media/clip.test.js')).toContain("from './clip.js'");
    expect(read('server/media/clip.js')).toContain("import { helper } from './helper.js'");
    expect(read('server/lib/sibling.js')).toContain("from '../media/clip.js'");
    expect(read('server/lib/untouched.js')).toContain("from '../media/helper.js'");
  });

  it('keeps a directory-index specifier a directory when the index moves', () => {
    const { root, read } = createRepo({
      'src/pack/index.js': 'export const pack = 1;\n', 'src/user.js': "import { pack } from './pack';\nimport { pack as again } from './pack/';\nimport p from './pack/index.js';\n",
      'src/pack/inner.js': "import { pack } from '.';\nexport { pack };\n",
    });
    const plan = planModuleMoves({ root, requested: [['src/pack/index.js', 'src/pack2/index.js']] });
    expect(applyModuleMoves(plan).dangling).toEqual([]);
    expect(read('src/user.js')).toBe("import { pack } from './pack2';\nimport { pack as again } from './pack2/';\nimport p from './pack2/index.js';\n");
    expect(read('src/pack/inner.js')).toBe("import { pack } from '../pack2';\nexport { pack };\n");
  });
});

describe('workspace-relative path strings', () => {
  const WORKSPACE_FIXTURE = {
    'server/lib/a.browser.test.js': "import { it } from 'vitest';\nit('a', () => {});\n",
    'server/lib/shared.js': 'export const shared = 1;\n',
    'client/lib/shared.js': 'export const shared = 2;\n',
    'scripts/pool.js': "export const CAPTURE = ['lib/a.browser.test.js'];\nexport const SHARED = ['lib/shared.js'];\n// The capture group (lib/a.browser.test.js) runs alone.\n",
    'scripts/list.json': '{ "tests": ["lib/a.browser.test.js"] }\n',
  };
  const moves = [['server/lib/a.browser.test.js', 'server/lib/x/a.browser.test.js'], ['server/lib/shared.js', 'server/lib/x/shared.js']];

  it('rewrites a quoted workspace-relative path, counts it, and lists an ambiguous string and a comment mention for review', () => {
    const { root, read } = createRepo(WORKSPACE_FIXTURE);
    const plan = planModuleMoves({ root, requested: moves });
    expect(applyModuleMoves(plan).dangling).toEqual([]);
    expect(read('scripts/pool.js')).toBe("export const CAPTURE = ['lib/x/a.browser.test.js'];\nexport const SHARED = ['lib/shared.js'];\n// The capture group (lib/a.browser.test.js) runs alone.\n");
    expect(read('scripts/list.json')).toBe('{ "tests": ["lib/x/a.browser.test.js"] }\n');
    expect(summarizePlan(plan)).toMatchObject({ pathCount: 2, pathFiles: 2 });
    expect(plan.review.leftovers).toEqual([{ file: 'scripts/pool.js', lines: [2, 3] }]);
    const lines = formatReport(plan, { dryRun: false });
    expect(lines).toContain('📝 Path strings rewritten: 2 in 2 file(s)');
    expect(lines).toContain('🔍 Review: old path still mentioned in scripts/pool.js:2,3');
  });
});

describe('module move refusals', () => {
  it('refuses an existing destination, an untracked source and a non-module', () => {
    const { root } = createRepo();
    writeFileSync(join(root, 'server/lib/taken.js'), 'export {};\n');
    expect(() => planModuleMoves({ root, requested: [['server/lib/video.js', 'server/lib/taken.js']] })).toThrow(/already exists/);
    expect(() => planModuleMoves({ root, requested: [['server/lib/video.js', 'server/lib/helper.js']] })).toThrow(/already exists/);
    expect(() => planModuleMoves({ root, requested: [['server/lib/taken.js', 'server/lib/x/taken.js']] })).toThrow(/not a tracked file/);
    expect(() => planModuleMoves({ root, requested: [['docs/guide.md', 'docs/g.md']] })).toThrow(/must be \.js/);
    expect(() => planModuleMoves({ root, requested: [['server/lib/video.js', '../out/video.js']] })).toThrow(/outside the repository/);
  });

  it('refuses when a file it would rewrite has unstaged changes, but not for an unrelated one', () => {
    const { root, git } = createRepo();
    writeFileSync(join(root, 'server/lib/untouched.js'), '// edited\n');
    expect(() => planModuleMoves({ root, requested: MOVE })).not.toThrow();
    writeFileSync(join(root, 'server/services/svc.test.js'), `${readFileSync(join(root, 'server/services/svc.test.js'), 'utf8')}// local edit\n`);
    expect(() => planModuleMoves({ root, requested: MOVE })).toThrow(/unstaged changes.*server\/services\/svc\.test\.js/);
    git('add', 'server/services/svc.test.js');
    expect(() => planModuleMoves({ root, requested: MOVE })).not.toThrow();
  });

  it('exits non-zero from the command line with a refusal and changes nothing', () => {
    const { root, git } = createRepo();
    const result = spawnSync(process.execPath, [SCRIPT, 'server/lib/video.js', 'server/lib/helper.js'], { cwd: root, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('already exists');
    expect(git('status', '--porcelain')).toBe('');
  });
});

describe('verification pass', () => {
  it('fails on a specifier left pointing at the old location and passes once it is fixed', () => {
    const { root, read } = createRepo();
    applyModuleMoves(planModuleMoves({ root, requested: MOVE }));
    const moved = new Map([['server/lib/video.js', 'server/lib/video/video.js'], ['server/lib/video.test.js', 'server/lib/video/video.test.js'],
      ['server/lib/__snapshots__/video.test.js.snap', 'server/lib/video/__snapshots__/video.test.js.snap']]);
    const known = new Set(Object.keys(FIXTURE).map((path) => moved.get(path) ?? path));
    const file = { path: 'server/services/svc.test.js', source: read('server/services/svc.test.js') };
    expect(verifySpecifiers([file], known).dangling).toEqual([]);

    const unrewritten = { ...file, source: file.source.replace("vi.mock('../lib/video/video.js'", "vi.mock('../lib/video.js'") };
    const { dangling, checked } = verifySpecifiers([unrewritten], known);
    expect(checked).toBe(5);
    expect(dangling).toEqual([{ file: 'server/services/svc.test.js', specifier: '../lib/video.js', kind: 'vi.mock', resolved: null, expected: null }]);
  });

  it('flags a specifier that now resolves to a different file than the move intended, and ignores one that was already dangling', () => {
    const known = new Set(['a/x.js', 'a/y.js']);
    const source = "import './x.js';\nimport './gone.js';\n";
    expect(verifySpecifiers([{ path: 'a/z.js', source, expected: ['a/y.js', null] }], known).dangling)
      .toEqual([{ file: 'a/z.js', specifier: './x.js', kind: 'import', resolved: 'a/x.js', expected: 'a/y.js' }]);
    expect(verifySpecifiers([{ path: 'a/z.js', source }], known).dangling.map((site) => site.specifier)).toEqual(['./gone.js']);
  });
});

describe('argument parsing', () => {
  it('accepts a pair, a map object or a map array, and rejects anything else', () => {
    expect(parseArgs(['a.js', 'b/a.js', '--dry-run'])).toEqual({ dryRun: true, requested: [['a.js', 'b/a.js']] });
    expect(parseArgs(['--map', 'm.json'], () => ({ 'a.js': 'b/a.js' })).requested).toEqual([['a.js', 'b/a.js']]);
    expect(parseArgs(['--map', 'm.json'], () => [{ from: 'a.js', to: 'b/a.js' }]).requested).toEqual([['a.js', 'b/a.js']]);
    expect(() => parseArgs([])).toThrow(/usage/);
    expect(() => parseArgs(['a.js'])).toThrow(/usage/);
    expect(() => parseArgs(['a.js', 'b.js', '--force'])).toThrow(/unknown option/);
    expect(() => parseArgs(['--map', 'm.json'], () => [{ from: 'a.js' }])).toThrow(/must map/);
  });
});
