import { settingsDataRoot, syncSoftwareAutoMaintenanceSchedule, listLocalMediaShareCandidates } from './settings.test.fixture.js';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { registerLateBoundService } from '../lib/lateBoundServices.js';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { normalizeFilmLook } from '../lib/film/filmLook.js';

registerLateBoundService('eidoverse', () => import('../services/eidoverse/eidoverse.js'));
registerLateBoundService('eidoverseRuntime', () => import('../services/eidoverse/eidoverseRuntime.js'));

afterAll(async () => {
  const { rmSync } = await import('node:fs');
  rmSync(settingsDataRoot, { recursive: true, force: true });
});

// In-memory settings store backing the mocked service.
let store = {};

vi.mock('../services/settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  const settingsEvents = new EventEmitter();
  return {
    settingsEvents,
    refreshSettingsIfChangedOnDisk: vi.fn(),
    getSettings: vi.fn(async () => ({ ...store })),
    getSettingsWithStatus: vi.fn(async () => ({ corrupt: false, settings: { ...store } })),
    updateSettings: vi.fn(async (patch) => {
      store = { ...store, ...patch };
      return { ...store };
    }),
    // The PUT handler uses updateSettingsWith so it can merge the multi-owner
    // federation slice per sub-key and re-inject persisted sub-keys this route
    // does not own but the patch omits (see mergeFederationSlice /
    // preserveExternallyOwnedKeys).
    updateSettingsWith: vi.fn(async (mutate) => {
      store = await mutate({ ...store });
      settingsEvents.emit('settings:updated');
      return { ...store };
    }),
  };
});
// The settings route now refuses a standing render route naming a peer that
// could never run it (see services/federatedMedia/routingPolicy.js), so this
// suite owns a peer registry. Mocked rather than real: the routing policy loads
// the registry lazily, and letting it fall through would read this developer's
// own data/instances.json.
let peers = [];
vi.mock('../services/instances.js', () => ({ getPeers: vi.fn(async () => peers) }));

import settingsRoutes from './settings.js';
import { hostControlRouteGate } from '../services/authGate.js';
import codeReviewRoutes from './codeReview.js';
import { updateSettingsWith } from '../services/settings.js';
import { updateAiAssignment } from '../services/aiAssignments.js';
import { callRoute } from '../test/helpers/hostControlTestHarness.js';

const buildApp = () => {
  const app = express();
  app.put('/api/settings', express.json({ strict: false }));
  app.use(express.json());
  app.use((req, _res, next) => {
    req.portosAuthContext = { enabled: false };
    next();
  });
  app.use('/api/settings', settingsRoutes);
  app.use('/api/code-review', codeReviewRoutes);
  return app;
};

const guardedSettingsApp = (authority) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', {
      value: ['local', 'managed'].includes(authority) ? '127.0.0.1' : '192.0.2.10',
      configurable: true,
    });
    // authGate supplies this verified context for both human and agent sessions.
    const session = authority === 'session' || authority === 'agent';
    req.portosAuthContext = session
      ? { enabled: true, authenticated: true, method: 'session', ...(authority === 'agent' && { sessionLabel: 'agent' }) }
      : { enabled: false, authenticated: false, method: null };
    next();
  });
  app.use(hostControlRouteGate);
  app.use('/api/settings', settingsRoutes);
  return app;
};

describe('host paths in settings responses', () => {
  beforeEach(() => {
    store = {
      backup: { destPath: '/example/backups', enabled: true },
      imageGen: { local: { pythonPath: '/example/runtime/python', parallelLimit: 1 } },
    };
  });

  it.each([
    ['remote', {}],
    ['managed', { Authorization: 'Bearer mu1_example' }],
    ['managed', { Authorization: 'Bearer mv1_example' }],
  ])('projects settings for a %s caller without host authority', async (authority, headers) => {
    const response = await callRoute(guardedSettingsApp(authority), ['get', '/api/settings'], headers);
    expect(response.status).toBe(200);
    expect(response.body.backup).toMatchObject({ enabled: true });
    expect(response.body.backup).not.toHaveProperty('destPath');
    expect(response.body.imageGen.local).toMatchObject({ parallelLimit: 1 });
    expect(response.body.imageGen.local).not.toHaveProperty('pythonPath');
    expect(store.backup.destPath).toBe('/example/backups');
    expect(store.imageGen.local.pythonPath).toBe('/example/runtime/python');
  });

  it.each(['local', 'agent'])('preserves configured paths for a %s operator', async (authority) => {
    const response = await request(guardedSettingsApp(authority)).get('/api/settings');
    expect(response.status).toBe(200);
    expect(response.body.backup.destPath).toBe('/example/backups');
    expect(response.body.imageGen.local.pythonPath).toBe('/example/runtime/python');
  });
});

// Regression: generic settings writes must not let a remote caller repoint,
// disable or prune the backups that hold the install's private records.
describe('backup settings operator authority', () => {
  beforeEach(() => { store = { backup: { destPath: '/example-backups', enabled: true } }; vi.clearAllMocks(); });

  it.each([{ destPath: '/example-other-backups' }, { enabled: false }, { retentionCount: 1 }, null])(
    'refuses unauthorized backup policy changes before persistence: %j', async (backup) => {
      const previous = structuredClone(store);
      const res = await request(guardedSettingsApp('remote')).put('/api/settings').send({ backup });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('HOST_CONTROL_FORBIDDEN');
      expect(updateSettingsWith).not.toHaveBeenCalled();
      expect(store).toEqual(previous);
    },
  );

  it.each(['local', 'session'])('preserves authorized backup configuration: %s', async (authority) => {
    const res = await request(guardedSettingsApp(authority)).put('/api/settings').send({ backup: { destPath: '/example-other-backups' } });
    expect(res.status).toBe(200);
    expect(store.backup.destPath).toBe('/example-other-backups');
  });
});

// A generic settings PUT replaces the whole voice root. Even an empty or null
// value can reset protected instructions; it is not the dedicated deep-merge API.
describe('generic voice settings operator authority', () => {
  const original = {
    enabled: true,
    stt: { engine: 'whisper', endpoint: 'https://example.com/trusted-stt', modelPath: '/example/model.bin' },
    llm: { systemPrompt: 'Synthetic trusted instructions', tools: { enabled: false } },
    tts: { engine: 'piper', rate: 1, piper: { voice: 'example-voice', voicePath: '/example/voice.onnx' } },
    facetime: { targetHandle: 'contact@example.com', targetName: 'Example Contact' },
    realtime: { home: '/example/voice-runtime' },
  };
  beforeEach(() => { store = { voice: structuredClone(original) }; vi.clearAllMocks(); });

  it('projects the saved voice slice for a password-free remote caller', async () => {
    store.theme = 'dark';
    const response = await request(guardedSettingsApp('remote')).get('/api/settings');
    expect(response.status).toBe(200);
    expect(response.body.theme).toBe('dark');
    expect(response.body.voice).toEqual({
      enabled: true,
      stt: { engine: 'whisper' },
      vad: {},
      llm: { fastPath: null, personality: null },
      tts: { engine: 'piper', voice: 'example-voice', rate: 1 },
    });
    expect(store.voice).toEqual(original);
  });

  it.each(['local', 'session', 'agent'])('returns the full saved voice slice to a %s operator', async (authority) => {
    const response = await request(guardedSettingsApp(authority)).get('/api/settings');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body.voice).toEqual(original);
  });

  it.each([
    { stt: { endpoint: 'https://example.com/other-stt' } },
    { llm: { systemPrompt: 'Synthetic replacement', tools: { enabled: true } } },
    {},
    null,
  ])('refuses an unauthorized root replacement or reset before persistence: %j', async voice => {
    const res = await request(guardedSettingsApp('remote')).put('/api/settings').send({ voice });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(updateSettingsWith).not.toHaveBeenCalled();
    expect(store.voice).toEqual(original);
  });

  it.each(['local', 'session'])('preserves authorized voice replacement: %s', async authority => {
    const voice = { ...original, stt: { endpoint: 'https://example.com/other-stt' } };
    const res = await request(guardedSettingsApp(authority)).put('/api/settings').send({ voice });
    expect(res.status).toBe(200);
    expect(store.voice).toEqual(voice);
  });

  it('saves unrelated generic settings without changing voice policy', async () => {
    const res = await request(guardedSettingsApp('local')).put('/api/settings').send({ theme: 'dark' });
    expect(res.status).toBe(200);
    expect(store.voice).toEqual(original);
  });
});

// A remote policy write must not become a trusted shell command on a later
// Autofixer repair, or turn a staged patch into an automatic live promotion.
describe('autofixer settings operator authority', () => {
  const original = { providerId: 'example-cli', model: 'example-model', verifyCommand: 'npm test', autoPromote: false };
  beforeEach(() => { store = { autofixer: { ...original } }; vi.clearAllMocks(); });

  it('refuses command, promotion, provider and clearing writes before persistence', async () => {
    for (const autofixer of [
      { verifyCommand: 'echo example-verification' },
      { autoPromote: true },
      { providerId: 'another-cli' },
      { verifyCommand: '' },
      {},
      null,
    ]) {
      const response = await request(guardedSettingsApp('remote')).put('/api/settings').send({ autofixer });
      expect([response.status, response.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
      expect(store.autofixer).toEqual(original);
    }
    expect(updateSettingsWith).not.toHaveBeenCalled();
  });

  it.each(['local', 'session'])('preserves %s repair policy updates and explicit clears', async authority => {
    const app = guardedSettingsApp(authority);
    const response = await request(app).put('/api/settings').send({ autofixer: { verifyCommand: 'echo example-verification', autoPromote: true } });
    expect(response.status).toBe(200);
    expect(store.autofixer).toEqual({ ...original, verifyCommand: 'echo example-verification', autoPromote: true });
    const cleared = await request(app).put('/api/settings').send({ autofixer: { verifyCommand: '', autoPromote: false } });
    expect(cleared.status).toBe(200);
    const { verifyCommand: _cleared, ...withoutVerifyCommand } = original;
    expect(store.autofixer).toStrictEqual(withoutVerifyCommand);
    expect(cleared.body.autofixer).not.toHaveProperty('verifyCommand');
  });

  it('gates the assignment facade that can replace the same repair policy', async () => {
    const body = { providerId: 'example-cli', model: 'another-model' };
    for (const id of ['settings.autofixer', 'settings%2Eautofixer']) {
      const denied = await request(guardedSettingsApp('remote')).put(`/api/settings/ai-assignments/${id}`).send(body);
      expect([denied.status, denied.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    }
    expect(updateAiAssignment).not.toHaveBeenCalled();
    for (const authority of ['local', 'session']) {
      expect((await request(guardedSettingsApp(authority)).put('/api/settings/ai-assignments/settings.autofixer').send(body)).status).toBe(200);
    }
    expect(updateAiAssignment).toHaveBeenCalledTimes(2);
    expect(updateAiAssignment).toHaveBeenLastCalledWith('settings.autofixer', body);
  });

  it('saves unrelated settings without changing deferred repair policy', async () => {
    expect((await request(guardedSettingsApp('local')).put('/api/settings').send({ theme: 'dark' })).status).toBe(200);
    expect(store.autofixer).toEqual(original);
  });
});

describe('Settings routes — saved film looks', () => {
  beforeEach(() => { store = {}; vi.clearAllMocks(); });
  it('stores named looks and refuses a malformed one without touching the saved list', async () => {
    const presets = [{ id: 'dusk-ab12', label: 'Dusk', look: { preset: 'custom', warmth: 0.3, grain: 0.2 } }];
    const saved = await request(buildApp()).put('/api/settings').send({ filmLookPresets: presets });
    expect(saved.status).toBe(200);
    // A write stores the complete look (#28422): unsent controls get the defaults every read already applied.
    const stored = presets.map((preset) => ({ ...preset, look: normalizeFilmLook(preset.look) }));
    expect(stored[0].look).toMatchObject(presets[0].look);
    expect(store.filmLookPresets).toEqual(stored);
    for (const bad of [
      [{ id: 'x', label: 'Out of range', look: { warmth: 5 } }],
      [{ id: 'x', label: 'Typo', look: { warmht: 0.2 } }],
      [{ id: 'Bad Id', label: 'Id', look: {} }],
      [{ id: 'x', label: '', look: {} }],
    ]) {
      const result = await request(buildApp()).put('/api/settings').send({ filmLookPresets: bad });
      expect(result.status).toBe(400);
      expect(store.filmLookPresets).toEqual(stored);
    }
  });
});

describe('Settings routes — declarative slice validation', () => {
  beforeEach(() => { store = {}; vi.clearAllMocks(); });

  it.each([null, false, ''])('rejects backup: %j with 400 instead of bypassing the schema', async (value) => {
    const res = await request(buildApp()).put('/api/settings').send({ backup: value });
    expect(res.status).toBe(400);
  });

  it.each([[[{ theme: 'light' }]], [null], [false], [42], ['light']])('rejects a non-object body (%j) without writing settings', async (body) => {
    store = { theme: 'dark' };
    const res = await request(buildApp()).put('/api/settings').set('Content-Type', 'application/json').send(JSON.stringify(body));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(updateSettingsWith).not.toHaveBeenCalled();
    expect(store).toEqual({ theme: 'dark' });
  });

  it('accepts a PUT with no body', async () => {
    const res = await request(buildApp()).put('/api/settings');
    expect(res.status).toBe(200);
  });

  it('still validates a nested imageGen backend slice', async () => {
    const res = await request(buildApp()).put('/api/settings').send({ imageGen: { grok: { enabled: 'nope' } } });
    expect(res.status).toBe(400);
  });

  it('reconciles softwareAutoMaintenance schedule immediately when toggled via PATCH /api/settings/slice', async () => {
    const res = await request(buildApp()).patch('/api/settings/slice').send({
      slicePath: 'softwareAutoMaintenance',
      partial: { enabled: true, updateYtDlp: true },
    });
    expect(res.status).toBe(200);
    expect(res.body.softwareAutoMaintenance).toEqual({
      enabled: true,
      minIntervalHours: 24,
      autoRepairHomebrewFallout: false,
      upgradeSafeHomebrewFormulae: false,
      updateYtDlp: true,
      updateHarnesses: false,
      updateSplash: false,
    });
    expect(syncSoftwareAutoMaintenanceSchedule).toHaveBeenCalledTimes(1);
    expect(syncSoftwareAutoMaintenanceSchedule).toHaveBeenCalledWith(expect.objectContaining({
      softwareAutoMaintenance: expect.objectContaining({ enabled: true, updateYtDlp: true }),
    }));
  });
});

it('persists a bundled instance icon but refuses custom URLs, keeping the saved icon', async () => {
  store = {};
  const app = buildApp();
  const save = await request(app).put('/api/settings').send({ instanceAppIcon: 'violet' });
  expect(save.status).toBe(200);
  expect(save.body.instanceAppIcon).toBe('violet');

  const reject = await request(app).put('/api/settings').send({ instanceAppIcon: 'https://example.com/pixel.png' });
  expect(reject.status).toBe(400);
  expect((await request(app).get('/api/settings')).body.instanceAppIcon).toBe('violet');
});

describe('Settings routes — local media catalog', () => {
  const base = '/api/settings';

  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('returns the local media candidates for sharing configuration', async () => {
    const candidates = { image: [{ engine: 'local', modelId: 'example-image' }], video: [] };
    listLocalMediaShareCandidates.mockResolvedValueOnce(candidates);
    const res = await request(buildApp()).get(`${base}/media-share-candidates`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(candidates);
    expect(listLocalMediaShareCandidates).toHaveBeenCalledExactlyOnceWith();
  });
});
