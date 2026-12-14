import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  installed: vi.fn(),
  release: vi.fn(),
  install: vi.fn(),
  daemon: {
    operation: () => null,
    withOperation: (_operation, run) => run(),
    requireStatus: vi.fn(async () => ({ app: null, active: false, owned: false })),
    assertNameAvailable: vi.fn(),
    assertPortFree: vi.fn(),
    hasListener: vi.fn(async () => false),
    read: vi.fn(async () => ({ app: null, active: false, owned: false })),
  },
}));
vi.mock('../lib/managedDaemon.js', () => ({ createBundleDaemon: () => mocks.daemon }));
vi.mock('../lib/runtimeEnv.js', async (original) => ({
  ...await original(), usesInstallSidecars: () => true, ISOLATED_SIDECARS_REASON: 'isolated',
}));
vi.mock('./omlxManagedRuntime.js', () => ({
  installPinnedOmlx: mocks.install,
  omlxData: () => '/example/state',
  omlxExecutable: (version) => `/example/runtime-${version}/omlx-cli`,
  omlxRelease: mocks.release,
  readInstalledOmlxVersion: mocks.installed,
  OMLX_UNSUPPORTED_REASON: 'unsupported',
  OMLX_VERSION: '0.8.5',
}));

import { getOmlxRuntimeStatus, installOmlxRuntime, probeOmlxEndpoint } from './omlxServerManager.js';

describe('oMLX managed readiness', () => {
  it('reports an incomplete install as missing in runtime status', async () => {
    mocks.installed.mockResolvedValue(null);
    mocks.release.mockResolvedValue({ file: 'fixture.dmg' });

    await expect(getOmlxRuntimeStatus()).resolves.toMatchObject({ installed: false, version: null, state: 'unknown' });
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
