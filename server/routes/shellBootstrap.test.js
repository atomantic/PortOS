import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  setup: vi.fn(),
  features: vi.fn(),
}));

vi.mock('../services/settings.js', () => ({ getSettings: reads.settings, settingsEvents: { on() {} } }));
vi.mock('../services/auth.js', () => ({
  isAuthEnabled: reads.authEnabled,
  verifyPassword: vi.fn(),
  verifyRequestSession: req => req.headers.authorization === 'Bearer example-session',
  getPasswordRiskStatus: reads.passwordRisk,
}));
vi.mock('../services/capabilitiesSnapshot.js', () => ({
  getShellSetupStatus: reads.setup,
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
    llm: { provider: 'ollama', model: 'example-model:7b', systemPrompt: 'private prompt', personality: { name: 'Example', speechStyle: 'brief', customPrompt: 'private note' } },
    tts: { engine: 'qwen3-tts', rate: 1, qwen3: { voice: 'example-voice', modelId: 'private/model' } },
  }),
}));
vi.mock('../lib/buildIdentity.js', () => ({ getBuildIdentity: () => ({ commit: 'example' }) }));
vi.mock('../lib/aiToolkitState.js', () => ({
  getAIToolkitInstance: () => ({ services: { providers: { getActiveProvider: reads.activeProvider } } }),
}));

const app = express();
app.use(authGate);
app.use('/api/shell', router);
app.use(errorMiddleware);
const get = () => request(app).get('/api/shell/bootstrap');

// Same mount over a chosen socket address, to tell a local caller from a LAN peer.
const getFrom = (remoteAddress) => {
  const gated = express();
  gated.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
    next();
  });
  gated.use(authGate);
  gated.use('/api/shell', router);
  gated.use(errorMiddleware);
  return request(gated).get('/api/shell/bootstrap');
};

beforeEach(() => {
  vi.clearAllMocks();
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
  reads.setup.mockResolvedValue({ setup: { complete: true } });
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
      llm: {
        provider: 'ollama', model: 'example-model:7b', fastPath: null,
        personality: { name: 'Example', speechStyle: 'brief', customPrompt: 'private note' },
      },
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

describe('setup slice needs host control (#24418)', () => {
  beforeEach(() => {
    reads.authEnabled.mockReturnValue(false);
  });

  it('omits setup and never probes it for a remote password-free caller, keeping the password posture', async () => {
    const response = await getFrom('192.0.2.10');
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty('setup');
    expect(response.body.passwordRisk).toEqual({ enabled: true, revision: 'protected' });
    expect(response.body.settings.theme).toBe('classic-midnight');
    expect(reads.setup).not.toHaveBeenCalled();
  });

  it('omits setup for a managed-app credential even over loopback', async () => {
    const response = await getFrom('127.0.0.1').set('Authorization', 'Bearer mu1_example');
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty('setup');
    expect(reads.setup).not.toHaveBeenCalled();
  });

  it('keeps setup for a local password-free caller', async () => {
    const response = await getFrom('127.0.0.1');
    expect(response.body.setup).toEqual({ setup: { complete: true } });
    expect(reads.setup).toHaveBeenCalledTimes(1);
  });

  it('keeps setup for an authenticated session from a remote address', async () => {
    reads.authEnabled.mockReturnValue(true);
    const response = await getFrom('192.0.2.10').set('Authorization', 'Bearer example-session');
    expect(response.body.setup).toEqual({ setup: { complete: true } });
  });
});

// Eidoverse host probes, the repo URL and the operator's GitHub owner ride on the features slice's `setup` (#24422).
describe('features slice setup needs host control (#24422)', () => {
  beforeEach(() => {
    reads.authEnabled.mockReturnValue(false);
  });

  it('skips the setup probes for a remote password-free caller and for a managed-app credential', async () => {
    expect((await getFrom('192.0.2.10')).status).toBe(200);
    expect(reads.features).toHaveBeenLastCalledWith({ includeSetup: false });
    expect((await getFrom('127.0.0.1').set('Authorization', 'Bearer mu1_example')).status).toBe(200);
    expect(reads.features).toHaveBeenLastCalledWith({ includeSetup: false });
  });

  it('keeps setup for a local password-free caller and for an authenticated session from a remote address', async () => {
    expect((await getFrom('127.0.0.1')).status).toBe(200);
    expect(reads.features).toHaveBeenLastCalledWith({ includeSetup: true });
    reads.authEnabled.mockReturnValue(true);
    expect((await getFrom('192.0.2.10').set('Authorization', 'Bearer example-session')).status).toBe(200);
    expect(reads.features).toHaveBeenLastCalledWith({ includeSetup: true });
  });
});

it('keeps the voice custom prompt from a password-free caller without host control', async () => {
  reads.authEnabled.mockReturnValue(false);
  expect((await getFrom('192.0.2.10')).body.voiceConfig.llm.personality).toEqual({ name: 'Example', speechStyle: 'brief' });
  expect((await getFrom('127.0.0.1')).body.voiceConfig.llm.personality.customPrompt).toBe('private note');
});
