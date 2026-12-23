import { statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const { tempRoot, makeProxy, cleanup } = await vi.hoisted(async () => (await import('../lib/mockPathsDataRoot.js')).mockPathsDataRoot());
vi.mock('../lib/paths.js', async (importOriginal) => makeProxy(await importOriginal()));

vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal(),
  cpus: () => [{ model: 'Apple M5 Max' }],
  release: () => '25.6.0',
  totalmem: () => 128 * 2 ** 30,
}));

vi.mock('../lib/platform.js', () => ({ isPortInUse: vi.fn() }));
vi.mock('./mkserveEngineCacheRepair.js', async (importOriginal) => ({
  ...await importOriginal(), restorePinnedMkserveEngineCache: vi.fn(),
}));
// The real key store, wrapped so a fake-timer case can skip its disk write.
vi.mock('../lib/localServerKeys.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, publishLocalServerKey: vi.fn(actual.publishLocalServerKey) };
});
vi.mock('./pm2.js', () => ({ clearJlistCache: vi.fn(), execPm2: vi.fn(), getAppStatusStrict: vi.fn() }));
vi.mock('./mkserveRuntimeInstall.js', async (importOriginal) => ({
  ...await importOriginal(),
  readMkserveInstall: vi.fn(),
  installPinnedMkserve: vi.fn(),
  rebuildMkserveEngine: vi.fn(),
  removeMkserveRelease: vi.fn(),
}));

import { isPortInUse } from '../lib/platform.js';
import { composeProviderEnv } from '../lib/cliChildEnv.js';
import { installLocalServerKeyFetch, publishLocalServerKey } from '../lib/localServerKeys.js';
import { restorePinnedMkserveEngineCache } from './mkserveEngineCacheRepair.js';
import { execPm2, getAppStatusStrict } from './pm2.js';
import { installPinnedMkserve, mkserveInstallPaths, mkserveLaunchEnvironment, readMkserveInstall, rebuildMkserveEngine, removeMkserveRelease, MKSERVE_BUNDLE, MKSERVE_VERSION } from './mkserveRuntimeInstall.js';
import { MKSERVE_APP, MKSERVE_MODEL, getMkserveRuntimeStatus, installMkserve, repairPinnedMkserveEngineCache, startMkserveServer, stopMkserveServer, uninstallMkserve } from './mkserveRuntimeManager.js';

const modelRevision = 'a'.repeat(40);
const installed = {
  ...mkserveInstallPaths(MKSERVE_BUNDLE, modelRevision),
  bundle: MKSERVE_BUNDLE,
  version: MKSERVE_VERSION,
  revision: modelRevision,
};
const missingApp = { status: 'not_found', args: null };
const serve = () => {
  fetch.mockImplementation(async (url) => url.endsWith('/health')
    ? Response.json({ status: 'ok', engine: 'offline-c', max_context: 32768 })
    : Response.json({ data: [{ id: MKSERVE_MODEL, engine: 'offline-c', owned_by: 'mkserve' }] }));
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('not listening')));
  vi.stubGlobal('process', { ...process, platform: 'darwin', arch: 'arm64' });
  getAppStatusStrict.mockResolvedValue(missingApp);
  isPortInUse.mockResolvedValue(false);
  readMkserveInstall.mockResolvedValue(null);
});

afterAll(cleanup);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('managed mkserve lifecycle', () => {
  it('only uninstalls the PortOS release when the process manager and port are clear', async () => {
    readMkserveInstall.mockResolvedValue(installed);
    isPortInUse.mockResolvedValueOnce(true);
    await expect(uninstallMkserve()).rejects.toThrow(/free its port/);
    getAppStatusStrict.mockResolvedValueOnce({ status: 'stopped', args: ['external app'] });
    await expect(uninstallMkserve()).rejects.toMatchObject({ code: 'MKSERVE_NAME_IN_USE' });
    expect(removeMkserveRelease).not.toHaveBeenCalled();
    await expect(getMkserveRuntimeStatus()).resolves.toMatchObject({ state: 'stopped', canUninstall: true });
    await expect(uninstallMkserve()).resolves.toMatchObject({ success: true });
    expect(removeMkserveRelease).toHaveBeenCalledExactlyOnceWith(installed);
    expect(execPm2).not.toHaveBeenCalled();
  });

  it('installs without launching, refuses concurrent Start, then moves from missing to stopped', async () => {
    let finishInstall;
    installPinnedMkserve.mockImplementation(() => new Promise((resolve) => { finishInstall = resolve; }));
    const progress = vi.fn();
    await expect(getMkserveRuntimeStatus()).resolves.toMatchObject({ supported: true, installed: false, state: 'missing' });
    const pending = installMkserve({ onProgress: progress });
    await vi.waitFor(() => expect(installPinnedMkserve).toHaveBeenCalledOnce());
    expect(() => startMkserveServer()).toThrow(/Another mkserve operation/);
    await expect(getMkserveRuntimeStatus()).resolves.toMatchObject({ state: 'installing' });
    installPinnedMkserve.mock.calls[0][0]('Verifying checkpoint…');
    expect(progress).toHaveBeenCalledWith({ event: 'progress', message: 'Verifying checkpoint…' });
    readMkserveInstall.mockResolvedValue(installed);
    finishInstall();
    await expect(pending).resolves.toMatchObject({ success: true, message: 'mkserve installed' });
    await expect(getMkserveRuntimeStatus()).resolves.toMatchObject({ state: 'stopped', updateAvailable: false });
    expect(execPm2).not.toHaveBeenCalled();
  });

  it('launches local files with a clean environment and recognizes the existing process before stopping it', async () => {
    readMkserveInstall.mockResolvedValue(installed);
    execPm2.mockImplementation(async ([verb, , ...args]) => {
      if (verb === 'start') {
        getAppStatusStrict.mockResolvedValue({ status: 'online', pm_id: 7, args: args.slice(args.indexOf('--') + 1) });
        serve();
      } else if (verb === 'delete') {
        getAppStatusStrict.mockResolvedValue(missingApp);
      } else if (verb === 'logs') {
        return { stdout: 'fixture output', stderr: 'fixture diagnostics' };
      }
    });

    await expect(startMkserveServer()).resolves.toMatchObject({ success: true });
    expect(execPm2).toHaveBeenCalledWith(expect.arrayContaining([
      'start', '/usr/bin/env', '--name', MKSERVE_APP, '--cwd', installed.source,
      '-i', 'HF_HUB_OFFLINE=1', installed.python, '127.0.0.1', '8002', installed.weights,
    ]));
    await expect(getMkserveRuntimeStatus({ includeLogs: true })).resolves.toMatchObject({
      state: 'running', managed: true, recentLogs: ['fixture output', 'fixture diagnostics'], model: MKSERVE_MODEL, engine: 'offline-c', maxContext: 32768,
    });
    expect(installPinnedMkserve).not.toHaveBeenCalled();
    expect(execPm2).toHaveBeenCalledWith(['logs', '7', '--nostream', '--lines', '40'], { timeoutMs: 3000 });
    await expect(stopMkserveServer()).resolves.toMatchObject({ success: true });
    expect(execPm2).toHaveBeenCalledWith(['delete', '7'], { timeoutMs: 60_000 });
  });

  it.each([
    { failure: 'early exit', crashed: true, elapsed: 1000, code: 'MKSERVE_START_FAILED' },
    { failure: 'readiness timeout', crashed: false, elapsed: 180_000, code: 'MKSERVE_START_TIMEOUT' },
  ])('reports $failure after launch and releases the operation slot', async ({ crashed, elapsed, code }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    publishLocalServerKey.mockResolvedValueOnce(); // Real file I/O does not advance with the fake clock.
    readMkserveInstall.mockResolvedValue(installed);
    let managedApp;
    execPm2.mockImplementation(async ([verb, ...args]) => {
      if (verb === 'start') {
        managedApp = { status: 'online', pm_id: 7, args: args.slice(args.indexOf('--') + 1) };
        getAppStatusStrict.mockResolvedValue(managedApp);
      }
    });
    if (crashed) {
      fetch.mockImplementationOnce(async () => {
        getAppStatusStrict.mockResolvedValue({ ...managedApp, status: 'stopped' });
        throw new Error('not listening');
      });
    }

    let settled = false;
    const pending = startMkserveServer().finally(() => { settled = true; });
    const failure = expect(pending).rejects.toMatchObject({ code, status: 503 });
    await vi.advanceTimersByTimeAsync(elapsed - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(fetch).toHaveBeenCalled();
    expect(execPm2.mock.calls.map(([[verb]]) => verb)).toEqual(['start']);

    if (crashed) {
      await expect(getMkserveRuntimeStatus({ includeLogs: false })).resolves.toMatchObject({
        state: 'error', repairRecommended: true,
      });
      await expect(installMkserve({ repair: true })).resolves.toMatchObject({ message: 'mkserve repaired' });
    } else {
      serve();
      await expect(startMkserveServer()).resolves.toMatchObject({ message: 'mkserve is already running' });
    }
    expect(execPm2.mock.calls.map(([[verb]]) => verb)).toEqual(['start']);
  });

  it('does not replace or stop another listener, even when it really is mkserve', async () => {
    readMkserveInstall.mockResolvedValue(installed);
    isPortInUse.mockResolvedValue(true);
    serve();
    await expect(getMkserveRuntimeStatus({ includeLogs: true })).resolves.toMatchObject({ state: 'external', managed: false, model: MKSERVE_MODEL });
    await expect(startMkserveServer()).rejects.toMatchObject({ code: 'MKSERVE_PORT_IN_USE' });
    await expect(stopMkserveServer()).rejects.toMatchObject({ code: 'MKSERVE_EXTERNAL_PROCESS' });
    getAppStatusStrict.mockResolvedValue({ status: 'online', args: ['unrelated local process'] });
    await expect(stopMkserveServer()).rejects.toMatchObject({ code: 'MKSERVE_NAME_IN_USE' });
    expect(execPm2).not.toHaveBeenCalled();
  });

  it('keeps the old runtime available after a failed update and lets you retry', async () => {
    const previous = { ...installed, bundle: 'b'.repeat(40) };
    readMkserveInstall.mockResolvedValue(previous);
    installPinnedMkserve.mockRejectedValueOnce(new Error('checkpoint hash mismatch'));
    await expect(installMkserve()).rejects.toThrow('checkpoint hash mismatch');
    await expect(getMkserveRuntimeStatus()).resolves.toMatchObject({
      state: 'stopped', installed: true, version: previous.version, updateAvailable: true,
    });
    await expect(installMkserve()).resolves.toMatchObject({ success: true, message: 'mkserve updated' });
  });

  it('tails only the owned PM2 process and rebuilds the current bundle on Repair', async () => {
    readMkserveInstall.mockResolvedValue(installed);
    const app = {
      status: 'errored', pm_id: 7,
      args: [installed.python, MKSERVE_MODEL, '--model-dir', installed.weights, '--workdir', installed.build,
        '--host', '127.0.0.1', '--port', '8002'],
    };
    getAppStatusStrict.mockResolvedValue(app);
    execPm2.mockResolvedValue({ stdout: 'engine startup\n', stderr: 'engine cache is broken\n' });
    await expect(getMkserveRuntimeStatus()).resolves.toMatchObject({
      state: 'error', repairRecommended: true, canUninstall: true, recentLogs: ['engine startup', 'engine cache is broken'],
    });
    expect(execPm2).toHaveBeenCalledWith(['logs', '7', '--nostream', '--lines', '40'], { timeoutMs: 3000 });
    execPm2.mockClear();
    getAppStatusStrict.mockResolvedValue({ ...app, status: 'stopped' });
    await expect(getMkserveRuntimeStatus({ includeLogs: false })).resolves.toMatchObject({ state: 'error', recentLogs: [] });
    expect(execPm2).not.toHaveBeenCalled();
    await expect(installMkserve()).resolves.toMatchObject({ message: 'mkserve is up to date' });
    expect(rebuildMkserveEngine).not.toHaveBeenCalled();
    const { signal } = new AbortController();
    await expect(installMkserve({ repair: true, signal })).resolves.toMatchObject({ message: 'mkserve repaired' });
    expect(rebuildMkserveEngine).toHaveBeenCalledWith(installed, expect.any(Function), { repair: true, signal });
    expect(installPinnedMkserve).not.toHaveBeenCalled();

    getAppStatusStrict.mockResolvedValue({ ...app, status: 'online' });
    await expect(installMkserve({ repair: true })).rejects.toMatchObject({ code: 'MKSERVE_BUSY' });
    expect(rebuildMkserveEngine).toHaveBeenCalledTimes(1);
    getAppStatusStrict.mockResolvedValue({ ...app, args: [] });
    await expect(getMkserveRuntimeStatus()).resolves.toMatchObject({ recentLogs: [] });
    expect(execPm2).not.toHaveBeenCalled();
  });

  it('does not mutate PM2 when its application ownership could not be checked', async () => {
    readMkserveInstall.mockResolvedValue(installed);
    getAppStatusStrict.mockResolvedValue(null);
    await expect(startMkserveServer()).rejects.toMatchObject({ code: 'MKSERVE_PM2_UNAVAILABLE' });
    await expect(stopMkserveServer()).rejects.toMatchObject({ code: 'MKSERVE_PM2_UNAVAILABLE' });
    expect(execPm2).not.toHaveBeenCalled();
  });

  it('refuses an unsupported host before fetching assets or checking PM2', async () => {
    vi.stubGlobal('process', { ...process, platform: 'linux', arch: 'x64' });
    await expect(getMkserveRuntimeStatus()).resolves.toMatchObject({ supported: false, state: 'unsupported' });
    expect(() => installMkserve()).toThrow(/Apple M5 Max/);
    expect(() => startMkserveServer()).toThrow(/Apple M5 Max/);
    expect(() => stopMkserveServer()).toThrow(/Apple M5 Max/);
    expect(fetch).not.toHaveBeenCalled();
    expect(getAppStatusStrict).not.toHaveBeenCalled();
    expect(installPinnedMkserve).not.toHaveBeenCalled();
  });
});


describe('managed mkserve key', () => {
  const keyPath = join(tempRoot, 'cache', 'local-server-keys', 'mkserve');
  const opencode = (baseURL) => ({
    command: 'opencode', mkserveBacked: true, models: [MKSERVE_MODEL],
    envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { mkserve: { options: { baseURL } } } }) },
  });
  const childKey = (baseURL) => JSON.parse(composeProviderEnv({ provider: opencode(baseURL) }).OPENCODE_CONFIG_CONTENT)
    .provider.mkserve.options.apiKey;

  it('launches with a key, sends it from fetch and child CLIs to that server only, and forgets it on stop', async () => {
    readMkserveInstall.mockResolvedValue(installed);
    let launched = null;
    getAppStatusStrict.mockImplementation(async () => launched
      ? { status: 'online', pm_id: 3, script: '/usr/bin/env', args: launched } : missingApp);
    execPm2.mockImplementation(async (args) => {
      if (args[0] === 'start') launched = args.slice(args.indexOf('--') + 1);
      if (args[0] === 'delete') launched = null;
      return {};
    });
    const seen = [];
    // Behaves as pinned mkserve does: `/health` is open, `/v1/*` needs the Bearer key it was launched with.
    fetch.mockImplementation(async (url, init) => {
      const sent = new Headers(init?.headers).get('authorization');
      seen.push([url, sent]);
      if (!launched) throw new Error('not listening');
      if (url.endsWith('/health')) return Response.json({ status: 'ok', engine: 'offline-c', max_context: 32768 });
      const key = launched[launched.indexOf('--api-key') + 1];
      return sent === `Bearer ${key}`
        ? Response.json({ data: [{ id: MKSERVE_MODEL, engine: 'offline-c', owned_by: 'mkserve' }] })
        : new Response('{}', { status: 401 });
    });
    installLocalServerKeyFetch();

    await expect(startMkserveServer()).resolves.toMatchObject({ message: 'mkserve started' });
    const key = launched[launched.indexOf('--api-key') + 1];
    expect(key).toMatch(/^portos-local-[0-9a-f]{48}$/);
    if (process.platform !== 'win32') expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(await getMkserveRuntimeStatus())).not.toContain(key);
    expect(childKey('http://127.0.0.1:8002/v1')).toBe(key);
    expect(childKey('http://192.0.2.1:8002/v1')).toBeUndefined();
    // A provider's placeholder is replaced for this server, and nothing is added for any other address.
    await fetch('http://localhost:8002/v1/models', { headers: { Authorization: 'Bearer placeholder', 'x-api-key': 'placeholder' } });
    expect(seen.at(-1)[1]).toBe(`Bearer ${key}`);
    await fetch('http://127.0.0.1:8999/v1/models').catch(() => null);
    expect(seen.at(-1)[1]).toBeNull();

    await expect(stopMkserveServer()).resolves.toMatchObject({ message: 'mkserve stopped' });
    expect(() => statSync(keyPath)).toThrow();
    expect(childKey('http://127.0.0.1:8002/v1')).toBeUndefined();
  });
});

describe('bounded mkserve cache repair', () => {
  const stopped = { status: 'stopped', pm_id: 7, script: '/usr/bin/env',
    args: [...mkserveLaunchEnvironment(), installed.python, '-m', 'mkserve', 'serve', MKSERVE_MODEL,
      '--card', 'm5max', '--engine', 'offline-c', '--mode', 'native', '--prefill', 'fast', '--max-context', '32768',
      '--max-batch', '1', '--host', '127.0.0.1', '--port', '8002', '--model-dir', installed.weights, '--workdir', installed.build] };

  // A launch from before the key, and one that carries it, are both PortOS's own.
  it.each([[[]], [['--api-key', 'portos-local-example']]])('checks the pin, stopped owned process, and free port again under the manager lock (%#)', async (keyArgs) => {
    readMkserveInstall.mockResolvedValue(installed);
    const owned = { ...stopped, args: [...stopped.args, ...keyArgs] };
    getAppStatusStrict.mockResolvedValue(owned);
    restorePinnedMkserveEngineCache.mockImplementation(async ({ authorize }) => {
      await authorize();
      expect(() => installMkserve({ repair: true })).toThrow(expect.objectContaining({ code: 'MKSERVE_BUSY' }));
      getAppStatusStrict.mockResolvedValueOnce({ ...owned, status: 'online' });
      await expect(authorize()).rejects.toMatchObject({ code: 'MKSERVE_REPAIR_NOT_OWNED' });
      return { changed: false };
    });
    const authorize = vi.fn();
    await expect(repairPinnedMkserveEngineCache({ authorize })).resolves.toMatchObject({ changed: false });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(installPinnedMkserve).not.toHaveBeenCalled();
    expect(rebuildMkserveEngine).not.toHaveBeenCalled();
    expect(execPm2).not.toHaveBeenCalled();
  });

  it.each([
    [null, stopped, false, 'MKSERVE_REPAIR_WRONG_BUNDLE'],
    [{ ...installed, bundle: '1'.repeat(40) }, stopped, false, 'MKSERVE_REPAIR_WRONG_BUNDLE'],
    [installed, { ...stopped, script: '/external/env' }, false, 'MKSERVE_REPAIR_NOT_OWNED'],
    [installed, missingApp, false, 'MKSERVE_REPAIR_NOT_OWNED'],
    [installed, { ...stopped, args: ['external'] }, false, 'MKSERVE_NAME_IN_USE'],
    [installed, { ...stopped, args: stopped.args.map(arg => arg.replace(MKSERVE_BUNDLE, '1'.repeat(40))) }, false, 'MKSERVE_REPAIR_NOT_OWNED'],
    [installed, stopped, true, 'MKSERVE_PORT_IN_USE'],
  ])('does not touch files for an ineligible runtime (%#)', async (marker, app, occupied, code) => {
    readMkserveInstall.mockResolvedValue(marker);
    getAppStatusStrict.mockResolvedValue(app);
    isPortInUse.mockResolvedValue(occupied);
    await expect(repairPinnedMkserveEngineCache({ authorize: vi.fn() })).rejects.toMatchObject({ code });
    expect(restorePinnedMkserveEngineCache).not.toHaveBeenCalled();
    expect(execPm2).not.toHaveBeenCalled();
  });
});
