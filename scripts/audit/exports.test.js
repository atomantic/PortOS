import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectUnusedExports, extractNamedExports, formatUnusedExports } from './exports.js';

function withFixtureTree(files, fn) {
  const root = mkdtempSync(join(tmpdir(), 'audit-exports-'));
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

describe('extractNamedExports', () => {
  it('extracts functions, constants, classes, aliased and block exports with line numbers', () => {
    const src = [
      'export const ALPHA = 1;',
      'export async function beta() {}',
      'export class Gamma {}',
      'export default function ignoredDefault() {}',
      'const d = 1;',
      'export {',
      '  d as delta,',
      '  // comment',
      '  epsilon,',
      '};',
    ].join('\n');
    expect(extractNamedExports(src)).toEqual([
      { name: 'ALPHA', line: 1 },
      { name: 'beta', line: 2 },
      { name: 'Gamma', line: 3 },
      { name: 'delta', line: 7 },
      { name: 'epsilon', line: 9 },
    ]);
  });
});

describe('collectUnusedExports', () => {
  const NOW = Date.parse('2026-06-15T00:00:00Z');
  const OLD = '2026-06-01T00:00:00Z';
  const RECENT = '2026-06-12T00:00:00Z';

  it('classifies own-test-only and unused-in-own-file exports, counts string/lazy mentions, and skips recent changes', () =>
    withFixtureTree({
      'server/lib/math.js': [
        'export function usedByCaller() { return 1; }',
        'export function usedByStringMention() { return 2; }',
        'export function testedOnly() { return 3; }',
        'export function completelyUnused() { return 4; }',
      ].join('\n'),
      'server/lib/math.test.js': "import { testedOnly } from './math.js';\ntestedOnly();\n",
      'server/services/consumer.js': [
        "import { usedByCaller } from '../lib/math.js';",
        'usedByCaller();',
        "const lazy = 'usedByStringMention';",
      ].join('\n'),
      'server/lib/recent.js': 'export function freshHelper() { return 5; }\n',
    }, (root, files) => {
      const report = collectUnusedExports({
        root,
        files,
        now: NOW,
        skipDays: 7,
        getLastChanged: (file) => (file === 'server/lib/recent.js' ? RECENT : OLD),
      });

      expect(report.total).toBe(2);
      expect(report.ownTestOnly).toBe(1);
      expect(report.unusedInOwnFile).toBe(1);
      expect(report.skippedRecent).toBe(1);
      expect(report.findings).toEqual([
        {
          file: 'server/lib/math.js',
          line: 3,
          name: 'testedOnly',
          reason: 'own test only',
          lastChanged: '2026-06-01',
        },
        {
          file: 'server/lib/math.js',
          line: 4,
          name: 'completelyUnused',
          reason: 'unused in own file',
          lastChanged: '2026-06-01',
        },
      ]);

      const text = formatUnusedExports(report);
      expect(text).toContain('server/lib/math.js:3 testedOnly — own test only — last changed 2026-06-01');
      expect(text).toContain('server/lib/math.js:4 completelyUnused — unused in own file — last changed 2026-06-01');
      expect(text).toContain('Total: 2 unused exports (1 own test only, 1 unused in own file; 1 skipped within 7 days)');
    }));
});
