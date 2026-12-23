import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { catalogModuleNames, discoverSearchDirs, scriptSummaryProblems, serviceSummaryProblems, summaryProblems, SUMMARY_MAX } from '../../../../scripts/lib-catalog.js';
import { displacedHeaderLine, isCatalogModuleFile } from '../../../../scripts/lib/moduleCatalog.js';

// The module catalog (`node scripts/lib-catalog.js <term>`) is derived from each module's header, so a
// module without a short summary is invisible to discovery. The directories come from disk: adding or
// removing one needs no registration.
const problemsFor = (root) => discoverSearchDirs(root)
  .filter((dir) => catalogModuleNames(dir, root).length)
  .flatMap((dir) => summaryProblems(dir, root));

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const README_PREFIX_LENGTH = 20;
const README_ROOTS = ['server/services', 'server/lib', 'client/src'];

// A scripted edit once prepended the same table row to every line of a module README, so each one must
// open with a heading and never repeat one line prefix across more than half of its lines.
const readmeProblems = (relPath, text) => {
  const problems = [];
  if (!text.startsWith('# ')) problems.push(`${relPath}: must start with a "# " heading`);
  const lines = text.split('\n').filter((line) => line.trim().length >= README_PREFIX_LENGTH);
  const counts = new Map();
  for (const line of lines) {
    const prefix = line.slice(0, README_PREFIX_LENGTH);
    counts.set(prefix, (counts.get(prefix) || 0) + 1);
  }
  const [prefix, count] = [...counts].sort((a, b) => b[1] - a[1])[0] || [];
  if (count > lines.length / 2) problems.push(`${relPath}: line prefix "${prefix}" repeats on ${count} of ${lines.length} lines`);
  return problems;
};

const trackedModuleReadmes = (root) => execFileSync('git', ['ls-files', '-z', '--', ...README_ROOTS.map((dir) => `${dir}/**/README.md`)], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(Boolean);

describe('module summaries', () => {
  it(`opens every catalog module with a summary paragraph of at most ${SUMMARY_MAX} characters`, () => {
    expect(problemsFor(undefined)).toEqual([]);
  });

  it('opens every Music Video and Writers Room film service with a summary paragraph too', () => {
    expect(serviceSummaryProblems()).toEqual([]);
  });

  it('opens every top-level and operator script with a summary paragraph too', () => {
    expect(scriptSummaryProblems()).toEqual([]);
  });

  it('reads shell and PowerShell headers, and fails a script with none', () => {
    const root = mkdtempSync(join(tmpdir(), 'script-summaries-'));
    try {
      mkdirSync(join(root, 'scripts/ops'), { recursive: true });
      writeFileSync(join(root, 'scripts/ok.sh'), '#!/usr/bin/env bash\n# Fine.\nset -e\n');
      writeFileSync(join(root, 'scripts/ok.ps1'), '\uFEFF<#\n.SYNOPSIS\n  Fine.\n#>\nparam()\n');
      writeFileSync(join(root, 'scripts/bare.test.js'), 'export {};\n');
      writeFileSync(join(root, 'scripts/ops/bare.mjs'), 'export const bare = 1;\n');
      expect(scriptSummaryProblems(root).map((line) => line.split(':')[0])).toEqual(['scripts/ops/bare.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails a new Music Video service or film module with no header, and leaves other services alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'service-summaries-'));
    try {
      mkdirSync(join(root, 'server/services/musicVideo/sub'), { recursive: true });
      mkdirSync(join(root, 'server/services/writersRoom'), { recursive: true });
      writeFileSync(join(root, 'server/services/musicVideo/ok.js'), '// Fine.\nexport const ok = 1;\n');
      writeFileSync(join(root, 'server/services/musicVideo/sub/bare.js'), 'export const bare = 1;\n');
      writeFileSync(join(root, 'server/services/writersRoom/filmBare.js'), 'export const filmBare = 1;\n');
      writeFileSync(join(root, 'server/services/writersRoom/draftBare.js'), 'export const draftBare = 1;\n');
      expect(serviceSummaryProblems(root).map((line) => line.split(':')[0])).toEqual([
        'server/services/musicVideo/sub/bare.js', 'server/services/writersRoom/filmBare.js',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('checks a new directory without registration and stops checking a removed one', () => {
    const root = mkdtempSync(join(tmpdir(), 'module-summaries-'));
    try {
      mkdirSync(join(root, 'server/lib/older'), { recursive: true });
      writeFileSync(join(root, 'server/lib/older/ok.js'), '// Fine.\nexport const ok = 1;\n');
      expect(problemsFor(root)).toEqual([]);

      mkdirSync(join(root, 'server/lib/brandNew'), { recursive: true });
      writeFileSync(join(root, 'server/lib/brandNew/bare.js'), 'export const bare = 1;\n');
      expect(problemsFor(root)).toEqual([
        'server/lib/brandNew/bare.js: missing header — open the file with a one-sentence summary comment',
      ]);

      writeFileSync(join(root, 'server/lib/brandNew/long.js'), `// ${'x'.repeat(SUMMARY_MAX + 1)}\nexport const long = 1;\n`);
      expect(problemsFor(root).map((line) => line.split(':')[0])).toEqual([
        'server/lib/brandNew/bare.js', 'server/lib/brandNew/long.js',
      ]);

      rmSync(join(root, 'server/lib/brandNew'), { recursive: true });
      expect(problemsFor(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps every server service file header above its imports', () => {
    const files = execFileSync('git', ['ls-files', '-z', '--', 'server/services'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split('\0').filter((rel) => isCatalogModuleFile(rel.split('/').pop()));
    const displaced = files.filter((rel) => displacedHeaderLine(readFileSync(join(REPO_ROOT, rel), 'utf8')));
    expect(displaced).toEqual([]);
  });

  it('flags a file header that sits below the leading imports, and accepts a declaration doc there', () => {
    expect(displacedHeaderLine('import a from "a";\n/**\n * Header.\n */\n\nimport b from "b";\n')).toBe(2);
    expect(displacedHeaderLine('/**\n * Header.\n */\nimport a from "a";\n')).toBe(0);
    expect(displacedHeaderLine('import a from "a";\n/** Doc for f. */\nexport const f = a;\n')).toBe(0);
  });

  it('keeps every tracked module README headed and free of a repeated line prefix', () => {
    const readmes = trackedModuleReadmes(REPO_ROOT);
    expect(readmes.length).toBeGreaterThan(0);
    expect(readmes.flatMap((rel) => readmeProblems(rel, readFileSync(join(REPO_ROOT, rel), 'utf8')))).toEqual([]);
  });

  it('flags a README with a stray prefix on every line or no heading, and accepts a normal folder table', () => {
    const stray = '| `bundles/` | Bundle documents for project export and import. |';
    const garbled = [`${stray}# Title`, stray, `${stray}Prose line one.`, `${stray}| Directory | Scope |`].join('\n');
    const found = readmeProblems('x/README.md', garbled);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain('must start with a "# " heading');
    expect(found[1]).toContain('repeats on 4 of 4 lines');
    expect(readmeProblems('x/README.md', '# Title\n\nProse that explains the folder layout.\n\n| Directory | Scope |\n| --- | --- |\n| `a/` | Alpha things go here. |\n| `b/` | Beta things go here. |\n')).toEqual([]);
  });
});
