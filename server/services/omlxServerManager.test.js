import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { makeProxy, cleanup } = await vi.hoisted(async () => (await import('../lib/mockPathsDataRoot.js')).mockPathsDataRoot());
vi.mock('../lib/paths.js', async (importOriginal) => makeProxy(await importOriginal()));
afterAll(cleanup);

const mocks = vi.hoisted(() => ({
  state: '/example/state',
  installed: vi.fn(),
  release: vi.fn(),
  install: vi.fn(),
  removeReleases: vi.fn(),
  listReleases: vi.fn(),
  daemon: {
    recentLogs: vi.fn(async () => ['boom']),
    operation: () => null,
    withOperation: (_operation, run) => run(),
    requireStatus: vi.fn(async () => ({ app: null, active: false, owned: false })),
    assertNameAvailable: vi.fn(),
    assertPortFree: vi.fn(),
    hasListener: vi.fn(async () => false),
    remove: vi.fn(),
    launch: vi.fn(),
    waitUntilReady: vi.fn(),
    read: vi.fn(async () => ({ app: null, active: false, owned: false })),
  },
}));
vi.mock('../lib/managedDaemon.js', () => ({ createBundleDaemon: () => mocks.daemon }));
vi.mock('../lib/runtimeEnv.js', async (original) => ({
  ...await original(), usesInstallSidecars: () => true, ISOLATED_SIDECARS_REASON: 'isolated',
}));
vi.mock('./omlxManagedRuntime.js', () => ({
  installPinnedOmlx: mocks.install,
  listOmlxReleaseDirectories: mocks.listReleases,
  removeOmlxReleases: mocks.removeReleases,
  omlxData: () => mocks.state,
  omlxExecutable: (version) => `/example/runtime-${version}/omlx-cli`,
  omlxRelease: mocks.release,
  readInstalledOmlxVersion: mocks.installed,
  OMLX_UNSUPPORTED_REASON: 'unsupported',
  OMLX_VERSION: '0.8.5',
}));

import { composeProviderEnv } from '../lib/cliChildEnv.js';
import { localServerKeyForUrl } from '../lib/localServerKeys.js';
import { omlxModelById } from '../lib/omlxModels.js';
import { getOmlxRuntimeStatus, installOmlxRuntime, probeOmlxEndpoint, startOmlxServer, stopOmlxServer, uninstallOmlxRuntime, withStoppedOmlx } from './omlxServerManager.js';

beforeEach(() => vi.resetAllMocks());

describe('oMLX managed readiness', () => {
  it('reports an incomplete install as missing in runtime status', async () => {
    mocks.installed.mockResolvedValue(null);
    mocks.release.mockResolvedValue({ file: 'fixture.dmg' });

    await expect(getOmlxRuntimeStatus()).resolves.toMatchObject({ installed: false, version: null, state: 'unknown' });
  });

  it('gates recentLogs on includeLogs', async () => {
    mocks.installed.mockResolvedValue('0.8.5');
    mocks.release.mockResolvedValue({ file: 'fixture.dmg' });
    mocks.daemon.read.mockResolvedValue({ app: { status: 'not_found' }, owned: false, active: false });
    mocks.daemon.recentLogs.mockResolvedValue(['boom']);

    await expect(getOmlxRuntimeStatus()).resolves.toMatchObject({ recentLogs: [] });
    await expect(getOmlxRuntimeStatus({ includeLogs: true })).resolves.toMatchObject({ recentLogs: ['boom'] });
  });

  it.each(['errored', 'stopped'])('surfaces an owned %s PM2 process as an error with logs', async (pm2Status) => {
    mocks.installed.mockResolvedValue('0.8.5');
    mocks.release.mockResolvedValue({ file: 'fixture.dmg' });
    mocks.daemon.read.mockResolvedValue({ app: { status: pm2Status }, owned: true, active: false });
    mocks.daemon.hasListener.mockResolvedValue(false);
    mocks.daemon.recentLogs.mockResolvedValue(['Traceback']);

    await expect(getOmlxRuntimeStatus({ includeLogs: true })).resolves.toMatchObject({
      state: 'error', reason: expect.stringContaining('exited'), recentLogs: ['Traceback'],
    });
  });

  it('keeps a not-owned stopped entry as stopped', async () => {
    mocks.installed.mockResolvedValue('0.8.5');
    mocks.release.mockResolvedValue({ file: 'fixture.dmg' });
    mocks.daemon.read.mockResolvedValue({ app: { status: 'stopped' }, owned: false, active: false });
    await expect(getOmlxRuntimeStatus()).resolves.toMatchObject({ state: 'stopped' });
  });

  it('reinstalls an oMLX marker whose CLI is missing', async () => {
    mocks.installed.mockResolvedValue(null);
    mocks.release.mockResolvedValue({ file: 'fixture.dmg' });
    mocks.install.mockResolvedValue('0.8.5');

    await expect(installOmlxRuntime()).resolves.toEqual({ version: '0.8.5' });
    expect(mocks.daemon.requireStatus).toHaveBeenCalledWith(null);
    expect(mocks.install).toHaveBeenCalledWith(expect.objectContaining({ release: { file: 'fixture.dmg' } }));
  });

  it('accepts a healthy loopback response from the exact PM2 PID', async () => {
    const request = vi.fn(async () => Response.json({ status: 'healthy', pid: 1234 }));
    await expect(probeOmlxEndpoint(1234, request)).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith('http://127.0.0.1:8003/health', expect.objectContaining({ redirect: 'error' }));
    await expect(probeOmlxEndpoint(4321, request)).resolves.toBe(false);
  });

  it('rejects wrong payloads, non-200 responses and unknown PIDs', async () => {
    await expect(probeOmlxEndpoint(1234, async () => new Response('not oMLX'))).resolves.toBe(false);
    await expect(probeOmlxEndpoint(1234, async () => Response.json({ status: 'healthy', pid: 1234 }, { status: 500 }))).resolves.toBe(false);
    const request = vi.fn();
    await expect(probeOmlxEndpoint(undefined, request)).resolves.toBe(false);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('oMLX settings at start', () => {
  const file = () => join(mocks.state, 'settings.json');
  const startWith = async (saved) => {
    if (saved !== undefined) await writeFile(file(), saved);
    await startOmlxServer();
    return JSON.parse(await readFile(file(), 'utf8'));
  };
  beforeEach(async () => {
    mocks.state = await mkdtemp(join(tmpdir(), 'portos-omlx-'));
    mocks.installed.mockResolvedValue('0.8.5');
    mocks.release.mockResolvedValue({ file: 'fixture.dmg' });
    mocks.daemon.requireStatus.mockResolvedValue({ app: null, active: false, owned: false });
  });
  afterEach(async () => {
    await rm(mocks.state, { recursive: true, force: true });
    mocks.state = '/example/state';
  });

  it('hands the key to PortOS callers while the server runs, Claude Code included', async () => {
    const { auth } = await startWith();
    expect(localServerKeyForUrl('http://127.0.0.1:8003/v1/chat/completions')).toBe(auth.api_key);
    const claude = composeProviderEnv({ provider: { command: 'claude', envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8003', ANTHROPIC_AUTH_TOKEN: 'placeholder' } } });
    expect(claude.ANTHROPIC_AUTH_TOKEN).toBe(auth.api_key);
    await stopOmlxServer();
    expect(localServerKeyForUrl('http://127.0.0.1:8003/v1')).toBe('');
  });

  it.each([
    ['a first start', undefined],
    ['the open inference an earlier PortOS left', JSON.stringify({ version: '1', server: { port: 8003, cors_origins: [] }, auth: { api_key: 'a'.repeat(48), secret_key: 'kept', allow_unauthenticated_inference: true } })],
    ['the defaults oMLX saved', JSON.stringify({ version: '1', server: { port: 8003, cors_origins: ['*'] }, auth: { api_key: null, secret_key: 'kept' } })],
  ])('keeps web pages out of the server and its management on %s', async (_label, saved) => {
    const first = await startWith(saved);
    expect(first.server.cors_origins).toEqual([]);
    expect(first.auth).toMatchObject({ api_key: expect.stringMatching(/^(portos-local-)?[0-9a-f]{48}$/), allow_unauthenticated_inference: false });
    if (saved) expect(first).toMatchObject({ version: '1', server: { port: 8003 }, auth: { secret_key: 'kept' } });
    expect(await startWith()).toEqual(first);
    expect(mocks.daemon.launch).toHaveBeenCalledTimes(2);
  });

  it('keeps the key and the origins that the operator chose', async () => {
    const chosen = { server: { cors_origins: ['http://127.0.0.1:3000'] }, auth: { api_key: 'operator-key', allow_unauthenticated_inference: false, skip_api_key_verification: false } };
    expect(await startWith(JSON.stringify(chosen))).toEqual(chosen);
    expect(localServerKeyForUrl('http://127.0.0.1:8003/v1')).toBe('operator-key');
  });

  it('tells oMLX about the adapter of a downloaded model before it launches', async () => {
    const reviewed = omlxModelById('ajax-9b-8bit');
    const model = join(mocks.state, 'models', reviewed.id);
    await mkdir(join(model, 'ajax-adapter'), { recursive: true });
    for (const file of ['config.json', 'model.safetensors', 'mtp.safetensors', 'ajax-adapter/adapter_config.json', 'ajax-adapter/adapters.safetensors']) await writeFile(join(model, file), 'x');
    await writeFile(join(model, '.portos-model.json'), JSON.stringify({ repo: reviewed.repo, revision: reviewed.revision, files: ['model.safetensors'] }));
    mocks.daemon.launch.mockImplementation(async () => {
      const { models } = JSON.parse(await readFile(join(mocks.state, 'model_settings.json'), 'utf8'));
      expect(models).toEqual({ 'ajax-9b-8bit': { mtp_enabled: true, lora_adapter: join(model, 'ajax-adapter') } });
    });
    await startWith();
    expect(mocks.daemon.launch).toHaveBeenCalledOnce();
  });

  it('runs a model removal only while its server is stopped', async () => {
    const work = vi.fn(async () => 'removed');
    mocks.daemon.requireStatus.mockResolvedValueOnce({ active: true, owned: true });
    await expect(withStoppedOmlx(work)).rejects.toThrow('Stop oMLX before changing its model files.');
    expect(work).not.toHaveBeenCalled();
    await expect(withStoppedOmlx(work)).resolves.toBe('removed');
  });

  it('does not start over a settings file it cannot read', async () => {
    await expect(startWith('{"auth":')).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect(await readFile(file(), 'utf8')).toBe('{"auth":');
    expect(mocks.daemon.launch).not.toHaveBeenCalled();
  });
});

describe('oMLX uninstall', () => {
  beforeEach(() => {
    mocks.installed.mockResolvedValue('0.8.5');
    mocks.release.mockResolvedValue({ file: 'fixture.dmg' });
  });

  it('stops the owned server before removing releases', async () => {
    const stopped = Promise.withResolvers();
    const status = { app: { status: 'online' }, owned: true, active: true };
    mocks.daemon.requireStatus.mockResolvedValue(status);
    mocks.daemon.remove.mockReturnValue(stopped.promise);

    const uninstall = uninstallOmlxRuntime();
    await vi.waitFor(() => expect(mocks.daemon.remove).toHaveBeenCalledWith(status));
    expect(mocks.removeReleases).not.toHaveBeenCalled();
    stopped.resolve();
    await expect(uninstall).resolves.toMatchObject({ success: true });
    expect(mocks.removeReleases).toHaveBeenCalledOnce();
  });

  it('offers cleanup of leftover bundles when the active installation is missing', async () => {
    mocks.installed.mockResolvedValue(null);
    mocks.daemon.read.mockResolvedValue({ app: { status: 'not_found' }, owned: false, active: false });
    mocks.listReleases.mockResolvedValue(['/example/runtime-0.8.4']);

    await expect(getOmlxRuntimeStatus()).resolves.toMatchObject({ state: 'missing', installed: false, canUninstall: true });
  });

  it.each(['assertNameAvailable', 'assertPortFree', 'remove'])('keeps releases when %s fails', async (method) => {
    const error = new Error('Cannot safely stop oMLX');
    mocks.daemon.requireStatus.mockResolvedValue({ owned: true, active: true });
    mocks.daemon[method].mockImplementationOnce(() => { throw error; });

    await expect(uninstallOmlxRuntime()).rejects.toBe(error);
    expect(mocks.removeReleases).not.toHaveBeenCalled();
  });
});
