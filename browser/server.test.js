import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir as makeDir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyDownloadDirPreference, createChromeLauncher } from './chromeLaunch.js';
import { createBrowserSupervisor, ensureDirectory, shouldStartSupervisor } from './server.js';
import { createBrowserHealthServer } from './healthServer.js';

const SERVER_MODULE_URL = new URL('./server.js', import.meta.url).href;
const SERVER_PATH = fileURLToPath(SERVER_MODULE_URL);

const LAUNCH_POLL_MS = 500;
const PROFILE_ERROR = 'Chrome profile setup failed (headless=true, profile=configured, download=configured, code=EACCES)';
const CONFIGURED_LOCATIONS = {
  userDataDir: '/Users/example-user/ChromeProfile',
  downloadDir: '/Users/example-user/DownloadsOverride',
  chromePath: '/Users/example-user/bin/chrome',
};
const CDP_UP = { webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/fixture' };
const BROWSER_CLOSE_FRAME = JSON.stringify({ id: 999, method: 'Browser.close' });

function fakeChild() {
  const child = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

// Opens only when a test (or `autoOpen`) says so, and records what it is sent.
function createFakeWebSocket({ autoOpen = false } = {}) {
  const sockets = [];
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.send = vi.fn();
      this.close = vi.fn(() => { this.dispatchEvent(new Event('close')); });
      sockets.push(this);
      if (autoOpen) queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
  }
  return { FakeWebSocket, sockets };
}

/** Shut down on a fake clock, so CDP close timers cost no wall-clock time. */
async function shutdownOnFakeClock(supervisor) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const closing = supervisor.shutdown();
    await vi.advanceTimersByTimeAsync(2000);
    await closing;
  } finally {
    vi.useRealTimers();
  }
}

function createSleeper() {
  const pending = [];
  return {
    pending,
    sleep(ms) {
      return new Promise((resolve) => { pending.push({ ms, resolve }); });
    },
  };
}

async function waitForSleep(sleeper) {
  const start = Date.now();
  while (sleeper.pending.length === 0) {
    if (Date.now() - start > 2000) throw new Error('supervise loop did not reach a sleep');
    await new Promise((resolve) => setImmediate(resolve));
  }
  return sleeper.pending[0].ms;
}

/** Release Chrome's 500ms launch polls and stop on the supervise wait. */
async function advanceToSuperviseSleep(sleeper) {
  let ms = await waitForSleep(sleeper);
  while (ms === LAUNCH_POLL_MS) {
    sleeper.pending.shift().resolve();
    ms = await waitForSleep(sleeper);
  }
  return ms;
}

function releasePending(sleeper) {
  const item = sleeper.pending.shift();
  if (!item) throw new Error('no pending sleep to release');
  item.resolve();
}

async function readHealth(port) {
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  return { statusCode: response.status, body: await response.json() };
}

describe('browser supervisor entry', () => {
  it('starts for a direct node launch and for PM2 fork mode, and not for an import', () => {
    const container = '/opt/example/ProcessContainerFork.js';
    expect(shouldStartSupervisor(SERVER_MODULE_URL, {}, SERVER_PATH)).toBe(true);
    expect(shouldStartSupervisor(SERVER_MODULE_URL, { pm_exec_path: SERVER_PATH }, container)).toBe(true);
    expect(shouldStartSupervisor(SERVER_MODULE_URL, {}, container)).toBe(false);
    expect(shouldStartSupervisor(SERVER_MODULE_URL, { pm_exec_path: '/opt/example/other.js' }, container)).toBe(false);
    expect(shouldStartSupervisor(SERVER_MODULE_URL, { pm_exec_path: '' }, container)).toBe(false);
  });

  it('exits non-zero when PM2 names this file and the health port is already taken', async () => {
    const blocker = createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = blocker.address().port;
    try {
      const child = spawn(process.execPath, [
        '--input-type=module',
        '--eval',
        `await import(${JSON.stringify(SERVER_MODULE_URL)})`,
      ], {
        env: {
          ...process.env,
          PORT: String(port),
          pm_exec_path: SERVER_PATH,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve({ code: 'timeout', stderr: '' });
        }, 5000);
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve({ code, stderr });
        });
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('Browser supervisor failed');
      expect(result.stderr).not.toMatch(/\/Users\/|\/home\//);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});

describe('browser Chrome supervise loop', () => {
  let logSpy;
  let errorSpy;
  let warnSpy;
  let current;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (current) {
      await shutdownOnFakeClock(current.supervisor);
      await current.done;
    }
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    current = null;
  });

  function start({
    checkCdp, mkdir, ensureDirectory, bindSignals = false, platform = 'linux',
    config = { headless: true, ...CONFIGURED_LOCATIONS },
    applyDownloadDirPreference = async () => false,
  }) {
    const sleeper = createSleeper();
    const spawn = vi.fn(() => fakeChild());
    const { FakeWebSocket, sockets } = createFakeWebSocket({ autoOpen: true });
    let loopError = null;
    const supervisor = createBrowserSupervisor({
      checkCdp,
      spawn,
      mkdir,
      ensureDirectory,
      sleep: sleeper.sleep,
      loadConfig: async () => config,
      applyDownloadDirPreference,
      platform,
      healthPort: 0,
      WebSocket: FakeWebSocket,
      bindSignals,
    });
    const done = supervisor.main().catch((err) => { loopError = err; });
    current = {
      supervisor,
      sleeper,
      spawn,
      sockets,
      done,
      get loopError() { return loopError; },
    };
    return current;
  }

  it.each([
    ['directly', {}, CONFIGURED_LOCATIONS.chromePath],
    ['through LaunchServices', { platform: 'darwin', config: { ...CONFIGURED_LOCATIONS, headless: false } }, '/usr/bin/open'],
  ])('starts Chrome %s in the time zone of the system, not in that of the Node process', async (_how, options, command) => {
    vi.stubEnv('TZ', 'UTC');
    vi.stubEnv('PATH', '/example/bin');
    // Chrome runs untrusted pages, so server-held secrets must not reach it.
    vi.stubEnv('OPENAI_API_KEY', 'sk-example-not-real');
    vi.stubEnv('PGPASSWORD', 'example-password');
    vi.stubEnv('PRIVACY_VAULT_KEY', 'example-vault-key');
    vi.stubEnv('PORTOS_API_TOKEN', 'example-token');
    let cdpUp = false;
    const session = start({ checkCdp: async () => (cdpUp ? CDP_UP : null), mkdir: async () => {}, ensureDirectory: async () => {}, ...options });
    expect(await waitForSleep(session.sleeper)).toBe(LAUNCH_POLL_MS);
    vi.unstubAllEnvs();
    cdpUp = true;
    releasePending(session.sleeper);
    await advanceToSuperviseSleep(session.sleeper);
    const [spawned, , { env }] = session.spawn.mock.calls[0];
    expect(spawned).toBe(command);
    expect(env).toMatchObject({ PATH: '/example/bin' });
    expect(env).not.toHaveProperty('TZ');
    for (const secret of ['OPENAI_API_KEY', 'PGPASSWORD', 'PRIVACY_VAULT_KEY', 'PORTOS_API_TOKEN']) {
      expect(env, secret).not.toHaveProperty(secret);
    }
  });

  it('relaunches within the backoff window after CDP drops and reopens the keep-alive', async () => {
    let cdpUp = true;
    const session = start({
      checkCdp: async () => (cdpUp ? CDP_UP : null),
      mkdir: async () => {},
    });
    await session.supervisor.ready;
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    expect(session.spawn).not.toHaveBeenCalled();
    const socketsAfterBoot = session.sockets.length;
    expect(socketsAfterBoot).toBeGreaterThan(0);

    cdpUp = false;
    releasePending(session.sleeper);
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    expect(session.spawn).not.toHaveBeenCalled();

    releasePending(session.sleeper);
    expect(await waitForSleep(session.sleeper)).toBe(LAUNCH_POLL_MS);
    expect(session.spawn).toHaveBeenCalledTimes(1);
    expect(session.spawn.mock.calls[0][0]).toBe(CONFIGURED_LOCATIONS.chromePath);
    expect(session.spawn.mock.calls[0][2]).toMatchObject({ stdio: 'ignore' });
    expect(logSpy).toHaveBeenCalledWith('🔁 Relaunching Chrome (attempt 1)');

    cdpUp = true;
    releasePending(session.sleeper);
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    expect(session.sockets.length).toBeGreaterThan(socketsAfterBoot);
    expect(session.sockets.at(-1).url).toBe(CDP_UP.webSocketDebuggerUrl);
    expect(logSpy).toHaveBeenCalledWith('✅ Chrome CDP recovered');
    expect(session.loopError).toBeNull();
  });

  it.each(['recover', 'shutdown', 'relaunch'])('gives macOS headed Chrome a grace period before %s', async action => {
    let cdpUp = true;
    const session = start({
      platform: 'darwin',
      config: { ...CONFIGURED_LOCATIONS, headless: false },
      checkCdp: async () => cdpUp ? CDP_UP : null,
      ensureDirectory: async () => {},
    });
    await session.supervisor.ready;
    expect(await waitForSleep(session.sleeper)).toBe(2000);

    cdpUp = false;
    session.sockets.at(-1).close();
    // The WS close wakes the supervisor ahead of its original timer.
    releasePending(session.sleeper);
    expect(await waitForSleep(session.sleeper)).toBe(30_000);
    expect(session.spawn).not.toHaveBeenCalled();

    if (action === 'shutdown') {
      await session.supervisor.shutdown();
      await session.done;
      expect(session.spawn).not.toHaveBeenCalled();
      return;
    }

    if (action === 'recover') cdpUp = true;
    releasePending(session.sleeper);
    if (action === 'relaunch') {
      expect(await waitForSleep(session.sleeper)).toBe(LAUNCH_POLL_MS);
      expect(session.spawn).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', expect.any(Array), expect.any(Object));
      cdpUp = true;
      releasePending(session.sleeper);
    } else {
      expect(await waitForSleep(session.sleeper)).toBe(2000);
      expect(session.spawn).not.toHaveBeenCalled();
    }
    await waitForSleep(session.sleeper);
    const socketsBeforeShutdown = session.sockets.length;
    await shutdownOnFakeClock(session.supervisor);
    expect(session.sockets).toHaveLength(socketsBeforeShutdown + 1);
    const closer = session.sockets.at(-1);
    expect(closer.send).toHaveBeenCalledExactlyOnceWith(BROWSER_CLOSE_FRAME);
    expect(closer.close).toHaveBeenCalledOnce();
  });

  it('does not open Chrome if shutdown arrives during the macOS pre-launch CDP probe', async () => {
    let releaseProbe;
    const pending = new Promise(resolve => { releaseProbe = resolve; });
    const checkCdp = vi.fn().mockResolvedValue(null).mockReturnValueOnce(Promise.resolve(null)).mockReturnValueOnce(pending);
    const session = start({
      platform: 'darwin',
      config: { ...CONFIGURED_LOCATIONS, headless: false },
      bindSignals: true,
      ensureDirectory: async () => {},
      checkCdp,
    });
    await session.supervisor.ready;
    await vi.waitFor(() => expect(checkCdp).toHaveBeenCalledTimes(2));
    process.emit('SIGTERM');
    await session.supervisor.shutdown();
    releaseProbe(null);
    await session.done;
    expect(session.spawn).not.toHaveBeenCalled();
  });

  it('reports a boot launch failure, backs off to 60s, and resets after CDP returns', async () => {
    let mkdirMode = 'fail';
    let cdpMode = 'down';
    let mkdirCalls = 0;
    const session = start({
      checkCdp: async () => (
        cdpMode === 'up' || (cdpMode === 'after-spawn' && session.spawn.mock.calls.length > 0)
          ? CDP_UP
          : null
      ),
      mkdir: async () => {
        mkdirCalls += 1;
        if (mkdirMode === 'fail') throw Object.assign(new Error(`mkdir ${CONFIGURED_LOCATIONS.userDataDir}`), { code: 'EACCES' });
      },
    });
    await session.supervisor.ready;
    const port = session.supervisor.healthServer.address().port;
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    const health = await readHealth(port);
    expect(health.statusCode).toBe(503);
    expect(health.body).toMatchObject({
      status: 'relaunching',
      attempt: 1,
      lastError: PROFILE_ERROR,
    });
    expect(errorSpy).toHaveBeenCalledWith(`❌ ${PROFILE_ERROR}`);
    expect(session.spawn).not.toHaveBeenCalled();

    const waits = [2000];
    let pendingMs = 2000;
    while (waits.filter((ms) => ms === 60_000).length < 2) {
      releasePending(session.sleeper);
      pendingMs = await advanceToSuperviseSleep(session.sleeper);
      waits.push(pendingMs);
    }
    expect(waits).toEqual([2000, 4000, 8000, 16000, 32000, 60_000, 60_000]);
    expect(session.loopError).toBeNull();
    expect(session.spawn).not.toHaveBeenCalled();

    mkdirMode = 'ok';
    cdpMode = 'after-spawn';
    releasePending(session.sleeper);
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    expect(session.spawn).toHaveBeenCalledTimes(1);
    expect(await readHealth(port)).toMatchObject({
      statusCode: 200,
      body: { status: 'healthy', attempt: 0, lastError: null },
    });
    expect(logSpy).toHaveBeenCalledWith('✅ Chrome CDP recovered');

    cdpMode = 'down';
    mkdirMode = 'fail';
    const mkdirBefore = mkdirCalls;
    releasePending(session.sleeper);
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    expect(mkdirCalls).toBe(mkdirBefore);
    releasePending(session.sleeper);
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    expect(mkdirCalls).toBeGreaterThan(mkdirBefore);
    expect(session.loopError).toBeNull();
  });

  it('launches Chrome when only the configured download folder is unavailable', async () => {
    const session = start({
      checkCdp: async () => (session.spawn.mock.calls.length > 0 ? CDP_UP : null),
      mkdir: async (path) => {
        if (path === CONFIGURED_LOCATIONS.downloadDir) throw new Error('drive not connected');
      },
    });
    await session.supervisor.ready;
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    expect(session.spawn).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Chrome download folder setup failed (download=configured, code=UNKNOWN)'));
    const port = session.supervisor.healthServer.address().port;
    expect(await readHealth(port)).toMatchObject({ statusCode: 200, body: { status: 'healthy', lastError: null } });
    expect(session.loopError).toBeNull();
  });

  it.each([
    ['configured', { headless: true, ...CONFIGURED_LOCATIONS }],
    ['default', { headless: false }],
  ])('keeps %s Chrome locations out of startup and profile failure diagnostics', async (source, config) => {
    const ensureDirectory = vi.fn(async (path) => {
      if (ensureDirectory.mock.calls.length === 1) {
        throw Object.assign(new Error(`mkdir ${path}`), { code: 'EACCES' });
      }
    });
    const session = start({
      config,
      checkCdp: async () => (session.spawn.mock.calls.length > 0 ? CDP_UP : null),
      ensureDirectory,
      applyDownloadDirPreference: async () => true,
    });
    await session.supervisor.ready;
    const port = session.supervisor.healthServer.address().port;
    await advanceToSuperviseSleep(session.sleeper);
    const health = await readHealth(port);
    expect(health.statusCode).toBe(503);
    const settings = `headless=${config.headless}, profile=${source}, download=${source}`;
    expect(health.body.lastError).toBe(`Chrome profile setup failed (${settings}, code=EACCES)`);
    expect(errorSpy).toHaveBeenCalledWith(`❌ ${health.body.lastError}`);

    releasePending(session.sleeper);
    await advanceToSuperviseSleep(session.sleeper);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(`Launching Chrome (${settings})`));
    expect(logSpy).toHaveBeenCalledWith(`📥 Chrome download preference set (download=${source})`);
    const logs = [logSpy, errorSpy, warnSpy].flatMap(spy => spy.mock.calls.flat()).join('\n');
    const paths = [...ensureDirectory.mock.calls.map(([path]) => path), session.spawn.mock.calls[0][0]];
    for (const path of paths) expect(logs).not.toContain(path);
  });

  it.each([
    ['linux', { headless: true, ...CONFIGURED_LOCATIONS }, 'Failed to spawn Chrome (code=ENOENT)', (child) => {
      child.emit('error', Object.assign(new Error(`spawn ${CONFIGURED_LOCATIONS.chromePath}`), { code: 'ENOENT' }));
    }],
    ['darwin', { ...CONFIGURED_LOCATIONS, headless: false }, 'Chrome could not be opened (open exited with code 1). Check the app path in Browser Config.', (child) => {
      child.emit('exit', 1, null);
    }],
  ])('reports a redacted %s spawn error on /health and clears it on recovery', async (platform, config, expected, fail) => {
    let cdpUp = false;
    const session = start({
      platform,
      config,
      checkCdp: async () => (cdpUp ? CDP_UP : null),
      ensureDirectory: async () => {},
    });
    await session.supervisor.ready;
    expect(await waitForSleep(session.sleeper)).toBe(LAUNCH_POLL_MS);
    fail(session.spawn.mock.results[0].value);
    // The failure ends the wait on the next poll: one 500ms poll, then the backoff.
    releasePending(session.sleeper);
    expect(await waitForSleep(session.sleeper)).toBe(2000);
    const port = session.supervisor.healthServer.address().port;
    expect(await readHealth(port)).toMatchObject({ statusCode: 503, body: { lastError: expected } });
    expect(errorSpy).toHaveBeenCalledWith(`❌ ${expected}`);
    const logs = [logSpy, errorSpy, warnSpy].flatMap(spy => spy.mock.calls.flat()).join('\n');
    for (const path of [CONFIGURED_LOCATIONS.chromePath, CONFIGURED_LOCATIONS.userDataDir, CONFIGURED_LOCATIONS.downloadDir]) {
      expect(logs).not.toContain(path);
      expect(JSON.stringify(await readHealth(port))).not.toContain(path);
    }

    cdpUp = true;
    releasePending(session.sleeper);
    await advanceToSuperviseSleep(session.sleeper);
    expect(await readHealth(port)).toMatchObject({ statusCode: 200, body: { lastError: null } });
  });

  it('treats a zero exit from macOS open as a handed-off launch, not a failure', async () => {
    let cdpUp = false;
    const session = start({
      platform: 'darwin',
      config: { ...CONFIGURED_LOCATIONS, headless: false },
      checkCdp: async () => (cdpUp ? CDP_UP : null),
      ensureDirectory: async () => {},
    });
    await session.supervisor.ready;
    expect(await waitForSleep(session.sleeper)).toBe(LAUNCH_POLL_MS);
    session.spawn.mock.results[0].value.emit('exit', 0, null);
    releasePending(session.sleeper);
    // Polling continues: the next wait is another launch poll, not the backoff.
    expect(await waitForSleep(session.sleeper)).toBe(LAUNCH_POLL_MS);
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('Chrome could not be opened'));
    const port = session.supervisor.healthServer.address().port;
    expect(await readHealth(port)).toMatchObject({ statusCode: 503, body: { lastError: null } });

    cdpUp = true;
    releasePending(session.sleeper);
    await advanceToSuperviseSleep(session.sleeper);
    expect(await readHealth(port)).toMatchObject({ statusCode: 200, body: { lastError: null } });
  });

  it('closes the keep-alive socket when the Chrome child exits', async () => {
    const session = start({
      checkCdp: async () => (session.spawn.mock.calls.length > 0 ? CDP_UP : null),
      ensureDirectory: async () => {},
    });
    await session.supervisor.ready;
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    const closed = vi.fn();
    session.sockets.at(-1).addEventListener('close', closed);
    session.spawn.mock.results[0].value.emit('exit', 1);
    expect(closed).toHaveBeenCalledOnce();
    expect(await waitForSleep(session.sleeper)).toBe(2000);
  });

  it.each([
    ['the configured bundle', { macAppBundle: '/opt/example/Configured.app', chromePath: '/opt/example/Derived.app/Contents/MacOS/Derived' }, '/opt/example/Configured.app'],
    ['the bundle derived from chromePath', { chromePath: '/opt/example/Derived.app/Contents/MacOS/Derived' }, '/opt/example/Derived.app'],
    ['the default Chrome bundle', { chromePath: '/opt/example/bin/chrome' }, '/Applications/Google Chrome.app'],
  ])('launches macOS headed Chrome from %s', async (_label, config, bundle) => {
    const session = start({
      platform: 'darwin',
      config: { ...config, headless: false },
      checkCdp: async () => (session.spawn.mock.calls.length > 0 ? CDP_UP : null),
      ensureDirectory: async () => {},
    });
    await session.supervisor.ready;
    await advanceToSuperviseSleep(session.sleeper);
    expect(session.spawn.mock.calls[0][1].slice(0, 2)).toEqual(['-na', bundle]);
  });

  it('stops a still-running Chrome before the next launch attempt', async () => {
    const session = start({
      checkCdp: async () => null,
      mkdir: async () => {},
    });
    await session.supervisor.ready;
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    expect(session.spawn).toHaveBeenCalledTimes(1);
    const first = session.spawn.mock.results[0].value;
    expect(first.killed).toBe(false);

    releasePending(session.sleeper);
    expect(await waitForSleep(session.sleeper)).toBe(LAUNCH_POLL_MS);
    expect(first.killed).toBe(true);
    expect(session.spawn).toHaveBeenCalledTimes(2);
    // Leave the loop on the supervise wait so shutdown can wake it. The
    // launch-poll sleeps are the injected sleeper, and nothing else releases them.
    expect(await advanceToSuperviseSleep(session.sleeper)).toBeGreaterThan(LAUNCH_POLL_MS);
    expect(session.loopError).toBeNull();
  });

  it('SIGTERM during a pending relaunch exits without starting Chrome', async () => {
    const session = start({
      bindSignals: true,
      checkCdp: async () => null,
      mkdir: async () => { throw Object.assign(new Error(`mkdir ${CONFIGURED_LOCATIONS.userDataDir}`), { code: 'EACCES' }); },
    });
    await session.supervisor.ready;
    const port = session.supervisor.healthServer.address().port;
    expect(await advanceToSuperviseSleep(session.sleeper)).toBe(2000);
    expect(await readHealth(port)).toMatchObject({
      statusCode: 503,
      body: { status: 'relaunching', lastError: PROFILE_ERROR },
    });
    expect(session.spawn).not.toHaveBeenCalled();

    process.emit('SIGTERM');
    await session.supervisor.shutdown();
    await session.done;
    expect(session.spawn).not.toHaveBeenCalled();
    expect(session.loopError).toBeNull();
    await expect(readHealth(port)).rejects.toThrow();
  });
});

describe('macOS headed Chrome close over CDP', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function createLauncher(overrides = {}) {
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const deps = {
      platform: 'darwin',
      WebSocket: FakeWebSocket,
      checkCdp: vi.fn(async () => CDP_UP),
      ...overrides,
    };
    const launcher = createChromeLauncher(deps, {
      cdpHost: '127.0.0.1',
      cdpPort: 5556,
      defaultProfileDir: '/opt/example/profile',
      defaultDownloadDir: '/opt/example/downloads',
      isShuttingDown: () => false,
      ensureKeepAlive: async () => {},
      detachKeepAlive: () => {},
    });
    return { launcher, sockets };
  }

  /** Start a shutdown close and wait for its socket, without advancing timers. */
  async function startClose() {
    const { launcher, sockets } = createLauncher();
    const settled = vi.fn();
    const closing = launcher.stop().then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    return { ws: sockets[0], settled, closing };
  }

  const emit = (ws, type) => ws.dispatchEvent(new Event(type));

  function expectFinished({ ws, settled }) {
    expect(settled).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  }

  it('sends Browser.close on open and closes the socket 500ms later', async () => {
    const session = await startClose();
    expect(session.ws.url).toBe(CDP_UP.webSocketDebuggerUrl);
    expect(session.ws.send).not.toHaveBeenCalled();
    emit(session.ws, 'open');
    expect(session.ws.send).toHaveBeenCalledExactlyOnceWith(BROWSER_CLOSE_FRAME);
    await vi.advanceTimersByTimeAsync(499);
    expect(session.settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expectFinished(session);
  });

  it.each([
    ['before open', ['error']],
    ['after open', ['open', 'error']],
  ])('settles once with no timer left when the socket errors %s', async (_label, events) => {
    const session = await startClose();
    for (const type of events) emit(session.ws, type);
    await session.closing;
    expectFinished(session);
  });

  it('gives up on a stalled socket after 2000ms', async () => {
    const session = await startClose();
    await vi.advanceTimersByTimeAsync(1999);
    expect(session.settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(session.ws.send).not.toHaveBeenCalled();
    expectFinished(session);
  });

  it.each([
    ['WebSocket is unavailable', { WebSocket: undefined }],
    ['CDP is unreachable', { checkCdp: async () => null }],
  ])('returns without opening a socket when %s', async (_label, overrides) => {
    const { launcher, sockets } = createLauncher(overrides);
    await launcher.stop();
    expect(sockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a reachable Chrome before opening the next one', async () => {
    const spawn = vi.fn(() => fakeChild());
    const { launcher, sockets } = createLauncher({
      // Miss the reuse probe so launch proceeds to the pre-launch cleanup.
      checkCdp: vi.fn(async () => CDP_UP).mockResolvedValueOnce(null),
      spawn,
      loadConfig: async () => ({ headless: false }),
      ensureDirectory: async () => {},
      applyDownloadDirPreference: async () => false,
      sleep: async () => {},
    });
    const launching = launcher.launch();
    await vi.advanceTimersByTimeAsync(0);
    emit(sockets[0], 'open');
    expect(sockets[0].send).toHaveBeenCalledExactlyOnceWith(BROWSER_CLOSE_FRAME);
    expect(spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    await launching;
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', expect.any(Array), expect.any(Object));
  });
});

describe('ensureDirectory', () => {
  let root;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'portos-browser-dir-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('creates missing parents and leaves an existing folder alone', async () => {
    const target = join(root, 'profile', 'Default');
    await ensureDirectory(target);
    expect((await stat(target)).isDirectory()).toBe(true);
    const mkdirImpl = vi.fn();
    await ensureDirectory(target, mkdirImpl);
    expect(mkdirImpl).not.toHaveBeenCalled();
  });

  it('rejects a path blocked by a file', async () => {
    const blocker = join(root, 'blocker');
    await writeFile(blocker, '');
    await expect(ensureDirectory(join(blocker, 'child'))).rejects.toThrow();
  });
});

describe('applyDownloadDirPreference', () => {
  let root;
  let prefsPath;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'portos-browser-prefs-'));
    prefsPath = join(root, 'Default', 'Preferences');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  const readPrefs = async () => JSON.parse(await readFile(prefsPath, 'utf-8'));
  const writePrefs = async (text) => {
    await makeDir(join(root, 'Default'), { recursive: true });
    await writeFile(prefsPath, text);
  };
  const downloadPrefs = { default_directory: '/opt/example/downloads', prompt_for_download: false };
  const apply = () => applyDownloadDirPreference(root, '/opt/example/downloads');

  it('creates a missing Preferences file and is a no-op the second time', async () => {
    expect(await apply()).toBe(true);
    expect(await readPrefs()).toEqual({ download: downloadPrefs, savefile: { default_directory: '/opt/example/downloads' } });
    expect(await apply()).toBe(false);
  });

  it('preserves sibling keys', async () => {
    await writePrefs(JSON.stringify({ theme: 'dark', download: { keep: 1 }, savefile: { type: 2 } }));
    expect(await apply()).toBe(true);
    expect(await readPrefs()).toEqual({
      theme: 'dark',
      download: { keep: 1, ...downloadPrefs },
      savefile: { type: 2, default_directory: '/opt/example/downloads' },
    });
  });

  it.each([['a string', 'bad'], ['an array', [1]], ['null', null]])('replaces %s download/savefile branch', async (_label, branch) => {
    await writePrefs(JSON.stringify({ download: branch, savefile: branch }));
    expect(await apply()).toBe(true);
    expect(await readPrefs()).toEqual({ download: downloadPrefs, savefile: { default_directory: '/opt/example/downloads' } });
  });

  it.each([['corrupt', '{"download":'], ['non-object', '[1,2]']])('leaves %s Preferences bytes untouched', async (_label, text) => {
    await writePrefs(text);
    expect(await apply()).toBe(false);
    expect(await readFile(prefsPath, 'utf-8')).toBe(text);
  });

  it('leaves an unreadable Preferences entry in place', async () => {
    // A directory makes readFile fail with a non-ENOENT error on every platform and user.
    await makeDir(prefsPath, { recursive: true });
    expect(await apply()).toBe(false);
    expect((await stat(prefsPath)).isDirectory()).toBe(true);
  });
});

describe('sidecar diagnostics keep raw error text out of /health (#27763)', () => {
  const RAW = 'EACCES: permission denied, open /example/private/path/profile';
  let logSpy;
  let errorSpy;
  let warnSpy;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('reports a failed supervise wait as a code on /health and logs the original message', async () => {
    // The first supervise wait after a failed launch rejects. The relaunch then stalls on its first
    // poll, so /health reads the lastError that the failed wait left behind.
    let failedWait = false;
    const sleep = vi.fn((ms) => {
      if (failedWait) return new Promise(() => {});
      if (ms === LAUNCH_POLL_MS) return Promise.resolve();
      failedWait = true;
      return Promise.reject(Object.assign(new Error(RAW), { code: 'EACCES' }));
    });
    const supervisor = createBrowserSupervisor({
      checkCdp: async () => null,
      spawn: vi.fn(() => fakeChild()),
      mkdir: async () => {},
      ensureDirectory: async () => {},
      applyDownloadDirPreference: async () => false,
      sleep,
      loadConfig: async () => ({ headless: true }),
      platform: 'linux',
      healthPort: 0,
      bindSignals: false,
    });
    supervisor.main().catch(() => {});
    await supervisor.ready;
    const port = supervisor.healthServer.address().port;

    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith(`❌ Browser supervise wait failed: ${RAW}`));
    const health = await readHealth(port);
    expect(health.statusCode).toBe(503);
    expect(health.body).toMatchObject({ status: 'relaunching', lastError: 'Browser supervise wait failed (code=EACCES)' });
    expect(JSON.stringify(health.body)).not.toContain('/example/private/path');
    supervisor.healthServer.close();
  });

  it('answers the 500 body with a code when the health request handler throws', async () => {
    const { healthServer, listenHealth, closeHealth } = createBrowserHealthServer({
      checkCdp: async () => null,
      getStatus: () => { throw Object.assign(new Error(RAW), { code: 'EACCES' }); },
      cdpPort: 15556,
      cdpHost: '127.0.0.1',
      healthPort: 0,
    });
    await listenHealth();
    try {
      const response = await fetch(`http://127.0.0.1:${healthServer.address().port}/health`);
      const text = await response.text();
      expect(response.status).toBe(500);
      expect(JSON.parse(text)).toEqual({ status: 'unhealthy', lastError: 'Browser health request failed (code=EACCES)' });
      expect(text).not.toContain('/example/private/path');
      expect(errorSpy).toHaveBeenCalledWith(`❌ Browser health request failed: ${RAW}`);
    } finally {
      await closeHealth();
    }
  });
});
