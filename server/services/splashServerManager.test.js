import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  data: '',
  pm2: null,
  companion: null, slots: new Map(),
  download: vi.fn(),
  preflight: vi.fn(),
  command: vi.fn(),
  spawn: vi.fn(),
  pm2Command: vi.fn(),
  pm2Status: vi.fn(),
  portUsed: vi.fn(),
  probe: vi.fn(),
  settings: {},
  saveSettings: vi.fn(),
  storedModels: [],
  readProvider: vi.fn(),
  updateProvider: vi.fn(),
  syncSplash: vi.fn(),
}));
vi.mock('../lib/childProcess.js', async (original) => ({
  ...await original(),
  spawn: mocks.spawn,
}));
vi.mock('../lib/paths.js', () => ({ PATHS: { get data() { return mocks.data; } } }));
vi.mock('../lib/platform.js', () => ({ isPortInUse: mocks.portUsed }));
vi.mock('../lib/downloadPreflight.js', async (original) => ({
  ...await original(),
  assessDownloadPreflight: mocks.preflight,
  streamResumableDownload: mocks.download,
}));
vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: mocks.command }));
vi.mock('./ollamaDiskImport.js', () => ({ listStoredModels: async () => mocks.storedModels }));
vi.mock('./pm2.js', () => ({
  clearJlistCache: vi.fn(),
  execPm2: mocks.pm2Command,
  getAppStatusStrict: mocks.pm2Status,
}));
vi.mock('./settings.js', () => ({
  readSettingsStrict: async () => ({ settings: mocks.settings, corrupt: false }),
  updateSettingsWith: mocks.saveSettings,
}));
vi.mock('./provider/providers.js', () => ({
  getProviderById: mocks.readProvider,
  updateProvider: mocks.updateProvider,
}));
vi.mock('./provider/providerServices.js', () => ({
  syncSplashServiceInstances: mocks.syncSplash,
}));
vi.mock('./splashManagedRuntime.js', async (original) => ({
  ...await original(),
  supportsManagedSplash: () => true,
  probeSplashEndpoint: mocks.probe,
}));

import { getSplashSlots, withSplashPresetTarget, saveSplashSlot, prepareSplashSlot, startSplashSlot, stopSplashSlot, removeSplashSlot, getSplashCompanionStatus, prepareSplashCompanion, startSplashCompanion, stopSplashCompanion, getSplashManagedState, installSplashRuntime, upgradeSplashRuntime, saveSplashContextWindow, saveSplashCacheDisk, saveSplashModel, SPLASH_APP, startSplashServer, stopSplashServer, uninstallSplashRuntime } from './splashServerManager.js';
import { SPLASH_COMPANION_APP } from '../lib/managedRuntimeApps.js';
import { SPLASH_VERSION, splashRoot } from './splashManagedRuntime.js';
import { getSplashRuntimeStatus } from './splashRuntimeStatus.js';
import { localRuntimeStatusResponse } from '../lib/apiContracts/responseSchemas.js';

const mockedApp = (rest = {}) => ({ name: SPLASH_APP, status: 'not_found', ...rest });

async function stageFakeRelease(directory) {
  const bin = join(directory, 'python', 'bin');
  const install = join(directory, 'install');
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(install, { recursive: true })]);
  await Promise.all([
    writeFile(join(bin, 'python3'), '#!/bin/sh\n', { mode: 0o700 }),
    writeFile(join(install, 'launcher.py'), ''),
  ]);
}

beforeEach(async () => {
  vi.resetAllMocks();
  mocks.data = await mkdtemp(join(tmpdir(), 'splash-manager-'));
  mocks.pm2 = mockedApp();
  mocks.slots.clear();
  mocks.storedModels = [];
  vi.stubEnv('OLLAMA_MODELS', join(mocks.data, 'ollama'));
  mocks.companion = mockedApp({ name: SPLASH_COMPANION_APP });
  mocks.settings = { localLlm: { backend: 'ollama' }, theme: 'dark' };
  mocks.saveSettings.mockImplementation(async (mutate) => { mocks.settings = mutate(mocks.settings); });
  mocks.portUsed.mockResolvedValue(false);
  mocks.readProvider.mockResolvedValue(null);
  mocks.probe.mockResolvedValue({ state: 'external', model: 'inkling2-mini' });
  mocks.pm2Status.mockImplementation(async (name) => name.startsWith('portos-splash-slot-') ? (mocks.slots.get(name) || mockedApp({ name })) : name === SPLASH_COMPANION_APP ? mocks.companion : mocks.pm2);
  mocks.pm2Command.mockImplementation(async (args) => {
    if (args[0] === 'start') {
      const name = args[args.indexOf('--name') + 1];
      const companion = name === SPLASH_COMPANION_APP;
      if (name.startsWith('portos-splash-slot-')) {
        mocks.slots.set(name, mockedApp({ name, status: 'online', pm_id: Number(name.split('-').at(-1)), args: args.slice(args.indexOf('--') + 1) }));
        return;
      }
      mocks[companion ? 'companion' : 'pm2'] = mockedApp({ name, status: 'online', pm_id: companion ? 43 : 42, args: args.slice(args.indexOf('--') + 1) });
    }
    if (args[0] === 'delete') {
      const slotName = `portos-splash-slot-${args[1]}`;
      if (mocks.slots.has(slotName)) { mocks.slots.delete(slotName); return; }
      if (args[1] === '43') mocks.companion = mockedApp({ name: SPLASH_COMPANION_APP });
      else mocks.pm2 = mockedApp();
    }
    if (args[0] === 'logs') return { stdout: Array.from({ length: 110 }, (_, index) => `fixture line ${index}`).join('\n') };
  });
  mocks.download.mockResolvedValue({});
  mocks.preflight.mockResolvedValue({ verdict: 'ok' });
  mocks.command.mockImplementation(async (cmd, args, onLine, { cwd }) => {
    if (cmd === '/usr/bin/tar') await stageFakeRelease(join(cwd, `splash-${SPLASH_VERSION}-arm64-macos26`));
    if (args.includes('prepare')) {
      onLine('A raw line with an unexpected URL should never be displayed.');
      onLine(JSON.stringify({ event: 'download', repo: 'incoai/Inkling-2-Mini-DFlash2', done: 1, total: 2 }));
    }
    return { success: true };
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.mocked(os.totalmem).mockRestore?.();
  await rm(mocks.data, { recursive: true, force: true });
});

it('enables the stock API preset once after first ready start and respects later disabling', async () => {
  const preset = { id: 'splash', type: 'api', endpoint: 'http://127.0.0.1:8001/v1', enabled: false, models: ['inkling2-mini'] };
  mocks.readProvider.mockResolvedValue(preset);
  mocks.updateProvider.mockResolvedValue({ ...preset, enabled: true });
  await installSplashRuntime();
  expect(mocks.updateProvider).not.toHaveBeenCalled();
  await startSplashServer();
  expect(mocks.updateProvider).toHaveBeenCalledExactlyOnceWith('splash', { enabled: true }, { assertCatalog: expect.any(Function) });
  expect(mocks.settings.localLlm.splash.apiPresetOffered).toBe(true);
  await stopSplashServer();
  await startSplashServer();
  expect(mocks.updateProvider).toHaveBeenCalledTimes(1);
});

it('does not enable or rewrite a customized Splash provider during startup', async () => {
  mocks.readProvider.mockResolvedValue({ id: 'splash', type: 'api', endpoint: 'https://example.test/v1', enabled: false });
  await installSplashRuntime();
  await expect(startSplashServer()).resolves.toMatchObject({ success: true });
  expect(mocks.updateProvider).not.toHaveBeenCalled();
  expect(mocks.saveSettings).not.toHaveBeenCalled();
});

it('tails the verified Splash process and caps the log lines and line length', async () => {
  await installSplashRuntime();
  await startSplashServer();
  mocks.pm2 = { ...mocks.pm2, status: 'errored' };
  mocks.probe.mockResolvedValue({ state: 'missing' });
  mocks.pm2Command.mockClear().mockResolvedValue({
    stdout: Array.from({ length: 50 }, (_, index) => `line ${index}`).join('\n'),
    stderr: `prefix${' '.repeat(2100)}engine failed\n`,
  });
  const status = await getSplashRuntimeStatus();
  expect(status).toMatchObject({ repairRecommended: true });
  expect(status.recentLogs).toHaveLength(40);
  expect(status.recentLogs[0]).toBe('line 11');
  expect(status.recentLogs.at(-1)).toHaveLength(2000);
  expect(status.recentLogs.at(-1)).toMatch(/engine failed$/);
  expect(mocks.pm2Command).toHaveBeenCalledWith(['logs', '42', '--nostream', '--lines', '40'], { timeoutMs: 3000 });
  mocks.pm2Command.mockClear();
  mocks.pm2 = { ...mocks.pm2, args: ['unrelated'] };
  await expect(getSplashRuntimeStatus()).resolves.toMatchObject({ recentLogs: [] });
  expect(mocks.pm2Command).not.toHaveBeenCalled();
});

it.each([[16, 65536], [48, 262144], [64, 524288], [128, 1000000]])('serves the %i GB memory-scaled context window when none is saved', async (memoryGb, expected) => {
  vi.spyOn(os, 'totalmem').mockReturnValue(memoryGb * 2 ** 30);
  await expect(getSplashManagedState()).resolves.toMatchObject({ requestedContextWindow: expected });
});

it('installs the verified bundle and checkpoint, starts only from cache, and stops only the owned PM2 instance', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(16 * 2 ** 30);
  await expect(getSplashManagedState()).resolves.toMatchObject({ installed: false, managed: false, requestedContextWindow: 65536 });
  await expect(startSplashServer()).rejects.toMatchObject({ code: 'SPLASH_NOT_INSTALLED' });
  expect(mocks.pm2Command).not.toHaveBeenCalled();

  const progress = vi.fn();
  await expect(installSplashRuntime({ onProgress: progress })).resolves.toMatchObject({ success: true });
  expect(mocks.download).toHaveBeenCalledWith(expect.objectContaining({
    url: 'https://github.com/incoai/splash/releases/download/1.9.0/splash-1.9.0-arm64-macos26.tar.gz',
    expectedSha256: '96a41123b4618e9023dbea8360a407200884be4b99f16c18652344a395a8bfe3',
  }));
  expect(progress.mock.calls.flat()).toContain('Downloading Inkling 2 Mini drafter: 50%');
  expect(progress.mock.calls.flat().join('\n')).not.toContain('unexpected URL');
  await expect(getSplashManagedState()).resolves.toMatchObject({ installed: true, managed: false, version: SPLASH_VERSION });
  expect(mocks.pm2Command).not.toHaveBeenCalled();

  await startSplashServer();
  expect(mocks.pm2Command.mock.calls[0][0]).toEqual(expect.arrayContaining([
    'start', '/usr/bin/env', SPLASH_APP, '--offline', '--host', '127.0.0.1', '--port', '8001', '--no-autorestart', '--max-context', '65536',
  ]));
  expect(mocks.pm2.args.slice(0, 2)).toEqual(['-i', `HOME=${join(splashRoot(), 'home')}`]);
  const status = await getSplashManagedState({ includeLogs: true });
  expect(status).toMatchObject({ installed: true, managed: true });
  const { recentLogs } = status;
  expect(recentLogs).toHaveLength(40);
  expect(recentLogs[0]).toBe('fixture line 70');
  expect(recentLogs.at(-1)).toBe('fixture line 109');
  expect(mocks.pm2Command).toHaveBeenCalledWith(['logs', '42', '--nostream', '--lines', '40'], { timeoutMs: 3000 });
  await expect(installSplashRuntime()).rejects.toThrow('Stop the PortOS-managed Splash');
  expect(mocks.download).toHaveBeenCalledTimes(1);
  await stopSplashServer();
  expect(mocks.pm2Command).toHaveBeenLastCalledWith(['delete', '42']);
  await expect(getSplashManagedState()).resolves.toMatchObject({ installed: true, managed: false, version: SPLASH_VERSION });
});

it('passes proxy and CA settings to prepare only, without forwarding provider credentials', async () => {
  vi.stubEnv('HTTPS_PROXY', 'http://example.com:1234');
  vi.stubEnv('SSL_CERT_FILE', '/tmp/example-ca.pem');
  vi.stubEnv('OPENAI_API_KEY', 'fake-provider-secret');
  await installSplashRuntime();

  for (const [command, args, , options] of mocks.command.mock.calls) {
    options.spawnImpl(command, args, { env: { OPENAI_API_KEY: 'fake-provider-secret' } });
    const [, , { env }] = mocks.spawn.mock.lastCall;
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env.PWD).toBe(options.cwd);
    expect(args.join(' ')).not.toContain('example.com');
    if (args.includes('prepare')) {
      expect(env).toMatchObject({ HTTPS_PROXY: 'http://example.com:1234', SSL_CERT_FILE: '/tmp/example-ca.pem' });
    } else {
      expect(env).not.toHaveProperty('HTTPS_PROXY');
      expect(env).not.toHaveProperty('SSL_CERT_FILE');
    }
  }

  await startSplashServer();
  expect(mocks.pm2.args.join(' ')).not.toMatch(/HTTPS_PROXY|SSL_CERT_FILE|OPENAI_API_KEY/);
});

it('resets the release idle timeout on progress and stops before extraction when the transfer stalls', async () => {
  const { streamResumableDownload, partialPathFor } = await vi.importActual('../lib/downloadPreflight.js');
  const requested = Promise.withResolvers();
  let body;
  const response = new Response(new ReadableStream({ start(controller) { body = controller; } }));
  mocks.download.mockImplementation((options) => streamResumableDownload({
    ...options,
    fetchImpl: async (_url, { signal }) => {
      signal.addEventListener('abort', () => body.error(signal.reason), { once: true });
      requested.resolve(signal);
      return response;
    },
  }));

  vi.useFakeTimers();
  const result = installSplashRuntime().catch((err) => err);
  try {
    const signal = await requested.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    body.enqueue(Buffer.from('release prefix'));
    const partial = partialPathFor(mocks.download.mock.lastCall[0].destPath);
    await vi.waitFor(async () => {
      expect(await readFile(partial, 'utf8')).toBe('release prefix');
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signal.aborted).toBe(true);
    expect(await result).toMatchObject({ code: 'SPLASH_DOWNLOAD_STALLED' });
    expect(mocks.command).not.toHaveBeenCalled();
    expect(await readFile(partial, 'utf8')).toBe('release prefix');
  } finally {
    body.error(new Error('Test transfer ended'));
    await result;
    vi.useRealTimers();
  }
});

it('reports SPLASH_DOWNLOAD_STALLED even when the download rejects with a generic ABORT_ERR', async () => {
  mocks.download.mockImplementation(async ({ onIdleStall }) => {
    onIdleStall();
    throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
  });
  await expect(installSplashRuntime()).rejects.toMatchObject({ status: 504, code: 'SPLASH_DOWNLOAD_STALLED' });
  expect(mocks.command).not.toHaveBeenCalled();
});

it('refuses to replace a listening process or delete a reserved-name PM2 process it did not launch', async () => {
  await installSplashRuntime();
  mocks.portUsed.mockResolvedValue(true);
  await expect(startSplashServer()).rejects.toMatchObject({ code: 'SPLASH_PORT_IN_USE' });
  mocks.pm2 = mockedApp({ status: 'online', pm_id: 7, args: ['/anywhere/splash', 'serve', '--port', '8001'] });
  await expect(stopSplashServer()).rejects.toThrow('will not stop an external process');
  await expect(startSplashServer()).rejects.toThrow('not owned by this PortOS installation');
  expect(mocks.pm2Command).not.toHaveBeenCalled();
});

it('preserves the old installed release when verification/preparation fails and publishes the update only after success', async () => {
  const old = '1.7.1';
  const marker = join(splashRoot(), 'active-version');
  await stageFakeRelease(join(splashRoot(), `runtime-${old}`));
  await writeFile(marker, old);
  const command = mocks.command.getMockImplementation();
  mocks.command.mockImplementation(async (...args) => args[1].includes('prepare') ? { success: false } : command(...args));
  await expect(installSplashRuntime()).rejects.toMatchObject({ code: 'SPLASH_INSTALL_FAILED' });
  await expect(readFile(marker, 'utf8')).resolves.toBe(old);
  await expect(getSplashManagedState()).resolves.toMatchObject({ version: old, updateAvailable: true });
  mocks.command.mockImplementation(command);
  await installSplashRuntime();
  await expect(getSplashManagedState()).resolves.toMatchObject({ version: SPLASH_VERSION, updateAvailable: false });
  expect(mocks.pm2Command).not.toHaveBeenCalled();
});

it('keeps install/update mutually exclusive with another install or start, even before the vendor download returns', async () => {
  let finishDownload;
  mocks.download.mockImplementation(() => new Promise((resolve) => { finishDownload = resolve; }));
  const installing = installSplashRuntime();
  await expect(installSplashRuntime()).rejects.toThrow('Another Splash operation');
  await expect(startSplashServer()).rejects.toThrow('Another Splash operation');
  await expect(getSplashManagedState()).resolves.toMatchObject({ installing: true });
  await vi.waitFor(() => expect(finishDownload).toBeTypeOf('function'));
  finishDownload({});
  await installing;
});

it('refuses an install the volume cannot hold before downloading, counting model bytes already cached', async () => {
  const home = join(splashRoot(), 'home');
  const hub = join(home, '.cache', 'huggingface', 'hub');
  await mkdir(join(hub, 'models--unsloth--Inkling-2-Mini-GGUF'), { recursive: true });
  await mkdir(join(hub, 'models--unsloth--Qwen4-35B-A3B-GGUF'), { recursive: true });
  await writeFile(join(hub, 'models--unsloth--Inkling-2-Mini-GGUF', 'cached-blob'), 'x'.repeat(8192));
  await writeFile(join(hub, 'models--unsloth--Qwen4-35B-A3B-GGUF', 'other-model-blob'), 'x'.repeat(65536));
  mocks.preflight.mockResolvedValue({ verdict: 'insufficient', freeBytes: 1 });
  await expect(installSplashRuntime()).rejects.toMatchObject({ code: 'DISK_INSUFFICIENT' });
  const { destPath, expectedBytes } = mocks.preflight.mock.calls[0][0];
  expect(destPath).toBe(home);
  // Only this model's cache counts: another prepared model's bytes stay on disk.
  expect(expectedBytes).toBeLessThan(17e9);
  expect(expectedBytes).toBeGreaterThan(17e9 - 65536);
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.command).not.toHaveBeenCalled();
});

it('requires verified model readiness before declaring Start complete', async () => {
  await installSplashRuntime();
  let resolveInitialProbe;
  mocks.probe.mockImplementationOnce(() => new Promise((resolve) => { resolveInitialProbe = resolve; }));
  const start = startSplashServer();
  const completion = vi.fn();
  const checkedStart = start.then(completion);
  await vi.waitFor(() => expect(resolveInitialProbe).toBeTypeOf('function'));
  expect(completion).not.toHaveBeenCalled();
  resolveInitialProbe({ state: 'external', model: 'some-other-model' });
  await checkedStart;
  expect(mocks.probe).toHaveBeenCalledTimes(2);
  expect(completion).toHaveBeenCalledWith({ success: true, message: 'Splash is ready with Inkling 2 Mini.' });
});

it('saves a per-machine next-start context and does not alter a running or external Splash instance', async () => {
  await expect(saveSplashContextWindow(262144)).resolves.toEqual({ requestedContextWindow: 262144 });
  expect(mocks.settings).toEqual({ localLlm: { backend: 'ollama', splash: { contextWindow: 262144 } }, theme: 'dark' });
  expect(mocks.pm2Command).not.toHaveBeenCalled();
  await installSplashRuntime();
  await startSplashServer();
  expect(mocks.pm2.args).toEqual(expect.arrayContaining(['--max-context', '262144']));
  await expect(saveSplashContextWindow(1000000)).rejects.toThrow('Stop Splash');
  await stopSplashServer();
  mocks.portUsed.mockResolvedValue(true);
  await expect(saveSplashContextWindow(1000000)).rejects.toThrow('external server');
  await expect(saveSplashContextWindow(1010000)).rejects.toMatchObject({ code: 'SPLASH_INVALID_CONTEXT' });
  expect(mocks.saveSettings).toHaveBeenCalledTimes(1);
});

it('defaults the cache to automatic and saves a primary-only SSD quota for the next start', async () => {
  expect(await getSplashManagedState()).toMatchObject({ requestedCacheDiskGib: 'auto' });
  await expect(saveSplashCacheDisk(64)).resolves.toEqual({ requestedCacheDiskGib: 64 });
  expect(mocks.settings).toEqual({ localLlm: { backend: 'ollama', splash: { cacheDiskGib: 64 } }, theme: 'dark' });
  expect(await getSplashManagedState()).toMatchObject({ requestedCacheDiskGib: 64 });
  await installSplashRuntime();
  await startSplashServer();
  expect(mocks.pm2.args).toEqual(expect.arrayContaining(['--max-cache-disk', '64G']));
  await expect(saveSplashCacheDisk('auto')).rejects.toThrow('Stop Splash');
  await stopSplashServer();
  mocks.portUsed.mockResolvedValue(true);
  await expect(saveSplashCacheDisk('auto')).rejects.toThrow('external server');
  await expect(saveSplashCacheDisk(0)).rejects.toMatchObject({ code: 'SPLASH_INVALID_CACHE_DISK' });
  mocks.portUsed.mockResolvedValue(false);
  await expect(saveSplashCacheDisk('auto')).resolves.toEqual({ requestedCacheDiskGib: 'auto' });
  await startSplashServer();
  expect(mocks.pm2.args).not.toContain('--max-cache-disk');
});

it('uninstalls a stopped Splash release but keeps the private model cache and settings', async () => {
  await installSplashRuntime();
  const cacheFile = join(splashRoot(), 'home', 'checkpoint');
  await writeFile(cacheFile, 'weights');
  const settings = structuredClone(mocks.settings);
  await expect(getSplashManagedState()).resolves.toMatchObject({ installed: true, canUninstall: true });
  mocks.portUsed.mockResolvedValueOnce(true);
  await expect(uninstallSplashRuntime()).rejects.toThrow(/free its port/);
  await expect(getSplashManagedState()).resolves.toMatchObject({ installed: true });
  await expect(uninstallSplashRuntime()).resolves.toMatchObject({ success: true });
  await expect(getSplashManagedState()).resolves.toMatchObject({ installed: false, canUninstall: false });
  await expect(readFile(join(splashRoot(), `runtime-${SPLASH_VERSION}`, 'install', 'launcher.py'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(cacheFile, 'utf8')).toBe('weights');
  expect(mocks.settings).toEqual(settings);
  expect(mocks.pm2Command).not.toHaveBeenCalled();
});

it('prepares a chosen reviewed model beside the cached default, serves it on Start and refuses unlisted or unprepared models', async () => {
  await installSplashRuntime();
  await expect(getSplashManagedState()).resolves.toMatchObject({
    selectedModel: 'inkling2-mini', preparedModels: ['inkling2-mini'], selectedModelPrepared: true,
  });
  await expect(saveSplashModel('example/unlisted-model')).rejects.toMatchObject({ code: 'SPLASH_INVALID_MODEL' });
  expect(mocks.settings.localLlm.splash?.model).toBeUndefined();

  await expect(saveSplashModel('qwen4-35b-a3b')).resolves.toMatchObject({
    selectedModel: 'qwen4-35b-a3b', preparedModels: ['inkling2-mini'], selectedModelPrepared: false,
  });
  await expect(startSplashServer()).rejects.toMatchObject({ code: 'SPLASH_MODEL_NOT_PREPARED' });
  expect(mocks.pm2Command).not.toHaveBeenCalled();

  mocks.command.mockClear();
  mocks.download.mockClear();
  await expect(installSplashRuntime({ expectedModel: 'inkling2-mini' })).rejects.toMatchObject({ code: 'SPLASH_MODEL_CHANGED' });
  await expect(startSplashServer({ expectedModel: 'inkling2-mini' })).rejects.toMatchObject({ code: 'SPLASH_MODEL_CHANGED' });
  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.pm2Command).not.toHaveBeenCalled();
  await expect(installSplashRuntime()).resolves.toMatchObject({ message: expect.stringContaining('Qwen4-35B-A3B') });
  expect(mocks.download).not.toHaveBeenCalled();
  const prepare = mocks.command.mock.calls.find(([, args]) => args.includes('prepare'))[1];
  expect(prepare).toEqual(expect.arrayContaining([
    '--model', 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M', '--revision', '85a51187d937d87d799be9a10fa30732ee31432c',
  ]));
  expect(prepare).not.toContain('remove');
  await expect(getSplashManagedState()).resolves.toMatchObject({
    preparedModels: ['inkling2-mini', 'qwen4-35b-a3b'], selectedModelPrepared: true,
  });

  const preset = { id: 'splash', type: 'api', endpoint: 'http://127.0.0.1:8001/v1', enabled: false, models: ['qwen4-35b-a3b'] };
  mocks.readProvider.mockResolvedValue(preset);
  mocks.updateProvider.mockImplementation(async (_id, changes, { assertCatalog }) => {
    assertCatalog([preset]);
    return { ...preset, ...changes };
  });
  mocks.probe.mockResolvedValue({ state: 'external', model: 'qwen4-35b-a3b' });
  await expect(startSplashServer()).resolves.toMatchObject({ message: 'Splash is ready with Qwen4-35B-A3B.' });
  expect(mocks.updateProvider).toHaveBeenCalledExactlyOnceWith('splash', { enabled: true }, { assertCatalog: expect.any(Function) });
  expect(mocks.settings.localLlm.splash.apiPresetOffered).toBe(true);
  const launch = mocks.pm2Command.mock.calls[0][0];
  expect(launch[launch.indexOf('--served-model-name') + 1]).toBe('qwen4-35b-a3b');
  expect(launch[launch.indexOf('--model') + 1]).toBe('unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M');
  await expect(saveSplashModel('inkling2-mini')).rejects.toThrow('Stop Splash before choosing another model');
});

it('marks a pre-vision release as needing re-preparation before starting with vision', async () => {
  const old = '1.7.2';
  await stageFakeRelease(join(splashRoot(), `runtime-${old}`));
  await writeFile(join(splashRoot(), 'active-version'), old);
  await expect(getSplashManagedState()).resolves.toMatchObject({
    version: old, updateAvailable: true, preparedModels: [], selectedModelPrepared: false,
  });
});

it('prepares and starts a capped companion without touching primary; stops only its own PM2 app', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  await startSplashServer();
  const primary = mocks.pm2;
  await prepareSplashCompanion();
  mocks.probe.mockImplementation(async (_model, options) => ({
    state: 'external', model: options?.companion ? 'muse-glimmer-1.5-30b' : 'inkling2-mini',
  }));
  await startSplashCompanion();
  expect(mocks.pm2).toBe(primary);
  expect(mocks.companion.args).toEqual(expect.arrayContaining([
    '--port', '8004', '--max-context', '131072', '--max-memory', '44G', '--disable-ane', '--served-model-name', 'muse-glimmer-1.5-30b',
  ]));
  expect(await getSplashCompanionStatus()).toMatchObject({ managed: true, state: 'running', prepared: true });
  await stopSplashServer();
  const runningCompanion = mocks.companion;
  const releaseDownloads = mocks.download.mock.calls.length;
  await expect(installSplashRuntime()).resolves.toMatchObject({ success: true });
  expect(mocks.companion).toBe(runningCompanion);
  expect(mocks.download.mock.calls).toHaveLength(releaseDownloads);
  await expect(uninstallSplashRuntime()).rejects.toThrow('Stop the Splash Glimmer companion');
  await stopSplashCompanion();
  expect(mocks.pm2Command).toHaveBeenCalledWith(['delete', '43']);
});

it('reports the companion status the runtime contract validates on every early return', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(16 * 2 ** 30);
  const unsupported = await getSplashCompanionStatus();
  expect(unsupported).toMatchObject({ state: 'unsupported', endpoint: null });
  expect(localRuntimeStatusResponse.safeParse(unsupported).success).toBe(true);
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  const uninstalled = await getSplashCompanionStatus();
  expect(uninstalled).toMatchObject({ state: 'stopped', installed: false, endpoint: null });
  expect(localRuntimeStatusResponse.safeParse(uninstalled).success).toBe(true);
});

it('rejects a busy companion port and refuses to stop an external process', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  await prepareSplashCompanion();
  mocks.portUsed.mockImplementation(async (port) => port === 8004);
  const calls = mocks.pm2Command.mock.calls.length;
  await expect(startSplashCompanion()).rejects.toMatchObject({ code: 'SPLASH_PORT_IN_USE' });
  await expect(stopSplashCompanion()).rejects.toThrow('will not stop an external process');
  expect(mocks.pm2Command.mock.calls).toHaveLength(calls);
});

it('upgrades a running PortOS-managed Splash by stopping, installing, and restarting it automatically', async () => {
  const old = '1.7.8';
  await stageFakeRelease(join(splashRoot(), `runtime-${old}`));
  await writeFile(join(splashRoot(), 'active-version'), old);
  await writeFile(join(splashRoot(), `runtime-${old}`, 'portos-prepared-models.json'), '{"models":["inkling2-mini"],"vision":true}\n');
  await startSplashServer();
  expect(await getSplashManagedState()).toMatchObject({ version: old, updateAvailable: true, managed: true });

  const progress = vi.fn();
  const result = await upgradeSplashRuntime({ onProgress: progress });
  expect(result).toMatchObject({
    success: true,
    version: SPLASH_VERSION,
    previousVersion: old,
    restarted: true,
    companionRestarted: false,
  });
  expect(progress.mock.calls.flat()).toContain('Stopping Splash before updating.');
  expect(progress.mock.calls.flat()).toContain(`Restarting Splash ${SPLASH_VERSION} with Inkling 2 Mini.`);
  expect(mocks.pm2Command).toHaveBeenCalledWith(['delete', '42']);
  expect(await getSplashManagedState()).toMatchObject({ version: SPLASH_VERSION, updateAvailable: false, managed: true });
});

it('upgrades a stopped Splash release without starting it afterwards', async () => {
  const old = '1.7.8';
  await stageFakeRelease(join(splashRoot(), `runtime-${old}`));
  await writeFile(join(splashRoot(), 'active-version'), old);

  const result = await upgradeSplashRuntime();
  expect(result).toMatchObject({
    success: true,
    version: SPLASH_VERSION,
    previousVersion: old,
    restarted: false,
    companionRestarted: false,
  });
  expect(mocks.pm2Command).not.toHaveBeenCalled();
  expect(await getSplashManagedState()).toMatchObject({ version: SPLASH_VERSION, updateAvailable: false, managed: false });
});

it('stops and restarts both primary Splash and the managed Glimmer companion across a release upgrade', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  const old = '1.7.8';
  await stageFakeRelease(join(splashRoot(), `runtime-${old}`));
  await writeFile(join(splashRoot(), 'active-version'), old);
  await writeFile(join(splashRoot(), `runtime-${old}`, 'portos-prepared-models.json'), '{"models":["inkling2-mini","muse-glimmer-1.5-30b"],"vision":true}\n');
  await startSplashServer();
  mocks.companion = mockedApp({
    name: SPLASH_COMPANION_APP,
    status: 'online',
    pm_id: 43,
    args: [
      '-i', `HOME=${join(splashRoot(), 'home')}`, 'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
      `HF_HOME=${join(splashRoot(), 'home', '.cache', 'huggingface')}`, 'HF_HUB_DISABLE_IMPLICIT_TOKEN=1',
      join(splashRoot(), `runtime-${old}`, 'python', 'bin', 'python3'),
      join(splashRoot(), `runtime-${old}`, 'install', 'launcher.py'),
      'serve', '--port', '8004',
    ],
  });
  mocks.probe.mockImplementation(async (_model, options) => ({
    state: 'external',
    model: options?.companion ? 'muse-glimmer-1.5-30b' : 'inkling2-mini',
  }));

  const result = await upgradeSplashRuntime();
  expect(result).toMatchObject({
    success: true,
    version: SPLASH_VERSION,
    previousVersion: old,
    restarted: true,
    companionRestarted: true,
  });
  expect(mocks.pm2Command).toHaveBeenCalledWith(['delete', '43']);
  expect(mocks.pm2Command).toHaveBeenCalledWith(['delete', '42']);
  expect(await getSplashManagedState()).toMatchObject({ version: SPLASH_VERSION, managed: true });
  expect(await getSplashCompanionStatus()).toMatchObject({ version: SPLASH_VERSION, managed: true, state: 'running', prepared: true });
});

it('restores the previous running Splash release when an upgrade fails, but not when cancelled', async () => {
  const old = '1.7.8';
  await stageFakeRelease(join(splashRoot(), `runtime-${old}`));
  await writeFile(join(splashRoot(), 'active-version'), old);
  await writeFile(join(splashRoot(), `runtime-${old}`, 'portos-prepared-models.json'), '{"models":["inkling2-mini"],"vision":true}\n');
  await startSplashServer();

  const originalCommand = mocks.command.getMockImplementation();
  mocks.command.mockImplementation(async (...args) => args[1].includes('prepare') ? { success: false } : originalCommand(...args));
  await expect(upgradeSplashRuntime()).rejects.toMatchObject({ code: 'SPLASH_INSTALL_FAILED' });
  expect(await getSplashManagedState()).toMatchObject({ version: old, updateAvailable: true, managed: true });

  const controller = new AbortController();
  mocks.download.mockImplementationOnce(async () => {
    controller.abort(new DOMException('Cancelled', 'AbortError'));
    throw controller.signal.reason;
  });
  await expect(upgradeSplashRuntime({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(await getSplashManagedState()).toMatchObject({ version: old, updateAvailable: true, managed: false });
});

it('refuses to stop an unowned PM2 app or external companion during Splash upgrade', async () => {
  const old = '1.7.8';
  await stageFakeRelease(join(splashRoot(), `runtime-${old}`));
  await writeFile(join(splashRoot(), 'active-version'), old);
  mocks.pm2 = mockedApp({ status: 'online', pm_id: 7, args: ['/other/splash', 'serve'] });
  await expect(upgradeSplashRuntime()).rejects.toThrow('not owned by this PortOS installation');
  expect(mocks.pm2Command).not.toHaveBeenCalled();

  mocks.pm2 = mockedApp();
  mocks.portUsed.mockImplementation(async (port) => port === 8004);
  await expect(upgradeSplashRuntime()).rejects.toThrow('Stop the Splash Glimmer companion');
  expect(mocks.pm2Command).not.toHaveBeenCalled();
});

it('manages two independent additional Splash instances without disturbing primary', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  await startSplashServer();
  const primary = mocks.pm2;
  const slot = { port: 8010, name: 'Qwen', model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  await saveSplashSlot(slot);
  await saveSplashSlot({ ...slot, port: 8011, name: 'Inkling', model: 'inkling2-mini' });
  await prepareSplashSlot(8010);
  mocks.probe.mockImplementation(async (model, options) => options?.port
    ? { state: mocks.slots.has(`portos-splash-slot-${options.port}`) ? 'external' : 'missing', model }
    : { state: 'external', model: 'inkling2-mini' });
  await startSplashSlot(8010);
  await startSplashSlot(8011);
  expect(mocks.pm2).toBe(primary);
  expect(mocks.slots.get('portos-splash-slot-8010').args).toEqual(expect.arrayContaining([
    '--port', '8010', '--max-memory', '40G', '--cache-dir', join(splashRoot(), 'slot-cache', '8010', slot.model),
  ]));
  expect((await getSplashSlots()).slots).toEqual([
    expect.objectContaining({ port: 8010, state: 'running', servedModel: slot.model }),
    expect.objectContaining({ port: 8011, state: 'running', servedModel: 'inkling2-mini' }),
  ]);
  await expect(removeSplashSlot(8010)).rejects.toThrow('Stop this instance');
  await stopSplashServer();
  mocks.probe.mockImplementation(async (model, options) => ({ state: mocks.slots.has(`portos-splash-slot-${options?.port}`) ? 'external' : 'missing', model }));
  await expect(uninstallSplashRuntime()).rejects.toThrow('Stop Splash instance');
  await stopSplashSlot(8010);
  await removeSplashSlot(8010);
  expect(mocks.slots.has('portos-splash-slot-8011')).toBe(true);
  expect(mocks.pm2.status).toBe('not_found');
  mocks.portUsed.mockImplementation(async port => port === 8012);
  await expect(saveSplashSlot({ ...slot, port: 8012 })).rejects.toThrow('free its port');
});

it('prepares and serves the same local GGUF on either primary or custom ports with the CLI-required identity', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  const store = join(mocks.data, 'ollama');
  const manifestDir = join(store, 'manifests', 'registry.ollama.ai', 'library', 'candidate');
  await mkdir(manifestDir, { recursive: true });
  await mkdir(join(store, 'blobs'), { recursive: true });
  const contents = 'GGUFfixture';
  const digest = createHash('sha256').update(contents).digest('hex');
  await writeFile(join(store, 'blobs', `sha256-${digest}`), contents);
  await writeFile(join(manifestDir, 'latest'), JSON.stringify({ layers: [{
    mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${digest}`, size: contents.length,
  }] }));
  mocks.storedModels = [{ id: 'candidate:latest' }];
  const choices = await getSplashSlots();
  expect(choices.localModels).toEqual([expect.objectContaining({ label: 'candidate:latest', vision: false })]);
  const model = choices.localModels[0].id;
  const slot = { port: 8010, name: 'Local candidate', model, contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  await expect(saveSplashSlot({ ...slot, model: `local-gguf-${'0'.repeat(64)}` })).rejects.toThrow('no longer installed');
  await saveSplashSlot(slot);
  await expect(startSplashSlot(8010)).rejects.toThrow('Prepare this instance model first');
  await expect(saveSplashModel(model)).resolves.toMatchObject({ selectedModel: model, selectedModelPrepared: false });
  await expect(startSplashServer()).rejects.toMatchObject({ code: 'SPLASH_MODEL_NOT_PREPARED' });
  mocks.download.mockClear();
  await prepareSplashSlot(8010);
  expect(mocks.command).toHaveBeenLastCalledWith(expect.any(String), expect.arrayContaining(['install/local.py', '--', join(splashRoot(), 'local-gguf', model, 'model.gguf')]), undefined, expect.any(Object));
  mocks.probe.mockImplementation(async (id, options) => ({ state: mocks.slots.has(`portos-splash-slot-${options?.port}`) ? 'external' : 'missing', model: id }));
  await startSplashSlot(8010);
  expect(mocks.slots.get('portos-splash-slot-8010').args).toEqual(expect.arrayContaining([
    '--model', `local/${model}`, '--model-dir', join(splashRoot(), 'local-gguf', model, 'model.gguf'), '--served-model-name', model, '--offline',
  ]));
  await stopSplashSlot(8010);
  expect((await getSplashSlots()).localModels[0]).toMatchObject({ id: model, prepared: true });
  await expect(getSplashManagedState()).resolves.toMatchObject({ selectedModel: model, selectedModelPrepared: true });
  await installSplashRuntime();
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.command.mock.calls.at(-1)[1]).toContain('install/local.py');
  mocks.probe.mockResolvedValue({ state: 'external', model });
  await startSplashServer();
  const args = mocks.pm2.args;
  expect(args[args.indexOf('--model') + 1]).toBe(`local/${model}`);
  expect(args[args.indexOf('--model-dir') + 1]).toBe(join(splashRoot(), 'local-gguf', model, 'model.gguf'));
  expect(args[args.indexOf('--served-model-name') + 1]).toBe(model);
  expect(args).toContain('--offline');
  expect(args).not.toContain('--revision');
  expect(mocks.updateProvider).not.toHaveBeenCalled();
  await stopSplashServer();
  await rm(join(store, 'blobs', `sha256-${digest}`));
  await expect(getSplashManagedState()).resolves.toMatchObject({ selectedModel: model, selectedModelPrepared: false });
  await expect(startSplashServer()).rejects.toThrow('no longer installed');
  await expect(saveSplashModel(model)).rejects.toThrow('no longer installed');
  await expect(startSplashSlot(8010)).rejects.toThrow('no longer installed');
});

it('allows removing or reassigning a positively identified unrelated HTTP listener without signaling external processes, while failing closed on live or indeterminate listeners', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  const slot = { port: 8010, name: 'Qwen', model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  await saveSplashSlot(slot);
  await saveSplashSlot({ ...slot, port: 8011, name: 'Inkling', model: 'inkling2-mini' });

  // Positively identified unrelated HTTP listener on port 8010 (unrecognized -> port-in-use).
  mocks.portUsed.mockImplementation(async port => port === 8010 || port === 8013);
  mocks.probe.mockImplementation(async (_model, options) => options?.port === 8010
    ? { state: 'unrecognized' }
    : { state: 'missing' });
  mocks.pm2Command.mockClear();

  const conflictStatus = await getSplashSlots();
  expect(conflictStatus.slots[0]).toMatchObject({
    port: 8010,
    state: 'port-in-use',
    canEdit: true,
    canRemove: true,
    detail: expect.stringContaining('linked Splash presets move automatically'),
    startBlockedReason: expect.stringContaining('Port 8010'),
  });

  // Cannot move to an already-configured slot port or an occupied target port.
  await expect(saveSplashSlot({ ...slot, port: 8011, previousPort: 8010 })).rejects.toThrow('already assigned');
  await expect(saveSplashSlot({ ...slot, port: 8013, previousPort: 8010 })).rejects.toThrow('free its port');
  await expect(saveSplashSlot({ ...slot, port: 8012, previousPort: 8099 })).rejects.toMatchObject({ code: 'SPLASH_SLOT_NOT_FOUND' });

  // Reassigning from a positively identified unrelated HTTP port 8010 to free port 8012 succeeds atomically without duplicates
  // and passes the port move mapping to syncSplashServiceInstances.
  mocks.syncSplash.mockImplementationOnce(async (_targets, opts) => {
    opts?.onPresetMigration?.({ status: 'ok', migratedPresetIds: ['preset-cli', 'preset-tui'], skippedPresetIds: [] });
    return ['splash-8012', 'splash-8010'];
  });
  const moveResult = await saveSplashSlot({ ...slot, port: 8012, previousPort: 8010 });
  expect(moveResult).toMatchObject({
    slot: expect.objectContaining({ port: 8012 }),
    migrationStatus: 'ok',
    migratedPresets: 2,
    migratedPresetIds: ['preset-cli', 'preset-tui'],
    skippedPresetIds: [],
  });
  expect(mocks.syncSplash).toHaveBeenLastCalledWith(
    [{ port: 8012, name: 'Qwen', model: 'qwen4-35b-a3b' }],
    expect.objectContaining({
      disablePorts: [8010],
      portMoves: [{ fromPort: 8010, toPort: 8012 }],
      onPresetMigration: expect.any(Function),
    }),
  );
  expect(mocks.pm2Command).not.toHaveBeenCalled();
  expect(mocks.settings.localLlm.splash.slots.map(item => item.port)).toEqual([8012, 8011]);
  expect(mocks.settings.localLlm.splash.slots[0]).not.toHaveProperty('previousPort');

  // Graph write failure during a port move must report failed migrationStatus and migrationError instead of empty success.
  mocks.syncSplash.mockRejectedValueOnce(new Error('graph write failed'));
  const failedSyncMove = await saveSplashSlot({ ...slot, port: 8015, previousPort: 8012 });
  expect(failedSyncMove).toMatchObject({
    slot: expect.objectContaining({ port: 8015 }),
    migrationStatus: 'failed',
    migrationError: 'graph write failed',
    migratedPresets: 0,
    migratedPresetIds: [],
    skippedPresetIds: [],
  });

  // Occupied destination slug reporting skipped IDs and failure status flows through saveSplashSlot.
  mocks.syncSplash.mockImplementationOnce(async (_targets, opts) => {
    opts?.onPresetMigration?.({
      status: 'failed',
      migratedPresetIds: [],
      skippedPresetIds: ['preset-cli'],
      error: 'Destination service splash-8012 is occupied by a non-managed provider connection.',
    });
    return ['splash-8015'];
  });
  const blockedDestMove = await saveSplashSlot({ ...slot, port: 8012, previousPort: 8015 });
  expect(blockedDestMove).toMatchObject({
    slot: expect.objectContaining({ port: 8012 }),
    migrationStatus: 'failed',
    migrationError: 'Destination service splash-8012 is occupied by a non-managed provider connection.',
    migratedPresets: 0,
    migratedPresetIds: [],
    skippedPresetIds: ['preset-cli'],
  });

  // Occupied port + /ready timeout/fetch failure (missing) is indeterminate and must fail closed.
  mocks.portUsed.mockImplementation(async port => port === 8012);
  for (const probeState of [{ state: 'missing' }, { state: 'unrecognized', indeterminate: true }]) {
    mocks.probe.mockResolvedValue(probeState);
    const indeterminateStatus = await getSplashSlots();
    expect(indeterminateStatus.slots[0]).toMatchObject({
      port: 8012,
      state: 'port-in-use',
      canEdit: false,
      canRemove: false,
      detail: expect.stringContaining('could not verify'),
    });
    await expect(removeSplashSlot(8012)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    await expect(saveSplashSlot({ ...slot, port: 8014, previousPort: 8012 })).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  }
  expect(mocks.pm2Command).not.toHaveBeenCalled();
  expect(mocks.settings.localLlm.splash.slots.map(item => item.port)).toEqual([8012, 8011]);

  // Occupied port + not-ready (e.g. /ready succeeded but /v1/models failed/timed out) must fail closed.
  mocks.probe.mockImplementation(async (_model, options) => options?.port === 8012
    ? { state: 'not-ready' }
    : { state: 'missing' });
  const notReadyStatus = await getSplashSlots();
  expect(notReadyStatus.slots[0]).toMatchObject({
    port: 8012,
    state: 'not-ready',
    canEdit: false,
    canRemove: false,
    detail: expect.stringContaining('model list could not be verified'),
  });
  await expect(removeSplashSlot(8012)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  await expect(saveSplashSlot({ ...slot, port: 8014, previousPort: 8012 })).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  expect(mocks.pm2Command).not.toHaveBeenCalled();

  // A live unmanaged Splash server on port 8012 cannot be forgotten via move or remove until stopped.
  mocks.probe.mockImplementation(async (model, options) => options?.port === 8012
    ? { state: 'external', model }
    : { state: 'missing' });
  const externalStatus = await getSplashSlots();
  expect(externalStatus.slots[0]).toMatchObject({
    port: 8012,
    state: 'external',
    canEdit: false,
    canRemove: false,
    detail: expect.stringContaining('protect served model files'),
  });
  await expect(removeSplashSlot(8012)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  await expect(saveSplashSlot({ ...slot, port: 8014, previousPort: 8012 })).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  expect(mocks.pm2Command).not.toHaveBeenCalled();
  expect(mocks.settings.localLlm.splash.slots.map(item => item.port)).toEqual([8012, 8011]);

  // Once port 8012 is positively identified as an unrelated HTTP service (unrecognized), removing succeeds without touching PM2.
  mocks.probe.mockResolvedValue({ state: 'unrecognized' });
  await expect(removeSplashSlot(8012)).resolves.toEqual({ removed: true });
  expect(mocks.pm2Command).not.toHaveBeenCalled();
  expect(mocks.settings.localLlm.splash.slots.map(item => item.port)).toEqual([8011]);

  // Moving an actively owned PortOS slot is still rejected until stopped.
  mocks.portUsed.mockResolvedValue(false);
  mocks.probe.mockImplementation(async (model, options) => ({
    state: mocks.slots.has(`portos-splash-slot-${options?.port}`) ? 'external' : 'missing',
    model,
  }));
  await startSplashSlot(8011);
  await expect(saveSplashSlot({ ...slot, port: 8014, previousPort: 8011 })).rejects.toThrow('Stop this instance before moving');
  await expect(removeSplashSlot(8011)).rejects.toThrow('Stop this instance before removing');

  // Unknown PM2 state emits recovery guidance and disables edit/remove.
  mocks.pm2Status.mockImplementation(async name => name === 'portos-splash-slot-8011' ? null : mockedApp({ name }));
  mocks.probe.mockResolvedValue({ state: 'missing' });
  const unknownStatus = await getSplashSlots();
  expect(unknownStatus.slots[0]).toMatchObject({
    port: 8011,
    state: 'unknown',
    canEdit: false,
    canRemove: false,
    detail: expect.stringContaining('PM2'),
  });
});

it('holds both source and destination instance locks across the full port reassignment move', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  const slotA = { port: 8010, name: 'Slot A', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 16, cacheDiskGib: 32 };
  const slotB = { port: 8011, name: 'Slot B', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 16, cacheDiskGib: 32 };
  await saveSplashSlot(slotA);
  await saveSplashSlot(slotB);

  // Hold saveSplashSlot mid-move while checking the destination port (8012).
  const moveGate = Promise.withResolvers();
  const moveEntered = Promise.withResolvers();
  const originalPortUsed = mocks.portUsed.getMockImplementation();
  mocks.portUsed.mockImplementation(async port => {
    if (port === 8012) {
      moveEntered.resolve();
      await moveGate.promise;
    }
    return originalPortUsed ? originalPortUsed(port) : false;
  });

  const moving = saveSplashSlot({ ...slotA, port: 8012, previousPort: 8010 });
  try {
    await moveEntered.promise;
    // Concurrent start/remove on the source port (8010) and destination port (8012) are rejected.
    await expect(startSplashSlot(8010)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    await expect(removeSplashSlot(8010)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    await expect(startSplashSlot(8012)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    // Unrelated port 8011 remains free to operate concurrently.
    await expect(saveSplashSlot({ ...slotB, name: 'Slot B Updated' })).resolves.toMatchObject({
      slot: expect.objectContaining({ port: 8011, name: 'Slot B Updated' }),
    });
    expect(mocks.slots.has('portos-splash-slot-8010')).toBe(false);
  } finally {
    moveGate.resolve();
    await moving;
  }
  expect(mocks.settings.localLlm.splash.slots.map(item => item.port)).toEqual([8012, 8011]);

  // Conversely, while startSplashSlot(8012) is in flight, moving 8012 -> 8014 is rejected.
  mocks.portUsed.mockResolvedValue(false);
  const startGate = Promise.withResolvers();
  mocks.probe.mockImplementation(async (model, options) => {
    if (options?.port === 8012) {
      await startGate.promise;
      return { state: 'external', model };
    }
    return { state: 'missing' };
  });
  const starting = startSplashSlot(8012);
  try {
    await vi.waitFor(() => expect(mocks.slots.has('portos-splash-slot-8012')).toBe(true));
    await expect(saveSplashSlot({ ...slotA, port: 8014, previousPort: 8012 })).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  } finally {
    startGate.resolve();
    await starting;
  }
});

it('preserves Ollama GGUF deletion safety by refusing to forget a slot with a live unmanaged Splash server', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  const store = join(mocks.data, 'ollama');
  const directory = join(store, 'manifests', 'registry.ollama.ai', 'library', 'unmanaged');
  const contents = 'GGUF-unmanaged-fixture';
  const digest = createHash('sha256').update(contents).digest('hex');
  await mkdir(join(store, 'blobs'), { recursive: true });
  await mkdir(directory, { recursive: true });
  await writeFile(join(store, 'blobs', `sha256-${digest}`), contents);
  await writeFile(join(directory, 'latest'), JSON.stringify({
    layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${digest}`, size: contents.length }],
  }));
  mocks.storedModels = [{ id: 'unmanaged:latest' }];
  const model = (await getSplashSlots()).localModels[0].id;

  // Slot is configured on port 8010 with a built-in model, while an unmanaged Splash on 8010 serves the local GGUF.
  const slot = { port: 8010, name: 'External GGUF', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 16, cacheDiskGib: 32 };
  await saveSplashSlot(slot);
  mocks.portUsed.mockImplementation(async port => port === 8010);
  mocks.probe.mockImplementation(async (_expected, options) => options?.port === 8010
    ? { state: 'external', model }
    : { state: 'missing' });

  await expect(removeSplashSlot(8010)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  await expect(saveSplashSlot({ ...slot, port: 8012, previousPort: 8010 })).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });

  // During a transient /ready timeout (missing), ambiguous HTTP error (indeterminate unrecognized), or /v1/models failure (not-ready), the slot still cannot be forgotten and GGUF deletion remains blocked.
  const remove = vi.fn().mockResolvedValue({ success: true });
  const { deleteOllamaModelWithSplashCleanup } = await import('./splashServerManager.js');
  for (const probeState of [{ state: 'missing' }, { state: 'unrecognized', indeterminate: true }, { state: 'not-ready' }, { state: 'external', model }]) {
    mocks.probe.mockImplementation(async (_expected, options) => options?.port === 8010
      ? probeState
      : { state: 'missing' });
    await expect(removeSplashSlot(8010)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    await expect(saveSplashSlot({ ...slot, port: 8012, previousPort: 8010 })).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    await expect(deleteOllamaModelWithSplashCleanup('unmanaged:latest', remove)).rejects.toMatchObject({ status: 409, code: 'SPLASH_MODEL_IN_USE' });
  }
  expect(remove).not.toHaveBeenCalled();
});

it('runs stopSplashSlot, saveSplashSlot, startSplashCompanion, and stopSplashServer concurrently while another slot prepares or starts', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  await prepareSplashCompanion();
  await startSplashServer();
  const slotA = { port: 8010, name: 'Slot A', model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  const slotB = { port: 8011, name: 'Slot B', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 16, cacheDiskGib: 32 };
  const slotC = { port: 8012, name: 'Slot C', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 16, cacheDiskGib: 32 };
  await saveSplashSlot(slotA);
  await saveSplashSlot(slotB);
  mocks.probe.mockImplementation(async (model, options) => {
    if (options?.companion) return { state: 'external', model: 'muse-glimmer-1.5-30b' };
    if (options?.port) return { state: mocks.slots.has(`portos-splash-slot-${options.port}`) ? 'external' : 'missing', model };
    return { state: 'external', model: 'inkling2-mini' };
  });
  await startSplashSlot(8011);

  // Hold slot A inside prepareSplashSlot (model download).
  const prepareGate = Promise.withResolvers();
  const originalCommand = mocks.command.getMockImplementation();
  mocks.command.mockImplementation(async (cmd, args, onLine, options) => {
    if (args.includes('prepare') && args.includes('unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M')) {
      await prepareGate.promise;
    }
    return originalCommand(cmd, args, onLine, options);
  });

  const preparingA = prepareSplashSlot(8010);
  try {
    await vi.waitFor(() => {
      expect(mocks.command).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['prepare', 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M']), expect.any(Function), expect.any(Object));
    });
    // Independent instance operations succeed concurrently with slot A's prepare.
    await expect(stopSplashSlot(8011)).resolves.toMatchObject({ success: true });
    await expect(saveSplashSlot(slotC)).resolves.toMatchObject({ slot: expect.objectContaining({ port: 8012 }) });
    await expect(startSplashCompanion()).resolves.toBeUndefined();
    await expect(stopSplashServer()).resolves.toMatchObject({ success: true });
  } finally {
    prepareGate.resolve();
    await preparingA;
  }

  // Also verify concurrency while slot A is warming up inside startSplashSlot.
  await stopSplashCompanion();
  await startSplashServer();
  await startSplashSlot(8011);
  const startGate = Promise.withResolvers();
  mocks.probe.mockImplementation(async (model, options) => {
    if (options?.port === 8010) {
      await startGate.promise;
      return { state: 'external', model };
    }
    if (options?.companion) return { state: 'external', model: 'muse-glimmer-1.5-30b' };
    if (options?.port) return { state: mocks.slots.has(`portos-splash-slot-${options.port}`) ? 'external' : 'missing', model };
    return { state: 'external', model: 'inkling2-mini' };
  });

  const startingA = startSplashSlot(8010);
  try {
    await vi.waitFor(() => expect(mocks.slots.has('portos-splash-slot-8010')).toBe(true));
    await expect(stopSplashSlot(8011)).resolves.toMatchObject({ success: true });
    await expect(saveSplashSlot({ ...slotC, name: 'Slot C Updated' })).resolves.toMatchObject({ slot: expect.objectContaining({ name: 'Slot C Updated' }) });
    await expect(startSplashCompanion()).resolves.toBeUndefined();
    await expect(stopSplashServer()).resolves.toMatchObject({ success: true });
  } finally {
    startGate.resolve();
    await startingA;
  }
});

it('rejects same-port operations, same-model preparations, and bundle upgrade/uninstall during active slot work with HTTP 409 SPLASH_CONFLICT', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  const slotA = { port: 8010, name: 'Slot A', model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  const slotB = { port: 8011, name: 'Slot B', model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  await saveSplashSlot(slotA);
  await saveSplashSlot(slotB);

  const prepareGate = Promise.withResolvers();
  const originalCommand = mocks.command.getMockImplementation();
  mocks.command.mockImplementation(async (cmd, args, onLine, options) => {
    if (args.includes('prepare') && args.includes('unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M')) {
      await prepareGate.promise;
    }
    return originalCommand(cmd, args, onLine, options);
  });

  const preparingA = prepareSplashSlot(8010);
  try {
    await vi.waitFor(() => {
      expect(mocks.command).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['prepare', 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M']), expect.any(Function), expect.any(Object));
    });
    // Same port rejected.
    await expect(stopSplashSlot(8010)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    await expect(saveSplashSlot(slotA)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    // Different port preparing the SAME model ID rejected by per-model lock.
    await expect(prepareSplashSlot(8011)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    // Exclusive bundle mutations rejected while reader lock is held.
    await expect(upgradeSplashRuntime()).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    await expect(uninstallSplashRuntime()).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  } finally {
    prepareGate.resolve();
    await preparingA;
  }

  // Exclusive bundle write rejects instance operations while active.
  const upgradeGate = Promise.withResolvers();
  mocks.command.mockImplementation(async (cmd, args, onLine, options) => {
    if (args.includes('prepare')) await upgradeGate.promise;
    return originalCommand(cmd, args, onLine, options);
  });
  const upgrading = upgradeSplashRuntime();
  try {
    await vi.waitFor(() => expect(mocks.command).toHaveBeenCalled());
    await expect(saveSplashSlot(slotB)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
    await expect(stopSplashSlot(8010)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  } finally {
    upgradeGate.resolve();
    await upgrading;
  }
});

it('computes companion canStart/canInstall from companionDaemon and exclusive bundle state rather than primary daemon', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  const probeGate = Promise.withResolvers();
  mocks.probe.mockImplementation(async (model, options) => {
    if (!options?.companion && !options?.port) {
      await probeGate.promise;
      return { state: 'external', model };
    }
    return { state: 'missing' };
  });

  const startingPrimary = startSplashServer();
  try {
    await vi.waitFor(() => expect(mocks.pm2.status).toBe('online'));
    // Primary daemon is busy starting, but companion is idle and no bundle write is active.
    await expect(getSplashCompanionStatus()).resolves.toMatchObject({ canInstall: true, canStart: false });
  } finally {
    probeGate.resolve();
    await startingPrimary;
  }
});

it('protects configured local GGUFs and removes private stage/cache only after their last source alias is deleted', async () => {
  await installSplashRuntime();
  const store = join(mocks.data, 'ollama');
  const directory = join(store, 'manifests', 'registry.ollama.ai', 'library', 'candidate');
  await mkdir(directory, { recursive: true });
  await mkdir(join(store, 'blobs'), { recursive: true });
  const contents = 'GGUFfixture';
  const digest = createHash('sha256').update(contents).digest('hex');
  await writeFile(join(store, 'blobs', `sha256-${digest}`), contents);
  const manifest = JSON.stringify({ layers: [{
    mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${digest}`, size: contents.length,
  }] });
  await writeFile(join(directory, 'latest'), manifest);
  await writeFile(join(directory, 'alias'), manifest);
  mocks.storedModels = [{ id: 'candidate:latest' }, { id: 'candidate:alias' }];
  const model = (await getSplashSlots()).localModels[0].id;
  const slot = { port: 8010, name: 'Local candidate', model, contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await saveSplashSlot(slot);
  const remove = vi.fn(async () => ({ success: true }));
  const { deleteOllamaModelWithSplashCleanup } = await import('./splashServerManager.js');
  await expect(deleteOllamaModelWithSplashCleanup('candidate:latest', remove)).rejects.toThrow('configured in Splash');
  expect(remove).not.toHaveBeenCalled();
  await removeSplashSlot(8010);
  const cache = join(splashRoot(), 'slot-cache', '8010', model);
  await mkdir(cache, { recursive: true });
  await writeFile(join(cache, 'fixture'), 'kv');
  const removeLatest = vi.fn(async () => {
    await rm(join(directory, 'latest'));
    mocks.storedModels = [{ id: 'candidate:alias' }];
    return { success: true };
  });
  await expect(deleteOllamaModelWithSplashCleanup('candidate:latest', removeLatest)).resolves.toEqual({ success: true });
  expect(await readFile(join(cache, 'fixture'), 'utf8')).toBe('kv');
  const removeAlias = vi.fn(async () => {
    await rm(join(directory, 'alias'));
    mocks.storedModels = [];
    return { success: true };
  });
  await expect(deleteOllamaModelWithSplashCleanup('candidate:alias', removeAlias)).resolves.toEqual({ success: true });
  await expect(readFile(join(cache, 'fixture'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(store, 'blobs', `sha256-${digest}`), 'utf8')).toBe(contents);
});

it('disables the derived service on removeSplashSlot and re-syncs when the port is reused', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  const slot = { port: 8010, name: 'Slot A', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  await saveSplashSlot(slot);
  expect(mocks.syncSplash).toHaveBeenLastCalledWith(
    [{ port: 8010, name: 'Slot A', model: 'inkling2-mini' }],
    {},
  );

  mocks.syncSplash.mockClear();
  await removeSplashSlot(8010);
  expect(mocks.syncSplash).toHaveBeenCalledExactlyOnceWith([], { disablePorts: [8010] });

  mocks.syncSplash.mockClear();
  await saveSplashSlot({ ...slot, name: 'Reused Slot', model: 'qwen4-35b-a3b' });
  expect(mocks.syncSplash).toHaveBeenCalledExactlyOnceWith(
    [{ port: 8010, name: 'Reused Slot', model: 'qwen4-35b-a3b' }],
    {},
  );
});

it('prevents a stale getSplashSlots status refresh from reverting a concurrent save or removal', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  const initial = { port: 8010, name: 'Original', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  await saveSplashSlot(initial);
  mocks.syncSplash.mockClear();

  const probeGate = Promise.withResolvers();
  const probeEntered = Promise.withResolvers();
  mocks.probe.mockImplementation(async (model, options) => {
    if (options?.port === 8010) {
      probeEntered.resolve();
      await probeGate.promise;
    }
    return { state: 'missing' };
  });

  // Start a slow status GET that snapshots port 8010 with inkling2-mini.
  const slowGet = getSplashSlots();
  await probeEntered.promise;

  // Concurrently save a new model on port 8010 while the GET is still probing.
  await saveSplashSlot({ ...initial, name: 'Updated', model: 'qwen4-35b-a3b' });
  expect(mocks.syncSplash).toHaveBeenCalledWith(
    [{ port: 8010, name: 'Updated', model: 'qwen4-35b-a3b' }],
    {},
  );

  // Release the stale GET and confirm its shouldApply guard refuses to revert the save.
  probeGate.resolve();
  await slowGet;
  const getSyncCall = mocks.syncSplash.mock.calls.find(([, opts]) => opts?.reconcileAbsent === true);
  expect(getSyncCall).toBeDefined();
  expect(getSyncCall[1].shouldApply()).toBe(false);
});

it('locks Splash preset creation against concurrent slot removal and guards its graph sync', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  mocks.probe.mockResolvedValue({ state: 'missing' });
  await installSplashRuntime();
  const slot = { port: 8010, name: 'Writing Slot', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  await saveSplashSlot(slot);
  mocks.syncSplash.mockClear();

  const createGate = Promise.withResolvers();
  const createEntered = Promise.withResolvers();

  // Start locked preset creation and pause while the creation callback is running.
  const presetCreation = withSplashPresetTarget({ port: 8010, model: 'inkling2-mini' }, async ({ target }) => {
    createEntered.resolve(target);
    await createGate.promise;
    return { createdFor: target.slug };
  });
  const capturedTarget = await createEntered.promise;
  expect(capturedTarget).toMatchObject({ port: 8010, slug: 'splash-8010', model: 'inkling2-mini' });

  // While preset creation holds the per-instance lock, removal or model edit on the same port is blocked.
  await expect(removeSplashSlot(8010)).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
  await expect(saveSplashSlot({ ...slot, model: 'qwen4-35b-a3b' })).rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });

  // Confirm the graph sync inside withSplashPresetTarget used a generation guard.
  const presetSyncCall = mocks.syncSplash.mock.calls.find(([targets]) => targets?.[0]?.port === 8010);
  expect(presetSyncCall).toBeDefined();
  expect(typeof presetSyncCall[1]?.shouldApply).toBe('function');
  expect(presetSyncCall[1].shouldApply()).toBe(true);

  createGate.resolve();
  await expect(presetCreation).resolves.toEqual({ createdFor: 'splash-8010' });

  // Once removed, a subsequent preset creation attempt is rejected and cannot re-enable the service.
  mocks.syncSplash.mockClear();
  await removeSplashSlot(8010);
  expect(mocks.syncSplash).toHaveBeenCalledExactlyOnceWith([], { disablePorts: [8010] });
  mocks.syncSplash.mockClear();

  await expect(
    withSplashPresetTarget({ port: 8010, model: 'inkling2-mini' }, async () => ({ ok: true })),
  ).rejects.toMatchObject({ status: 409, code: 'SPLASH_PRESET_UNAVAILABLE' });
  expect(mocks.syncSplash).not.toHaveBeenCalled();
});

it('rejects Splash preset creation when a slot removal is already in progress', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(128 * 2 ** 30);
  await installSplashRuntime();
  const slot = { port: 8010, name: 'Writing Slot', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  await saveSplashSlot(slot);
  mocks.syncSplash.mockClear();

  const removeGate = Promise.withResolvers();
  const removeEntered = Promise.withResolvers();
  mocks.syncSplash.mockImplementationOnce(async () => {
    removeEntered.resolve();
    await removeGate.promise;
    return ['splash-8010'];
  });

  const removal = removeSplashSlot(8010);
  await removeEntered.promise;

  // Concurrent preset creation while removal holds the port lock must fail immediately without syncing.
  await expect(
    withSplashPresetTarget({ port: 8010, model: 'inkling2-mini' }, async () => ({ ok: true })),
  ).rejects.toMatchObject({ status: 409, code: 'SPLASH_PRESET_UNAVAILABLE' });

  removeGate.resolve();
  await removal;
  expect(mocks.syncSplash).toHaveBeenCalledTimes(1);
  expect(mocks.syncSplash).toHaveBeenCalledWith([], { disablePorts: [8010] });
});

