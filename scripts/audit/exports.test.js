import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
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

  it('classifies dead, internal-only and own-test exports, counts string/lazy mentions, and skips recent changes', () =>
    withFixtureTree({
      'server/lib/math.js': [
        'export function usedByCaller() { return 1; }',
        'export function usedByStringMention() { return 2; }',
        'export function testedOnly() { return 3; }',
        'export function completelyUnused() { return 4; }',
        'export function internalHelper() { return 5; }',
        'export function testedAndInternal() { return 6; }',
        '// completelyUnused is only mentioned in a comment',
        'export const run = () => internalHelper() + testedAndInternal();',
        'function localThing() { return 7; }',
        'function localOther() { return localThing(); }',
        'export { localThing, localOther as renamedOther };',
      ].join('\n'),
      'server/lib/math.test.js': "import { testedOnly, testedAndInternal } from './math.js';\ntestedOnly();\ntestedAndInternal();\n",
      'server/services/consumer.js': [
        "import { usedByCaller, run } from '../lib/math.js';",
        'usedByCaller(); run();',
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

      const reasons = Object.fromEntries(report.findings.map((f) => [f.name, f.reason]));
      expect(reasons).toEqual({
        testedOnly: 'own test only (dead in source)',
        completelyUnused: 'dead',
        internalHelper: 'internal only',
        testedAndInternal: 'own test only',
        localThing: 'internal only',
        renamedOther: 'dead',
      });
      expect(report.skippedRecent).toBe(1);
      expect(report.counts).toEqual({
        'own test only (dead in source)': 1,
        dead: 2,
        'internal only': 2,
        'own test only': 1,
      });
      expect(report.findings.find((f) => f.name === 'testedOnly')).toEqual({
        file: 'server/lib/math.js',
        line: 3,
        name: 'testedOnly',
        reason: 'own test only (dead in source)',
        lastChanged: '2026-06-01',
      });

      const text = formatUnusedExports(report);
      expect(text).toContain('server/lib/math.js:4 completelyUnused — dead — last changed 2026-06-01');
      expect(text).toContain('Total: 6 unused exports (');
      expect(text).toContain('1 in 1 files skipped for changing within 7 days)');
    }));

  const HOOK_TREE = {
    'server/lib/hooks.js': [
      'export const _fooTestHooks = {};',
      'export const __resetForTests = () => {};',
      'export function reallyDead() {}',
      'export function internalOnly() {}',
      'internalOnly();',
    ].join('\n'),
    'server/services/other.js': 'export function elsewhere() {}\n',
  };

  it('--dead-only keeps only dead exports and drops test hooks unless included', () =>
    withFixtureTree(HOOK_TREE, (root, files) => {
      const opts = { root, files, now: NOW, skipDays: 0, deadOnly: true };
      expect(collectUnusedExports(opts).findings.map((f) => f.name)).toEqual(['reallyDead', 'elsewhere']);
      const withHooks = collectUnusedExports({ ...opts, includeTestHooks: true }).findings.map((f) => f.name);
      expect(withHooks).toEqual(expect.arrayContaining(['_fooTestHooks', '__resetForTests', 'reallyDead']));
      expect(withHooks).not.toContain('internalOnly');
    }));

  const LITERAL_NOW = { now: NOW, skipDays: 0, deadOnly: true };

  it('--dead-only counts an own-file use that follows "https://" inside a template literal', () =>
    withFixtureTree({
      'server/lib/url.js': [
        'export function tokenFor() { return 1; }',
        'export const buildUrl = () => `https://example.invalid/${tokenFor()}`;',
      ].join('\n'),
    }, (root, files) => {
      const names = collectUnusedExports({ root, files, ...LITERAL_NOW }).findings.map((f) => f.name);
      expect(names).toEqual(['buildUrl']);
    }));

  it('--dead-only counts an own-file use that follows a string containing "/*"', () =>
    withFixtureTree({
      'server/lib/marker.js': [
        'export function flagFor() { return 2; }',
        "export const marker = '/*';",
        'export const run = () => flagFor();',
        '/* closing */',
      ].join('\n'),
    }, (root, files) => {
      const names = collectUnusedExports({ root, files, ...LITERAL_NOW }).findings.map((f) => f.name);
      expect(names).toEqual(['marker', 'run']);
    }));

  it('--dead-only still treats a name mentioned only in a real comment as unused', () =>
    withFixtureTree({
      'server/lib/comments.js': [
        'export function onlyInBlockComment() { return 3; }',
        '/* onlyInBlockComment is documented here */',
        "export const label = 'x'; // onlyInLineComment is documented here",
        'export function onlyInLineComment() { return 4; }',
      ].join('\n'),
    }, (root, files) => {
      const names = collectUnusedExports({ root, files, ...LITERAL_NOW }).findings.map((f) => f.name);
      expect(names).toEqual(['onlyInBlockComment', 'label', 'onlyInLineComment']);
    }));

  it('--path restricts findings to a repo-relative prefix', () =>
    withFixtureTree(HOOK_TREE, (root, files) => {
      const report = collectUnusedExports({ root, files, now: NOW, skipDays: 0, pathPrefix: 'server/services/' });
      expect(report.findings.map((f) => f.file)).toEqual(['server/services/other.js']);
    }));

  it('internalOnly and excludeFiles filter candidates accurately without missing distant consumers', () =>
    withFixtureTree({
      'client/src/components/sample/Widget.jsx': [
        'export const ONLY_INTERNAL = 1;',
        'export const USED_BY_OWN_TEST = 2;',
        'export const USED_BY_SERVER = 3;',
        'export const DEAD_SYMBOL = 4;',
        'export const $dollarInternal = 5;',
        'export default function Widget() { return ONLY_INTERNAL + USED_BY_OWN_TEST + USED_BY_SERVER + $dollarInternal; }',
      ].join('\n'),
      'client/src/components/sample/Widget.test.jsx': 'import { USED_BY_OWN_TEST } from "./Widget.jsx";\nUSED_BY_OWN_TEST;\n',
      'server/lib/mirror.test.js': 'const ref = "USED_BY_SERVER";\n',
      'server/test/guards/self.test.js': 'const allow = ["ONLY_INTERNAL", "$dollarInternal"];\n',
    }, (root, files) => {
      const report = collectUnusedExports({
        root,
        files,
        excludeFiles: ['server/test/guards/self.test.js'],
        pathPrefix: 'client/src/components/',
        skipDays: 0,
        internalOnly: true,
        now: NOW,
      });
      expect(report.findings.map((f) => [f.name, f.reason])).toEqual([
        ['ONLY_INTERNAL', 'internal only'],
        ['$dollarInternal', 'internal only'],
      ]);
    }));

  it('--area keeps only files owned by that feature area', () =>
    withFixtureTree({
      'server/lib/musicVideoThing.js': 'export function Orphan() {}\n',
      'server/lib/unownedShared.js': 'export function sharedOrphan() {}\n',
    }, (root, files) => {
      const names = (area) => collectUnusedExports({ root, files, now: NOW, skipDays: 0, area }).findings.map((f) => f.name);
      expect(names('music-video')).toEqual(['Orphan']);
      expect(names('no-such-area')).toEqual([]);
      expect(names(null)).toEqual(['Orphan', 'sharedOrphan']);
    }));

  it('uses one bounded git log for the skip window and none when skip-days is 0', () => {
    const root = mkdtempSync(join(tmpdir(), 'audit-exports-git-'));
    try {
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      };
      const git = (args, date) => execFileSync('git', args, { cwd: root, env: { ...env, ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) }, stdio: 'ignore' });
      git(['init', '-q']);
      mkdirSync(join(root, 'server/lib'), { recursive: true });
      writeFileSync(join(root, 'server/lib/old.js'), 'export function oldOrphan() {}\n');
      git(['add', '.']);
      git(['commit', '-q', '-m', 'old'], '2026-05-01T00:00:00Z');
      writeFileSync(join(root, 'server/lib/fresh.js'), 'export function freshOrphan() {}\n');
      git(['add', '.']);
      git(['commit', '-q', '-m', 'fresh'], '2026-06-14T00:00:00Z');
      const files = ['server/lib/old.js', 'server/lib/fresh.js'];

      const windowed = collectUnusedExports({ root, files, now: NOW, skipDays: 7 });
      expect(windowed.findings.map((f) => f.name)).toEqual(['oldOrphan']);
      expect(windowed.findings[0].lastChanged).toBe('unknown');
      expect(windowed.skippedRecent).toBe(1);

      const noSkip = collectUnusedExports({ root, files, now: NOW, skipDays: 0 });
      expect(noSkip.findings.map((f) => [f.name, f.lastChanged])).toEqual([['freshOrphan', 'unknown'], ['oldOrphan', 'unknown']]);

      const withDates = collectUnusedExports({ root, files, now: NOW, skipDays: 0, dates: true });
      expect(withDates.findings.map((f) => [f.name, f.lastChanged])).toEqual([['freshOrphan', '2026-06-14'], ['oldOrphan', '2026-05-01']]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
