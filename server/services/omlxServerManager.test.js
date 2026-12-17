import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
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
  omlxData: () => '/example/state',
  omlxExecutable: (version) => `/example/runtime-${version}/omlx-cli`,
  omlxRelease: mocks.release,
  readInstalledOmlxVersion: mocks.installed,
  OMLX_UNSUPPORTED_REASON: 'unsupported',
  OMLX_VERSION: '0.8.5',
}));

import { getOmlxRuntimeStatus, installOmlxRuntime, probeOmlxEndpoint, uninstallOmlxRuntime } from './omlxServerManager.js';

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
