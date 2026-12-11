import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  enabled: true,
  setup: { installed: true, appId: 'example-world', runtimeStatus: 'not_started' },
  cosEnabled: true,
  start: vi.fn(),
  loopback: vi.fn(),
  ready: vi.fn(),
  presence: vi.fn(),
  design: vi.fn(),
  assertInstalled: vi.fn(),
}));
vi.mock('../instanceFeatures.js', () => ({
  isInstanceFeatureEnabled: async () => mock.enabled,
  assertConfiguredEidoverseInstalled: mock.assertInstalled,
}));
vi.mock('../apps.js', () => ({
  getAppById: async () => ({ id: 'example-world', repoPath: '/example/worlds', pm2Home: '/example/pm2',
    pm2ProcessNames: ['eidoverse-worlds'], startCommands: ['bun --env-file=.env.portos server/server.ts'] }),
  notifyAppsChanged: vi.fn(),
}));
vi.mock('./eidoverseLaunch.js', () => ({ ensureEidoverseLoopback: mock.loopback, launchEidoverseProcess: mock.start }));
vi.mock('./eidoverseHost.js', () => ({ ensureEidoverseHost: mock.ready }));
vi.mock('./eidoverseWorld.js', () => ({
  ensureEidoverseWorldConfig: async () => ({ cos: { enabled: mock.cosEnabled } }),
  ensureEidoverseWorldPresence: mock.presence,
  reconcilePendingEidoverseWorld: mock.design,
}));
import { logEidoverseStartupDeferred } from '../../lib/eidoverse/eidoverseStartupLog.js';
import { reconcileEidoverseRuntime } from './eidoverseRuntime.js';

beforeEach(() => {
  vi.clearAllMocks();
  mock.enabled = true;
  mock.cosEnabled = true;
  mock.setup = { installed: true, appId: 'example-world', runtimeStatus: 'not_started' };
  mock.assertInstalled.mockReset().mockImplementation(async () => mock.setup);
  mock.start.mockReset().mockResolvedValue({ success: true });
  mock.presence.mockReset().mockResolvedValue({ connected: true });
  mock.ready.mockReset().mockResolvedValue({ running: true });
});

describe('installed Eidoverse startup workflow', () => {
  it('starts once, waits for readiness, then reconnects and reconciles the world', async () => {
    let release;
    mock.ready.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const first = reconcileEidoverseRuntime();
    const second = reconcileEidoverseRuntime();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(mock.ready).toHaveBeenCalledOnce());
    expect(mock.start).toHaveBeenCalledWith(expect.objectContaining({ id: 'example-world', repoPath: '/example/worlds' }));
    expect(mock.loopback.mock.invocationCallOrder[0]).toBeLessThan(mock.start.mock.invocationCallOrder[0]);
    expect(mock.presence).not.toHaveBeenCalled();
    release();
    await expect(first).resolves.toMatchObject({ running: true, started: true });
    expect(mock.presence).toHaveBeenCalledOnce();
    expect(mock.design).toHaveBeenCalledOnce();
    expect(mock.presence.mock.invocationCallOrder[0]).toBeLessThan(mock.design.mock.invocationCallOrder[0]);
  });

  it('logs a grant refusal again after presence connects', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const refusal = Object.assign(new Error('Grant required'), { code: 'EIDOVERSE_WORLD_GRANT_REQUIRED' });
    try {
      mock.setup.runtimeStatus = 'online';
      mock.presence.mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);
      await reconcileEidoverseRuntime().catch(logEidoverseStartupDeferred);
      await reconcileEidoverseRuntime().catch(logEidoverseStartupDeferred);
      expect(log).toHaveBeenCalledOnce();

      await reconcileEidoverseRuntime();
      mock.presence.mockRejectedValueOnce(refusal);
      await reconcileEidoverseRuntime().catch(logEidoverseStartupDeferred);
      expect(log).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });

  it('only secures an existing process while the optional feature is disabled', async () => {
    mock.enabled = false;
    await expect(reconcileEidoverseRuntime()).resolves.toMatchObject({ reason: 'feature-disabled' });
    expect(mock.loopback).toHaveBeenCalledOnce();
    expect(mock.assertInstalled).not.toHaveBeenCalled();
    expect(mock.start).not.toHaveBeenCalled();
    expect(mock.ready).not.toHaveBeenCalled();
  });

  it('does not install an absent runtime or launch one with unknown status', async () => {
    mock.assertInstalled.mockRejectedValueOnce(new Error('Install required'));
    await expect(reconcileEidoverseRuntime()).rejects.toThrow('Install required');
    mock.setup.runtimeStatus = 'unknown';
    await expect(reconcileEidoverseRuntime()).rejects.toMatchObject({ code: 'EIDOVERSE_RUNTIME_UNKNOWN' });
    expect(mock.start).not.toHaveBeenCalled();
  });

  it('reuses an online runtime and respects disabled CoS presence', async () => {
    mock.setup.runtimeStatus = 'online';
    mock.cosEnabled = false;
    await expect(reconcileEidoverseRuntime()).resolves.toMatchObject({ running: true, started: false, presenceEnabled: false });
    expect(mock.start).not.toHaveBeenCalled();
    expect(mock.presence).not.toHaveBeenCalled();
    expect(mock.design).toHaveBeenCalledOnce();
  });

  it('stops at failed launch/readiness and permits a later explicit retry', async () => {
    mock.start.mockResolvedValueOnce({ success: false });
    await expect(reconcileEidoverseRuntime()).rejects.toMatchObject({ code: 'EIDOVERSE_START_FAILED' });
    expect(mock.ready).not.toHaveBeenCalled();
    mock.ready.mockRejectedValueOnce(new Error('Readiness timed out'));
    await expect(reconcileEidoverseRuntime()).rejects.toThrow('Readiness timed out');
    expect(mock.presence).not.toHaveBeenCalled();
    await expect(reconcileEidoverseRuntime()).resolves.toMatchObject({ running: true });
  });

  it('does not bring the world up while the sequencer could not be secured', async () => {
    mock.loopback.mockRejectedValueOnce(new Error('PM2 unavailable'));
    await expect(reconcileEidoverseRuntime()).rejects.toThrow('PM2 unavailable');
    expect(mock.start).not.toHaveBeenCalled();
    expect(mock.ready).not.toHaveBeenCalled();
  });

  it('does not start after the feature is disabled during the install probe', async () => {
    mock.assertInstalled.mockImplementation(async () => { mock.enabled = false; return mock.setup; });
    await expect(reconcileEidoverseRuntime()).resolves.toMatchObject({ reason: 'feature-disabled' });
    expect(mock.start).not.toHaveBeenCalled();
    expect(mock.presence).not.toHaveBeenCalled();
  });
});
