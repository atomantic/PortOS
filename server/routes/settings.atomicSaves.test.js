import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { registerLateBoundService } from '../lib/lateBoundServices.js';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

registerLateBoundService('eidoverse', () => import('../services/eidoverse/eidoverse.js'));
registerLateBoundService('eidoverseRuntime', () => import('../services/eidoverse/eidoverseRuntime.js'));

const settingsDataRoot = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtempSync(join(tmpdir(), 'portos-settings-routes-'));
});
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { makePathsProxy } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy({
    ...actual,
    tryReadFileStrict: vi.fn(actual.tryReadFileStrict),
    atomicWrite: vi.fn(actual.atomicWrite),
  }, { dataRoot: settingsDataRoot });
});
afterAll(async () => {
  const { rmSync } = await import('node:fs');
  rmSync(settingsDataRoot, { recursive: true, force: true });
});

const reconcileEidoverseRuntime = vi.hoisted(() => vi.fn(async () => ({ running: true })));
vi.mock('../services/eidoverse/eidoverseRuntime.js', () => ({ reconcileEidoverseRuntime }));

const clearPendingMergeAssessmentHolds = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../services/mergeQueue.js', () => ({ clearPendingMergeAssessmentHolds }));

const syncSoftwareAutoMaintenanceSchedule = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../services/software/softwareAutoMaintenance.js', () => ({ syncSoftwareAutoMaintenanceSchedule }));

const onboardingMocks = vi.hoisted(() => ({
  getGettingStarted: vi.fn(),
  reserveSetupPresentation: vi.fn(),
  acknowledgeSetupPresentation: vi.fn(),
  setSetupRecipeDecision: vi.fn(),
  setRecoveryCoverage: vi.fn(),
}));
vi.mock('../services/gettingStarted.js', () => ({ getGettingStarted: onboardingMocks.getGettingStarted }));

const listLocalMediaShareCandidates = vi.hoisted(() => vi.fn());
vi.mock('../services/federatedMediaProvider.js', () => ({ listLocalMediaShareCandidates }));

// In-memory settings store backing the mocked service.
let store = {};

const telegramInit = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../services/telegram.js', () => ({ init: telegramInit }));

vi.mock('../services/userActions.js', () => ({ recordUserAction: vi.fn(async () => ({ id: 'evt' })) }));

vi.mock('../services/settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  const settingsEvents = new EventEmitter();
  return {
    settingsEvents,
    reserveSetupPresentation: onboardingMocks.reserveSetupPresentation,
    acknowledgeSetupPresentation: onboardingMocks.acknowledgeSetupPresentation,
    setSetupRecipeDecision: onboardingMocks.setSetupRecipeDecision,
    setRecoveryCoverage: onboardingMocks.setRecoveryCoverage,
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
// Defaults and settings persistence stay real; inventory probes must not spawn
// CLIs or inspect the install's configured providers in a route test.
vi.mock('../services/codeReview.js', async (importOriginal) => ({
  ...await importOriginal(),
  getReviewerCliInstalled: vi.fn(async () => ({})),
}));
const reviewerProviders = vi.hoisted(() => ({ current: [] }));
vi.mock('../services/provider/providers.js', async (importOriginal) => ({
  ...await importOriginal(),
  getAllProviders: vi.fn(async () => ({ providers: reviewerProviders.current })),
}));
// The settings route now refuses a standing render route naming a peer that
// could never run it (see services/federatedMedia/routingPolicy.js), so this
// suite owns a peer registry. Mocked rather than real: the routing policy loads
// the registry lazily, and letting it fall through would read this developer's
// own data/instances.json.
let peers = [];
vi.mock('../services/instances.js', () => ({ getPeers: vi.fn(async () => peers) }));
vi.mock('../services/aiAssignments.js', () => ({
  getAiAssignments: vi.fn(async () => ({})),
  updateAiAssignment: vi.fn(async () => ({})),
}));
vi.mock('../services/mediaJobQueue/index.js', () => ({
  setCodexParallelLimit: vi.fn(),
  syncParallelLimits: vi.fn(),
  CODEX_PARALLEL_MIN: 1,
  CODEX_PARALLEL_MAX: 8,
  CODEX_PARALLEL_DEFAULT: 2,
  PARALLEL_LIMIT_MIN: 1,
  PARALLEL_LIMIT_MAX: 8,
  PARALLEL_LIMIT_DEFAULT: 1,
}));
vi.mock('../services/datadog.js', () => ({
  hasConfiguredInstances: vi.fn(async () => false),
}));
vi.mock('../services/jira.js', () => ({
  hasConfiguredInstances: vi.fn(async () => false),
}));
vi.mock('../lib/gitRemote.js', () => ({
  getOriginInfo: vi.fn(async () => ({ isGithub: true, owner: 'example-owner' })),
}));
vi.mock('../services/eidoverse/eidoverse.js', () => ({
  DEFAULT_EIDOVERSE_WORLDS_REPO: 'https://github.com/anima-research/eidoverse-worlds',
  normalizeEidoverseWorldsRepo: vi.fn((url) => url),
  getEidoverseStatus: vi.fn(async () => ({ installed: false, bunAvailable: true, registryAvailable: true })),
  assertEidoverseInstalled: vi.fn(async () => ({ installed: true })),
  setEidoverseWorldsOrigin: vi.fn(async () => ({ appId: 'app-eidoverse' })),
  installEidoverse: vi.fn(async () => ({ installed: true })),
}));
vi.mock('../services/eidoverse/eidoverseHost.js', () => ({
  ensureEidoverseHost: vi.fn(async () => ({ running: true, protocol: 'https', port: 5563 })),
}));
vi.mock('../services/credentialInventory.js', () => ({
  getCredentialInventory: vi.fn(async () => ({ headline: 'Most of PortOS works with no key at all.', credentials: [] })),
}));

// The iTerm2 bridge connects only while its feature is on (#8114); what a
// reconcile does is covered by services/itermBridge.test.js.
vi.mock('../services/itermBridge.js', () => ({
  reconcileItermBridge: vi.fn(async () => ({ enabled: false, connected: false })),
}));

// Docker containment reconciles its shared network and orphan containers on
// feature toggle (#12844); what a reconcile does is covered by
// services/dockerContainment.test.js.
vi.mock('../services/dockerContainment.js', () => ({
  reconcileDockerContainment: vi.fn(async () => ({ enabled: false, changed: false })),
}));

import settingsRoutes from './settings.js';
import codeReviewRoutes from './codeReview.js';
import { updateSettingsWith } from '../services/settings.js';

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




// Real queued persistence through HTTP: a mock merge cannot prove independent
// requests retain each other's changes or refuse corrupt on-disk snapshots.
describe('Settings routes — atomic partial saves (#11045)', () => {
  let actual;
  let fs;
  let settingsFile;
  let fileUtils;
  let originalMutation;
  beforeEach(async () => {
    actual = await vi.importActual('../services/settings.js');
    fs = await import('node:fs');
    settingsFile = (await import('node:path')).join(settingsDataRoot, 'settings.json');
    fileUtils = await import('../lib/fileUtils.js');
    originalMutation = updateSettingsWith.getMockImplementation();
    updateSettingsWith.mockImplementation(actual.updateSettingsWith);
    vi.clearAllMocks();
    fs.writeFileSync(settingsFile, JSON.stringify({
      localLlm: { ollama: { disabled: true }, mtplx: { launch: { model: 'example-model' }, idleMinutes: 20 } },
      imageGen: { local: { pythonPath: '/example/python3', denoise: true }, codex: { enabled: true } },
      pipeline: { videoGen: { mode: 'i2v' } },
      secrets: { example: 'private-placeholder' },
      timezone: 'UTC',
    }));
    actual.__resetSettingsCache();
  });
  afterEach(() => {
    updateSettingsWith.mockImplementation(originalMutation);
    fileUtils.tryReadFileStrict.mockRestore();
    fileUtils.atomicWrite.mockRestore();
  });
  const patch = (app, slicePath, partial) => request(app).patch('/api/settings/slice').send({ slicePath, partial });
  const persisted = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));

  it('updates and clears only the supplied Docker containment fields', async () => {
    const app = buildApp();
    const save = (dockerContainment) => request(app).put('/api/settings').send({ dockerContainment });
    const imageOverrides = { 25: `registry.example/node@sha256:${'a'.repeat(64)}` };
    expect((await save({
      limits: { cpus: 3.5, memoryMb: 8192, pids: 2048, wallTimeoutMinutes: 60 },
      extraEgressHosts: [' REGISTRY.Example '],
      imageOverrides,
    })).status).toBe(200);
    expect((await save({ limits: { memoryMb: 512.5 } })).status).toBe(400);
    expect(persisted().dockerContainment).toEqual({
      limits: { cpus: 3.5, memoryMb: 8192, pids: 2048, wallTimeoutMinutes: 60 },
      extraEgressHosts: ['registry.example'],
      imageOverrides,
    });

    const cleared = await save({ limits: {}, imageOverrides: {} });
    expect(cleared.status).toBe(200);
    expect(cleared.body.dockerContainment).toEqual({
      limits: {}, extraEgressHosts: ['registry.example'], imageOverrides: {},
    });
    expect(persisted()).toMatchObject({
      timezone: 'UTC',
      secrets: { example: 'private-placeholder' },
      localLlm: { ollama: { disabled: true } },
    });
    expect((await actual.getSettings()).dockerContainment).toEqual(cleared.body.dockerContainment);
  });

  it('persists normalized PUT fields with unknown settings intact', async () => {
    const response = await request(buildApp()).put('/api/settings').send({
      imageGen: { grok: { grokPath: ' /example/bin/grok ', aspectRatio: ' 16:9 ' }, agy: { enabled: false, agyPath: '' } },
      videoGen: { defaultModelId: ' example-video ', google: { location: ' europe-west4 ', futureField: true } },
      federation: { mediaProvider: { videoModels: [{ engine: ' local ', modelId: ' example-video ', futureField: true }] } },
      renderDefaults: { 'universe-bible': { videoModel: '', futureField: true } },
      backup: { excludePaths: [' example-cache '] },
    });
    expect(response.status).toBe(200);
    expect(persisted()).toMatchObject({
      imageGen: { grok: { grokPath: '/example/bin/grok', aspectRatio: '16:9' } },
      videoGen: { defaultModelId: 'example-video', google: { location: 'europe-west4', futureField: true } },
      federation: { mediaProvider: { videoModels: [{ engine: 'local', modelId: 'example-video', futureField: true }] } },
      renderDefaults: { 'universe-bible': { videoModel: null, futureField: true } },
    });
    expect(persisted().imageGen.agy).toEqual({ enabled: false });
    expect(persisted().backup).toEqual({ excludePaths: ['example-cache'] });
  });

  it('normalizes PATCH fields and persists sentinel clears without altering omitted settings', async () => {
    const app = buildApp();
    expect((await patch(app, 'imageGen.grok', { grokPath: ' /example/bin/grok ', aspectRatio: ' 16:9 ' })).status).toBe(200);
    expect((await patch(app, 'videoGen.google', { location: ' europe-west4 ' })).status).toBe(200);
    expect((await patch(app, 'videoGen', { defaultModelId: ' example-video ' })).status).toBe(200);
    expect(persisted().imageGen.grok).toEqual({ grokPath: '/example/bin/grok', aspectRatio: '16:9' });
    expect(persisted().videoGen).toEqual({ defaultModelId: 'example-video', google: { location: 'europe-west4' } });

    expect((await patch(app, 'imageGen.grok', { grokPath: '' })).status).toBe(200);
    expect((await patch(app, 'videoGen', { defaultModelId: '' })).status).toBe(200);
    expect((await patch(app, 'renderDefaults', { 'universe-bible': { videoModel: '', futureField: true } })).status).toBe(200);
    expect((await patch(app, 'seriesAutopilot', {
      schedules: [{ seriesId: 'example', cron: '0 0 * * *', provider: '', model: '', effort: '' }],
    })).status).toBe(200);
    expect((await patch(app, 'seriesAutopilot', {})).status).toBe(200);
    expect(persisted().imageGen.grok).toEqual({ aspectRatio: '16:9' });
    expect(persisted().videoGen).toEqual({ defaultModelId: null, google: { location: 'europe-west4' } });
    expect(persisted().renderDefaults).toEqual({ 'universe-bible': { videoModel: null, futureField: true } });
    expect(persisted().seriesAutopilot.schedules).toEqual([{ seriesId: 'example', cron: '0 0 * * *', enabled: false }]);
  });

  it('retains sibling runtimes and keys when separate clients patch concurrently', async () => {
    const emitted = vi.fn();
    actual.settingsEvents.on('settings:updated', emitted);
    try {
      const responses = await Promise.all([
        patch(buildApp(), 'localLlm.ollama', { disabled: false }),
        patch(buildApp(), 'localLlm.mtplx', { idleMinutes: 5 }),
        patch(buildApp(), 'localLlm.mtplx', { keepLoaded: true }),
      ]);
      expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
      expect(persisted()).toMatchObject({
        localLlm: { ollama: { disabled: false }, mtplx: { launch: { model: 'example-model' }, idleMinutes: 5, keepLoaded: true } },
        timezone: 'UTC',
      });
      expect(emitted).toHaveBeenCalledTimes(3);
      await actual.flushSettingsLedger();
      const { recordUserAction } = await import('../services/userActions.js');
      expect(recordUserAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'settings.update', actor: 'user' }));
    } finally {
      actual.settingsEvents.off('settings:updated', emitted);
    }
  });

  it('patches both image and video Gemini slices while preserving sibling fields', async () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ imageGen: { gemini: { parallelLimit: 7, cleanC2PA: true } } }));
    actual.__resetSettingsCache();
    const app = buildApp();
    expect((await patch(app, 'imageGen.gemini', { parallelLimit: 2 })).status).toBe(200);
    expect((await patch(app, 'videoGen.gemini', { parallelLimit: 2 })).status).toBe(200);
    expect(persisted()).toMatchObject({
      imageGen: { gemini: { parallelLimit: 2, cleanC2PA: true } },
      videoGen: { gemini: { parallelLimit: 2 } },
    });
    const { syncParallelLimits } = await import('../services/mediaJobQueue/index.js');
    expect(syncParallelLimits).toHaveBeenCalledWith(expect.objectContaining({
      imageGen: { gemini: { parallelLimit: 2, cleanC2PA: true } },
      videoGen: { gemini: { parallelLimit: 2 } },
    }));
  });

  it('round-trips the MTPLX status launch shape through the settings API', async () => {
    const app = buildApp();
    const launch = {
      model: 'Example/Qwen-MTP',
      port: 8010,
      tuning: {
        contextWindow: 32768,
        depth: 3,
        generationMode: 'mtp',
        kvQuant: 'q8',
        batchingPreset: 'agent',
        profile: 'sustained',
      },
    };
    const saved = await patch(app, 'localLlm.mtplx', { launch });
    expect(saved.status).toBe(200);
    expect(persisted().localLlm.mtplx).toEqual({ launch, idleMinutes: 20 });

    const defaults = { model: 'Example/Other-MTP', port: 8011, tuning: {} };
    expect((await patch(app, 'localLlm.mtplx', { launch: defaults })).status).toBe(200);
    expect(persisted().localLlm.mtplx).toEqual({ launch: defaults, idleMinutes: 20 });
  });

  it('clears a saved MTPLX port through the settings API', async () => {
    const app = buildApp();
    const launch = { model: 'example-model', port: 8010 };
    expect((await patch(app, 'localLlm.mtplx', { launch })).status).toBe(200);
    expect((await patch(app, 'localLlm.mtplx', { launch: { ...launch, port: null } })).status).toBe(200);
    expect(persisted().localLlm.mtplx).toMatchObject({
      idleMinutes: 20,
      launch: { model: 'example-model', port: null },
    });
  });

  it('keeps unrelated fields, permits explicit clearing, and reconciles saved settings', async () => {
    const app = buildApp();
    expect((await patch(app, 'imageGen.local', { pythonPath: null })).status).toBe(200);
    expect((await patch(app, 'localLlm.mtplx', { launch: {} })).status).toBe(200);
    expect((await patch(app, 'pipeline', { imageGen: { mode: 'external', quantize: '5', cfgScale: 7, steps: '' } })).status).toBe(200);
    expect((await patch(app, 'pipeline', { imageGen: null })).status).toBe(200);
    expect((await patch(app, 'seriesAutopilot', { schedules: [] })).status).toBe(200);
    expect(persisted()).toMatchObject({
      imageGen: { local: { pythonPath: null, denoise: true }, codex: { enabled: true } },
      localLlm: { mtplx: { launch: {}, idleMinutes: 20 } },
      pipeline: { imageGen: null, videoGen: { mode: 'i2v' } },
      seriesAutopilot: { schedules: [] },
    });
    const { setCodexParallelLimit } = await import('../services/mediaJobQueue/index.js');
    expect(setCodexParallelLimit).toHaveBeenCalled();
    const saved = await actual.getSettings();
    expect(saved.secrets.example).toBe('private-placeholder');
  });

  // The Media settings drawer saves one slice per changed field group; a
  // sibling panel's later write to a field the drawer did not touch must
  // survive, and a cleared render-target pin travels as an explicit null.
  it('merges the Media drawer slices per field and clears a render-target pin with null', async () => {
    const app = buildApp();
    expect((await patch(app, 'imageGen.codex', { model: 'gpt-example', parallelLimit: 4 })).status).toBe(200);
    expect((await patch(app, 'imageGen', { mode: 'codex' })).status).toBe(200);
    expect((await patch(app, 'imageGen.local', { modelId: 'example-model', cleanC2PA: false })).status).toBe(200);
    expect((await patch(app, 'imageGen.expose', { a1111: true })).status).toBe(200);
    expect((await patch(app, 'renderDefaults', { 'universe-bible': { imageMode: 'codex' }, 'sprite-reference': { imageMode: 'agy' } })).status).toBe(200);
    expect((await patch(app, 'renderDefaults', { 'universe-bible': null })).status).toBe(200);
    expect((await patch(app, 'videoGen', { defaultModelId: 'example-video', displaySleep: true })).status).toBe(200);
    expect((await patch(app, 'videoGen', { mode: 'grok' })).status).toBe(200);
    expect(persisted()).toMatchObject({
      imageGen: {
        mode: 'codex',
        local: { pythonPath: '/example/python3', denoise: true, modelId: 'example-model', cleanC2PA: false },
        codex: { enabled: true, model: 'gpt-example', parallelLimit: 4 },
        expose: { a1111: true },
      },
      renderDefaults: { 'universe-bible': null, 'sprite-reference': { imageMode: 'agy' } },
      videoGen: { mode: 'grok', defaultModelId: 'example-video', displaySleep: true },
    });
  });

  // Each music panel patches only the keys it owns, so a save from one never
  // drops a sibling's prefs. A retired loraTraining slice stored by an older
  // install is neither validated nor disturbed.
  it('merges the music prefs into their owned sub-slices and leaves a stored retired loraTraining slice intact', async () => {
    fs.writeFileSync(settingsFile, JSON.stringify({
      music: { designer: { describeTemplate: 'Example describe', lyricsTemplate: 'Example lyrics' }, chiptune: { publishSubdir: 'game/assets/music' } },
      loraTraining: { displaySleep: false, segmentation: false, defaults: { steps: 1200 } },
    }));
    actual.__resetSettingsCache();
    const app = buildApp();
    expect((await patch(app, 'music.chiptune', { providerId: 'example-provider', model: 'example-model' })).status).toBe(200);
    expect((await patch(app, 'music.designer', { describeTemplate: 'Example revised' })).status).toBe(200);
    expect((await request(app).put('/api/settings').send({ timezone: 'America/Los_Angeles' })).status).toBe(200);
    // The retired slice has no validator, so a PUT can no longer rewrite it.
    expect((await request(app).put('/api/settings').send({ loraTraining: { captionModel: 42 } })).status).toBe(400);
    expect(persisted()).toMatchObject({
      music: {
        designer: { describeTemplate: 'Example revised', lyricsTemplate: 'Example lyrics' },
        chiptune: { publishSubdir: 'game/assets/music', providerId: 'example-provider', model: 'example-model' },
      },
      loraTraining: { displaySleep: false, segmentation: false, defaults: { steps: 1200 } },
    });
  });

  it('rejects invalid values, unapproved paths and credential/prototype keys without writes', async () => {
    const before = fs.readFileSync(settingsFile, 'utf8');
    for (const [path, partial] of [
      ['secrets.auth', { enabled: false }],
      ['imageGen', { hfToken: 'example-token' }],
      ['imageGen', { mode: 'not-a-backend' }],
      ['imageGen.local', { hfToken: 'example-token' }],
      ['imageGen.local', { pythonPath: '/example/sh' }],
      ['imageGen.codex', { parallelLimitBounds: { min: 1, max: 1 } }],
      ['imageGen.grok', { aspectRatio: 'wide' }],
      ['renderDefaults', { 'universe-bible': { imageMode: 'not-a-backend' } }],
      ['videoGen', { mode: 'not-a-backend' }],
      ['localLlm.mtplx', { idleMinutes: -1 }],
      ['localLlm.mtplx', { launch: { model: [] } }],
      ['localLlm.mtplx', { launch: { port: 0 } }],
      ['localLlm.mtplx', { launch: { port: 65536 } }],
      ['localLlm.mtplx', { launch: { port: 8010.5 } }],
      ['localLlm.mtplx', { launch: { tuning: { depth: 9 } } }],
      ['localLlm.mtplx', { launch: { tuning: { contextWindow: 1024.5 } } }],
      ['localLlm.mtplx', { launch: { tuning: { generationMode: 'unknown' } } }],
      ['localLlm.mtplx', { launch: { tuning: { unknownKnob: true } } }],
      ['autoUpdate', { enabled: 'yes' }],
      ['softwareAutoMaintenance', { enabled: 'yes' }],
      ['softwareAutoMaintenance', { minIntervalHours: 1 }],
      ['softwareAutoMaintenance', { minIntervalHours: 500 }],
      ['pipeline', { imageGen: { width: 'invalid' } }],
      ['pipelineEditorialChecks', { enabled: 'yes' }],
      ['seriesAutopilot', { schedules: [{ seriesId: 'example', cron: '99 99 * * *' }] }],
      ['localLlm.__proto__', {}],
      ['pipeline', JSON.parse('{"imageGen":{"constructor":{}}}')],
      ['pipeline', JSON.parse('{"__proto__":{"polluted":true}}')],
      ['pipeline', { imageGen: { steps: 'not-a-number' } }],
      ['music.chiptune', { describeTemplate: 'Example template' }],
      ['music.designer', { describeTemplate: 'x'.repeat(8001) }],
      ['loraTraining', { displaySleep: true }],
    ]) {
      expect((await patch(buildApp(), path, partial)).status, path).toBe(400);
    }
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe(before);
    expect(fileUtils.atomicWrite).not.toHaveBeenCalled();
  });

  it('refuses malformed or unreadable persisted settings and recovers on a later valid read', async () => {
    const before = fs.readFileSync(settingsFile, 'utf8');
    fs.writeFileSync(settingsFile, '{ truncated');
    expect((await patch(buildApp(), 'localLlm.mtplx', { keepLoaded: true })).status).toBe(500);
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe('{ truncated');
    fs.writeFileSync(settingsFile, before);
    fileUtils.tryReadFileStrict.mockResolvedValueOnce({ ok: false, value: null });
    expect((await patch(buildApp(), 'localLlm.mtplx', { keepLoaded: true })).status).toBe(500);
    expect(fileUtils.atomicWrite).not.toHaveBeenCalled();
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe(before);
    expect((await patch(buildApp(), 'localLlm.mtplx', { keepLoaded: true })).status).toBe(200);
    expect(persisted().localLlm.mtplx.launch.model).toBe('example-model');
  });

  it('propagates persistence failures without emitting success or replacing state', async () => {
    const before = fs.readFileSync(settingsFile, 'utf8');
    const emitted = vi.fn();
    actual.settingsEvents.on('settings:updated', emitted);
    fileUtils.atomicWrite.mockRejectedValueOnce(new Error('Synthetic write failure'));
    try {
      expect((await patch(buildApp(), 'localLlm.mtplx', { keepLoaded: true })).status).toBe(500);
      expect(fs.readFileSync(settingsFile, 'utf8')).toBe(before);
      expect(emitted).not.toHaveBeenCalled();
    } finally {
      actual.settingsEvents.off('settings:updated', emitted);
    }
  });

  it('creates missing slices on a fresh install without spreading malformed parent values', async () => {
    fs.unlinkSync(settingsFile);
    expect((await patch(buildApp(), 'localLlm.mtplx', { idleMinutes: 5 })).status).toBe(200);
    expect(persisted().localLlm).toEqual({ mtplx: { idleMinutes: 5 } });
    fs.writeFileSync(settingsFile, JSON.stringify({ imageGen: 'legacy-malformed-parent' }));
    expect((await patch(buildApp(), 'imageGen.local', { pythonPath: '' })).status).toBe(200);
    expect(persisted().imageGen).toEqual({ local: { pythonPath: '' } });
  });

  it('merges a PUT object slice one level into the stored slice', async () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ localLlm: { ollama: { disabled: true }, mtplx: { idleMinutes: 9, keepLoaded: true } } }));
    actual.__resetSettingsCache();
    const response = await request(buildApp()).put('/api/settings').send({ localLlm: { mtplx: { idleMinutes: 5 } } });
    expect(response.status).toBe(200);
    // Sibling sub-slice kept; the carried sub-slice replaces its stored value (one level).
    expect(persisted().localLlm).toEqual({ ollama: { disabled: true }, mtplx: { idleMinutes: 5 } });
  });

  // #21641: both write primitives merge an object slice one level, through one validator table.
  const SLICE_MERGE_CASES = [
    ['apiAccess', { voice: { exposed: true } }, { sdapi: { exposed: false } }],
    ['autoUpdate', { enabled: true, minIntervalHours: 12 }, { enabled: false }],
    ['softwareAutoMaintenance', { enabled: true, minIntervalHours: 12, updateYtDlp: true }, { enabled: false }],
    ['autofixer', { autoPromote: false, verifyCommand: 'npm test' }, { autoPromote: true }],
    ['backup', { destPath: '/example-backups', retentionCount: 3 }, { enabled: false }],
    ['embeddings', { provider: 'ollama', model: 'example-model' }, { model: 'other-model' }],
    ['federation', { strictPullAuthorization: true, futureKey: 'kept' }, { strictPullAuthorization: false }],
    ['imessage', { enabled: true, intervalMinutes: 10 }, { enabled: false }],
    ['messages', { voiceMode: true, replyTemplate: 'Example template' }, { voiceMode: false }],
    ['mortalloom', { enabled: true, path: '/example/store', lastImportAt: '2026-01-01T00:00:00.000Z' }, { enabled: false }],
    ['signal', { enabled: true, intervalMinutes: 10 }, { enabled: false }],
    ['spotify', { enabled: true, intervalMinutes: 10 }, { enabled: false }],
    ['videoGen', { displaySleep: true, mode: 'auto' }, { displaySleep: false }],
    ['voice', { stt: { endpoint: 'https://example.com/stt' }, tts: { rate: 1 } }, { tts: { rate: 2 } }],
    ['youtube', { enabled: true, intervalMinutes: 10 }, { enabled: false }],
  ];

  it.each(SLICE_MERGE_CASES)('a PUT carrying one field of %s leaves its other stored fields intact', async (key, stored, sent) => {
    fs.writeFileSync(settingsFile, JSON.stringify({ [key]: stored }));
    actual.__resetSettingsCache();
    const response = await request(buildApp()).put('/api/settings').send({ [key]: sent });
    expect(response.status).toBe(200);
    expect(persisted()[key]).toEqual({ ...stored, ...sent });
  });

  it('the merge cases cover a PUT slice from the validator table, and every table root is a known PUT key', async () => {
    const { SETTINGS_SLICE_VALIDATORS, isKnownSettingsRoot } = await import('../lib/settingsSlices.js');
    for (const [path] of SETTINGS_SLICE_VALIDATORS) expect(isKnownSettingsRoot(path.split('.')[0])).toBe(true);
    expect(SLICE_MERGE_CASES.every(([key]) => isKnownSettingsRoot(key))).toBe(true);
  });

  it('refuses a PUT carrying a top-level key no validator owns, without writing', async () => {
    const before = fs.readFileSync(settingsFile, 'utf8');
    const response = await request(buildApp()).put('/api/settings').send({ timezone: 'America/Denver', notASetting: { a: 1 } });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(response.body.error).toContain('notASetting');
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe(before);
  });

  it('still tolerates the keys a PUT strips rather than stores', async () => {
    const response = await request(buildApp()).put('/api/settings').send({ timezone: 'America/Denver', secrets: { auth: { enabled: false } }, catalogUserTypes: [] });
    expect(response.status).toBe(200);
    expect(persisted().secrets).toEqual({ example: 'private-placeholder' });
  });

  // The goal-fidelity block was removed (#25527). A scoped restore can bring an old settings.json back after
  // the migration has run, and a tab from before the update still sends the block: neither may block a save.
  it.each(['put', 'patch'])('saves by %s over a stored retired code-review key, and drops it', async (method) => {
    fs.writeFileSync(settingsFile, JSON.stringify({
      codeReview: { reviewerApplies: false, goalFidelity: { enabled: true, fileIssue: true, queueTask: false, followUpOn: 'rethink' } },
    }));
    actual.__resetSettingsCache();
    const app = buildApp();
    const response = method === 'put'
      ? await request(app).put('/api/settings').send({ codeReview: { reviewerApplies: true } })
      : await patch(app, 'codeReview', { reviewerApplies: true });
    expect(response.status).toBe(200);
    expect(persisted().codeReview).toEqual({ reviewerApplies: true });
  });

  it.each(['put', 'patch'])('accepts a %s from an old client that still sends the retired code-review key, without storing it', async (method) => {
    const app = buildApp();
    const sent = { reviewerApplies: true, goalFidelity: { enabled: false, backend: 'ollama' } };
    const response = method === 'put'
      ? await request(app).put('/api/settings').send({ codeReview: sent })
      : await patch(app, 'codeReview', sent);
    expect(response.status).toBe(200);
    expect(persisted().codeReview).toEqual({ reviewerApplies: true });
    expect(response.body.codeReview).toEqual({ reviewerApplies: true });
  });

  it('validates the merged slice, not only the fields the request carries', async () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ location: { lat: 10, lon: 20 } }));
    actual.__resetSettingsCache();
    const response = await request(buildApp()).put('/api/settings').send({ location: { lat: null } });
    expect(response.status).toBe(400);
    expect(persisted().location).toEqual({ lat: 10, lon: 20 });
  });

  it.each(['put', 'patch'])('a %s that sends null clears a field the schema treats as unset, and keeps null where the schema allows it', async (method) => {
    fs.writeFileSync(settingsFile, JSON.stringify({
      codeReview: { reviewerApplies: true, claudeModel: 'example-model' },
      location: { lat: 10, lon: 20 },
    }));
    actual.__resetSettingsCache();
    const app = buildApp();
    const send = (slice, partial) => method === 'put'
      ? request(app).put('/api/settings').send({ [slice]: partial })
      : patch(app, slice, partial);
    expect((await send('codeReview', { claudeModel: null })).status).toBe(200);
    expect(persisted().codeReview).toEqual({ reviewerApplies: true });
    expect((await send('location', { lat: null, lon: null })).status).toBe(200);
    expect(persisted().location).toEqual({ lat: null, lon: null });
  });

  it('clears a nested field sent as null the same way as a top-level one', async () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ messages: { triage: { providerId: 'example-cli', futureField: 'stored' }, voiceMode: true } }));
    actual.__resetSettingsCache();
    const response = await request(buildApp()).put('/api/settings').send({ messages: { triage: { providerId: 'example-cli', futureField: null } } });
    expect(response.status).toBe(200);
    expect(persisted().messages).toEqual({ triage: { providerId: 'example-cli' }, voiceMode: true });
  });

  it('clears a null inside a nested object the schema does not recognise, and keeps a legacy long template editable', async () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ messages: { replyTemplate: 'x'.repeat(30_000), future: { flag: true, keep: 1 } } }));
    actual.__resetSettingsCache();
    const response = await request(buildApp()).put('/api/settings').send({ messages: { voiceMode: true, future: { flag: null, keep: 1 } } });
    expect(response.status).toBe(200);
    expect(persisted().messages.future).toEqual({ keep: 1 });
    expect(persisted().messages.voiceMode).toBe(true);
    expect(persisted().messages.replyTemplate).toHaveLength(30_000);
  });

  it('refuses a voice write the dedicated Voice schema would refuse', async () => {
    const response = await request(buildApp()).put('/api/settings').send({ voice: { tts: { rate: 99 } } });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
  });
});
