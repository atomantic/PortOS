// test-memo: git-fixture
/**
 * Base-relative import-growth contract (#7993).
 *
 * The live server suite is measured from importScoping.test.js. This file
 * pins the decision that measurement makes: ordinary leaf and new-suite
 * growth pass, the #6009 / #6156 heavy shapes fail, base and head share one
 * analyzer, and a missing base is an error rather than a zero delta.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { staticImportClosure, staticImportSpecifiers, staticImportSpecifiersFromSource } from '../../server/lib/staticImportGraph.js';
import {
  BOOT_CLOSURE_GROWTH_LIMIT,
  BOOT_ENTRY,
  EXISTING_SUITE_GROWTH_LIMIT,
  HEAVY_REGRESSION_BAND,
  HISTORICAL_PROXY_TOTALS,
  REGRESSION_6009,
  REGRESSION_6156,
  basePathsToReadFromGit,
  compareImportGrowth,
  evaluateWorkingTreeImportGrowth,
  formatImportGrowthReport,
  measureClosures,
  measureGitTree,
  measureWorkingTree,
  measureWorkingTreeAsync,
  resolveImportGrowthBase,
  resolveRepoSpecifier,
} from './importGrowth.js';

function sourceMap(files) {
  const map = new Map(Object.entries(files));
  return (rel) => map.get(rel) ?? null;
}

function measure(files) {
  const tests = Object.keys(files).filter((rel) => rel.endsWith('.test.js')).sort();
  return measureClosures(tests, sourceMap(files));
}

/** `suites` existing tests each gain `extra` modules behind one heavy root. */
function fanOut({ suites, extra }) {
  const baseFiles = {};
  const headFiles = {};
  const children = [];
  for (let i = 0; i < extra; i += 1) {
    const name = `server/heavy/m${i}.js`;
    children.push(name);
    const prev = i === 0 ? '' : `import './m${i - 1}.js';\n`;
    baseFiles[name] = 'export const untouched = true;\n';
    headFiles[name] = `${prev}export const n = ${i};\n`;
  }
  const heavyImports = extra === 0 ? '' : `import './heavy/m${extra - 1}.js';\n`;
  baseFiles['server/wide.js'] = 'export const wide = 1;\n';
  headFiles['server/wide.js'] = `${heavyImports}export const wide = 1;\n`;
  for (let s = 0; s < suites; s += 1) {
    const file = `server/suite${s}.test.js`;
    const body = "import './wide.js';\n";
    baseFiles[file] = body;
    headFiles[file] = body;
  }
  return { base: measure(baseFiles), head: measure(headFiles) };
}

describe('import-growth threshold (#6009, #6156)', () => {
  it('keeps the limit above ordinary leaf growth and below the known heavy regressions', () => {
    expect(REGRESSION_6009).toBe(HISTORICAL_PROXY_TOTALS.before6009 - HISTORICAL_PROXY_TOTALS.after6009);
    expect(REGRESSION_6156).toBe(HISTORICAL_PROXY_TOTALS.after6009 - HISTORICAL_PROXY_TOTALS.after6156);
    expect(REGRESSION_6009).toBe(19_286);
    expect(REGRESSION_6156).toBe(12_794);
    expect(EXISTING_SUITE_GROWTH_LIMIT).toBeGreaterThan(1_500);
    expect(EXISTING_SUITE_GROWTH_LIMIT).toBeLessThan(HEAVY_REGRESSION_BAND);
  });

  it('passes a wide leaf and a large new suite, and fails the heavy fan-out shapes', () => {
    // providerVendors.js was reached by 376 suites when this limit was chosen.
    // One new module in each of those closures is the ordinary shape.
    const leaf = fanOut({ suites: 376, extra: 1 });
    const leafReport = compareImportGrowth(leaf.base, leaf.head);
    expect(leafReport.ok).toBe(true);
    expect(leafReport.existingSuiteGrowth).toBe(376);

    const added = measure({ 'server/new.test.js': "import './paid.js';\n", 'server/paid.js': 'export const paid = 1;\n' });
    const empty = measure({});
    const addedReport = compareImportGrowth(empty, added);
    expect(addedReport.ok).toBe(true);
    expect(addedReport.existingSuiteGrowth).toBe(0);
    expect(addedReport.newSuiteContribution).toBe(2);
    expect(addedReport.newSuiteCount).toBe(1);

    // settings.js × userActions.js: 331 suites, 23-module closure, one #6156 edge.
    const settingsEdge = compareImportGrowth(...Object.values(fanOut({ suites: 331, extra: 23 })));
    expect(settingsEdge.ok).toBe(false);
    expect(settingsEdge.existingSuiteGrowth).toBe(331 * 23);
    expect(settingsEdge.largestNewDependencies[0].module).toBe('server/heavy/m22.js');
    expect(settingsEdge.largestNewDependencies[0].newReach).toBe(331);
    expect(settingsEdge.largestNewDependencies[0].closureSize).toBe(23);
    expect(settingsEdge.largestSuiteDeltas[0].growth).toBe(23);

    // Catch-all validation barrel reach × checkRegistry.js closure, the #6009 barrel shape.
    const barrel = compareImportGrowth(...Object.values(fanOut({ suites: 224, extra: 69 })));
    expect(barrel.ok).toBe(false);
    expect(barrel.existingSuiteGrowth).toBe(224 * 69);
  });

  it('does not let shrinkage on one suite cancel growth on another', () => {
    const base = measure({
      'server/a.test.js': "import './wide.js';\n",
      'server/b.test.js': "import './wide.js';\nimport './gone.js';\n",
      'server/wide.js': 'export const w = 1;\n',
      'server/gone.js': 'export const g = 1;\n',
    });
    const head = measure({
      'server/a.test.js': "import './wide.js';\nimport './heavy.js';\n",
      'server/b.test.js': "import './wide.js';\n",
      'server/wide.js': 'export const w = 1;\n',
      'server/heavy.js': `${Array.from({ length: 20 }, (_, i) => `import './h${i}.js';`).join('\n')}\n`,
      ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`server/h${i}.js`, `export const n = ${i};\n`])),
    });
    const report = compareImportGrowth(base, head, { limit: 10 });
    expect(report.existingSuiteShrink).toBeGreaterThan(0);
    expect(report.existingSuiteGrowth).toBeGreaterThan(10);
    expect(report.ok).toBe(false);
  });

  it('passes small boot-closure growth and fails regressions above BOOT_CLOSURE_GROWTH_LIMIT', () => {
    expect(BOOT_ENTRY).toBe('server/index.js');
    expect(BOOT_CLOSURE_GROWTH_LIMIT).toBe(15);

    const makeBootTree = (count) => {
      const files = {
        'server/a.test.js': 'export const ok = true;\n',
        'server/index.js': Array.from({ length: count }, (_, i) => `import './boot/m${i}.js';`).join('\n') + '\n',
      };
      for (let i = 0; i < count; i += 1) {
        files[`server/boot/m${i}.js`] = `export const m${i} = ${i};\n`;
      }
      return measure(files);
    };

    const base = makeBootTree(2);
    expect(base.testCount).toBe(1);
    expect(base.total).toBe(1);
    expect(base.bootClosure?.size).toBe(3);

    const smallPass = compareImportGrowth(base, makeBootTree(2 + 3));
    expect(smallPass.ok).toBe(true);
    expect(smallPass.suiteOk).toBe(true);
    expect(smallPass.bootClosure).toEqual({
      ok: true,
      limit: BOOT_CLOSURE_GROWTH_LIMIT,
      base: 3,
      head: 6,
      delta: 3,
      added: ['server/boot/m2.js', 'server/boot/m3.js', 'server/boot/m4.js'],
    });

    const atLimit = compareImportGrowth(base, makeBootTree(2 + BOOT_CLOSURE_GROWTH_LIMIT));
    expect(atLimit.ok).toBe(true);
    expect(atLimit.bootClosure.delta).toBe(BOOT_CLOSURE_GROWTH_LIMIT);

    const regression = compareImportGrowth(base, makeBootTree(2 + BOOT_CLOSURE_GROWTH_LIMIT + 1));
    expect(regression.ok).toBe(false);
    expect(regression.suiteOk).toBe(true);
    expect(regression.bootClosure.ok).toBe(false);
    expect(regression.bootClosure.delta).toBe(BOOT_CLOSURE_GROWTH_LIMIT + 1);
    expect(regression.bootClosure.added).toHaveLength(BOOT_CLOSURE_GROWTH_LIMIT + 1);
    expect(regression.bootClosure.added).toContain('server/boot/m17.js');

    const text = formatImportGrowthReport(regression);
    expect(text).toContain('Boot closure (server/index.js): 3 → 19 (+16, limit +15).');
    expect(text).toContain('server/boot/m17.js');
    expect(text).toContain('BOOT_CLOSURE_GROWTH_LIMIT');
    expect(text).not.toContain('EXISTING_SUITE_GROWTH_LIMIT');
  });

  it('treats boot-closure shrinkage and renames as non-growing', () => {
    const base = measure({
      'server/index.js': "import './a.js';\nimport './b.js';\n",
      'server/a.js': 'export const a = 1;\n',
      'server/b.js': 'export const b = 1;\n',
    });
    const shrunk = measure({
      'server/index.js': "import './a.js';\n",
      'server/a.js': 'export const a = 1;\n',
    });
    const shrinkReport = compareImportGrowth(base, shrunk);
    expect(shrinkReport.ok).toBe(true);
    expect(shrinkReport.bootClosure.delta).toBe(-1);

    const renamed = measure({
      'server/index.js': "import './a.js';\nimport './b2.js';\n",
      'server/a.js': 'export const a = 1;\n',
      'server/b2.js': 'export const b = 1;\n',
    });
    const renameReport = compareImportGrowth(base, renamed);
    expect(renameReport.ok).toBe(true);
    expect(renameReport.bootClosure.delta).toBe(0);
  });

  it('describes a failure as a proxy and names the suites and dependencies', () => {
    const report = compareImportGrowth(...Object.values(fanOut({ suites: 4, extra: 3 })), { limit: 1 });
    const text = formatImportGrowthReport(report);
    expect(text).toMatch(/proxy/);
    expect(text).toMatch(/not a count of observed module instantiations/);
    expect(text).toMatch(/server\/suite0\.test\.js/);
    expect(text).toMatch(/server\/heavy\/m2\.js/);
    expect(text).toMatch(/New-suite contribution/);
    expect(text).toMatch(/intentional-regression/);
    expect(report.timings).toBeUndefined();
  });
});

describe('one analyzer for base and head', () => {
  it('reports zero growth when both sides read the same sources', () => {
    const files = {
      'server/a.test.js': "import './leaf.js';\n",
      'server/leaf.js': 'export const leaf = 1;\n',
    };
    const report = compareImportGrowth(measure(files), measure(files));
    expect(report.ok).toBe(true);
    expect(report.existingSuiteGrowth).toBe(0);
    expect(report.baseTotal).toBe(report.headTotal);
  });

  it('attributes a head-only edge to growth rather than to the analyzer', () => {
    const base = measure({ 'server/a.test.js': 'export const t = 1;\n' });
    const head = measure({
      'server/a.test.js': "import './added.js';\n",
      'server/added.js': 'export const a = 1;\n',
    });
    const report = compareImportGrowth(base, head);
    expect(report.existingSuiteGrowth).toBe(1);
    expect(report.newSuiteContribution).toBe(0);
  });

  it('resolves specifiers the same way staticImportClosure walks them', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-import-walk-'));
    try {
      mkdirSync(join(root, 'server', 'nested'), { recursive: true });
      writeFileSync(join(root, 'server', 'a.test.js'), "import './nested/b.js';\n");
      writeFileSync(join(root, 'server', 'nested', 'b.js'), "import '../c.js';\n");
      writeFileSync(join(root, 'server', 'c.js'), 'export const c = 1;\n');
      const read = (rel) => {
        try { return readFileSync(join(root, ...rel.split('/')), 'utf8'); } catch { return null; }
      };
      const measured = measureClosures(['server/a.test.js'], read);
      expect([...measured.tests.get('server/a.test.js')].sort()).toEqual([
        'server/a.test.js', 'server/c.js', 'server/nested/b.js',
      ]);
      expect(measured.total).toBe(staticImportClosure(join(root, 'server', 'a.test.js')).files.size);
      const source = readFileSync(join(root, 'server', 'nested', 'b.js'), 'utf8');
      expect(staticImportSpecifiersFromSource(source)).toEqual(staticImportSpecifiers(join(root, 'server', 'nested', 'b.js')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('missing base history', () => {
  it('does not fall through when CI_BASE_SHA is set and does not resolve', () => {
    expect(() => resolveImportGrowthBase({
      repoRoot: tmpdir(),
      env: { CI_BASE_SHA: 'not-a-commit' },
      revParse: () => null,
      mergeBase: () => 'should-not-be-used',
    })).toThrow(/does not pass/);
  });

  it('does not replace a missing Actions base with the remote default branch', () => {
    expect(() => resolveImportGrowthBase({
      repoRoot: tmpdir(),
      env: { GITHUB_ACTIONS: 'true' },
      revParse: () => null,
      mergeBase: () => 'origin-main',
    })).toThrow(/HEAD\^1/);
  });

  it('fails a local run whose merge-base cannot be resolved', () => {
    expect(() => resolveImportGrowthBase({
      repoRoot: tmpdir(),
      env: {},
      revParse: () => null,
      mergeBase: () => null,
      defaultRef: 'origin/main',
    })).toThrow(/merge-base/);
  });

  it('uses CI_BASE_SHA when it resolves, including on Actions', () => {
    expect(resolveImportGrowthBase({
      repoRoot: tmpdir(),
      env: { CI_BASE_SHA: 'abc', GITHUB_ACTIONS: 'true' },
      revParse: (_root, rev) => (rev === 'abc' ? 'abcabc' : null),
      mergeBase: () => null,
    })).toEqual({ sha: 'abcabc', source: 'CI_BASE_SHA' });
  });
});

describe('git base versus worktree head', () => {
  const roots = [];
  afterEach(() => {
    while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
  });

  function git(root, ...args) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  }

  function commit(root) {
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'fixture');
    return git(root, 'rev-parse', 'HEAD').trim();
  }

  function repo() {
    const root = mkdtempSync(join(tmpdir(), 'portos-import-git-'));
    roots.push(root);
    git(root, 'init', '-q');
    mkdirSync(join(root, 'empty-hooks'));
    git(root, 'config', 'core.hooksPath', join(root, 'empty-hooks'));
    git(root, 'config', 'user.email', 'agent@example.com');
    git(root, 'config', 'user.name', 'Example Agent');
    git(root, 'config', 'commit.gpgsign', 'false');
    const write = (rel, body) => {
      mkdirSync(join(root, dirname(rel)), { recursive: true });
      writeFileSync(join(root, rel), body);
    };
    return { root, write };
  }

  it('reads the base blob for a dirty file and counts a new test file separately', () => {
    const { root, write } = repo();
    write('server/wide.js', 'export const wide = 1;\n');
    write('server/keep.test.js', "import './wide.js';\n");
    const sha = commit(root);

    write('server/wide.js', "import './heavy.js';\nexport const wide = 1;\n");
    write('server/heavy.js', 'export const heavy = 1;\n');
    write('server/new.test.js', "import './heavy.js';\n");

    const head = measureWorkingTree(root);
    const base = measureGitTree(root, sha, head);
    expect(head.texts.get('server/wide.js')).toContain('./heavy.js');
    expect(base.texts.get('server/wide.js')).toBe('export const wide = 1;\n');
    expect(base.tests.get('server/keep.test.js').has('server/heavy.js')).toBe(false);
    expect(head.tests.get('server/keep.test.js').has('server/heavy.js')).toBe(true);
    const report = compareImportGrowth(base, head);
    expect(report.existingSuiteGrowth).toBe(1);
    expect(report.newSuiteCount).toBe(1);
    expect(report.newSuiteContribution).toBe(2);
    expect(report.ok).toBe(true);
    expect(report.largestNewDependencies[0]).toMatchObject({ module: 'server/heavy.js', newReach: 1, closureSize: 1 });
  });

  it('reuses only closures with identical reachable edges across revisions', () => {
    const { root, write } = repo();
    write('server/index.js', "import './cycle.js';");
    write('server/cycle.js', "import './index.js';\nimport './added.js';\n");
    write('server/keep.test.js', "import './cycle.js';");
    write('server/other.test.js', 'export const other = 1;');
    const sha = commit(root);

    write('server/added.js', 'export const added = 1;');
    const head = measureWorkingTree(root);
    const base = measureGitTree(root, sha, head);
    const independentBase = measureGitTree(root, sha);

    expect(base.tests).toEqual(independentBase.tests);
    expect(base.bootClosure).toEqual(independentBase.bootClosure);
    expect(base.tests.get('server/other.test.js')).toBe(head.tests.get('server/other.test.js'));
    expect(base.tests.get('server/keep.test.js').has('server/added.js')).toBe(false);
    expect(head.bootClosure.has('server/added.js')).toBe(true);
  });

  it('fails closed when the base commit cannot be listed', () => {
    const { root, write } = repo();
    write('server/a.test.js', 'export const a = 1;\n');
    commit(root);
    expect(() => measureGitTree(root, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef')).toThrow(/does not pass/);
  });

  it('treats a rename as a wash when the closure does not gain modules', () => {
    const { root, write } = repo();
    write('server/old.js', 'export const leaf = 1;\n');
    write('server/keep.test.js', "import './old.js';\n");
    const sha = commit(root);
    git(root, 'mv', 'server/old.js', 'server/renamed.js');
    write('server/keep.test.js', "import './renamed.js';\n");
    const report = compareImportGrowth(measureGitTree(root, sha), measureWorkingTree(root));
    expect(report.existingSuiteGrowth).toBe(0);
    expect(report.ok).toBe(true);
  });

  it('measures server/index.js boot-closure growth across git base and dirty worktree', () => {
    const { root, write } = repo();
    write('server/index.js', "import './boot-a.js';\n");
    write('server/boot-a.js', 'export const a = 1;\n');
    const sha = commit(root);

    const extraImports = Array.from({ length: 16 }, (_, i) => {
      write(`server/extra-${i}.js`, `export const e = ${i};\n`);
      return `import './extra-${i}.js';`;
    }).join('\n');
    write('server/index.js', `import './boot-a.js';\n${extraImports}\n`);

    const report = compareImportGrowth(measureGitTree(root, sha), measureWorkingTree(root));
    expect(report.ok).toBe(false);
    expect(report.bootClosure.ok).toBe(false);
    expect(report.bootClosure.delta).toBe(16);
    expect(report.bootClosure.added).toContain('server/extra-15.js');
  });

  it('matches sync and async working-tree measurements across ordinary, over-budget, changed, deleted, and untracked inputs', async () => {
    const { root, write } = repo();
    write('server/index.js', "import './boot.js';\n");
    write('server/boot.js', "import './shared.js';\n");
    write('server/shared.js', "import './deleted-target.js';\n");
    write('server/deleted-target.js', 'export const gone = 1;\n');
    write('server/wide.js', 'export const wide = 1;\n');
    write('server/deleted.test.js', "import './wide.js';\n");
    for (let i = 0; i < 4; i += 1) {
      write(`server/suite-${i}.test.js`, "import './wide.js';\nimport './shared.js';\n");
    }
    const sha = commit(root);

    // Mutate worktree: dirty shared module, delete a target without editing its importer,
    // delete a tracked test file from disk without staging, and add an untracked test + module.
    const extraImports = Array.from({ length: 5 }, (_, i) => {
      write(`server/heavy-${i}.js`, `export const h = ${i};\n`);
      return `import './heavy-${i}.js';`;
    }).join('\n');
    write('server/wide.js', `${extraImports}\nexport const wide = 1;\n`);
    write('server/untracked.js', "import './shared.js';\n");
    write('server/untracked.test.js', "import './untracked.js';\n");
    rmSync(join(root, 'server/deleted-target.js'));
    rmSync(join(root, 'server/deleted.test.js'));

    const syncHead = measureWorkingTree(root);
    const asyncHead = await measureWorkingTreeAsync(root);

    expect(asyncHead.tests).toEqual(syncHead.tests);
    expect(asyncHead.bootClosure).toEqual(syncHead.bootClosure);
    expect(asyncHead.deps).toEqual(syncHead.deps);
    expect(asyncHead.testCount).toBe(syncHead.testCount);
    expect(asyncHead.total).toBe(syncHead.total);
    expect(asyncHead.tests.has('server/untracked.test.js')).toBe(true);
    expect(asyncHead.tests.has('server/deleted.test.js')).toBe(false);

    // Base reuse must detect the deleted target even though server/shared.js itself was not edited.
    const independentBase = measureGitTree(root, sha);
    const reusedFromSync = measureGitTree(root, sha, syncHead);
    const reusedFromAsync = measureGitTree(root, sha, asyncHead);
    expect(reusedFromSync.tests).toEqual(independentBase.tests);
    expect(reusedFromAsync.tests).toEqual(independentBase.tests);
    expect(reusedFromSync.bootClosure).toEqual(independentBase.bootClosure);
    expect(reusedFromAsync.bootClosure).toEqual(independentBase.bootClosure);
    expect(reusedFromAsync.bootClosure.has('server/deleted-target.js')).toBe(true);
    expect(asyncHead.bootClosure.has('server/deleted-target.js')).toBe(false);

    // Identical suite, boot, and shared-module reach decisions under tight and ordinary limits.
    const syncTight = compareImportGrowth(reusedFromSync, syncHead, { limit: 10 });
    const asyncTight = compareImportGrowth(reusedFromAsync, asyncHead, { limit: 10 });
    expect(asyncTight).toEqual(syncTight);
    expect(asyncTight.ok).toBe(false);
    expect(asyncTight.suiteOk).toBe(false);
    expect(asyncTight.newSuiteCount).toBe(1);
    expect(asyncTight.removedSuiteCount).toBe(1);

    const syncLoose = compareImportGrowth(reusedFromSync, syncHead, { limit: 100 });
    const asyncLoose = compareImportGrowth(reusedFromAsync, asyncHead, { limit: 100 });
    expect(asyncLoose).toEqual(syncLoose);
    expect(asyncLoose.ok).toBe(true);

    const reachSync = [...syncHead.tests.values()].filter((c) => c.has('server/shared.js')).length;
    const reachAsync = [...asyncHead.tests.values()].filter((c) => c.has('server/shared.js')).length;
    expect(reachAsync).toBe(reachSync);
    expect(reachAsync).toBe(5);
  });

  it('fails closed when a dirty non-source target is imported by an unchanged base file', async () => {
    const { root, write } = repo();
    write('server/keep.test.js', "import './data.txt';\n");
    write('server/data.txt', 'v1\n');
    const sha = commit(root);

    write('server/data.txt', 'v2\n');
    const head = await measureWorkingTreeAsync(root);
    expect(() => measureGitTree(root, sha, head)).toThrow(/blob was not loaded/);
  });

  it('supports minimal custom corpus objects without readAsync in measureWorkingTreeAsync', async () => {
    const files = {
      'server/index.js': "import './leaf.js';\n",
      'server/a.test.js': "import './leaf.js';\n",
      'server/leaf.js': 'export const leaf = 1;\n',
    };
    const minimalCorpus = {
      workingTreeCandidates: () => Object.keys(files),
      read: (rel) => {
        if (!(rel in files)) {
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
        return files[rel];
      },
    };
    const sync = measureWorkingTree('/virtual', minimalCorpus);
    const asyncRes = await measureWorkingTreeAsync('/virtual', minimalCorpus);
    expect(asyncRes.tests).toEqual(sync.tests);
    expect(asyncRes.bootClosure).toEqual(sync.bootClosure);
    expect(asyncRes.total).toBe(2);
  });

  it('rejects fail-closed when parsing throws inside measureWorkingTreeAsync', async () => {
    const throwingCorpus = {
      workingTreeCandidates: () => ['server/a.test.js'],
      read: () => "import './b.js';\n",
      readAsync: async () => "import './b.js';\n",
      derive: () => { throw new Error('parse boom'); },
    };
    await expect(measureWorkingTreeAsync('/virtual', throwingCorpus)).rejects.toThrow('parse boom');
  });
});

describe('name-status parsing', () => {
  it('asks git for the pre-image of edits, deletions, and renames, not additions', () => {
    expect(basePathsToReadFromGit('M\0server/a.js\0A\0server/new.js\0D\0server/gone.js\0R100\0server/old.js\0server/renamed.js\0')).toEqual([
      'server/a.js', 'server/gone.js', 'server/old.js',
    ]);
  });

  it('rejects a truncated rename record instead of guessing a path', () => {
    expect(() => basePathsToReadFromGit('R90\0server/old.js')).toThrow(/rename/);
  });
});

describe('specifier resolution', () => {
  it('keeps in-repo relative specifiers and drops ones that leave the repo', () => {
    expect(resolveRepoSpecifier('server/lib/a.js', '../services/b.js')).toBe('server/services/b.js');
    expect(resolveRepoSpecifier('server/a.js', '../../outside.js')).toBeNull();
    expect(resolveRepoSpecifier('server/a.js', 'vitest')).toBeNull();
  });
});

describe('evaluateWorkingTreeImportGrowth on a repo that is not the suite', () => {
  it('refuses a partial measurement instead of reporting success', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-import-partial-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      mkdirSync(join(root, 'empty-hooks'));
      execFileSync('git', ['config', 'core.hooksPath', join(root, 'empty-hooks')], { cwd: root });
      execFileSync('git', ['config', 'user.email', 'agent@example.com'], { cwd: root });
      execFileSync('git', ['config', 'user.name', 'Example Agent'], { cwd: root });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: root });
      mkdirSync(join(root, 'server'));
      writeFileSync(join(root, 'server', 'a.test.js'), 'export const a = 1;\n');
      execFileSync('git', ['add', '-A'], { cwd: root });
      execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root });
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
      expect(() => evaluateWorkingTreeImportGrowth({
        repoRoot: root,
        env: { CI_BASE_SHA: sha },
      })).toThrow(/does not pass/);
      let walks = 0;
      expect(() => evaluateWorkingTreeImportGrowth({
        repoRoot: root,
        env: { CI_BASE_SHA: sha },
        headMeasurement: { tests: new Map(), deps: new Map(), testCount: 1, total: 1 },
        measureHead: () => { walks += 1; throw new Error('walked'); },
      })).toThrow(/does not pass/);
      expect(walks).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
