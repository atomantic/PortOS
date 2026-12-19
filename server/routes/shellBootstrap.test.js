import { beforeEach, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { authGate } from '../services/authGate.js';
import router from './shellBootstrap.js';

const reads = vi.hoisted(() => ({
  passwordRisk: vi.fn(),
  authEnabled: vi.fn(),
  settings: vi.fn(),
  activeProvider: vi.fn(),
  features: vi.fn(),
}));
const caller = vi.hoisted(() => ({ address: null }));

vi.mock('../services/settings.js', () => ({ getSettings: reads.settings, settingsEvents: { on() {} } }));
vi.mock('../services/auth.js', () => ({
  isAuthEnabled: reads.authEnabled,
  verifyPassword: vi.fn(),
  verifyRequestSession: req => req.headers.authorization === 'Bearer example-session',
  getPasswordRiskStatus: reads.passwordRisk,
}));
vi.mock('../services/capabilitiesSnapshot.js', () => ({
  getShellSetupStatus: () => ({ setup: { complete: true } }),
}));
vi.mock('../services/instanceIdentity.js', () => ({
  loadData: () => ({ peers: [] }),
  getSelf: () => ({ name: 'Example', instanceId: 'machine-private-identity' }),
}));
vi.mock('../services/instanceFeatures.js', () => ({ getInstanceFeatures: reads.features }));
vi.mock('../services/maintenanceControl.js', () => ({ readinessProjection: () => ({ state: 'normal', blockerCount: 0 }) }));
vi.mock('../services/updateChecker.js', () => ({ getShellUpdateStatus: () => ({ updateAvailable: false }) }));
vi.mock('../services/voice/config.js', () => ({
  getVoiceConfig: () => ({
    enabled: true,
    hotkey: 'Space',
    stt: { engine: 'whisper', modelPath: '/private/file' },
    llm: { provider: 'ollama', model: 'example-model:7b', systemPrompt: 'private prompt' },
    tts: { engine: 'qwen3-tts', rate: 1, qwen3: { voice: 'example-voice', modelId: 'private/model' } },
  }),
}));
vi.mock('../lib/buildIdentity.js', () => ({ getBuildIdentity: () => ({ commit: 'example' }) }));
vi.mock('../lib/aiToolkitState.js', () => ({
  getAIToolkitInstance: () => ({ services: { providers: { getActiveProvider: reads.activeProvider } } }),
}));

const app = express();
app.use((req, _res, next) => {
  if (caller.address) Object.defineProperty(req.socket, 'remoteAddress', { value: caller.address });
  next();
});
app.use(authGate);
app.use('/api/shell', router);
app.use(errorMiddleware);
const get = () => request(app).get('/api/shell/bootstrap');

beforeEach(() => {
  vi.clearAllMocks();
  caller.address = null;
  reads.features.mockResolvedValue({ features: [], groups: [] });
  reads.settings.mockResolvedValue({
    theme: 'classic-midnight',
    themeMode: 'system',
    themeEffects: false,
    timezone: 'UTC',
    instanceAppIcon: 'jade',
    secrets: { auth: { passwordHash: 'private-placeholder' } },
  });
  reads.authEnabled.mockReturnValue(true);
  reads.passwordRisk.mockResolvedValue({ enabled: true, revision: 'protected' });
  reads.activeProvider.mockResolvedValue({
    id: 'example-provider',
    name: 'Example Provider',
    defaultModel: 'example-model',
    effort: 'medium',
    apiKey: 'secret-placeholder',
  });
});

it('gates the private snapshot and projects only the fields needed to boot the shell', async () => {
  expect((await get()).status).toBe(401);
  expect(reads.passwordRisk).not.toHaveBeenCalled();

  const response = await get().set('Authorization', 'Bearer example-session');
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.body).toEqual({
    settings: { theme: 'classic-midnight', themeMode: 'system', themeEffects: false, timezone: 'UTC', instanceAppIcon: 'jade' },
    selfInstance: { name: 'Example' },
    features: { features: [], groups: [] },
    voiceConfig: {
      enabled: true,
      hotkey: 'Space',
      vad: {},
      stt: { engine: 'whisper' },
      llm: { provider: 'ollama', model: 'example-model:7b', fastPath: null, personality: null },
      tts: { engine: 'qwen3-tts', voice: 'example-voice', rate: 1 },
    },
    maintenance: { state: 'normal', blockerCount: 0 },
    passwordRisk: { enabled: true, revision: 'protected' },
    updateStatus: { updateAvailable: false },
    setup: { setup: { complete: true } },
    activeProvider: { id: 'example-provider', name: 'Example Provider', defaultModel: 'example-model', effort: 'medium' },
    build: { commit: 'example' },
  });
});

it('preserves other shell reads when password posture is unknown', async () => {
  reads.authEnabled.mockReturnValue(false);
  reads.passwordRisk.mockRejectedValue(new Error('settings unavailable'));
  const response = await get();
  expect(response.status).toBe(200);
  expect(response.body).not.toHaveProperty('passwordRisk');
  expect(response.body.settings).toEqual({ theme: 'classic-midnight', themeMode: 'system', themeEffects: false, timezone: 'UTC', instanceAppIcon: 'jade' });
});

// Eidoverse host probes, the repo URL and the operator's GitHub owner ride on `setup` (#24422).
it('attaches feature setup only for a caller with host control', async () => {
  const session = await get().set('Authorization', 'Bearer example-session');
  expect(session.status).toBe(200);
  expect(reads.features).toHaveBeenLastCalledWith({ includeSetup: true });

  reads.authEnabled.mockReturnValue(false);
  caller.address = '192.0.2.10';
  expect((await get()).status).toBe(200);
  expect(reads.features).toHaveBeenLastCalledWith({ includeSetup: false });

  caller.address = '127.0.0.1';
  expect((await get()).status).toBe(200);
  expect(reads.features).toHaveBeenLastCalledWith({ includeSetup: true });
});
