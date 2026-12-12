// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
const cleanupDelay = vi.hoisted(() => ({ enabled: false, target: null, started: null, release: null }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, rm: async (...args) => {
    if (cleanupDelay.enabled && args[0] === cleanupDelay.target) {
      cleanupDelay.started();
      await new Promise(resolve => { cleanupDelay.release = resolve; });
    }
    return actual.rm(...args);
  } };
});
import { EventEmitter } from 'node:events';
import { get as httpGet } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer as createViteServer } from 'vite';
import { _observeOwnedBrowserLaunch, startBrowserFixture } from './browserFixture.js';
import { SERVED_FILES_ENV, SERVED_FILES_VERSION, servedFilesRecorder } from '../../../scripts/lib/browserServedFiles.js';

const PHASE_MS = { vite: 50, chromium: 50, warmup: 50, cleanup: 50 };
const SCOPED = { optimizeDeps: { entries: ['src/Example.jsx'] } };

const fakeVite = () => {
  const server = { listen: vi.fn(async () => {}), close: vi.fn(async () => {}),
    resolvedUrls: { local: ['http://127.0.0.1:1/'] } };
  return { server, createServer: vi.fn(async () => server) };
};
const fakeBrowser = (page) => ({ close: vi.fn(async () => {}), newPage: vi.fn(async () => page) });
// A process-backed launch: a Playwright browser server owning `child`, and
// the client browser `connect` hands the suite. By default a graceful close
// exits the child; `close`/`kill` replace that server's own steps.
const profiles = [];
const ownedServer = ({ close, kill } = {}) => {
  const profile = mkdtempSync(join(tmpdir(), 'playwright_chromiumdev_profile-'));
  profiles.push(profile);
  const clearProfile = () => rmSync(profile, { recursive: true, force: true });
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null,
    spawnargs: ['example-chrome', `--user-data-dir=${profile}`] });
  const server = { process: () => child, wsEndpoint: () => 'ws://127.0.0.1:1/owned',
    close: vi.fn(close ?? (async () => { child.exitCode = 0; clearProfile(); })),
    kill: vi.fn(kill ?? (async () => { child.signalCode = 'SIGKILL'; clearProfile(); })) };
  return { child, server, profile, clearProfile };
};
const ownedChromium = (server, browser = fakeBrowser()) => ({
  launchServer: vi.fn(async () => server), connect: vi.fn(async () => browser),
});
const stalls = () => new Promise(() => {});
// Each launch attempt's observation reports which attempt it described and
// when it was taken, so a test can prove the facts came from before the kill.
const fakeObserver = () => {
  const samples = [];
  const observeLaunch = vi.fn(() => {
    const attempt = observeLaunch.mock.calls.length;
    return () => { samples.push(attempt); return `state-${attempt}`; };
  });
  return { observeLaunch, samples };
};
const summaryDirs = [];
const stubStepSummary = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fixture-summary-'));
  summaryDirs.push(dir);
  const file = join(dir, 'summary.md');
  vi.stubEnv('GITHUB_STEP_SUMMARY', file);
  return { read: () => (existsSync(file) ? readFileSync(file, 'utf8') : '') };
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  cleanupDelay.enabled = false;
  cleanupDelay.target = null;
  cleanupDelay.started = null;
  cleanupDelay.release = null;
  for (const dir of [...summaryDirs.splice(0), ...profiles.splice(0)]) rmSync(dir, { recursive: true, force: true });
});

describe('startBrowserFixture', () => {
  it.each([{ chromiumSandbox: false }, { args: ['--no-sandbox'] }, { args: ['--disable-seccomp-filter-sandbox'] }])(
    'rejects an attempt to disable the browser sandbox before starting resources', async launchOptions => {
      const { createServer } = fakeVite();
      const chromium = { launch: vi.fn() };
      await expect(startBrowserFixture({ name: 'example', createServer, viteConfig: () => SCOPED, chromium, launchOptions }))
        .rejects.toThrow('Chromium sandbox cannot be disabled');
      expect(createServer).not.toHaveBeenCalled();
      expect(chromium.launch).not.toHaveBeenCalled();
    }
  );

  it('retries a stalled Chromium launch once, then names the phase, reports both attempts\' facts and closes every browser that arrives late', async () => {
    // Real deadlines, sampled 2ms before each one, would race a loaded runner.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const summary = stubStepSummary();
    const { server, createServer } = fakeVite();
    const late = [fakeBrowser(), fakeBrowser()];
    const arrive = [];
    const chromium = { launch: vi.fn(() => new Promise(resolve => {
      const browser = late[arrive.length];
      arrive.push(() => resolve(browser));
    })) };
    const { observeLaunch, samples } = fakeObserver();
    let temp;
    const viteConfig = vi.fn(dir => { temp = dir; return SCOPED; });

    const failing = startBrowserFixture({ name: 'example', createServer, viteConfig, chromium, phaseMs: PHASE_MS, observeLaunch })
      .catch(caught => caught);
    // Not vi.waitFor: under fake timers it advances them on every check.
    while (!chromium.launch.mock.calls.length) await new Promise(resolve => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(22);
    expect(samples).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    // Sampled while the first launch was still pending, before its deadline.
    expect(samples).toEqual([1]);
    await vi.advanceTimersByTimeAsync(2);
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(25);
    vi.useRealTimers();
    const error = await failing;

    expect(error.message).toMatch(/^example startup failed during Chromium launch: timed out after 50ms \(retried after a first attempt timed out after 25ms\) \(completed: Vite server start \d+ms; cleaned up; launch facts: attempt 1 at 23ms: state-1; attempt 2 at 23ms: state-2\)$/);
    expect(summary.read()).toBe(`- ❌ ${error.message}\n`);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(existsSync(temp)).toBe(false);
    // Each attempt is a fresh process whose own launch timeout kills it.
    expect(chromium.launch.mock.calls.map(([options]) => options.timeout)).toEqual([25, 25]);
    expect(chromium.launch.mock.calls[1][0]).toMatchObject({ chromiumSandbox: true, env: { TMPDIR: temp } });

    arrive[1]();
    arrive[0]();
    await vi.waitFor(() => {
      expect(late[0].close).toHaveBeenCalledTimes(1);
      expect(late[1].close).toHaveBeenCalledTimes(1);
    });
  });

  it('serves a static page: file watching and HMR stay off so unrelated edits cannot remount it (#12230)', async () => {
    const { createServer } = fakeVite();
    const chromium = { launch: vi.fn().mockResolvedValue(fakeBrowser()) };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const fixture = await startBrowserFixture({ name: 'example', createServer, chromium, phaseMs: PHASE_MS,
      viteConfig: () => ({ ...SCOPED, server: { host: '127.0.0.1', port: 0 } }) });
    expect(createServer.mock.calls[0][0].server).toEqual({ host: '127.0.0.1', port: 0, watch: null, hmr: false });
    await fixture.close();
  });

  it('uses the retried launch and closes the first one when it arrives late', async () => {
    const { server, createServer } = fakeVite();
    const stalled = fakeBrowser();
    const retried = fakeBrowser();
    let arrive;
    const chromium = { launch: vi.fn()
      .mockReturnValueOnce(new Promise(resolve => { arrive = () => resolve(stalled); }))
      .mockResolvedValueOnce(retried) };
    const { observeLaunch, samples } = fakeObserver();
    const summary = stubStepSummary();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const fixture = await startBrowserFixture({ name: 'example', createServer, viteConfig: () => SCOPED, chromium,
      phaseMs: { ...PHASE_MS, chromium: 2000 }, observeLaunch });

    expect(fixture.browser).toBe(retried);
    // The recovered stall keeps its facts; the retry settled before sampling.
    const ready = /^🧪 example browser fixture ready \(Vite server start \d+ms, Chromium launch \d+ms \(retried after a first attempt timed out after 1000ms\); launch facts: attempt 1 at 900ms: state-1\)$/;
    expect(log).toHaveBeenCalledWith(expect.stringMatching(ready));
    expect(samples).toEqual([1]);
    // Vitest's CI silent mode drops that console line; the step summary keeps it.
    expect(summary.read()).toMatch(new RegExp(`^- ${ready.source.slice(1, -1)}\\n$`));
    log.mockRestore();
    arrive();
    await vi.waitFor(() => expect(stalled.close).toHaveBeenCalledTimes(1));

    await fixture.close();
    expect(retried.close).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(existsSync(fixture.temp)).toBe(false);
  });

  it('names a stalled Vite start and never listens on a server that arrives late', async () => {
    const { server } = fakeVite();
    let arrive;
    let fixtureTemp;
    let viteStarted;
    const viteIsStarting = new Promise(resolve => { viteStarted = resolve; });
    const createServer = vi.fn(() => { viteStarted(); return new Promise(resolve => { arrive = () => resolve(server); }); });
    const chromium = { launch: vi.fn() };
    const cleanupMs = 1000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let cleanupStarted;
    const cleanupIsRunning = new Promise(resolve => { cleanupStarted = resolve; });
    cleanupDelay.started = cleanupStarted;
    cleanupDelay.target = null;
    cleanupDelay.enabled = true;

    const started = startBrowserFixture({ name: 'example', createServer, viteConfig: temp => { fixtureTemp = temp; cleanupDelay.target = temp; return SCOPED; }, chromium,
      phaseMs: { ...PHASE_MS, cleanup: cleanupMs } }).catch(caught => caught);
    await viteIsStarting;
    await vi.advanceTimersByTimeAsync(PHASE_MS.vite);
    await cleanupIsRunning;
    await vi.advanceTimersByTimeAsync(PHASE_MS.cleanup + 1);
    expect(existsSync(fixtureTemp)).toBe(true);
    cleanupDelay.release();
    cleanupDelay.enabled = false;
    vi.useRealTimers();
    const error = await started;

    expect(error.message).toMatch(/^example startup failed during Vite server start: timed out after 50ms \(completed: none; cleaned up\)$/);
    expect(chromium.launch).not.toHaveBeenCalled();
    expect(existsSync(fixtureTemp)).toBe(false);

    arrive();
    await vi.waitFor(() => expect(server.close).toHaveBeenCalledTimes(1));
    expect(server.listen).not.toHaveBeenCalled();
  });

  it('closes the launched browser\'s own server and Vite when the warmup page fails', async () => {
    const { server, createServer } = fakeVite();
    const page = { close: vi.fn(async () => {}) };
    const browser = fakeBrowser(page);
    const owned = ownedServer();
    const chromium = ownedChromium(owned.server, browser);
    const cause = new Error('net::ERR_CONNECTION_REFUSED');

    const { observeLaunch, samples } = fakeObserver();

    const error = await startBrowserFixture({ name: 'example', createServer, viteConfig: () => SCOPED, chromium,
      phaseMs: PHASE_MS, observeLaunch, warmup: async () => { throw cause; } }).catch(caught => caught);

    // A launch that settled in time carries no launch facts.
    expect(error.message).toMatch(/during first page warmup: net::ERR_CONNECTION_REFUSED \(completed: Vite server start \d+ms, Chromium launch \d+ms; cleaned up\)$/);
    expect(samples).toEqual([]);
    expect(error.cause).toBe(cause);
    expect(page.close).toHaveBeenCalledTimes(1);
    expect(chromium.connect).toHaveBeenCalledWith('ws://127.0.0.1:1/owned', { timeout: 25 });
    // A graceful close that exits the child needs no kill.
    expect(owned.server.close).toHaveBeenCalledTimes(1);
    expect(owned.child.exitCode).toBe(0);
    expect(owned.server.kill).not.toHaveBeenCalled();
    expect(server.close).toHaveBeenCalledTimes(1);
  });

  it('kills an owned browser whose graceful close stalls, inside the cleanup budget, once it has an exit status', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { server, createServer } = fakeVite();
    const owned = ownedServer({ close: stalls });
    const chromium = ownedChromium(owned.server);
    const fixture = await startBrowserFixture({ name: 'example', createServer, viteConfig: () => SCOPED, chromium, phaseMs: PHASE_MS });
    expect(chromium.launchServer).toHaveBeenCalledWith(expect.objectContaining({ chromiumSandbox: true, env: expect.objectContaining({ TMPDIR: fixture.temp, MAC_CHROMIUM_TMPDIR: fixture.temp }) }));

    let settled = false;
    const closing = fixture.close().finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(14);
    expect(owned.server.kill).not.toHaveBeenCalled();
    // 30% of the budget is the graceful close's; the kill and its exit fit in the rest.
    await vi.advanceTimersByTimeAsync(1);
    await closing;

    expect(settled).toBe(true);
    expect(owned.server.kill).toHaveBeenCalledTimes(1);
    expect(owned.child.signalCode).toBe('SIGKILL');
    expect(existsSync(owned.profile)).toBe(false);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(existsSync(fixture.temp)).toBe(false);
  });

  it('keeps a reap without an exit status a failure — a kill that returns proves nothing', async () => {
    const { createServer } = fakeVite();
    const owned = ownedServer({ close: stalls, kill: async () => {} });
    const fixture = await startBrowserFixture({ name: 'example', createServer, viteConfig: () => SCOPED,
      chromium: ownedChromium(owned.server), phaseMs: PHASE_MS });

    const error = await fixture.close().catch(caught => caught);

    expect(error.message).toMatch(/^browser close stalled after 15ms, then its kill returned without an exit status; cleanup phases:/);
    expect(error.message).toContain('killPromise=fulfilled profile=present');
    expect(owned.server.kill).toHaveBeenCalledTimes(1);
    expect(existsSync(fixture.temp)).toBe(false);
  });

  it.each(['exit', 'child-close', 'playwright-cleanup'])(
    'distinguishes a stalled %s boundary without accepting unconfirmed cleanup', async boundary => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const summary = stubStepSummary();
      const { createServer } = fakeVite();
      const owned = ownedServer({ close: stalls, kill: stalls });
      const pipe = { destroyed: false, closed: false, destroy: vi.fn(() => { pipe.destroyed = true; }) };
      owned.child.stdio = [null, pipe];
      owned.child.stdout = pipe;
      const fixture = await startBrowserFixture({ name: 'example', createServer, viteConfig: () => SCOPED,
        chromium: ownedChromium(owned.server), phaseMs: PHASE_MS });
      const closing = fixture.close().catch(error => error);
      await vi.advanceTimersByTimeAsync(15);
      expect(pipe.destroy).not.toHaveBeenCalled();
      if (boundary !== 'exit') {
        owned.child.exitCode = 0;
        owned.child.emit('exit', 0, null);
      }
      if (boundary === 'playwright-cleanup') {
        pipe.closed = true;
        owned.child.emit('close', 0, null);
      }
      await vi.advanceTimersByTimeAsync(30);
      const error = await closing;
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('close elapsed=15ms owner=retained exit=unconfirmed');
      expect(error.message).toContain(`kill elapsed=30ms owner=retained exit=${boundary === 'exit' ? 'unconfirmed' : 'confirmed'}`);
      expect(error.message).toContain(`childClose=${boundary === 'playwright-cleanup' ? 'observed' : 'unobserved'} pipes=1/${boundary === 'exit' ? 0 : 1}-destroyed/${boundary === 'playwright-cleanup' ? 1 : 0}-closed`);
      expect(error.message).toContain('closePromise=pending killPromise=pending profile=present');
      expect(error.message).not.toContain(owned.profile);
      expect(existsSync(owned.profile)).toBe(true);
      expect(pipe.destroy).toHaveBeenCalledTimes(boundary === 'exit' ? 0 : 1);
      expect(owned.child.eventNames()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      expect(summary.read()).toContain(error.message);
    },
  );

  it.each(['present', 'unavailable'])('rejects fulfilled Playwright cleanup with profile %s despite exit', async state => {
    const { createServer } = fakeVite();
    const owned = ownedServer();
    // Playwright logs directory-removal errors but fulfills its cleanup promise.
    owned.server.close.mockImplementation(async () => { owned.child.exitCode = 0; });
    owned.server.kill.mockImplementation(async () => {});
    if (state === 'unavailable') owned.child.spawnargs.push('--user-data-dir=/unowned-profile');
    const fixture = await startBrowserFixture({ name: 'example', createServer, viteConfig: () => SCOPED,
      chromium: ownedChromium(owned.server), phaseMs: PHASE_MS });
    const error = await fixture.close().catch(caught => caught);
    expect(error.message).toContain('returned without confirmed profile removal');
    expect(error.message).toContain(`closePromise=fulfilled killPromise=fulfilled profile=${state}`);
    expect(error.message).not.toContain(owned.profile);
    expect(existsSync(owned.profile)).toBe(true);
  });

  it('reaps owned browsers that arrive after startup gave up with the same bounded cleanup, and reports one it cannot', async () => {
    // The reap's two steps share one budget with the backstop deadline around
    // it; real timers would race them on a loaded runner.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { createServer } = fakeVite();
    const reaped = ownedServer({ close: stalls });
    const unreaped = ownedServer({ close: stalls, kill: stalls });
    const arrive = [];
    const chromium = {
      launchServer: vi.fn(() => new Promise(resolve => { arrive.push(resolve); })),
      connect: vi.fn(),
    };
    const failureLine = vi.spyOn(console, 'error').mockImplementation(() => {});
    let error;
    const failing = startBrowserFixture({ name: 'example', createServer, viteConfig: () => SCOPED, chromium,
      phaseMs: PHASE_MS, observeLaunch: () => () => 'sampled' }).catch((caught) => { error = caught; });

    while (!chromium.launchServer.mock.calls.length) await new Promise(resolve => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(50);
    // Startup cleanup removes the temp dir with real I/O.
    while (!error) await new Promise(resolve => setImmediate(resolve));
    await failing;
    expect(error.message).toMatch(/^example startup failed during Chromium launch: timed out after 50ms/);

    arrive[0](reaped.server);
    arrive[1](unreaped.server);
    await vi.advanceTimersByTimeAsync(15);
    // Both graceful closes stalled for their share of the budget.
    expect(reaped.server.kill).toHaveBeenCalledTimes(1);
    expect(reaped.child.signalCode).toBe('SIGKILL');
    expect(failureLine).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30);
    expect(failureLine).toHaveBeenCalledWith(expect.stringContaining('❌ example browser fixture could not close a late browser: '
      + 'browser close stalled after 15ms, then its kill stalled after 30ms (no exit status); cleanup phases:'));
    // An abandoned launch is never connected to.
    expect(chromium.connect).not.toHaveBeenCalled();
    failureLine.mockRestore();
  });

  it('only ever close()s an attached `{ launch }` adapter — a stalled one rejects naming it, never terminates it, and Vite and the temp dir still go', async () => {
    const { server, createServer } = fakeVite();
    const browser = fakeBrowser();
    browser.close = vi.fn(stalls);
    const chromium = { launch: vi.fn(async () => browser) };
    const signal = vi.spyOn(process, 'kill');
    const fixture = await startBrowserFixture({ name: 'example', createServer, viteConfig: () => SCOPED, chromium, phaseMs: PHASE_MS });
    expect(existsSync(fixture.temp)).toBe(true);

    const error = await fixture.close().catch(caught => caught);

    expect(error.message).toBe('browser close stalled after 50ms');
    expect(signal).not.toHaveBeenCalled();
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(existsSync(fixture.temp)).toBe(false);
    signal.mockRestore();
  });
});

// #17616: the test memo narrows a fixture's root to what its Vite server served.
describe('served-file recording', () => {
  const temps = [];
  afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const tempDir = (prefix) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); temps.push(dir); return dir; };
  const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

  it('notes every module a real Vite server transforms, /@fs/ files and public assets, and nothing it never served', async () => {
    const root = tempDir('served-root-');
    const outside = tempDir('served-outside-');
    write(join(root, 'src/App.jsx'), "import './App.css';\nexport const App = 1;\n");
    write(join(root, 'src/App.css'), '.app { color: red; }\n');
    write(join(root, 'src/Unrelated.jsx'), 'export const Unrelated = 1;\n');
    write(join(root, 'public/logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    write(join(outside, 'shared.js'), 'export const shared = 1;\n');
    const recorder = servedFilesRecorder({ root, publicDir: join(root, 'public') });
    const vite = await createViteServer({ configFile: false, root, logLevel: 'silent', cacheDir: join(root, '.vite-cache'),
      optimizeDeps: { noDiscovery: true }, plugins: [recorder.plugin],
      server: { host: '127.0.0.1', port: 0, watch: null, hmr: false, fs: { strict: false } } });
    try {
      await vite.listen();
      const origin = vite.resolvedUrls.local[0];
      for (const path of ['src/App.jsx', 'src/App.css', 'logo.svg', `@fs${outside}/shared.js`, 'no-such-route']) {
        await new Promise((done, fail) => httpGet(`${origin}${path}`, (res) => { res.resume(); res.on('end', done); }).on('error', fail));
      }
    } finally {
      await vite.close();
    }
    expect([...recorder.files]).toEqual(expect.arrayContaining([
      join(root, 'src/App.jsx'), join(root, 'src/App.css'), join(root, 'public/logo.svg'), join(outside, 'shared.js'),
    ]));
    expect([...recorder.files]).not.toContain(join(root, 'src/Unrelated.jsx'));
    expect([...recorder.files].every((path) => !path.includes('?') && !path.includes('\0'))).toBe(true);
  });

  it('adds the recorder and writes one record on close only when the memo runner names a directory', async () => {
    const dir = tempDir('served-records-');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const start = (env, testFile = '/repo/client/src/A.browser.test.js') => {
      const { createServer } = fakeVite();
      const chromium = { launch: vi.fn().mockResolvedValue(fakeBrowser()) };
      return startBrowserFixture({ name: 'example', createServer, chromium, phaseMs: PHASE_MS, env, testFile,
        viteConfig: () => ({ ...SCOPED, root: '/repo/client', plugins: ['own'] }) }).then((fixture) => ({ fixture, createServer }));
    };
    const off = await start({});
    expect(off.createServer.mock.calls[0][0].plugins).toEqual(['own']);
    await off.fixture.close();
    const noTest = await start({ [SERVED_FILES_ENV]: dir }, null);
    expect(noTest.createServer.mock.calls[0][0].plugins).toEqual(['own']);
    await noTest.fixture.close();
    expect(readdirSync(dir)).toEqual([]);

    const on = await start({ [SERVED_FILES_ENV]: dir });
    const plugins = on.createServer.mock.calls[0][0].plugins;
    // The fixture's own plugin option is nested as given, for Vite to flatten.
    expect(plugins[0]).toEqual(['own']);
    plugins[1].load('/repo/client/src/A.jsx?import');
    plugins[1].transform('', '\0virtual:fixture');
    await on.fixture.close();
    const [record] = readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')));
    expect(record).toEqual({ version: SERVED_FILES_VERSION, test: '/repo/client/src/A.browser.test.js', root: '/repo/client', files: ['/repo/client/src/A.jsx'] });
  });
});

describe('_observeOwnedBrowserLaunch', () => {
  const procStat = (pid, { name = 'chrome', parent = 42, started = 100 } = {}) =>
    `${pid} (${name}) S ${parent} 42 42 ${Array(15).fill(0).join(' ')} ${started}`;
  // Open handles retain the process identity even when the numeric PID changes.
  const fakeProc = (state) => ({
    list: (path) => {
      if (path !== '/proc/42/task') throw new Error(`unexpected ${path}`);
      return state.tids ?? ['42', '43', 'not-a-thread'];
    },
    read: vi.fn((path) => {
      if (state.unreadable) throw new Error('ENOENT');
      const thread = path.match(/^\/proc\/42\/task\/(\d+)\/children$/);
      if (thread) {
        if (thread[1] === state.unreadableThread) throw new Error('EACCES');
        return `${state.children[thread[1]] ?? ''} `;
      }
      throw new Error(`unexpected unanchored read: ${path}`);
    }),
    open: vi.fn((pid) => {
      const record = state.records[pid];
      if (!record) throw new Error('ENOENT');
      const read = vi.fn(suffix => {
        if (record.exited) throw new Error('ENOENT');
        if (suffix === 'stat') return procStat(pid, record);
        if (suffix === 'wchan') return 'folio_wait_bit_common';
        throw new Error('unavailable');
      });
      const handle = { read, list: vi.fn(() => []), close: vi.fn() };
      state.handles.push(handle);
      return handle;
    }),
  });
  const procState = () => ({ children: {}, records: {}, handles: [] });

  it('describes only the new owned browser and anchors every child read until the sample closes', () => {
    const state = { ...procState(), children: { 42: '1100 1200' },
      records: { 1100: {}, 1200: { name: 'esbuild' }, 1300: {}, 1400: { name: 'node' } } };
    const processFacts = vi.fn((proc, options) => {
      expect(proc).toEqual({ pid: 1300, exitCode: null, signalCode: null });
      expect(options.read('/proc/1300/wchan')).toBe('folio_wait_bit_common');
      expect(options.threads('/proc/1300/task')).toEqual([]);
      return 'os=linux child=uninterruptible';
    });
    const sample = _observeOwnedBrowserLaunch({ platform: 'linux', workerPid: 42, processFacts, ...fakeProc(state) });
    state.children = { 42: '1100 1200', 43: '1300 1400' };

    expect(sample()).toBe('browserChildren=1 os=linux child=uninterruptible');
    expect(processFacts).toHaveBeenCalledOnce();
    expect(state.handles.every(handle => handle.close.mock.calls.length === 1)).toBe(true);

    processFacts.mockClear();
    state.children = { 42: '1100', 43: '1300 1500' };
    state.records[1500] = { name: 'headless_shell' };
    expect(sample()).toBe('browserChildren=2');
    state.children = { 42: '1100' };
    expect(sample()).toBe('browserChildren=0');
    expect(processFacts).not.toHaveBeenCalled();
  });

  it.each(['foreign-parent', 'recycled-before-sample', 'reaped-during-sample'])(
    'does not follow an unowned or recycled PID: %s', (race) => {
      const state = procState();
      const access = fakeProc(state);
      const processFacts = vi.fn((_proc, { read }) => {
        // The replacement has the same numeric PID, but the open proc handle
        // must still refer to the now-dead original process.
        state.records[1300].exited = true;
        state.records[1300] = { parent: 999, started: 101 };
        expect(() => read('/proc/1300/wchan')).toThrow('ENOENT');
        return 'os=linux child=unavailable';
      });
      const sample = _observeOwnedBrowserLaunch({ platform: 'linux', workerPid: 42, processFacts, ...access });
      state.children = { 43: '1300' };
      state.records[1300] = race === 'foreign-parent' ? { parent: 999 } : {};
      if (race === 'recycled-before-sample') {
        const originalOpen = access.open.getMockImplementation();
        access.open.mockImplementation(pid => {
          if (access.open.mock.calls.length === 2) state.records[pid] = { started: 101 };
          return originalOpen(pid);
        });
      }
      expect(sample()).toBe(race === 'reaped-during-sample'
        ? 'browserChildren=1 os=linux child=unavailable' : 'browserChildren=unavailable');
      expect(processFacts).toHaveBeenCalledTimes(race === 'reaped-during-sample' ? 1 : 0);
      expect(state.handles.every(handle => handle.close.mock.calls.length === 1)).toBe(true);
    },
  );

  it.each(['all-unreadable', 'one-unreadable', 'thread-limit', 'child-limit', 'byte-limit', 'missing-child'])(
    'fails closed on an incomplete census: %s', (failure) => {
      const state = procState();
      const processFacts = vi.fn();
      const access = fakeProc(state);
      const sample = _observeOwnedBrowserLaunch({ platform: 'linux', workerPid: 42, processFacts, ...access });
      if (failure === 'all-unreadable') state.unreadable = true;
      if (failure === 'one-unreadable') state.unreadableThread = '43';
      if (failure === 'thread-limit') state.tids = Array.from({ length: 65 }, (_, i) => String(42 + i));
      if (failure === 'child-limit') state.children = { 42: Array.from({ length: 257 }, (_, i) => String(1000 + i)).join(' ') };
      if (failure === 'byte-limit') state.children = { 42: ' '.repeat(4097) };
      if (failure === 'missing-child') state.children = { 42: '1300' };
      expect(sample()).toBe('browserChildren=unavailable');
      expect(processFacts).not.toHaveBeenCalled();
      expect(access.open.mock.calls.length).toBeLessThanOrEqual(256);
    },
  );

  it('keeps an unavailable baseline unavailable and avoids proc reads on unsupported platforms', () => {
    const state = { ...procState(), unreadable: true };
    const sample = _observeOwnedBrowserLaunch({ platform: 'linux', workerPid: 42, ...fakeProc(state) });
    state.unreadable = false;
    expect(sample()).toBe('browserChildren=unavailable');
    expect(_observeOwnedBrowserLaunch({ platform: 'darwin' })()).toBe('os=unsupported');
  });
});
