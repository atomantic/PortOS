import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const serviceMocks = vi.hoisted(() => ({
  getRecommendedLocalSetupStatus: vi.fn(),
  applyRecommendedLocalProvider: vi.fn(),
  runLocalRuntimeSetup: vi.fn(),
  resetProviderReadinessCache: vi.fn(),
  readSettingsStrict: vi.fn(),
  saveSplashContextWindow: vi.fn(),
}));

vi.mock('../services/recommendedLocalSetup.js', () => ({
  getRecommendedLocalSetupStatus: serviceMocks.getRecommendedLocalSetupStatus,
  applyRecommendedLocalProvider: serviceMocks.applyRecommendedLocalProvider,
}));

vi.mock('../services/localRuntimeSetup.js', () => ({
  runLocalRuntimeSetup: serviceMocks.runLocalRuntimeSetup,
  SETUP_ACTIONS: ['install', 'start', 'install-start', 'pull-start', 'provision-start'],
}));

vi.mock('../services/provider/providerReadiness.js', () => ({
  resetProviderReadinessCache: serviceMocks.resetProviderReadinessCache,
}));

vi.mock('../services/settings.js', () => ({
  readSettingsStrict: serviceMocks.readSettingsStrict,
}));

vi.mock('../services/splashServerManager.js', () => ({
  saveSplashContextWindow: serviceMocks.saveSplashContextWindow,
}));

import { createRecommendedLocalRoutes } from './providers/recommendedLocal.js';

const sampleStatus = {
  recommendation: {
    id: 'apple-splash-inkling-2-mini',
    contextTarget: 1_000_000,
    contextLabel: '1M context',
    runtime: { kind: 'splash', label: 'Splash', defaultEndpoint: 'http://127.0.0.1:8001/v1' },
    model: { id: 'inkling-2-mini', label: 'Inkling 2 Mini' },
  },
  runtime: { kind: 'splash', running: false },
  configured: { isConfigured: false },
};

function buildApp(runtimeSetup = { holder: null }) {
  const app = express();
  app.use(express.json());
  app.use('/api/providers', createRecommendedLocalRoutes(runtimeSetup));
  app.use(errorMiddleware);
  return app;
}

describe('providers recommended-local routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    serviceMocks.getRecommendedLocalSetupStatus.mockResolvedValue(sampleStatus);
    serviceMocks.readSettingsStrict.mockResolvedValue({ settings: {}, corrupt: false });
    serviceMocks.saveSplashContextWindow.mockResolvedValue({ requestedContextWindow: 1_000_000 });
  });

  it('GET /api/providers/recommended-local returns host recommendation status', async () => {
    const res = await request(buildApp()).get('/api/providers/recommended-local');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual(sampleStatus);
  });

  it('POST /api/providers/recommended-local/apply validates body and returns applied preset', async () => {
    serviceMocks.applyRecommendedLocalProvider.mockResolvedValue({ success: true, created: false, provider: { id: 'opencode-splash-tui' } });
    const ok = await request(buildApp())
      .post('/api/providers/recommended-local/apply')
      .send({ harnessId: 'opencode', setDefault: true });
    expect(ok.status).toBe(200);
    expect(serviceMocks.applyRecommendedLocalProvider).toHaveBeenCalledWith({ harnessId: 'opencode', setDefault: true });

    const invalid = await request(buildApp())
      .post('/api/providers/recommended-local/apply')
      .send({ unexpected: 'field' });
    expect(invalid.status).toBe(400);
  });

  it('POST /api/providers/recommended-local/apply never returns provider secrets', async () => {
    serviceMocks.applyRecommendedLocalProvider.mockResolvedValue({
      success: true,
      created: false,
      provider: {
        id: 'example-provider',
        type: 'api',
        apiKey: 'fake-api-key',
        envVars: { ANTHROPIC_AUTH_TOKEN: 'fake-token', CUSTOM_VALUE: 'fake-custom', PLAIN: 'visible' },
        secretEnvVars: ['CUSTOM_VALUE'],
      },
    });
    const res = await request(buildApp()).post('/api/providers/recommended-local/apply').send({ harnessId: 'api' });

    expect(res.status).toBe(200);
    expect(res.body.provider).not.toHaveProperty('apiKey');
    expect(res.body.provider.hasApiKey).toBe(true);
    expect(res.body.provider.envVars).toEqual({ ANTHROPIC_AUTH_TOKEN: '***', CUSTOM_VALUE: '***', PLAIN: 'visible' });
    expect(res.text).not.toMatch(/fake-(api-key|token|custom)/);
  });

  it('POST /api/providers/recommended-local/setup-runtime streams SSE progress and enforces runtime/action validation', async () => {
    serviceMocks.runLocalRuntimeSetup.mockImplementation(async (_kind, { emit }) => {
      emit('Installing Splash…');
      return { success: true, message: 'Splash is running.' };
    });

    const res = await request(buildApp())
      .post('/api/providers/recommended-local/setup-runtime?runtime=splash&action=install-start');
    expect(res.status).toBe(200);
    expect(serviceMocks.saveSplashContextWindow).toHaveBeenCalledWith(1_000_000);
    expect(res.text).toContain('Configured Splash context window to 1M context');
    expect(res.text).toContain('"type":"log","message":"Installing Splash…"');
    expect(res.text).toContain('"type":"complete","message":"Splash is running."');
    expect(serviceMocks.resetProviderReadinessCache).toHaveBeenCalled();

    // Preserves an explicit user-configured Splash context window instead of overwriting it.
    serviceMocks.saveSplashContextWindow.mockClear();
    serviceMocks.readSettingsStrict.mockResolvedValueOnce({ settings: { localLlm: { splash: { contextWindow: 262144 } } }, corrupt: false });
    await request(buildApp())
      .post('/api/providers/recommended-local/setup-runtime?runtime=splash&action=start');
    expect(serviceMocks.saveSplashContextWindow).not.toHaveBeenCalled();

    const mismatch = await request(buildApp())
      .post('/api/providers/recommended-local/setup-runtime?runtime=mtplx');
    expect(mismatch.status).toBe(409);

    const badAction = await request(buildApp())
      .post('/api/providers/recommended-local/setup-runtime?runtime=splash&action=rm-rf');
    expect(badAction.status).toBe(400);
  });

  it('POST /api/providers/recommended-local/setup-runtime reports SETUP_BUSY when another setup holds the lock', async () => {
    const res = await request(buildApp({ holder: { runId: 'busy-1', kind: 'fleet-host' } }))
      .post('/api/providers/recommended-local/setup-runtime?runtime=splash&action=install-start');
    expect(res.status).toBe(200);
    expect(res.text).toContain('"code":"SETUP_BUSY"');
    expect(serviceMocks.runLocalRuntimeSetup).not.toHaveBeenCalled();
  });
});
