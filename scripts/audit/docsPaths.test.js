import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectDocsPathFindings, formatDocsPathFindings } from './docsPaths.js';

function withFixtureTree(files, fn) {
  const root = mkdtempSync(join(tmpdir(), 'audit-docs-paths-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return fn(root, Object.keys(files));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('collectDocsPathFindings', () => {
  it('reports missing paths with basename suggestions and missing npm scripts across docs, skills, and AGENTS.md', () =>
    withFixtureTree({
      'package.json': JSON.stringify({ scripts: { test: 'vitest', 'audit:health': 'node scripts/health.js' } }),
      'server/lib/movedHelper.js': 'export const ok = 1;\n',
      'docs/guide.md': [
        'See `server/lib/movedHelper.js` and `server/services/movedHelper.js`.',
        'Also check [missing](./missing.md) and run `npm run test` or `npm run nope:script`.',
        '```bash',
        'npm run ignoredInFence',
        '```',
      ].join('\n'),
      '.agents/skills/demo/SKILL.md': 'Use `scripts/missingTool.js`.\n',
      'AGENTS.md': 'Run `npm run audit:health`.\n',
    }, (root, files) => {
      const report = collectDocsPathFindings({ root, files });
      expect(report.total).toBe(4);
      expect(report.missingPaths).toBe(3);
      expect(report.missingScripts).toBe(1);
      expect(report.findings).toEqual([
        {
          file: '.agents/skills/demo/SKILL.md',
          line: 1,
          kind: 'path',
          ref: 'scripts/missingTool.js',
        },
        {
          file: 'docs/guide.md',
          line: 1,
          kind: 'path',
          ref: 'server/services/movedHelper.js',
          didYouMean: ['server/lib/movedHelper.js'],
        },
        {
          file: 'docs/guide.md',
          line: 2,
          kind: 'path',
          ref: 'docs/missing.md',
        },
        {
          file: 'docs/guide.md',
          line: 2,
          kind: 'script',
          ref: 'npm run nope:script',
        },
      ]);

      const text = formatDocsPathFindings(report);
      expect(text).toContain('docs/guide.md:1 missing path: server/services/movedHelper.js (did you mean: server/lib/movedHelper.js)');
      expect(text).toContain('docs/guide.md:2 missing script: npm run nope:script');
      expect(text).toContain('Total: 4 stale references (3 missing paths, 1 missing scripts)');
    }));

  it('skips bare npm flags before the script name and resolves nested AGENTS.md lib paths beside the file', () =>
    withFixtureTree({
      'package.json': JSON.stringify({ scripts: { api: 'node scripts/api.js' } }),
      'client/src/lib/formatters.js': 'export const fmt = 1;\n',
      'client/src/AGENTS.md': 'Format with `lib/formatters.js`, and never `lib/nowhere.js`.\n',
      'docs/cli.md': [
        'Run `npm run --silent api -- <args>` or `npm run -s api`.',
        'Stale: `npm run --silent gone`.',
      ].join('\n'),
    }, (root, files) => {
      const report = collectDocsPathFindings({ root, files });
      expect(report.findings).toEqual([
        { file: 'client/src/AGENTS.md', line: 1, kind: 'path', ref: 'lib/nowhere.js' },
        { file: 'docs/cli.md', line: 2, kind: 'script', ref: 'npm run gone' },
      ]);
    }));
});

describe('collectDocsPathFindings README scope', () => {
  it('checks tracked README.md files for stale references', () =>
    withFixtureTree({
      'package.json': JSON.stringify({ scripts: {} }),
      'server/services/feature/README.md': '| `missingThing.js` | Gone. |\n| `server/lib/gone.js` | Gone. |\n',
    }, (root, files) => {
      const report = collectDocsPathFindings({ root, files });
      expect(report.findings.map(({ file, ref }) => `${file} ${ref}`)).toEqual([
        'server/services/feature/README.md server/lib/gone.js',
      ]);
    }));
});
