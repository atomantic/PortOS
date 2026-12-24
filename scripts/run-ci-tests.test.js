import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordVitestDuration } from './lib/ciTestDiagnosticsFormat.js';
import { extractCrashedTestFile, hasOtherTestFailures, planCrashRetry, repoRelativeFromCrashPath, spawnNpm } from './lib/ciNpmRunner.js';
import { launcherDeadline, parseShard, requiresSourceFiles, shouldPublishTestMemo, shouldWarmTestChrome, toRunnerPath } from './run-ci-tests.js';

// Synthetic crash/retry cases must not print a fabricated crash as a real
// Actions annotation. Duration/summary tests retain real I/O.
vi.mock('./lib/githubOutput.js', async (importOriginal) => ({
  ...await importOriginal(),
  formatErrorAnnotation: vi.fn((title, message) => `${title}: ${message}`),
}));

describe('parseShard', () => {
  it('reads a slice only when the matrix actually split the suite', () => {
    expect(parseShard(undefined)).toBeNull();
    expect(parseShard('')).toBeNull();
    expect(parseShard('1/1')).toBeNull();
    expect(parseShard('2/3')).toEqual({ index: 2, count: 3 });
    expect(() => parseShard('2')).toThrow(/<index>\/<count>/);
  });
});

describe('shouldPublishTestMemo', () => {
  it('publishes only when a green trusted run actually changed or seeded the memo store', () => {
    const base = { memoDir: '/tmp/memo', readOnlyMemo: false, status: 0, written: 0, pruned: { removedEntries: 0, removedRecords: 0 }, factsStats: { hits: 100, misses: 4 } };
    expect(shouldPublishTestMemo(base)).toBe(false);
    expect(shouldPublishTestMemo({ ...base, written: 1 })).toBe(true);
    expect(shouldPublishTestMemo({ ...base, pruned: { removedEntries: 1, removedRecords: 0 } })).toBe(true);
    expect(shouldPublishTestMemo({ ...base, pruned: { removedEntries: 0, removedRecords: 2 } })).toBe(true);
    expect(shouldPublishTestMemo({ ...base, factsStats: { hits: 0, misses: 12 } })).toBe(true);
    expect(shouldPublishTestMemo({ ...base, written: 1, readOnlyMemo: true })).toBe(false);
    // A red run publishes the entries of the files that passed, and nothing else.
    expect(shouldPublishTestMemo({ ...base, written: 1, status: 1 })).toBe(true);
    expect(shouldPublishTestMemo({ ...base, status: 1, factsStats: { hits: 0, misses: 12 } })).toBe(false);
    expect(shouldPublishTestMemo({ ...base, written: 1, memoDir: null })).toBe(false);
  });
});

describe('toRunnerPath', () => {
  it('maps repo paths onto each workspace runner root', () => {
    expect(toRunnerPath('client', 'client/src/lib/moduleSummaries.test.js')).toBe('./src/lib/moduleSummaries.test.js');
    expect(toRunnerPath('server', 'server/lib/moduleSummaries.test.js')).toBe('./lib/moduleSummaries.test.js');
    expect(toRunnerPath('server', 'scripts/checkNodeVersion.test.js')).toBe('../scripts/checkNodeVersion.test.js');
    expect(toRunnerPath('client', 'server/lib/post/postScoring.js')).toBe('../server/lib/post/postScoring.js');
  });
});

describe('recordVitestDuration', () => {
  const originalSummary = process.env.GITHUB_STEP_SUMMARY;
  let summaryDir;

  afterEach(() => {
    if (originalSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = originalSummary;
    if (summaryDir) {
      rmSync(summaryDir, { recursive: true, force: true });
      summaryDir = undefined;
    }
  });

  it('writes wall time to the GitHub step summary when one is configured', () => {
    summaryDir = mkdtempSync(join(tmpdir(), 'vitest-duration-'));
    const summaryPath = join(summaryDir, 'summary.md');
    process.env.GITHUB_STEP_SUMMARY = summaryPath;
    recordVitestDuration('server', 'full suite', Date.now() - 1500);
    expect(readFileSync(summaryPath, 'utf8')).toMatch(/^⏱ server full suite: 1\.\ds\n$/);
  });
});

describe('requiresSourceFiles', () => {
  it('fails closed only when related mode has no source selector', () => {
    expect(requiresSourceFiles('related', [])).toBe(true);
    expect(requiresSourceFiles('related', ['server/services/auth.js'])).toBe(false);
    expect(requiresSourceFiles('files', [])).toBe(false);
    expect(requiresSourceFiles('full', [])).toBe(false);
  });
});

describe('extractCrashedTestFile', () => {
  // Verbatim shape of Vitest's own message for a forked worker that aborted
  // natively (issue 8152 — a Windows 0xC0000409 fail-fast), trimmed to the
  // two lines the regex actually needs.
  const CRASH_OUTPUT = [
    '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
    'Error: [vitest-pool]: Worker forks emitted error.',
    'Caused by: Error: Worker exited unexpectedly with exit code 3221226505 during started state while running test file D:/a/PortOS/PortOS/server/services/sprites/importer.test.js',
    '  Test Files  798 passed | 2 skipped (801)',
  ].join('\n');

  it('pulls the crashed file out of a native worker-crash error', () => {
    expect(extractCrashedTestFile(CRASH_OUTPUT)).toBe(
      'D:/a/PortOS/PortOS/server/services/sprites/importer.test.js',
    );
  });

  it('finds nothing in an ordinary assertion failure or empty output', () => {
    expect(extractCrashedTestFile('FAIL server/lib/foo.test.js > bar\nExpected 1 to be 2')).toBeNull();
    expect(extractCrashedTestFile('')).toBeNull();
    expect(extractCrashedTestFile(undefined)).toBeNull();
  });
});

describe('repoRelativeFromCrashPath', () => {
  it('maps an absolute Windows or POSIX runner path onto its workspace', () => {
    expect(repoRelativeFromCrashPath('D:/a/PortOS/PortOS/server/services/sprites/importer.test.js'))
      .toBe('server/services/sprites/importer.test.js');
    expect(repoRelativeFromCrashPath('/home/runner/work/PortOS/PortOS/client/src/lib/foo.test.js'))
      .toBe('client/src/lib/foo.test.js');
  });

  it('returns null when the path names neither workspace', () => {
    expect(repoRelativeFromCrashPath('D:/a/PortOS/PortOS/scripts/foo.test.js')).toBeNull();
    expect(repoRelativeFromCrashPath('')).toBeNull();
  });
});

describe('planCrashRetry', () => {
  const CRASH_OUTPUT = 'Caused by: Error: Worker exited unexpectedly with exit code 3221226505 '
    + 'during started state while running test file D:/a/PortOS/PortOS/server/services/sprites/importer.test.js';

  it('plans a same-workspace single-file retry for a matching crash', () => {
    expect(planCrashRetry('server', CRASH_OUTPUT)).toEqual({
      retry: true,
      relPath: 'server/services/sprites/importer.test.js',
      selector: './services/sprites/importer.test.js',
    });
  });

  it('removes reporter color resets from the retry filename', () => {
    expect(planCrashRetry('server', '\u001b[31m' + CRASH_OUTPUT + '\u001b[39m')).toEqual({
      retry: true,
      relPath: 'server/services/sprites/importer.test.js',
      selector: './services/sprites/importer.test.js',
    });
  });

  it('declines to retry a crash reported in the other workspace', () => {
    // A server-shard crash never gets replayed as a client-scoped selector.
    expect(planCrashRetry('client', CRASH_OUTPUT)).toEqual({
      retry: false,
      crashedPath: 'D:/a/PortOS/PortOS/server/services/sprites/importer.test.js',
    });
  });

  it('declines to retry an ordinary test failure', () => {
    expect(planCrashRetry('server', 'FAIL server/lib/foo.test.js\nExpected true to be false')).toEqual({
      retry: false,
    });
  });
});

describe('hasOtherTestFailures', () => {
  // The real end-of-run summary block from the crash this fixes (issue 8152):
  // one crashed file counted in neither "Test Files" nor "Tests", and exactly
  // one unhandled error — the crash itself, nothing else.
  const CLEAN_RUN_SUMMARY = [
    'Test Files  798 passed | 2 skipped (801)',
    '     Tests  15077 passed | 61 skipped (15145)',
    '    Errors  1 error',
  ].join('\n');

  it('reads false from a summary with no failures and exactly one (the crash\'s own) unhandled error', () => {
    expect(hasOtherTestFailures(CLEAN_RUN_SUMMARY)).toBe(false);
  });

  it('reads true when either summary line reports a real failure, whichever order it lists the counts', () => {
    expect(hasOtherTestFailures(CLEAN_RUN_SUMMARY.replace(
      'Test Files  798 passed', 'Test Files  1 failed | 797 passed',
    ))).toBe(true);
    expect(hasOtherTestFailures(CLEAN_RUN_SUMMARY.replace(
      'Tests  15077 passed', 'Tests  15076 passed | 1 failed',
    ))).toBe(true);
  });

  it('parses colored summaries without masking assertion failures', () => {
    const colored = CLEAN_RUN_SUMMARY.replace(/(\d+ (?:passed|error))/g, '\u001b[32m$1\u001b[39m');
    expect(hasOtherTestFailures(colored)).toBe(false);
    expect(hasOtherTestFailures(colored.replace('798 passed', '797 passed | \u001b[31m1 failed'))).toBe(true);
  });

  it('reads true when a second, unrelated unhandled error shares the run with the crash', () => {
    expect(hasOtherTestFailures(CLEAN_RUN_SUMMARY.replace('1 error', '2 errors'))).toBe(true);
  });

  it('fails closed (assumes a real failure) when any summary line is missing', () => {
    expect(hasOtherTestFailures('')).toBe(true);
    expect(hasOtherTestFailures('Test Files  798 passed | 2 skipped (801)')).toBe(true);
    expect(hasOtherTestFailures('some unrelated crash output with no summary at all')).toBe(true);
  });
});

describe('native crash diagnostics before retry/cancellation (#8152)', () => {
  const output = 'Worker exited unexpectedly with exit code 3221226505 during started state while running test file '
    + 'D:/a/PortOS/PortOS/server/services/sprites/walk.test.js\n'
    + 'Test Files  798 passed | 2 skipped (801)\nTests  15077 passed | 61 skipped (15145)\nErrors  1 error';

  it('captures each failed invocation before returning nonzero with the same one-retry ceiling', async () => {
    const order = [];
    const run = vi.fn(async () => {
      order.push('run');
      return { status: 1, output };
    });
    const diagnose = vi.fn(async () => { order.push('diagnose'); });
    expect(await spawnNpm('server', 'test:ci', ['--experimental.recordDependencies'], 'fixture', { run, diagnose })).toBe(1);
    expect(order).toEqual(['run', 'diagnose', 'run', 'diagnose']);
    // The retry narrows the selectors to the crashed file but keeps the run's flags, so its record is taken too.
    expect(run.mock.calls[1]).toEqual(['server', 'test:ci', ['./services/sprites/walk.test.js', '--experimental.recordDependencies']]);
  });

  it('refuses an explicitly empty browser profile before invoking tests', async () => {
    vi.stubEnv('PORTOS_BROWSER_TEST_PROFILE', '');
    const run = vi.fn();
    try {
      await expect(spawnNpm('server', 'test:ci', ['selected.browser.test.js'], 'invalid', { run }))
        .rejects.toThrow('Unknown browser test profile');
      expect(run).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps browser profile selection on a recovered worker retry', async () => {
    vi.stubEnv('PORTOS_BROWSER_TEST_PROFILE', 'smoke');
    try {
      const run = vi.fn().mockResolvedValueOnce({ status: 1, output })
        .mockResolvedValueOnce({ status: 0, output: 'passed' });
      expect(await spawnNpm('server', 'test:ci', ['selected.browser.test.js'], 'smoke', {
        run, diagnose: vi.fn(),
      })).toBe(0);
      const filter = '--testNamePattern=^(?!.*\\[fidelity\\]).*$';
      expect(run.mock.calls[0][2]).toEqual(['selected.browser.test.js', filter]);
      expect(run.mock.calls[1][2]).toEqual(['./services/sprites/walk.test.js', filter]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('retains diagnostic evidence for recovered crashes without clearing unrelated assertion failures', async () => {
    for (const [originalOutput, expected] of [[output, 0], [output.replace('798 passed', '797 passed | 1 failed'), 1]]) {
      const run = vi.fn().mockResolvedValueOnce({ status: 1, output: originalOutput })
        .mockResolvedValueOnce({ status: 0, output: 'passed' });
      const diagnose = vi.fn();
      expect(await spawnNpm('server', 'test:ci', [], 'fixture', { run, diagnose })).toBe(expected);
      expect(diagnose).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(2);
    }
  });

  it('leaves assertion failures and interrupted runs outside native diagnostics/retry', async () => {
    for (const result of [{ status: 1, output: 'FAIL assertion' }, { status: 143, output, interrupted: 'SIGTERM' }]) {
      const run = vi.fn().mockResolvedValue(result);
      const diagnose = vi.fn();
      expect(await spawnNpm('server', 'test:ci', [], 'fixture', { run, diagnose })).toBe(result.status);
      expect(run).toHaveBeenCalledTimes(1);
      expect(diagnose).not.toHaveBeenCalled();
    }
  });
});

describe('shouldWarmTestChrome (#17750)', () => {
  const browser = 'client/src/pages/PageLayout.browser.test.js';
  const happy = 'client/src/lib/format.test.js';
  it('skips the warm-up when no browser suite will launch', () => {
    expect(shouldWarmTestChrome({ scope: 'client', run: [happy], env: { CI: 'true' } })).toBe(false);
    expect(shouldWarmTestChrome({ scope: 'client', run: [], env: { CI: 'true' } })).toBe(false);
    expect(shouldWarmTestChrome({ scope: 'server', run: ['server/a.test.js'], env: { CI: 'true' } })).toBe(false);
  });
  it('warms when a client shard runs at least one browser suite', () => {
    expect(shouldWarmTestChrome({ scope: 'client', run: [happy, browser], env: { CI: 'true' } })).toBe(true);
  });
  it('warms for the cross-workspace browser owner only when it has files to run', () => {
    const env = { CI: 'true', PORTOS_CI_BROWSER_OWNER: 'browser' };
    expect(shouldWarmTestChrome({ scope: 'server', run: ['server/a.test.js'], env })).toBe(true);
    expect(shouldWarmTestChrome({ scope: 'server', run: [], env })).toBe(false);
  });
  it('never warms outside CI', () => {
    expect(shouldWarmTestChrome({ scope: 'client', run: [browser], env: {} })).toBe(false);
  });
});

describe('launcher wall-clock deadline (#18636)', () => {
  const crashing = { status: 1, output: 'Caused by: Error: Worker exited unexpectedly with exit code 3221226505 '
    + 'during started state while running test file D:/a/PortOS/PortOS/server/services/sprites/importer.test.js' };

  it('reads a positive number of minutes and ignores everything else', () => {
    for (const value of [undefined, '', '0', '-3', 'abc', 'Infinity']) {
      expect(launcherDeadline({ PORTOS_CI_TEST_DEADLINE_MINUTES: value })).toBeNull();
    }
    const deadline = launcherDeadline({ PORTOS_CI_TEST_DEADLINE_MINUTES: '20' });
    expect(deadline.minutes).toBe(20);
    expect(deadline.signal.aborted).toBe(false);
  });

  it('hands the one shared signal to the first run and the crash retry, and starts nothing once it expired', async () => {
    const controller = new AbortController();
    const run = vi.fn(async () => crashing);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await spawnNpm('server', 'test:ci', ['a.test.js'], 'pass', { run, diagnose: async () => {}, signal: controller.signal });
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls.map(call => call[3])).toEqual([{ signal: controller.signal }, { signal: controller.signal }]);
      controller.abort();
      run.mockClear();
      expect(await spawnNpm('server', 'test:ci', [], 'next pass', { run, signal: controller.signal })).toBe(143);
      expect(run).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); quiet.mockRestore(); }
  });
});
