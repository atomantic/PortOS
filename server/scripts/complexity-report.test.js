// test-memo: git-fixture — git only ever runs in repositories this suite creates under the temp directory (docs/internal/TEST_MEMO.md#git-fixtures).
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { getFeatureArea } from '../lib/featureAreas.js';

const script = fileURLToPath(new URL('./complexity-report.js', import.meta.url));
const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'complexity-report-'));
  tempDirs.push(dir);
  execFileSync('git', ['-c', 'init.templateDir=', 'init', '--quiet'], { cwd: dir });
  const write = (path, content) => {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' });
  return { dir, write, run };
}

it('ranks classic complexity deterministically, isolates nested functions, and separates tests from source', () => {
  const { dir, write, run } = fixtureRepo();
  const branching = `/* eslint complexity: off */
export function branching(a, b = 1) {
  if (a && b) { for (const n of a) { if (n) return n; } }
  switch (b) { case 1: return 1; case 2: return 2; default: return 0; }
}
export function outer(a) {
  function inner(b) { if (b) return 1; if (b === 2) return 2; }
  if (a) return inner(a);
}
export function operators(a, b) {
  try { return a?.foo && (a.foo ?? b) ? 1 : 0; } catch { return 0; }
}
`;
  write('src/zeta.js', branching);
  write('src/alpha.js', branching);
  write('src/view.jsx', 'export const View = ({ value }) => value ? <span /> : null;');
  write('src/common.cjs', 'module.exports = function common(value) { return value || 0; };');
  write('src/many.js', Array.from({ length: 25 }, (_, i) => `export function spare${i}() {}`).join('\n'));
  write('src/widget.test.js', Array.from({ length: 8 }, (_, i) => `function test${i}(v) { if (v) return v; }`).join('\n'));
  write('tests/helpers.js', 'export function helper(x) { if (x) return x; }');
  for (const path of ['vendor/skip.js', 'dist/skip.js', 'src/generated/skip.js', 'src/code.generated.js', 'scripts/migrations/skip.js', 'ignored/skip.js']) {
    write(path, 'export function mustNotAppear(a) { if (a) return a; }');
  }
  write('server/lib/aiToolkit/tool.js', 'export function toolkit(a) { if (a) return a; }');
  write('.gitignore', 'ignored/\n');
  write('src/deleted.js', 'export function deleted() {}');
  execFileSync('git', ['add', 'src/alpha.js', 'src/deleted.js'], { cwd: dir });
  rmSync(join(dir, 'src/deleted.js'));

  const first = run();
  const second = run();
  expect(first.status).toBe(0);
  expect(first.stderr).toBe('');
  expect(second.stdout).toBe(first.stdout);
  expect(first.stdout).toContain('classic variant');
  expect(first.stdout).toContain('Other languages are not scanned');
  const [source, tests] = first.stdout.split('Tests and fixtures:');
  expect(source).toContain('Source: 6/6 files scanned');
  expect(source).toMatch(/8\s+src\/alpha\.js:2:\d+\s+Function 'branching'/);
  expect(source.indexOf('src/alpha.js:2:')).toBeLessThan(source.indexOf('src/zeta.js:2:'));
  expect(source).toMatch(/6\s+src\/alpha\.js:10:\d+\s+Function 'operators'/);
  expect(source).toMatch(/3\s+src\/alpha\.js:7:\d+\s+Function 'inner'/);
  expect(source).toMatch(/2\s+src\/alpha\.js:6:\d+\s+Function 'outer'/);
  expect(source).toContain('src/view.jsx');
  expect(source).toContain('src/common.cjs');
  expect(source).toContain('server/lib/aiToolkit/tool.js');
  expect(source).not.toContain('widget.test.js');
  expect(tests).toContain('src/widget.test.js');
  expect(source.match(/^\s+\d+\s+/gm)).toHaveLength(20);
  expect(tests.match(/^\s+\d+\s+/gm)).toHaveLength(5);
  expect(first.stdout).not.toMatch(/mustNotAppear|deleted\.js/);
});

it('reports syntax errors as an incomplete scan while retaining the valid shortlist', () => {
  const { write, run } = fixtureRepo();
  write('src/good.js', 'export function good(a) { if (a) return a; }');
  write('src/broken.js', 'export function broken( {');
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('Source: 1/2 files scanned');
  expect(result.stdout).toContain('src/good.js');
  expect(result.stderr).toMatch(/Scan incomplete: 1 error\(s\)/);
  expect(result.stderr).toMatch(/src\/broken\.js:1:\d+ Parsing error:/);
});

it('matches classic decision scores for loops, short-circuiting and class scopes', () => {
  const { write, run } = fixtureRepo();
  write('src/decisions.js', `const outside = left && right;
function alternatives(items, { value = 0 } = {}) {
  let result = value;
  try {
    for (let i = 0; i < items.length; i++) {
      while (result) result--;
      do { result ||= i; } while (false);
    }
    for (const key in items) result ??= items[key];
    for (const item of items) result &&= item;
    if (items?.[0]?.run?.()?.value || result) return value ? result : 0;
    switch (result) { case 1: return 1; default: return 0; }
  } catch { return result; }
}
function classScopes(flag) {
  return class Choice {
    [flag && 'key'] = flag || undefined;
    static #fallback = flag ? 1 : 0;
    static { if (flag) this.#fallback ??= 1; }
    async [flag || 'resolve'](value = flag) { return value?.get(); }
    field = a => a ?? flag;
  };
}
`);

  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('8 functions/initializers');
  const entries = result.stdout.split('\n').filter(line => line.includes('src/decisions.js'));
  expect(entries.map(line => line.trim())).toEqual([
    "20  src/decisions.js:2:1  Function 'alternatives'",
    "3  src/decisions.js:15:1  Function 'classScopes'",
    '3  src/decisions.js:19:5  Class static block',
    '3  src/decisions.js:20:5  Async method',
    '2  src/decisions.js:17:23  Class field initializer',
    '2  src/decisions.js:18:24  Class field initializer',
    "2  src/decisions.js:21:5  Method 'field'",
    '1  src/decisions.js:21:13  Class field initializer',
  ]);
});

it('drops --exclude matches from both shortlists, reports how many, and is unchanged without the flag', () => {
  const { write, run } = fixtureRepo();
  const body = 'export function pick(a, b) { if (a && b) return a; return b; }';
  for (const path of ['src/keep.js', 'src/dormant/one.js', 'src/dormant/deep/two.jsx', 'src/dormantPanel.js', 'src/dormantKeep.js', 'src/other.js']) write(path, body);
  for (const path of ['src/keep.test.js', 'src/dormant/one.test.js', 'tests/other.js']) write(path, body);

  const all = run();
  expect(all.status, all.stderr).toBe(0);
  expect(all.stdout).toContain('Source: 6/6 files scanned');
  expect(all.stdout).toContain('Tests and fixtures: 3/3 files scanned');
  expect(all.stdout).not.toContain('Excluded');

  // Brace lists, a trailing /** and an extglob negation, as the feature-area catalog writes them.
  const scoped = run('--exclude', 'src/dormant/**', '--exclude=src/{dormant!(Keep*),other.js}');
  expect(scoped.status, scoped.stderr).toBe(0);
  expect(scoped.stderr).toBe('');
  expect(scoped.stdout).toContain('Excluded: 5 file(s) matching 2 --exclude glob(s)');
  const [source, tests] = scoped.stdout.split('Tests and fixtures:');
  expect(source).toContain('Source: 2/2 files scanned');
  expect(source).toContain('src/keep.js');
  expect(source).toContain('src/dormantKeep.js');
  expect(source).not.toMatch(/src\/dormant\/|dormantPanel|src\/other\.js/);
  expect(tests).toContain(' 2/2 files scanned');
  expect(tests).toContain('src/keep.test.js');
  expect(tests).toContain('tests/other.js');
  expect(tests).not.toContain('src/dormant/');

  const none = run('--exclude', 'lib/**');
  expect(none.stdout).toContain('Excluded: 0 file(s) matching 1 --exclude glob(s)');
  expect(none.stdout.replace(/^Excluded: .*\n/m, '')).toBe(all.stdout);
});

it('drops the files of each --exclude-area id and refuses an unknown one', () => {
  const { write, run } = fixtureRepo();
  write('src/keep.js', 'export function keep() {}');
  const [glob] = getFeatureArea('docker-containment').codeGlobs.filter((entry) => !/[*{(]/.test(entry));
  write(glob, 'export function dormant() {}');

  const result = run('--exclude-area=docker-containment');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Excluded: 1 file(s)');
  expect(result.stdout).not.toContain(glob);

  const unknown = run('--exclude-area', 'no-such-area');
  expect(unknown.status).toBe(1);
  expect(unknown.stderr).toContain('Unknown feature area: no-such-area');
  expect(unknown.stdout).toBe('');
  expect(run('--exclude-area=,').status).toBe(1);
});

it('fails on a mistyped flag or a missing glob instead of scanning unfiltered', () => {
  const { write, run } = fixtureRepo();
  write('src/keep.js', 'export function keep() {}');
  for (const args of [['--exclude'], ['--exclude='], ['--exlude', 'src/**'], ['src/**']]) {
    const result = run(...args);
    expect(result.status, args.join(' ')).toBe(1);
    expect(result.stderr).toMatch(/Complexity scan failed: (unknown argument|--exclude needs a glob)/);
    expect(result.stdout).toBe('');
  }
});

it('reports a limited JSON shortlist from multiple directory trees', () => {
  const { write, run } = fixtureRepo();
  for (const dir of ['src/ui', 'src/ui-extra', 'server/lib/aiToolkit']) {
    write(`${dir}/tool.js`, 'export function first() {} export function second() {}');
  }
  const result = run('--dir', 'src/ui/', '--dir', 'server/lib/aiToolkit', '--limit', '1', '--json');
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.source).toMatchObject({ files: 2, scanned: 2, count: 4, limit: 1 });
  expect(report.source.entries).toHaveLength(1);
  expect(report.source.entries[0].path).toBe('server/lib/aiToolkit/tool.js');
  expect(report.failures).toEqual([]);
});
