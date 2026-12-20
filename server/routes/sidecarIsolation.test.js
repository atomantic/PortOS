import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { closeLoopbackServer, startLoopbackServer } from '../lib/testHelper.js';
import { ISOLATED_SIDECARS_REASON, RUNNER_ISOLATED_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';
import { cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';
import { initCosRunnerConnection, getRunnerHealth, isRunnerAvailable, spawnAgentViaRunner } from '../services/cos/cosRunnerClient.js';
import { getProviderReadiness } from '../services/provider/providerReadiness.js';
import { listRuntimeModels } from '../services/localRuntimeEndpoints.js';
import {
  ensureMtplxProviderReady, getMtplxContextWindow, getMtplxServerEndpoint, relaunchMtplxServerWithTuning,
  runOnMtplxCheckpoint, waitForMtplxReady,
} from '../services/mtplxServerManager.js';
import { spawnAgentForTask } from '../services/agent/agentLifecycle.js';
import { checkPortosBrowserReady } from '../services/imageGen/geminiWebDriver.js';
import browserRoutes from './browser.js';
import jevRoutes from './localLlm/jevRoutes.js';
import localLlmRuntimeRoutes from './localLlmRuntimes.js';
import voiceRoutes from './voice.js';
import { createReadinessSetupRoutes } from './providers/readinessSetup.js';
import { installLlamaServer } from '../services/llamaServerInstall.js';
import { LOCAL_RUNTIMES } from '../lib/localProviderRuntime.js';
import { MANAGED_RUNTIME_APPS } from '../lib/managedRuntimeApps.js';
import { runLocalRuntimeSetup, readRuntimeWeights, runtimeSetupBlockedReason } from '../services/localRuntimeSetup.js';

const fake = vi.hoisted(() => ({
  fetch: vi.fn(),
  connect: vi.fn(),
  pm2: vi.fn(),
  portCheck: vi.fn(),
  runCommand: vi.fn(),
  spawn: vi.fn(),
  updateTask: vi.fn(async () => null),
}));

vi.mock('../lib/paths.js', async (importOriginal) => {
  const { lazyTempDataRoot, makePathsProxy } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-sidecar-isolation-') });
});
vi.mock('../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: fake.fetch }));
vi.mock('../lib/realtime/nodeClient.js', () => ({ io: fake.connect }));
vi.mock('../lib/childProcess.js', async (importOriginal) => ({ ...await importOriginal(), spawn: fake.spawn }));
vi.mock('../lib/platform.js', async (importOriginal) => ({ ...await importOriginal(), isPortInUse: fake.portCheck }));
vi.mock('../lib/streamingSpawn.js', async (importOriginal) => ({ ...await importOriginal(), runStreamingCommand: fake.runCommand }));
vi.mock('../services/pm2.js', async (importOriginal) => ({
  ...await importOriginal(),
  listProcessesStrict: fake.pm2,
  getAppStatusStrict: fake.pm2,
  getSavedProcessNames: fake.pm2,
  execPm2: fake.pm2,
}));
vi.mock('../services/cos/cosTaskStore.js', async (importOriginal) => ({ ...await importOriginal(), updateTask: fake.updateTask }));
vi.mock('../services/voice/llm.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolveLlmEndpoint: async () => ({ apiBase: 'http://127.0.0.1:5568/v1' }),
}));

const routeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/browser', browserRoutes);
  app.use('/api/local-llm', jevRoutes, localLlmRuntimeRoutes);
  app.use('/api/voice', voiceRoutes);
  app.use('/api/providers', createReadinessSetupRoutes({
    getAllProviders: async () => ({ providers: [{ id: 'llama', llamaBacked: true, type: 'api', endpoint: LOCAL_RUNTIMES.llama.defaultBaseUrl, defaultModel: 'example-model' }] }),
  }, {}));
  app.use(errorMiddleware);
  return app;
};

const realFetch = globalThis.fetch;
let server;
let origin;
const request = async (path, method = 'GET') => {
  const response = await fetch(origin + path, {
    method,
    headers: { Connection: 'close', 'Content-Type': 'application/json' },
    body: method === 'POST' ? '{}' : undefined,
    signal: AbortSignal.timeout(3000),
  }).catch((cause) => { throw new Error(`Could not ${method} ${path}`, { cause }); });
  return { status: response.status, body: await response.json() };
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('PORT', '55559');
  vi.stubEnv('PORTOS_SMOKE_BOOT', undefined);
  vi.stubEnv('PORTOS_SHARED_SIDECARS', undefined);
  vi.stubEnv('COS_RUNNER_URL', undefined);
  vi.stubEnv('CDP_HOST', undefined);
  vi.stubEnv('CDP_PORT', undefined);
  server = await startLoopbackServer(routeApp());
  origin = `http://127.0.0.1:${server.address().port}`;
  vi.stubGlobal('fetch', (url, options) => new URL(url).origin === origin ? realFetch(url, options) : fake.fetch(url, options));
  fake.connect.mockImplementation(() => ({ on: vi.fn() }));
});

afterEach(async () => {
  server?.closeAllConnections();
  if (server) await closeLoopbackServer(server);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(cleanupTempDataRoots);

describe('install sidecar isolation', () => {
  it.each([undefined, '1'])('keeps boot runner and every status endpoint off shared sidecars (smoke=%s)', async (smoke) => {
    vi.stubEnv('PORT', smoke ? '5555' : '55559');
    vi.stubEnv('PORTOS_SMOKE_BOOT', smoke);
    initCosRunnerConnection();
    expect(await isRunnerAvailable()).toBe(false);
    expect(await getRunnerHealth()).toMatchObject({ available: false, error: RUNNER_ISOLATED_REASON });

    const statuses = await Promise.all([
      request('/api/browser/health'),
      request('/api/local-llm/jev/status'),
      request('/api/local-llm/llama-server/status'),
      request('/api/local-llm/mtplx/status'),
      request('/api/local-llm/slotstream/status'),
      request('/api/local-llm/omlx/status'),
      request('/api/local-llm/splash/status'),
      request('/api/local-llm/mkserve/status'),
      request('/api/voice/realtime/status'),
      request('/api/voice/status'),
    ]);
    for (const status of statuses) {
      expect(status.status).toBe(200);
      expect(JSON.stringify(status.body)).toContain(ISOLATED_SIDECARS_REASON);
    }
    expect(await checkPortosBrowserReady()).toEqual({ ok: false, reason: ISOLATED_SIDECARS_REASON });
    const readiness = await getProviderReadiness({ id: 'mkserve', type: 'api', endpoint: 'http://127.0.0.1:8002/v1' }, { probe: fake.fetch });
    expect(readiness).toMatchObject({ ready: false, setup: { blockedReason: ISOLATED_SIDECARS_REASON } });
    expect(fake.connect).not.toHaveBeenCalled();
    expect(fake.fetch).not.toHaveBeenCalled();
    expect(fake.pm2).not.toHaveBeenCalled();
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it('refuses MTPLX lifecycle actions and provider access before touching the install', async () => {
    const provider = { id: 'mtplx', type: 'api', endpoint: 'http://127.0.0.1:8000/v1' };
    const blocked = { ready: false, reason: ISOLATED_SIDECARS_REASON };

    for (const action of ['start', 'stop', 'install', 'uninstall']) {
      expect(await request(`/api/local-llm/mtplx/${action}`, 'POST')).toMatchObject({
        status: 503, body: { code: 'SIDECAR_UNAVAILABLE', error: ISOLATED_SIDECARS_REASON },
      });
    }
    await expect(getProviderReadiness(provider, { probe: fake.fetch })).resolves.toMatchObject({
      kind: 'mtplx', ready: false, setup: { blockedReason: ISOLATED_SIDECARS_REASON },
    });
    await expect(listRuntimeModels('mtplx')).resolves.toEqual({
      models: null, error: ISOLATED_SIDECARS_REASON, offline: true, inactive: true,
    });
    await expect(getMtplxServerEndpoint()).resolves.toBeNull();
    await expect(getMtplxContextWindow()).resolves.toBeNull();
    await expect(waitForMtplxReady(provider.endpoint)).resolves.toEqual(blocked);
    await expect(ensureMtplxProviderReady(provider)).resolves.toEqual({ success: false, error: ISOLATED_SIDECARS_REASON });
    await expect(relaunchMtplxServerWithTuning({ depth: 2 })).resolves.toMatchObject({
      applied: false, reason: ISOLATED_SIDECARS_REASON,
    });
    const useCheckpoint = vi.fn();
    await expect(runOnMtplxCheckpoint('test/checkpoint', useCheckpoint, { requireCached: true })).rejects.toMatchObject({
      status: 503, code: 'SIDECAR_UNAVAILABLE',
    });
    expect(useCheckpoint).not.toHaveBeenCalled();
    expect(fake.fetch).not.toHaveBeenCalled();
    expect(fake.pm2).not.toHaveBeenCalled();
    expect(fake.portCheck).not.toHaveBeenCalled();
    expect(fake.runCommand).not.toHaveBeenCalled();
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it('refuses setup, weight reads, installs and serve-model before touching any sidecar', async () => {
    for (const kind of Object.keys(MANAGED_RUNTIME_APPS)) {
      await expect(runLocalRuntimeSetup(kind, { action: 'pull-start' })).resolves.toEqual({ success: false, error: ISOLATED_SIDECARS_REASON });
      await expect(readRuntimeWeights(kind)).resolves.toBe('unknown');
      await expect(runtimeSetupBlockedReason({ kind, label: kind, endpoint: 'http://127.0.0.1:1/v1', defaultBaseUrl: 'http://127.0.0.1:1/v1' }))
        .resolves.toBe(ISOLATED_SIDECARS_REASON);
    }
    await expect(installLlamaServer()).rejects.toMatchObject({ status: 503, code: 'SIDECAR_UNAVAILABLE' });
    expect(await request('/api/local-llm/llama-server/install', 'POST')).toMatchObject({
      status: 503, body: { code: 'SIDECAR_UNAVAILABLE', error: ISOLATED_SIDECARS_REASON },
    });
    expect(await request('/api/providers/readiness/serve-model?provider=llama', 'POST')).toMatchObject({
      status: 503, body: { code: 'SIDECAR_UNAVAILABLE', error: ISOLATED_SIDECARS_REASON },
    });
    expect(fake.fetch).not.toHaveBeenCalled();
    expect(fake.pm2).not.toHaveBeenCalled();
    expect(fake.runCommand).not.toHaveBeenCalled();
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it('refuses agent dispatch before process launch', async () => {
    await expect(spawnAgentViaRunner({ agentId: 'agent-isolation' })).rejects.toThrow(RUNNER_ISOLATED_REASON);
    await expect(spawnAgentForTask({ id: 'task-isolation', taskType: 'user' })).resolves.toBeNull();
    expect(fake.updateTask).toHaveBeenCalledWith('task-isolation', expect.objectContaining({
      status: 'blocked', metadata: expect.objectContaining({ blockedReason: RUNNER_ISOLATED_REASON }),
    }), 'user');
    expect(fake.spawn).not.toHaveBeenCalled();
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it('honors explicit runner and CDP endpoints without contacting defaults', async () => {
    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    vi.stubEnv('COS_RUNNER_URL', 'http://127.0.0.1:15558');
    vi.stubEnv('CDP_PORT', '15556');
    fake.fetch.mockImplementation(async () => new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:15556' })));

    initCosRunnerConnection();
    expect(await isRunnerAvailable()).toBe(true);
    expect(fake.connect).toHaveBeenCalledWith('http://127.0.0.1:15558', expect.anything());
    const browser = await request('/api/browser/health');
    expect(browser.body).toMatchObject({ connected: true, cdpPort: 15556 });
    expect(await checkPortosBrowserReady()).toEqual({ ok: true });
    expect(fake.fetch.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:15558/health',
      'http://127.0.0.1:15556/json/version',
      'http://127.0.0.1:15556/json/version',
    ]);
  });

  it.each([
    ['5555', undefined], ['55559', '1'],
  ])('uses the default endpoints with PORT=%s and sharing=%s', async (port, override) => {
    vi.stubEnv('PORT', port);
    vi.stubEnv('PORTOS_SHARED_SIDECARS', override);
    fake.fetch.mockImplementation(async () => new Response(JSON.stringify({ status: 'healthy' })));

    expect(await isRunnerAvailable()).toBe(true);
    expect((await request('/api/browser/health')).body).toMatchObject({ connected: true });
    expect(fake.fetch.mock.calls.map(([url]) => url)).toEqual([
      'http://localhost:5558/health', 'http://127.0.0.1:5557/health',
    ]);
  });

  it.each([
    [undefined, undefined, undefined, true],
    ['5555', undefined, undefined, true],
    ['5555', '1', undefined, false],
    ['5555', undefined, '0', false],
    ['55559', undefined, '1', true],
    ['55559', '1', '1', true],
    ['0', undefined, undefined, false],
  ])('selects install sidecars for PORT=%s smoke=%s override=%s: %s', (port, smoke, override, use) => {
    vi.stubEnv('PORT', port);
    vi.stubEnv('PORTOS_SMOKE_BOOT', smoke);
    vi.stubEnv('PORTOS_SHARED_SIDECARS', override);
    expect(usesInstallSidecars()).toBe(use);
  });
});
