import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { browserSuiteCanRun, chromeWithH264, describeH264Probe, probeChromeH264, resolveClientBundler, resolveTestChrome } from './browserSuiteGate.js';

describe('resolveClientBundler', () => {
  it('returns undefined when the client workspace is absent', () => {
    expect(resolveClientBundler('/nonexistent/example-root')).toBeUndefined();
  });
});

describe('resolveTestChrome', () => {
  it('prefers CHROME_PATH, then the bundled Chromium, then the first installed package path, and reports none', () => {
    const exists = (path) => ['/usr/bin/chromium', '/opt/chrome', '/pw/chrome'].includes(path);
    expect(resolveTestChrome({ CHROME_PATH: '/opt/chrome' }, { exists, bundled: () => '/pw/chrome' })).toBe('/opt/chrome');
    expect(resolveTestChrome({ CHROME_PATH: '/missing/chrome' }, { exists, bundled: () => '/pw/chrome' })).toBe('/pw/chrome');
    expect(resolveTestChrome({}, { exists, bundled: () => null })).toBe('/usr/bin/chromium');
    expect(resolveTestChrome({}, { exists: () => false, bundled: () => null })).toBeNull();
  });
});

const original = process.env.PORTOS_REQUIRE_BROWSER_SUITES;

afterEach(() => {
  if (original === undefined) delete process.env.PORTOS_REQUIRE_BROWSER_SUITES;
  else process.env.PORTOS_REQUIRE_BROWSER_SUITES = original;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('browserSuiteCanRun', () => {
  it('skips with a visible log naming the missing prerequisites when the flag is unset', () => {
    delete process.env.PORTOS_REQUIRE_BROWSER_SUITES;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(browserSuiteCanRun('suite', { Chrome: '/usr/bin/chrome', ffmpeg: null, 'client bundler': undefined })).toBe(false);
    expect(log).toHaveBeenCalledWith('⏭️ suite: skipping suite — missing ffmpeg, client bundler');
  });

  it('fails loudly, naming the missing prerequisites, when CI requires browser suites', () => {
    process.env.PORTOS_REQUIRE_BROWSER_SUITES = '1';

    expect(() => browserSuiteCanRun('suite', { Chrome: '/usr/bin/chrome', 'client bundler': undefined }))
      .toThrow('suite: browser suite skipped but PORTOS_REQUIRE_BROWSER_SUITES is set — missing client bundler');
    expect(() => browserSuiteCanRun('suite', { Chrome: '/usr/bin/chrome', ffmpeg: null }))
      .toThrow('suite: browser suite skipped but PORTOS_REQUIRE_BROWSER_SUITES is set — missing ffmpeg');
  });

  it('runs the cleanup hook before it skips or throws, since Vitest runs no hooks for a skipped file', () => {
    const onUnavailable = vi.fn();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    delete process.env.PORTOS_REQUIRE_BROWSER_SUITES;
    browserSuiteCanRun('suite', { Chrome: null }, { onUnavailable });
    process.env.PORTOS_REQUIRE_BROWSER_SUITES = '1';
    expect(() => browserSuiteCanRun('suite', { Chrome: null }, { onUnavailable })).toThrow();
    expect(onUnavailable).toHaveBeenCalledTimes(2);
  });

  it('runs, even when the flag is set, once every prerequisite is present', () => {
    process.env.PORTOS_REQUIRE_BROWSER_SUITES = '1';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(browserSuiteCanRun('suite', { Chrome: '/usr/bin/chrome', ffmpeg: '/usr/bin/ffmpeg' })).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });
});

describe('H.264 probe outcomes', () => {
  const dirs = [];
  const fakeChrome = (body) => {
    const dir = mkdtempSync(join(tmpdir(), 'portos-fake-chrome-'));
    dirs.push(dir);
    const path = join(dir, 'chrome');
    writeFileSync(path, `#!${process.execPath}\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  // The fake binaries are shebang scripts, which Windows cannot execute.
  const posix = it.skipIf(process.platform === 'win32');

  posix('accepts a clean exit that reports H.264', async () => {
    const chrome = fakeChrome("process.stdout.write('<body>H264:probably</body>');");
    expect(await probeChromeH264(chrome)).toEqual({ ok: true, chromePath: chrome });
    expect(await chromeWithH264(chrome)).toBe(chrome);
  });

  posix('cleans up a renderer holding stdout after Chrome exits and accepts the complete codec verdict', async () => {
    const evidenceFile = join(mkdtempSync(join(tmpdir(), 'portos-fake-renderer-')), 'probe.json');
    dirs.push(join(evidenceFile, '..'));
    const chrome = fakeChrome(`
      const { spawn } = require('node:child_process');
      const renderer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'] });
      renderer.unref();
      const profile = process.argv.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
      require('node:fs').writeFileSync(${JSON.stringify(evidenceFile)}, JSON.stringify({ pid: renderer.pid, profile }));
      process.stdout.write('<body>H264:probably</body>');
    `);

    expect(await probeChromeH264(chrome, { timeoutMs: 3000 })).toEqual({ ok: true, chromePath: chrome });
    const { pid, profile } = JSON.parse(readFileSync(evidenceFile, 'utf8'));
    expect(existsSync(profile)).toBe(false);
    await vi.waitFor(() => expect(pidAlive(pid)).toBe(false), { timeout: 3000 });
  });

  posix('treats a positive codec answer followed by a nonzero exit as a lifecycle failure, never a missing codec', async () => {
    const chrome = fakeChrome("process.stdout.write('<body>H264:probably</body>'); process.exitCode = 2;");
    const result = await probeChromeH264(chrome);
    expect(result).toMatchObject({ ok: false, cause: 'teardown-failed', exit: 2 });
    expect(describeH264Probe(result)).toMatch(/lifecycle failure, not a missing codec/);

    const failure = await chromeWithH264(chrome);
    expect(failure).toMatchObject({ probeFailure: 'teardown-failed' });

    process.env.PORTOS_REQUIRE_BROWSER_SUITES = '1';
    expect(() => browserSuiteCanRun('suite', { 'Chrome with H.264': failure, ffmpeg: '/usr/bin/ffmpeg' }))
      .toThrow('suite: browser suite skipped but PORTOS_REQUIRE_BROWSER_SUITES is set — Chrome with H.264 probe failed (teardown-failed)');
  });

  posix('reports a codec-less Chrome and a missing executable as absent prerequisites', async () => {
    const codecless = fakeChrome("process.stdout.write('<body>H264:</body>');");
    expect(await probeChromeH264(codecless)).toEqual({ ok: false, cause: 'codec-unavailable' });
    expect(await chromeWithH264(codecless)).toBeNull();
    expect(await chromeWithH264(join(tmpdir(), 'portos-no-such-chrome'))).toBeNull();
    expect(await probeChromeH264(join(tmpdir(), 'portos-no-such-chrome'))).toMatchObject({ ok: false, cause: 'missing-executable' });
    expect(await probeChromeH264(undefined)).toMatchObject({ ok: false, cause: 'missing-executable' });
  });

  posix('distinguishes a probe that never answered from a codec-less one', async () => {
    const silent = fakeChrome('process.exitCode = 0;');
    expect(await probeChromeH264(silent)).toMatchObject({ ok: false, cause: 'no-answer' });
    const crashed = fakeChrome('process.exitCode = 9;');
    expect(await probeChromeH264(crashed)).toMatchObject({ ok: false, cause: 'no-answer', exit: 9 });
  });

  posix('kills a SIGTERM-ignoring hang and its group, and reports the timeout with verified cleanup', async () => {
    const pids = join(mkdtempSync(join(tmpdir(), 'portos-fake-pids-')), 'pids');
    dirs.push(join(pids, '..'));
    const chrome = fakeChrome(`
      const { spawn } = require('node:child_process');
      const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + helper.pid);
      process.stdout.write('H264:probably');
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    `);
    const result = await probeChromeH264(chrome, { timeoutMs: 800, graceMs: 300 });
    expect(result).toMatchObject({ ok: false, cause: 'probe-timeout', cleanupVerified: true });
    expect(describeH264Probe(result)).toContain('Chrome H.264 probe timed out after 1s; child cleanup verified');
    const [parent, helper] = readFileSync(pids, 'utf8').split(' ').map(Number);
    await vi.waitFor(() => {
      expect(pidAlive(parent)).toBe(false);
      expect(pidAlive(helper)).toBe(false);
    }, { timeout: 3000 });
    expect(await chromeWithH264(chrome, { timeoutMs: 800, graceMs: 300 })).toMatchObject({ probeFailure: 'probe-timeout' });
  });

  it('names a probe failure beside missing prerequisites when skipping locally', () => {
    delete process.env.PORTOS_REQUIRE_BROWSER_SUITES;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(browserSuiteCanRun('suite', { 'Chrome with H.264': { probeFailure: 'teardown-failed' }, ffmpeg: null })).toBe(false);
    expect(log).toHaveBeenCalledWith('⏭️ suite: skipping suite — missing ffmpeg; Chrome with H.264 probe failed (teardown-failed)');
  });

  it('fails loudly on probe timeout when CI requires browser suites', () => {
    process.env.PORTOS_REQUIRE_BROWSER_SUITES = '1';
    expect(() => browserSuiteCanRun('suite', { 'Chrome with H.264': { probeFailure: 'probe-timeout' }, ffmpeg: '/usr/bin/ffmpeg' }))
      .toThrow('suite: browser suite skipped but PORTOS_REQUIRE_BROWSER_SUITES is set — Chrome with H.264 probe failed (probe-timeout)');
  });

  posix('supplies shutdown-safe flags for background services and credentials', async () => {
    const argsFile = join(mkdtempSync(join(tmpdir(), 'portos-fake-args-')), 'args.json');
    dirs.push(join(argsFile, '..'));
    const chrome = fakeChrome(`
      require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
      process.stdout.write('<body>H264:probably</body>');
    `);
    const result = await probeChromeH264(chrome);
    expect(result).toEqual({ ok: true, chromePath: chrome });
    const passedArgs = JSON.parse(readFileSync(argsFile, 'utf8'));
    expect(passedArgs).toEqual(expect.arrayContaining([
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-breakpad',
      '--password-store=basic',
      '--use-mock-keychain',
    ]));
    expect(passedArgs.includes('--enable-features=NetworkServiceInProcess2')).toBe(process.platform === 'darwin');
  });

  posix('isolates and cleans up a short-prefix MAC_CHROMIUM_TMPDIR/TMPDIR when PORTOS_TEST_TEMP_ROOT is unset', async () => {
    vi.stubEnv('PORTOS_TEST_TEMP_ROOT', undefined);
    vi.stubEnv('PRIVACY_VAULT_KEY', 'vault');
    const outFile = join(mkdtempSync(join(tmpdir(), 'portos-fake-env-')), 'env.json');
    dirs.push(join(outFile, '..'));
    const chrome = fakeChrome(`
      const { TMPDIR, TMP, TEMP, MAC_CHROMIUM_TMPDIR } = process.env;
      require('node:fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
        env: { TMPDIR, TMP, TEMP, MAC_CHROMIUM_TMPDIR },
        holdsVaultKey: 'PRIVACY_VAULT_KEY' in process.env,
        userDataDir: process.argv.find((arg) => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length),
      }));
      process.stdout.write('<body>H264:probably</body>');
    `);
    const result = await probeChromeH264(chrome);
    expect(result).toEqual({ ok: true, chromePath: chrome });
    const { env, holdsVaultKey, userDataDir } = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(holdsVaultKey).toBe(false);
    expect(basename(env.MAC_CHROMIUM_TMPDIR)).toMatch(/^ph2-/);
    for (const key of ['TMPDIR', 'TMP', 'TEMP', 'MAC_CHROMIUM_TMPDIR']) {
      expect(env[key]).toBe(env.MAC_CHROMIUM_TMPDIR);
    }
    expect(existsSync(env.MAC_CHROMIUM_TMPDIR)).toBe(false);
    expect(existsSync(userDataDir)).toBe(false);
  });

  posix('inherits the existing Vitest temp root without nesting ph2- when PORTOS_TEST_TEMP_ROOT is set', async () => {
    expect(process.env.PORTOS_TEST_TEMP_ROOT).toBeTruthy();
    const outFile = join(mkdtempSync(join(tmpdir(), 'portos-fake-env-')), 'env.json');
    dirs.push(join(outFile, '..'));
    const chrome = fakeChrome(`
      const { TMPDIR, MAC_CHROMIUM_TMPDIR } = process.env;
      require('node:fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ TMPDIR, MAC_CHROMIUM_TMPDIR }));
      process.stdout.write('<body>H264:probably</body>');
    `);
    const result = await probeChromeH264(chrome);
    expect(result).toEqual({ ok: true, chromePath: chrome });
    const env = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(env.TMPDIR).toBe(process.env.TMPDIR);
    expect(env.MAC_CHROMIUM_TMPDIR).toBe(process.env.MAC_CHROMIUM_TMPDIR);
    expect(basename(env.TMPDIR)).not.toMatch(/^ph2-/);
    expect(existsSync(process.env.PORTOS_TEST_TEMP_ROOT)).toBe(true);
  });
});

