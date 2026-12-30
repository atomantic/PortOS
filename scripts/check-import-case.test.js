// test-memo: git-fixture
/**
 * The import-case guard catches the one Linux-only module failure a
 * case-insensitive filesystem (a macOS pregate run) cannot see. It must flag a specifier that
 * matches a tracked path only by case, in every import shape, and leave alone
 * both exact matches and paths git does not track at all.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkImportCase, importCaseMismatches, relativeSpecifiers } from './check-import-case.js';
import { workflowJobs } from './lib/workflowJobs.js';

const tracked = new Set(['src/Foo.js', 'src/lib/index.js', 'src/util/Helpers.jsx', 'src/data.json']);

describe('relativeSpecifiers', () => {
  it('collects static, dynamic-literal and import.meta.url specifiers, relative ones only, without query strings', () => {
    const source = [
      "import a from './Foo.js';",
      "export { b } from '../lib';",
      "import 'side-effect-package';",
      "const c = await import('./util/Helpers.jsx?raw');",
      "const d = new URL('./data.json', import.meta.url);",
      "// import x from './Commented.js'",
      "/* import y from './Blocked.js' */",
      "import z from 'zod';",
    ].join('\n');
    expect(relativeSpecifiers(source)).toEqual(['./Foo.js', '../lib', './util/Helpers.jsx', './data.json']);
  });

  it('collects CommonJS require(), createRequire(), and require.resolve() relative specifiers', () => {
    const source = [
      "const a = require('./Foo.js');",
      "const load = createRequire(import.meta.url);",
      "const b = load('../lib');",
      "const c = load.resolve('./util/Helpers.jsx', { paths: [dir] });",
      "const d = createRequire(import.meta.url)('./data.json');",
      "const e = createRequire(import.meta.url).resolve('./Foo.js', { paths: [dir] });",
      "const f = require.resolve('./data.json');",
      "require('node:fs');",
      "require.resolve('pm2/package.json');",
      "require(dynamicPath);",
      "require.resolve('./' + name, { paths: [dir] });",
      "path.resolve('./Foo.js');",
      "obj.require('./Foo.js');",
      "obj.require.resolve('./Foo.js');",
      "// require('./Commented.js')",
      'const quoted = "require(\'./Quoted.js\')";',
    ].join('\n');
    expect(relativeSpecifiers(source)).toEqual([
      './Foo.js', '../lib', './util/Helpers.jsx', './data.json', './Foo.js', './data.json',
    ]);
  });
});

describe('relativeSpecifiers ignores non-executable text', () => {
  it('skips specifier-shaped text inside strings, template literals and regex literals but keeps template expressions', () => {
    const source = [
      'const a = "import(\x27./InString.js\x27)";',
      "const b = 'new URL(\"./InUrl.js\", import.meta.url)';",
      "const c = `import('./InTemplate.js')\nimport x from './TemplateStatic.js';`;",
      "const d = /import\\('.\\/InRegex.js'\\)/;",
      "const e = `${await import('./InExpression.js')}`;",
      "const f = 4 / 2; const g = await import('./Real.js');",
      "const h = '/* not a comment'; const i = await import('./AfterString.js');",
    ].join('\n');
    expect(relativeSpecifiers(source)).toEqual(['./InExpression.js', './Real.js', './AfterString.js']);
  });

  it('reads a leading regex in a template interpolation as a regex, and a closed template as an operand', () => {
    const source = [
      "const t = `${/x'/.test(s) ? import('./LeadingRegex.js') : null}`;",
      "const u = `a` / 2; await import('./AfterTemplate.js');",
    ].join('\n');
    expect(relativeSpecifiers(source)).toEqual(['./LeadingRegex.js', './AfterTemplate.js']);
  });

  it("treats division after postfix ++/-- and closing tokens as division, so later imports stay checked", () => {
    const source = [
      "const r1 = count++ / divisor; await import('./AfterInc.js');",
      "const r2 = count-- / divisor; await import('./AfterDec.js');",
      "const r3 = (a + b) / 2; await import('./AfterParen.js');",
      "const r4 = list[0] / 2; await import('./AfterBracket.js');",
      "const r5 = a + /x/.source.length; await import('./AfterRegex.js');",
    ].join("\n");
    expect(relativeSpecifiers(source)).toEqual(['./AfterInc.js', './AfterDec.js', './AfterParen.js', './AfterBracket.js', './AfterRegex.js']);
  });

  it('treats division after an object literal or function expression as division', () => {
    const source = [
      "const ratio = {} / divisor; await import('./AfterObject.js');",
      "const half = function () {} / 2; await import('./AfterFunction.js');",
    ].join('\n');
    expect(relativeSpecifiers(source)).toEqual(['./AfterObject.js', './AfterFunction.js']);
  });

  it('treats a slash after return/typeof/case-style keywords or a control header as a regex literal', () => {
    const source = [
      "function f() { return /\\//; } await import('./AfterReturn.js');",
      "const t = typeof /x'/; await import('./AfterTypeof.js');",
      "if (ok) /[/]'/.test(s); await import('./AfterIf.js');",
      "const q = obj.return / 2; await import('./AfterProp.js');",
      "const w = (a) / 2; await import('./AfterGroup.js');",
      "const of = 4; const r = of / 2; await import('./AfterOf.js');",
      "for ((target) of /x'/) await import('./AfterForOf.js');",
    ].join('\n');
    expect(relativeSpecifiers(source)).toEqual(['./AfterReturn.js', './AfterTypeof.js', './AfterIf.js', './AfterProp.js', './AfterGroup.js', './AfterOf.js', './AfterForOf.js']);
  });
  it('treats of as a regex separator inside for headers', () => {
    const source = [
      "const f = () => { return of / 2 + import('./AfterReturnOf.js'); };",
      "const g = function* () { yield of / 2 + import('./AfterYieldOf.js'); };",
      "const h = typeof of / 2 + import('./AfterTypeofOf.js');",
      "fn()\nof / 2 + import('./AfterCallOf.js');",
      "for await (const target of /x'/) await import('./AfterForAwait.js');",
    ].join('\n');
    expect(relativeSpecifiers(source)).toEqual([
      './AfterReturnOf.js', './AfterYieldOf.js', './AfterTypeofOf.js', './AfterCallOf.js', './AfterForAwait.js',
    ]);
  });

});

describe('importCaseMismatches', () => {
  it('flags a case-only mismatch in each import shape and resolves extension and index completions', () => {
    const source = "import a from './foo.js';\nconst b = import('./util/helpers');\nconst c = new URL('./DATA.json', import.meta.url);\nimport d from './lib';";
    expect(importCaseMismatches('src/entry.js', source, tracked)).toEqual([
      { file: 'src/entry.js', specifier: './foo.js', resolved: 'src/foo.js', tracked: 'src/Foo.js' },
      { file: 'src/entry.js', specifier: './util/helpers', resolved: 'src/util/helpers', tracked: 'src/util/Helpers.jsx' },
      { file: 'src/entry.js', specifier: './DATA.json', resolved: 'src/DATA.json', tracked: 'src/data.json' },
    ]);
  });

  it('keeps the prefilter exact: a case-only literal in a comment or template is ignored, a real one still reported', () => {
    const commentOnly = "// import a from './foo.js';\nconst t = `import('./foo.js')`;\nimport b from './Foo.js';";
    expect(importCaseMismatches('src/entry.js', commentOnly, tracked)).toEqual([]);
    const mixed = "// import a from './foo.js';\nimport b from './Foo.js';\nimport c from './util/helpers?raw';";
    expect(importCaseMismatches('src/entry.js', mixed, tracked)).toEqual([
      { file: 'src/entry.js', specifier: './util/helpers', resolved: 'src/util/helpers', tracked: 'src/util/Helpers.jsx' },
    ]);
  });

  it('checks escaped and template literals and ignores JSX prose', () => {
    const source = [
      String.raw`import '\x2e/foo.js';`,
      'const a = import(`./foo.js`);',
      "const b = <div>import('./foo.js') {import('./foo.js')}</div>;",
    ].join('\n');
    const mismatches = importCaseMismatches('src/entry.jsx', source, tracked);
    expect(mismatches.map(({ specifier }) => specifier)).toEqual(['./foo.js', './foo.js', './foo.js']);
    expect(importCaseMismatches('src/entry.js', String.raw`import '\x2e/foo.js';`, tracked)).toHaveLength(1);
  });

  it('passes exact spellings and ignores specifiers git does not track at all', () => {
    const source = "import a from './Foo.js';\nimport b from './lib';\nimport c from './util/Helpers';\nimport d from './generated/manifest.js';\nimport e from '../../outside.js';";
    expect(importCaseMismatches('src/entry.js', source, tracked)).toEqual([]);
  });

  it('flags case-only mismatches in CommonJS require(), createRequire(), and require.resolve()', () => {
    const source = [
      "const a = require('./foo.js');",
      "const load = createRequire(import.meta.url);",
      "const b = load('./util/helpers');",
      "const c = load.resolve('./DATA.json', { paths: [dir] });",
      "const d = createRequire(import.meta.url)('./foo.js');",
      "const e = createRequire(import.meta.url).resolve('./util/helpers');",
      "const f = require.resolve('./DATA.json');",
    ].join('\n');
    expect(importCaseMismatches('src/entry.cjs', source, tracked)).toEqual([
      { file: 'src/entry.cjs', specifier: './foo.js', resolved: 'src/foo.js', tracked: 'src/Foo.js' },
      { file: 'src/entry.cjs', specifier: './util/helpers', resolved: 'src/util/helpers', tracked: 'src/util/Helpers.jsx' },
      { file: 'src/entry.cjs', specifier: './DATA.json', resolved: 'src/DATA.json', tracked: 'src/data.json' },
      { file: 'src/entry.cjs', specifier: './foo.js', resolved: 'src/foo.js', tracked: 'src/Foo.js' },
      { file: 'src/entry.cjs', specifier: './util/helpers', resolved: 'src/util/helpers', tracked: 'src/util/Helpers.jsx' },
      { file: 'src/entry.cjs', specifier: './DATA.json', resolved: 'src/DATA.json', tracked: 'src/data.json' },
    ]);
  });

  it('passes exact CommonJS spellings and ignores untracked targets and non-executable require literals', () => {
    const source = [
      "const a = require('./Foo.js');",
      "const load = createRequire(import.meta.url);",
      "const b = load('./lib');",
      "const c = load.resolve('./util/Helpers');",
      "const d = createRequire(import.meta.url)('./data.json');",
      "const e = require.resolve('./Foo.js', { paths: [dir] });",
      "const f = require('./node_modules/pm2');",
      "// require('./foo.js');",
      "const text = `require.resolve('./foo.js')`;",
      "const re = /require\\('.\\/foo.js'\\)/;",
      "const p = path.resolve('./foo.js');",
    ].join('\n');
    expect(importCaseMismatches('src/entry.cjs', source, tracked)).toEqual([]);
  });
});

describe('checkImportCase against a repository', () => {
  it('checks only the modules changed since the base, and every tracked module without one', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-import-case-'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=ci@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
    const write = (path, body) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    };
    try {
      git('init', '-q', '-b', 'main');
      git('config', 'core.hooksPath', join(root, 'empty-hooks'));
      write('src/Foo.js', 'export const foo = 1;\n');
      write('src/old.js', "import { foo } from './foo.js';\n");
      git('add', '--all');
      git('commit', '-qm', 'base with a latent mismatch');
      const base = git('rev-parse', 'HEAD');
      write('src/new.js', "import { foo } from './Foo.js';\nexport const bar = foo;\n");
      git('add', '--all');
      git('commit', '-qm', 'clean addition');
      // Only the new module is examined against the base: the latent mismatch
      // in an untouched file is not this pull request's to answer for.
      expect(checkImportCase({ cwd: root, baseSha: base })).toEqual({ checked: 1, mismatches: [] });
      // The last green push commit can be disconnected in a shallow checkout.
      const gatedBaseSha = git('commit-tree', `${base}^{tree}`, '-m', 'disconnected green base');
      expect(checkImportCase({ cwd: root, gatedBaseSha })).toEqual({ checked: 1, mismatches: [] });
      expect(checkImportCase({ cwd: root, baseSha: base, gatedBaseSha })).toEqual({ checked: 1, mismatches: [] });
      // Without a base every tracked module is examined.
      const whole = checkImportCase({ cwd: root });
      expect(whole.checked).toBe(3);
      expect(checkImportCase({ cwd: root, baseSha: 'unavailable' })).toEqual(whole);
      expect(checkImportCase({ cwd: root, gatedBaseSha: 'unavailable' })).toEqual(whole);
      expect(whole.mismatches).toEqual([{ file: 'src/old.js', specifier: './foo.js', resolved: 'src/foo.js', tracked: 'src/Foo.js' }]);
      // Renaming a target by case alone can break an unchanged importer.
      const beforeRename = git('rev-parse', 'HEAD');
      git('mv', 'src/Foo.js', 'src/temporary.js');
      git('mv', 'src/temporary.js', 'src/FOO.js');
      git('commit', '-qm', 'rename by case');
      expect(checkImportCase({ cwd: root, baseSha: beforeRename }).mismatches.map((match) => match.file))
        .toEqual(['src/new.js', 'src/old.js']);
      expect(checkImportCase({ cwd: root, gatedBaseSha: beforeRename }).mismatches.map((match) => match.file))
        .toEqual(['src/new.js', 'src/old.js']);
      // A changed module with the mismatch fails the scoped check.
      write('src/new.js', "import { foo } from './foo.js';\n");
      git('commit', '-qam', 'regress');
      const afterRename = git('rev-parse', 'HEAD^');
      // A base spanning the case-only rename still triggers the full-tree fallback.
      expect(checkImportCase({ cwd: root, baseSha: base }).mismatches.map((m) => m.file))
        .toEqual(['src/new.js', 'src/old.js']);
      expect(checkImportCase({ cwd: root, baseSha: afterRename }).mismatches.map((m) => m.file))
        .toEqual(['src/new.js']);
      expect(checkImportCase({ cwd: root, gatedBaseSha: afterRename }).mismatches.map((m) => m.file))
        .toEqual(['src/new.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('checks staged, unstaged, untracked, deleted, and case-only renamed files in --worktree mode', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-import-case-worktree-'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=ci@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
    const write = (path, body) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    };
    try {
      git('init', '-q', '-b', 'main');
      git('config', 'core.hooksPath', join(root, 'empty-hooks'));
      write('.gitignore', 'ignored/\n');
      write('src/Foo.js', 'export const foo = 1;\n');
      write('src/Deleted.js', 'export const gone = 1;\n');
      write('src/latent.js', "import { foo } from './foo.js';\n");
      write('src/clean.js', "import { foo } from './Foo.js';\n");
      git('add', '--all');
      git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');

      // Clean worktree against base checks nothing and ignores latent mismatches.
      expect(checkImportCase({ cwd: root, baseSha: base, worktree: true })).toEqual({ checked: 0, mismatches: [] });

      // Untracked module with case mismatch is checked; gitignored and node_modules files are ignored.
      write('src/untracked.js', "import { foo } from './foo.js';\n");
      write('ignored/bad.js', "import { foo } from './foo.js';\n");
      write('node_modules/pkg/bad.js', "import { foo } from './foo.js';\n");
      expect(checkImportCase({ cwd: root, baseSha: base, worktree: true })).toEqual({
        checked: 1,
        mismatches: [{ file: 'src/untracked.js', specifier: './foo.js', resolved: 'src/foo.js', tracked: 'src/Foo.js' }],
      });

      // Untracked target is part of the present file set.
      write('src/UntrackedTarget.js', 'export const u = 1;\n');
      write('src/untracked.js', "import { u } from './untrackedtarget.js';\n");
      expect(checkImportCase({ cwd: root, baseSha: base, worktree: true }).mismatches).toEqual([
        { file: 'src/untracked.js', specifier: './untrackedtarget.js', resolved: 'src/untrackedtarget.js', tracked: 'src/UntrackedTarget.js' },
      ]);
      rmSync(join(root, 'src/untracked.js'));
      rmSync(join(root, 'src/UntrackedTarget.js'));

      // Unstaged edit introducing a mismatch is caught without mutating .git/index.
      git('update-index', '--refresh');
      const indexBefore = readFileSync(join(root, '.git', 'index'));
      write('src/clean.js', "import { foo } from './foo.js';\n");
      expect(checkImportCase({ cwd: root, baseSha: base, worktree: true }).mismatches.map((m) => m.file)).toEqual(['src/clean.js']);
      expect(readFileSync(join(root, '.git', 'index'))).toEqual(indexBefore);

      // Staged edit introducing a mismatch is caught.
      git('add', 'src/clean.js');
      expect(checkImportCase({ cwd: root, baseSha: base, worktree: true }).mismatches.map((m) => m.file)).toEqual(['src/clean.js']);
      write('src/clean.js', "import { foo } from './Foo.js';\n");
      git('add', 'src/clean.js');
      expect(checkImportCase({ cwd: root, baseSha: base, worktree: true })).toEqual({ checked: 0, mismatches: [] });

      // Deleting a tracked file removes it from the present set and does not trigger a full-tree scan.
      rmSync(join(root, 'src/Deleted.js'));
      write('src/afterDelete.js', "import { gone } from './deleted.js';\n");
      expect(checkImportCase({ cwd: root, baseSha: base, worktree: true })).toEqual({ checked: 1, mismatches: [] });
      rmSync(join(root, 'src/afterDelete.js'));
      git('checkout', '--', 'src/Deleted.js');

      // Staged case-only rename triggers full-tree fallback and catches unchanged importers.
      git('mv', 'src/Foo.js', 'src/tmp.js');
      git('mv', 'src/tmp.js', 'src/FOO.js');
      expect(checkImportCase({ cwd: root, baseSha: base, worktree: true }).mismatches.map((m) => m.file).sort())
        .toEqual(['src/clean.js', 'src/latent.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is wired into the impact job before the planner runs', () => {
    const workflow = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
    const { impact } = workflowJobs(workflow);
    expect(impact).toContain('run: node scripts/check-import-case.js');
    expect(impact.indexOf('node scripts/check-import-case.js')).toBeLessThan(impact.indexOf('node scripts/ci-test-plan.js'));
  });
});
