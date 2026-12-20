import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogModuleNames, discoverSearchDirs, serviceSummaryProblems, summaryProblems, SUMMARY_MAX } from '../../../../scripts/lib-catalog.js';

// The module catalog (`node scripts/lib-catalog.js <term>`) is derived from each module's header, so a
// module without a short summary is invisible to discovery. The directories come from disk: adding or
// removing one needs no registration.
const problemsFor = (root) => discoverSearchDirs(root)
  .filter((dir) => catalogModuleNames(dir, root).length)
  .flatMap((dir) => summaryProblems(dir, root));

describe('module summaries', () => {
  it(`opens every catalog module with a summary paragraph of at most ${SUMMARY_MAX} characters`, () => {
    expect(problemsFor(undefined)).toEqual([]);
  });

  it('opens every Music Video and Writers Room film service with a summary paragraph too', () => {
    expect(serviceSummaryProblems()).toEqual([]);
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
});
