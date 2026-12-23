import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync, readFileSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupRunTempRoot, isFocusedRun, setup } from './vitestTempRootSetup.js';
import { admissionSkipReason } from './lib/localTestAdmission.js';
import { killTestProcessesUnder, writeOwnerFile } from './lib/vitestStaleRunRoots.js';
import { readTestProcesses } from './lib/testOwnedProcesses.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync), readdirSync: vi.fn(actual.readdirSync) };
});

describe('vitestTempRootSetup teardown', () => {
  const originalRoot = process.env.PORTOS_TEST_TEMP_ROOT;
  const originalExit = process.exitCode;
  afterEach(() => {
    process.env.PORTOS_TEST_TEMP_ROOT = originalRoot;
    if (originalRoot === undefined) delete process.env.PORTOS_TEST_TEMP_ROOT;
    process.exitCode = originalExit;
    vi.restoreAllMocks();
  });

  function runTeardown(populate) {
    const root = mkdtempSync(join(tmpdir(), 'pvt-teardown-test-'));
    process.env.PORTOS_TEST_TEMP_ROOT = root;
    populate(root);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    cleanupRunTempRoot();
    const result = { warnings: warn.mock.calls.map((c) => c[0]), errors: error.mock.calls.map((c) => c[0]), exitCode: process.exitCode, removed: !existsSync(root) };
    rmSync(root, { recursive: true, force: true });
    return result;
  }

  it('defers root cleanup until Vitest closes its pool and retains the setup root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pvt-close-test-'));
    const onClose = vi.fn();
    try {
      process.env.PORTOS_TEST_TEMP_ROOT = root;
      expect(await setup({ vitest: { onClose } })).toBeUndefined();
      expect(existsSync(root)).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(1);
      process.env.PORTOS_TEST_TEMP_ROOT = originalRoot;
      await onClose.mock.calls[0][0]();
      expect(existsSync(root)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    ['explicit file filters', { _cliFilters: ['some.test.js'] }],
    ['an unreadable config', undefined],
    ['vitest related', { _cliFilters: [], related: ['lib/x.js'] }],
    ['--changed', { _cliFilters: [], changed: true }],
    ['a test-name pattern', { _cliFilters: [], testNamePattern: /one/ }],
    ['a project selection', { _cliFilters: [], project: ['capture'] }],
  ])('treats %s as focused', (_label, config) => {
    expect(isFocusedRun(config)).toBe(true);
  });

  it('treats a full or sharded run as unfiltered', () => {
    expect(isFocusedRun({ _cliFilters: [], related: [], changed: false, project: [], shard: { index: 1, count: 4 } })).toBe(false);
  });

  it('marks descendants nested even when the focused run took no slot, so a nested unfiltered run never waits', async () => {
    const before = process.env.PORTOS_TEST_SLOT_HELD;
    delete process.env.PORTOS_TEST_SLOT_HELD;
    try {
      await setup({ vitest: { onClose: vi.fn(), config: { _cliFilters: ['some.test.js'] } } });
      expect(process.env.PORTOS_TEST_SLOT_HELD).toBe('1');
      expect(admissionSkipReason({ env: { PORTOS_TEST_SLOT_HELD: process.env.PORTOS_TEST_SLOT_HELD } })).toBe('nested run');
      const started = Date.now();
      await setup({ vitest: { onClose: vi.fn(), config: { _cliFilters: [] } } });
      expect(Date.now() - started).toBeLessThan(900);
    } finally {
      if (before === undefined) delete process.env.PORTOS_TEST_SLOT_HELD;
      else process.env.PORTOS_TEST_SLOT_HELD = before;
    }
  });

  it('ignores browser-owned Chrome scratch directories but still fails on a leaked fixture beside them', () => {
    const browserOnly = runTeardown((root) => {
      for (const name of ['com.google.Chrome.aB3dE9', 'com.google.Chrome.canary.aB3dE9', 'com.google.chrome.for.testing.aB3dE9', '.com.google.Chrome.xY7zQ2', '.org.chromium.Chromium.k9L2mN', 'com.google.Chrome.chrome_chrome_Unpacker_BeginUnzipping.AbC123', 'com.google.Chrome.chrome_chrome_url_fetcher_.AbC123']) {
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, 'sock'), 'x');
      }
    });
    expect(browserOnly.warnings).toEqual([]);
    expect(browserOnly.exitCode).toBeUndefined();
    expect(browserOnly.removed).toBe(true);

    const withFixture = runTeardown((root) => {
      mkdirSync(join(root, 'com.google.Chrome.aB3dE9'));
      writeFileSync(join(root, 'com.google.Chrome.aB3dE9', 'sock'), 'x');
      mkdirSync(join(root, 'com.google.Chrome.canary.aB3dE9'));
      writeFileSync(join(root, 'com.google.Chrome.canary.aB3dE9', 'sock'), 'x');
      mkdirSync(join(root, 'com.google.Chrome.canary_fixture.aB3dE9'));
      writeFileSync(join(root, 'com.google.Chrome.canary_fixture.aB3dE9', 'data.json'), '{}');
      mkdirSync(join(root, 'com.google.Chrome.chrome_chrome_url_fetcher_.AbC123'));
      writeFileSync(join(root, 'com.google.Chrome.chrome_chrome_url_fetcher_.AbC123', 'download.crx'), 'x');
      mkdirSync(join(root, 'com.google.Chrome.chrome_chrome_url_fetcher_fixture.AbC123'));
      writeFileSync(join(root, 'com.google.Chrome.chrome_chrome_url_fetcher_fixture.AbC123', 'data.json'), '{}');
      mkdirSync(join(root, 'mv-review-browser-Abc123'));
      writeFileSync(join(root, 'mv-review-browser-Abc123', 'data.json'), '{}');
    });
    expect(withFixture.warnings.sort()).toEqual([
      '⚠️ test temp leak: com.google.Chrome.canary_fixture. ×1',
      '⚠️ test temp leak: com.google.Chrome.chrome_chrome_url_fetcher_fixture. ×1',
      '⚠️ test temp leak: mv-review-browser- ×1',
    ]);
    expect(withFixture.exitCode).toBe(1);
  });

  it('ignores the macOS xcrun cache but still fails on a real leaked fixture', () => {
    const clean = runTeardown((root) => writeFileSync(join(root, 'xcrun_db'), 'cache'));
    expect(clean.warnings).toEqual([]);
    expect(clean.exitCode).toBeUndefined();
    expect(clean.removed).toBe(true);

    const leaked = runTeardown((root) => {
      writeFileSync(join(root, 'xcrun_db'), 'cache');
      mkdirSync(join(root, 'fixture-Abc123'));
      writeFileSync(join(root, 'fixture-Abc123', 'data.json'), '{}');
    });
    expect(leaked.warnings).toEqual(['⚠️ test temp leak: fixture- ×1']);
    // The only thing that fails an all-passing run must say so (#12536).
    expect(leaked.errors).toEqual(['❌ test temp leak guard: failing the run with exit code 1 for 1 leaked entry under the run temp root']);
    expect(leaked.exitCode).toBe(1);
  });

  it('removes documented .NET registration receipts without treating them as fixture leaks', () => {
    const clean = runTeardown(root => {
      const cache = join(root, 'system-commandline-sentinel-files');
      mkdirSync(cache);
      writeFileSync(join(cache, 'dotnet-suggest-registration-git-credential-manager, Version=2.0.0.0, Culture=neutral, PublicKeyToken=null'),
        'Exception during registration: dotnet-suggest is unavailable');
    });
    expect(clean).toEqual({ warnings: [], errors: [], exitCode: undefined, removed: true });
  });

  it.each(['unknown-file', 'empty-unknown-file', 'nested-directory', 'empty-nested-directory', 'linked-directory', 'lookalike-name', 'unreadable'])(
    'still reports unrecognized content beside .NET receipts: %s', kind => {
      const leaked = runTeardown(root => {
        const cacheName = kind === 'lookalike-name'
          ? 'system-commandline-sentinel-files-fixture' : 'system-commandline-sentinel-files';
        const cache = join(root, cacheName);
        mkdirSync(cache);
        writeFileSync(join(cache, 'dotnet-suggest-registration-example'), kind.startsWith('empty-') ? '' : 'registration receipt');
        if (kind === 'unknown-file') writeFileSync(join(cache, 'fixture.json'), '{}');
        if (kind === 'empty-unknown-file') writeFileSync(join(cache, 'fixture.json'), '');
        if (kind === 'nested-directory' || kind === 'empty-nested-directory') {
          const nested = join(cache, 'dotnet-suggest-registration-nested');
          mkdirSync(nested);
          if (kind === 'nested-directory') writeFileSync(join(nested, 'fixture.json'), '{}');
        }
        if (kind === 'linked-directory') {
          const target = join(root, 'linked-target');
          mkdirSync(target);
          symlinkSync(target, join(cache, 'dotnet-suggest-registration-link'), 'junction');
        }
        if (kind === 'unreadable') {
          const original = lstatSync.getMockImplementation();
          lstatSync.mockImplementation(path => {
            if (path === cache) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
            return original(path);
          });
        }
      });
      expect(leaked.warnings).toEqual([
        `⚠️ test temp leak: system-commandline-sentinel-files${kind === 'lookalike-name' ? '-' : ''} ×1`,
      ]);
      expect(leaked.exitCode).toBe(1);
      expect(leaked.removed).toBe(true);
    },
  );

  it('names the test file that minted a leaked root, and never reports the owner sidecar itself', () => {
    const leaked = runTeardown((root) => {
      mkdirSync(join(root, 'mv-song-browser-Abc123'));
      writeFileSync(join(root, 'mv-song-browser-Abc123', 'chrome-profile'), 'x');
      mkdirSync(join(root, 'unowned-Xyz789'));
      writeFileSync(join(root, 'unowned-Xyz789', 'data.json'), '{}');
      writeFileSync(join(root, '.leak-owners'), 'mv-song-browser-Abc123\tsongRevision.browser.test.js\n');
    });
    expect(leaked.warnings.sort()).toEqual([
      '⚠️ test temp leak: mv-song-browser- ×1 (created by songRevision.browser.test.js)',
      '⚠️ test temp leak: unowned- ×1',
    ]);
    expect(leaked.exitCode).toBe(1);
  });

  it('reads a bounded owner sidecar and tolerates blank or partial lines', () => {
    const leaked = runTeardown((root) => {
      mkdirSync(join(root, 'owned-Abc123'));
      writeFileSync(join(root, 'owned-Abc123', 'data'), 'x');
      mkdirSync(join(root, 'partial-Def456'));
      writeFileSync(join(root, 'partial-Def456', 'data'), 'x');
      // A trailing line with no owner column is ignored; padding past the read
      // limit is never loaded, so the early rows still attribute.
      writeFileSync(join(root, '.leak-owners'), `\nowned-Abc123\ta.test.js\npartial-Def456\n${'x'.repeat(512 * 1024)}`);
    });
    expect(leaked.warnings.sort()).toEqual([
      '⚠️ test temp leak: owned- ×1 (created by a.test.js)',
      '⚠️ test temp leak: partial- ×1',
    ]);
    expect(leaked.exitCode).toBe(1);
  });

  it('removes leaked cyclic and dangling links without walking or changing their targets', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'pvt-link-teardown-'));
    const root = join(sandbox, 'run');
    const outside = join(sandbox, 'outside');
    const fixture = join(root, 'fixture-links');
    const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      mkdirSync(fixture, { recursive: true });
      mkdirSync(outside);
      writeFileSync(join(outside, 'keep'), 'host data');
      // Two links make the old follow-symlinks walk branch until ELOOP at
      // every leaf. Run the real teardown in a bounded child so a regression
      // cannot block the enclosing runner's event loop and its test timeout.
      symlinkSync(fixture, join(fixture, 'a'), directoryLink);
      symlinkSync(fixture, join(fixture, 'b'), directoryLink);
      symlinkSync(outside, join(root, 'outside-link'), directoryLink);
      symlinkSync(join(sandbox, 'missing'), join(root, 'dangling-link'), directoryLink);
      const result = spawnSync(process.execPath, ['--input-type=module', '-e',
        `import { cleanupRunTempRoot } from ${JSON.stringify(new URL('./vitestTempRootSetup.js', import.meta.url).href)}; cleanupRunTempRoot();`], {
        env: { ...process.env, PORTOS_TEST_TEMP_ROOT: root },
        encoding: 'utf8', timeout: 5000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(1);
      for (const name of ['fixture-links', 'outside-link', 'dangling-link']) {
        expect(result.stderr).toContain(`test temp leak: ${name} ×1`);
      }
      expect(existsSync(root)).toBe(false);
      expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('host data');
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it.each([
    ['timeout', () => (_pids, opts) => readTestProcesses(null, {
      platform: 'darwin',
      exec: () => { throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }); },
      ...opts,
    })],
    ['unavailable', () => () => null],
    ['invalid-ancestry', () => () => [{ pid: process.pid, ppid: process.pid, start: 'self' }]],
  ])('diagnoses %s process inventory failure distinctly from confirmed leaks, retains evidence, and fails closed', (expectedReason, makeRead) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'pvt-inv-fail-'));
    const root = join(sandbox, 'pvt-run');
    const reportPath = join(sandbox, 'diagnostics', 'processes.json');
    mkdirSync(root);
    writeOwnerFile(root);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    try {
      const read = makeRead();
      cleanupRunTempRoot(root, {
        platform: 'darwin',
        reportPath,
        contain: (targetRoot, opts) => killTestProcessesUnder(targetRoot, { ...opts, read }),
      });
      expect(process.exitCode).toBe(1);
      expect(existsSync(root)).toBe(true);
      expect(existsSync(reportPath)).toBe(true);
      expect(JSON.parse(readFileSync(reportPath, 'utf8'))).toEqual({
        version: 1,
        inspected: false,
        inspectionFailure: expectedReason,
        boundary: 'pool-closed',
        total: 0,
        terminated: 0,
        unsettled: 1,
        capped: false,
        processes: [],
      });
      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        `⚠️ test process inventory failure (${expectedReason}): no leaked process confirmed; signal/settlement evidence=retained inspected=false; found=0 terminated=0 unsettled=1`,
      ]);
      expect(error.mock.calls.map(([line]) => line)).toEqual([
        `❌ owned test process settlement unverified (process inventory ${expectedReason}); retaining run temp root`,
      ]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('continues reporting confirmed leaked processes separately from inventory failures', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'pvt-confirmed-leak-'));
    const root = join(sandbox, 'pvt-run');
    const reportPath = join(sandbox, 'diagnostics', 'processes.json');
    mkdirSync(root);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    try {
      cleanupRunTempRoot(root, {
        platform: 'darwin',
        reportPath,
        contain: (_targetRoot, { onInspection, onOutcome }) => {
          onInspection(true, null);
          onOutcome({ kind: 'node', parent: 'descendant', signal: 'delivered', settlement: 'unconfirmed' });
          return 0;
        },
      });
      expect(process.exitCode).toBe(1);
      expect(existsSync(root)).toBe(true);
      const report = JSON.parse(readFileSync(reportPath, 'utf8'));
      expect(report).toEqual({
        version: 1,
        inspected: true,
        boundary: 'pool-closed',
        total: 1,
        terminated: 0,
        unsettled: 1,
        capped: false,
        processes: [{ kind: 'node', parent: 'descendant', signal: 'delivered', settlement: 'unconfirmed' }],
      });
      expect(Object.hasOwn(report, 'inspectionFailure')).toBe(false);
      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        '⚠️ test process leak: signal/settlement evidence=retained inspected=true; found=1 terminated=0 unsettled=1',
        '⚠️ owned test process: kind=node parent=descendant signal=delivered settlement=unconfirmed',
      ]);
      expect(error.mock.calls.map(([line]) => line)).toEqual([
        '❌ owned test process settlement unverified; retaining run temp root',
      ]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('warns without failing exit code only when PORTOS_TEMP_LEAK_WARN_ONLY=1', () => {
    const prevWarnOnly = process.env.PORTOS_TEMP_LEAK_WARN_ONLY;
    try {
      process.env.PORTOS_TEMP_LEAK_WARN_ONLY = '1';
      const warnOnly = runTeardown((root) => {
        mkdirSync(join(root, 'fixture-pr-Abc123'));
        writeFileSync(join(root, 'fixture-pr-Abc123', 'data.json'), '{}');
      });
      expect(warnOnly.exitCode).toBeUndefined();
      expect(warnOnly.errors).toEqual([]);
      expect(warnOnly.warnings.some((line) => line.includes('warn-only on pull_request'))).toBe(true);

      delete process.env.PORTOS_TEMP_LEAK_WARN_ONLY;
      const enforced = runTeardown((root) => {
        mkdirSync(join(root, 'fixture-pr-enforced-Abc123'));
        writeFileSync(join(root, 'fixture-pr-enforced-Abc123', 'data.json'), '{}');
      });
      expect(enforced.exitCode).toBe(1);
      expect(enforced.errors).toHaveLength(1);
    } finally {
      if (prevWarnOnly === undefined) delete process.env.PORTOS_TEMP_LEAK_WARN_ONLY;
      else process.env.PORTOS_TEMP_LEAK_WARN_ONLY = prevWarnOnly;
    }
  });
});

describe('checkout data root guard', () => {
  const originalRoot = process.env.PORTOS_TEST_TEMP_ROOT;
  const originalExit = process.exitCode;
  const worktree = join('data', 'cos', 'worktrees', 'agent-example');
  let sandbox;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'pvt-data-guard-'));
    process.env.PORTOS_TEST_TEMP_ROOT = join(sandbox, 'run');
  });
  afterEach(() => {
    if (originalRoot === undefined) delete process.env.PORTOS_TEST_TEMP_ROOT;
    else process.env.PORTOS_TEST_TEMP_ROOT = originalRoot;
    process.exitCode = originalExit;
    vi.restoreAllMocks();
    rmSync(sandbox, { recursive: true, force: true });
  });

  const put = (codeRoot, file, text = '{}') => {
    const path = join(codeRoot, 'data', file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };

  /** Drive the real setup and close hook around `run`, as Vitest does around a suite. */
  async function runAround({ checkout = worktree, env = {}, before = () => {}, run }) {
    const codeRoot = join(sandbox, checkout);
    mkdirSync(codeRoot, { recursive: true });
    before(codeRoot);
    const onClose = vi.fn();
    await setup({ vitest: { onClose } }, { codeRoot, env });
    run(codeRoot);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    await onClose.mock.calls[0][0]();
    return { errors: error.mock.calls.map(([line]) => line), exitCode: process.exitCode };
  }
  const passed = { errors: [], exitCode: undefined };

  it.each([
    ['a CoS worktree', { checkout: worktree }],
    ['hosted CI', { checkout: 'checkout', env: { GITHUB_ACTIONS: 'true' } }],
  ])('fails a run that leaves a new file under data/ in %s, and names only that file', async (_label, where) => {
    const result = await runAround({
      ...where,
      before: codeRoot => put(codeRoot, 'cache/kept.json'),
      run: codeRoot => {
        put(codeRoot, 'cache/kept.json', '{"changed":true}');
        put(codeRoot, 'cache/leaked.json');
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(join('data', 'cache', 'leaked.json'));
    expect(result.errors[0]).not.toContain('kept.json');
  });

  it('reports a file whose data/ did not exist when the run started', async () => {
    const result = await runAround({ run: codeRoot => put(codeRoot, 'page.html') });
    expect(result.exitCode).toBe(1);
    expect(result.errors[0]).toContain(join('data', 'page.html'));
  });

  it('ignores empty directories', async () => {
    expect(await runAround({ run: codeRoot => mkdirSync(join(codeRoot, 'data', 'music', 'takes'), { recursive: true }) })).toEqual(passed);
  });

  it.each([
    ['a primary checkout, whose live server writes there', { checkout: 'checkout' }],
    ['a nested run, whose enclosing run owns the check', { env: { PORTOS_TEST_SLOT_HELD: '1' } }],
  ])('does not watch %s', async (_label, where) => {
    expect(await runAround({ ...where, run: codeRoot => put(codeRoot, 'cos/state.json') })).toEqual(passed);
  });

  it('fails closed when data/ cannot be listed after the run', async () => {
    const result = await runAround({
      run: codeRoot => {
        put(codeRoot, 'cache/leaked.json');
        const list = readdirSync.getMockImplementation();
        readdirSync.mockImplementation((path, ...rest) => {
          if (path === join(codeRoot, 'data')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          return list(path, ...rest);
        });
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.errors[0]).toContain('EACCES');
  });
});
