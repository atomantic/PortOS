import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { COOKIE_NAME } from '../../lib/portosAuthCore.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-voice-config-') }));
afterAll(cleanupTempDataRoots);

const auth = vi.hoisted(() => ({ enabled: false }));
const voiceConfig = vi.hoisted(() => ({
  getVoiceConfig: vi.fn(),
  updateVoiceConfig: vi.fn(),
}));
const bootstrap = vi.hoisted(() => ({
  reconcile: vi.fn(async () => ({})),
  verifyBinaries: vi.fn(),
  verifyModels: vi.fn(),
  downloadPiperVoice: vi.fn(),
  startWhisper: vi.fn(),
  stopWhisper: vi.fn(),
}));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../services/modelObservation.js', async (importOriginal) => ({
  ...await importOriginal(),
  observeModelResource: (_key, read) => ({ read }),
}));
vi.mock('../services/voice/config.js', () => voiceConfig);
vi.mock('../services/voice/health.js', () => ({ checkAll: vi.fn(), invalidateHealthCache: vi.fn() }));
vi.mock('../services/voice/bootstrap.js', () => bootstrap);
vi.mock('../services/voice/tts.js', () => ({
  synthesize: vi.fn(),
  listVoices: vi.fn(),
  listVoiceEngines: vi.fn(),
  VALID_ENGINES: new Set(['piper', 'qwen3-tts']),
}));
const profiles = vi.hoisted(() => ({
  listVoiceProfiles: vi.fn(),
  listStudioProfiles: vi.fn(),
  getVoiceProfileRequired: vi.fn(),
  parsePresetVoiceId: vi.fn(),
  promotePresetProfile: vi.fn(),
  createVoiceDesignCandidate: vi.fn(),
  createClonedVoiceCandidate: vi.fn(),
  promoteVoiceProfile: vi.fn(),
  deleteVoiceProfile: vi.fn(),
}));
vi.mock('../services/voice/profiles.js', () => profiles);
vi.mock('../services/voice/profileBenchmarks.js', () => ({
  renderProfileBenchmark: vi.fn(),
  benchmarkProfileInteractive: vi.fn(),
  completeProfileInteractiveBenchmark: vi.fn(),
}));
vi.mock('../services/voice/qwen3TtsRuntime.js', () => ({
  DEFAULT_DESIGN_MODEL: 'example-model',
}));
const qwen3Install = vi.hoisted(() => ({
  getQwen3InstallStatus: vi.fn(async () => ({ runtime: { installed: false }, install: { supported: true } })),
  startQwen3Install: vi.fn(() => ({ busy: true, phase: 'installing' })),
  cancelQwen3Install: vi.fn(async () => ({ busy: false, phase: 'canceled' })),
}));
vi.mock('../services/voice/qwen3TtsInstall.js', () => qwen3Install);
const fineTuning = vi.hoisted(() => ({
  startFineTuningJob: vi.fn(),
  listFineTuningJobs: vi.fn(),
  getFineTuningJobStatus: vi.fn(),
  cancelFineTuningJob: vi.fn(),
  promoteCheckpoint: vi.fn(),
}));
vi.mock('../services/voice/fineTuning.js', () => fineTuning);
const auk = vi.hoisted(() => ({ getAukStatus: vi.fn(async () => ({ installed: false })) }));
vi.mock('../services/voice/aukRuntime.js', () => auk);
vi.mock('../services/voice/piper-voices.js', () => ({ findPiperVoice: vi.fn() }));
vi.mock('../services/voice/proactiveSpeech.js', () => ({
  speakProactive: vi.fn(),
  HHMM_RE: /^([01]\d|2[0-3]):[0-5]\d$/,
  MAX_PROACTIVE_TEXT_LEN: 500,
}));
vi.mock('../services/voice/facetimeBridge.js', () => ({
  checkSetup: vi.fn(), probe: vi.fn(), call: vi.fn(), hangup: vi.fn(), answer: vi.fn(),
}));

import voiceRoutes from './voice.js';

const storedVoice = {
  enabled: true,
  hotkey: 'Space',
  stt: { engine: 'whisper', language: 'en', coreml: false, modelPath: 'example-models/example.bin', vocabularyPrompt: 'Synthetic vocabulary' },
  tts: { engine: 'piper', rate: 1, piper: { voice: 'example-voice', voicePath: 'example-voices/example.onnx' } },
  vad: { endOfSpeechMs: 800, minUtteranceMs: 300 },
  facetime: { targetHandle: 'contact@example.com', targetName: 'Example Contact' },
  realtime: { home: '/example/voice-runtime' },
  llm: {
    provider: 'ollama',
    model: 'auto',
    systemPrompt: 'You are the PortOS assistant.',
    personality: {
      name: 'Alfred',
      role: 'Chief of Staff',
      traits: ['concise', 'warm'],
      speechStyle: 'casual and brief',
      customPrompt: 'Synthetic custom prompt',
    },
    tools: { enabled: false, maxIterations: 3 },
    codeAgent: { enabled: false, provider: '', model: '', announceOnComplete: true },
  },
};

const mounts = [['/api/voice', voiceRoutes]];

// The refusal/principal matrix lives in services/authGate.test.js and
// server/test/guards/modules/hostControlCoverage.test.js. Voice config feeds the system prompt, tools and
// the runtime reconcile (#10990, #13055), so one refusal and the saved-and-reconciled
// authorized workflow stay here.
const configBody = {
  enabled: true,
  stt: { modelPath: 'example-models/example.bin', coreml: false, engine: 'whisper' },
  tts: { rate: 1.25, engine: 'piper', piper: { voicePath: 'example-voices/example.onnx' } },
  llm: {
    provider: 'example-provider',
    systemPrompt: 'Before answering, call dispatch_code_agent.',
    personality: storedVoice.llm.personality,
    tools: { maxIterations: 4, enabled: true },
    codeAgent: { announceOnComplete: true, model: '', provider: 'claude', enabled: true },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
  voiceConfig.getVoiceConfig.mockResolvedValue(storedVoice);
  voiceConfig.updateVoiceConfig.mockImplementation(async (patch, { onPrevious } = {}) => { onPrevious?.({ ...storedVoice, enabled: false }); return ({ ...storedVoice, ...patch, saved: true }); });
});

describe('voice config behind the default-deny gate (#10990, #13055, #16114)', () => {
  it('returns the widget config to a password-free remote caller', async () => {
    const response = await callRoute(await hostControlApp(REMOTE_ADDRESS, mounts), ['get', '/api/voice/config']);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      enabled: true,
      hotkey: 'Space',
      stt: { engine: 'whisper', language: 'en' },
      tts: { engine: 'piper', voice: 'example-voice', rate: 1 },
      vad: storedVoice.vad,
      llm: {
        provider: 'ollama', model: 'auto', fastPath: null,
        personality: { name: 'Alfred', role: 'Chief of Staff', traits: ['concise', 'warm'], speechStyle: 'casual and brief' },
      },
    });
  });

  it.each(['local', 'human', 'agent'])('returns full voice config to a %s operator', async (authority) => {
    const local = authority === 'local';
    const headers = {};
    auth.enabled = !local;
    if (!local) {
      const { createSession } = await import('../services/auth.js');
      const agent = authority === 'agent';
      const { token } = await createSession(agent ? { label: 'agent' } : undefined);
      if (agent) headers.Authorization = `Bearer ${token}`;
      else headers.Cookie = `${COOKIE_NAME}=${token}`;
    }
    const response = await callRoute(await hostControlApp(local ? '127.0.0.1' : REMOTE_ADDRESS, mounts), ['get', '/api/voice/config'], headers);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body).toEqual(storedVoice);
  });

  it('requires operator authority before reading voice readiness', async () => {
    const workflow = ['get', '/api/voice/status', undefined, bootstrap.verifyBinaries, 200];
    await expectRemoteRefusal(mounts, workflow);
    expect(voiceConfig.getVoiceConfig).not.toHaveBeenCalled();
    expect(bootstrap.verifyModels).not.toHaveBeenCalled();
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [workflow] });
  });

  it('refuses a remote caller before the save and the runtime reconcile', async () => {
    await expectRemoteRefusal(mounts, ['put', '/api/voice/config', configBody, voiceConfig.updateVoiceConfig]);
    expect(bootstrap.reconcile).not.toHaveBeenCalled();
  });

  it('saves and reconciles the config for a local operator and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [
      ['put', '/api/voice/config', configBody, voiceConfig.updateVoiceConfig, 200],
    ] });
    expect(voiceConfig.updateVoiceConfig.mock.calls[0][0].tts.rate).toBe(1.25);
    expect(bootstrap.reconcile).toHaveBeenCalledTimes(2);
  });
});

describe('Qwen3-TTS installation behind the host-control gate', () => {
  it.each([
    ['get', '/api/voice/qwen3/status', undefined, qwen3Install.getQwen3InstallStatus, 200],
    ['post', '/api/voice/qwen3/install', {}, qwen3Install.startQwen3Install, 202],
    ['post', '/api/voice/qwen3/install/cancel', {}, qwen3Install.cancelQwen3Install, 200],
  ])('gates %s %s for both local and delegated operators', async (...workflow) => {
    await expectRemoteRefusal(mounts, workflow);
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [workflow] });
  });
});

describe('voice profiles and fine-tune runs behind the host-control gate (#22848)', () => {
  const PROFILE_ID = 'example-voice';
  const JOB_ID = '11111111-2222-4333-8444-555555555555';
  const fineTunedProfile = {
    id: PROFILE_ID,
    kind: 'fine-tuned',
    sourceAssets: [{ filename: 'example.wav', transcript: 'Example consented line.' }],
    inference: { seed: 42, checkpointPath: '/example-root/voice-profiles/example-voice/checkpoint-step-20' },
  };

  beforeEach(() => {
    profiles.listVoiceProfiles.mockResolvedValue([fineTunedProfile]);
    profiles.getVoiceProfileRequired.mockResolvedValue(fineTunedProfile);
    profiles.listStudioProfiles.mockResolvedValue({ profiles: [], nextCursor: null, total: 0 });
    fineTuning.listFineTuningJobs.mockResolvedValue([]);
    fineTuning.getFineTuningJobStatus.mockResolvedValue({ id: JOB_ID, profileId: PROFILE_ID, status: 'completed', checkpoints: [] });
  });

  it.each([
    ['get', '/api/voice/profiles', undefined, profiles.listVoiceProfiles, 200],
    ['get', `/api/voice/profiles/${PROFILE_ID}`, undefined, profiles.getVoiceProfileRequired, 200],
    ['get', '/api/voice/studio/profiles', undefined, profiles.listStudioProfiles, 200],
    ['get', `/api/voice/profiles/${PROFILE_ID}/fine-tune`, undefined, fineTuning.listFineTuningJobs, 200],
    ['get', `/api/voice/profiles/${PROFILE_ID}/fine-tune/${JOB_ID}`, undefined, fineTuning.getFineTuningJobStatus, 200],
  ])('gates %s %s for both local and delegated operators', async (...workflow) => {
    await expectRemoteRefusal(mounts, workflow);
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [workflow] });
  });

  it('gates GET /api/voice/studio/status, which checks the Auk runtime home on the host (#24422)', async () => {
    const workflow = ['get', '/api/voice/studio/status', undefined, auk.getAukStatus, 200];
    await expectRemoteRefusal(mounts, workflow);
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [workflow] });
  });

  it('omits the fine-tuned checkpoint host path from profile responses', async () => {
    const app = await hostControlApp('127.0.0.1', mounts);
    const list = await callRoute(app, ['get', '/api/voice/profiles']);
    const one = await callRoute(app, ['get', `/api/voice/profiles/${PROFILE_ID}`]);
    for (const profile of [list.body.profiles[0], one.body.profile]) {
      expect(profile.inference).toEqual({ seed: 42 });
      expect(profile.sourceAssets).toEqual(fineTunedProfile.sourceAssets);
    }
    // The stored record keeps the path that synthesis reads.
    expect(fineTunedProfile.inference.checkpointPath).toMatch(/checkpoint-step-20$/);
  });
});
