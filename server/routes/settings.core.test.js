import { settingsDataRoot, reconcileEidoverseRuntime, clearPendingMergeAssessmentHolds, reviewerProviders } from './settings.test.fixture.js';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { registerLateBoundService } from '../lib/lateBoundServices.js';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { sendErrorResponse } from '../lib/errorHandler.js';

import { filmLookPreset } from '../lib/film/filmLook.js';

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

vi.mock('../services/research/runs.js', () => ({ reconcileResearch: vi.fn(async () => undefined) }));

// Rigging installs/removes its runtime on toggle; what that does is covered by
// services/rigging/runtimeInstall.test.js.
vi.mock('../services/rigging/runtimeInstall.js', () => ({
  reconcileRiggingRuntime: vi.fn(async () => null),
}));
vi.mock('../services/voice/facetimeInstall.js', () => ({
  reconcileFaceTimeSoftware: vi.fn(async () => null),
}));

vi.mock('../services/dockerInstall.js', () => ({ reconcileDockerInstall: vi.fn(async () => null) }));

import settingsRoutes from './settings.js';
import { reconcileRiggingRuntime } from '../services/rigging/runtimeInstall.js';
import { reconcileFaceTimeSoftware } from '../services/voice/facetimeInstall.js';
import { resolveReviewLoopOptions } from '../services/codeReview.js';
import { buildReviewLoopFollowUpSection, reviewPolicyToLoopMetadata } from '../services/promptSections/reviewLifecycle.js';
import { buildReviewWithArgs } from '../lib/reviewerConfig.js';
import codeReviewRoutes from './codeReview.js';
import { reconcileItermBridge } from '../services/itermBridge.js';
import { reconcileDockerContainment } from '../services/dockerContainment.js';
import { reconcileResearch } from '../services/research/runs.js';
import { updateSettingsWith } from '../services/settings.js';
import { hasConfiguredInstances as hasConfiguredDatadogInstances } from '../services/datadog.js';
import { hasConfiguredInstances as hasConfiguredJiraInstances } from '../services/jira.js';
import { assertEidoverseInstalled, installEidoverse, setEidoverseWorldsOrigin } from '../services/eidoverse/eidoverse.js';
import { ensureEidoverseHost } from '../services/eidoverse/eidoverseHost.js';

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

describe('Settings routes — configured reviewer pins', () => {
  // Uniquely catches a tier that the picker offers but storage or CLI rendering drops.
  it('round-trips advertised legacy Hydrogen xhigh from settings to the review command', async () => {
    store = {};
    const app = buildApp();
    const catalog = ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh'];
    reviewerProviders.current = [{ id: 'antigravity', command: 'agy', models: catalog }];
    try {
      for (const antigravityModel of ['gemini-4-hydrogen', 'gemini-4-hydrogen-xhigh']) {
        const codeReview = { reviewers: ['antigravity'], antigravityModel,
          ...(antigravityModel.endsWith('-xhigh') ? {} : { antigravityEffort: 'xhigh' }) };
        expect((await request(app).put('/api/settings').send({ codeReview })).status).toBe(200);
        expect((await request(app).get('/api/settings')).body.codeReview).toMatchObject(codeReview);
        const defaults = (await request(app).get('/api/code-review/defaults')).body;
        expect(defaults).toMatchObject(codeReview);
        const options = await resolveReviewLoopOptions({});
        expect(options.reviewerModels).toEqual({ antigravity: 'gemini-4-hydrogen' });
        expect(options.reviewerEfforts).toEqual({ antigravity: 'xhigh' });
        const text = buildReviewLoopFollowUpSection(reviewPolicyToLoopMetadata({ ...options, forgeReviewerUsernames: [] }));
        expect(text).toContain('agy --model gemini-4-hydrogen --effort xhigh');
        expect(buildReviewWithArgs(options.reviewers, options)).toContain('antigravity[gemini-4-hydrogen]~effort=xhigh');
      }
      expect(buildReviewWithArgs(['gemini'], {
        reviewerModels: { gemini: 'gemini-4-hydrogen' }, reviewerEfforts: { gemini: 'xhigh' }, providers: reviewerProviders.current,
      })).toContain('antigravity[gemini-4-hydrogen]~effort=xhigh');
      // A stale explicit tier must not erase a valid baked-in legacy selection.
      reviewerProviders.current[0].models = ['gemini-4-hydrogen-low'];
      const legacy = await resolveReviewLoopOptions({
        reviewerModels: { antigravity: 'gemini-4-hydrogen-low' }, reviewerEfforts: { antigravity: 'xhigh' },
      });
      expect(legacy.reviewerEfforts).toEqual({ antigravity: 'low' });
      expect(buildReviewLoopFollowUpSection(reviewPolicyToLoopMetadata({ ...legacy, forgeReviewerUsernames: [] })))
        .toContain('agy --model gemini-4-hydrogen --effort low');
      for (const [model, models, effort] of [
        ['', catalog, 'xhigh'], // CLI owns the default: keep the conservative ladder.
        ['unknown-model', [], 'xhigh'],
        ['gemini-4-hydrogen', ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-high'], 'medium'],
        ['gemini-4-hydrogen', ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-high'], 'xhigh'],
      ]) {
        reviewerProviders.current[0].models = models;
        const options = await resolveReviewLoopOptions({ reviewerModels: { antigravity: model }, reviewerEfforts: { antigravity: effort } });
        expect(options.reviewerEfforts).toEqual({});
        expect(buildReviewLoopFollowUpSection(reviewPolicyToLoopMetadata({ ...options, forgeReviewerUsernames: [] }))).not.toContain(`--effort ${effort}`);
      }
    } finally {
      reviewerProviders.current = [];
    }
  });

  it('persists and clears provider model/effort defaults through settings and defaults readback', async () => {
    store = {};
    const app = buildApp();
    const codeReview = {
      reviewers: ['provider:example-reviewer', 'codex'],
      providerModels: { 'provider:example-reviewer': 'example-model' },
      providerEfforts: { 'provider:example-reviewer': 'high' },
      codexModel: 'gpt-5.6-sol', codexEffort: 'low',
    };
    const saved = await request(app).put('/api/settings').send({ codeReview });
    expect(saved.status).toBe(200);
    const defaults = await request(app).get('/api/code-review/defaults');
    expect(defaults.status).toBe(200);
    expect(defaults.body).toMatchObject(codeReview);

    const cleared = { ...codeReview, providerModels: {}, providerEfforts: {} };
    expect((await request(app).put('/api/settings').send({ codeReview: cleared })).status).toBe(200);
    expect((await request(app).get('/api/code-review/defaults')).body).toMatchObject(cleared);
    expect((await request(app).get('/api/settings')).body.codeReview).toEqual(cleared);
  });
});

// The operator-action ledger (#5594) distinguishes a human on the Settings page
// from every other settings writer purely by this argument, so the route has to
// keep passing it. The row it produces is asserted end-to-end in
// services/settings.userActions.test.js.
describe('Settings routes — operator-action actor (#5594)', () => {
  it('marks a settings PUT as a user action', async () => {
    const res = await request(buildApp()).put('/api/settings').send({ timezone: 'America/Los_Angeles' });
    expect(res.status).toBe(200);
    expect(updateSettingsWith).toHaveBeenCalledWith(expect.any(Function), { actor: 'user' });
  });
});

describe('Settings routes — Code Animation checked configuration', () => {
  beforeEach(() => { store = {}; vi.clearAllMocks(); });
  // The execution service reads this record to decide whether a restart may re-run the Blender check unasked.
  it('saves only the exact checked-configuration record, or null to clear it', async () => {
    const armed = { executable: '/Applications/Example.app/Contents/MacOS/Blender', fingerprint: '1:2:3:4', executionMode: 'trusted-local', engine: 'CYCLES' };
    for (const invalid of [{ ...armed, executionMode: 'unsupervised' }, { ...armed, extra: true }, { executable: armed.executable }, true]) {
      const refused = await request(buildApp()).put('/api/settings').send({ codeAnimationExecutionArmed: invalid });
      expect(refused.status, JSON.stringify(invalid)).toBe(400);
    }
    expect(updateSettingsWith).not.toHaveBeenCalled();
    expect((await request(buildApp()).put('/api/settings').send({ codeAnimationExecutionArmed: armed })).status).toBe(200);
    expect(store.codeAnimationExecutionArmed).toEqual(armed);
    expect((await request(buildApp()).put('/api/settings').send({ codeAnimationExecutionArmed: null })).status).toBe(200);
    expect(store.codeAnimationExecutionArmed).toBeNull();
  });
});

describe('Settings routes — untrusted-content policy', () => {
  beforeEach(() => { store = {}; vi.clearAllMocks(); });
  it('ships classifier-required defaults and persists source-specific constraints', async () => {
    const defaults = await request(buildApp()).get('/api/settings');
    expect(defaults.body.untrustedContent.defaults).toMatchObject({ classifierMode: 'required', minBenignScore: 0.9 });
    const policy = { defaults: { classifierMode: 'required' }, sources: { signal: { providerId: 'local-api', model: 'example-model', maxInputChars: 5000 }, 'github-issue': { classifierMode: 'optional' } } };
    const saved = await request(buildApp()).put('/api/settings').send({ untrustedContent: policy });
    expect(saved.status).toBe(200);
    expect(store.untrustedContent).toEqual(policy);
    expect(clearPendingMergeAssessmentHolds).toHaveBeenCalledTimes(1);
    const read = await request(buildApp()).get('/api/settings');
    expect(read.body.untrustedContent.sources).toEqual(policy.sources);
  });
  it('rejects invalid or weakening policy shapes before replacing the saved settings', async () => {
    store = { untrustedContent: { defaults: { classifierMode: 'required' } } };
    const previous = structuredClone(store);
    for (const patch of [
      { defaults: { classifierMode: 'off' } },
      { sources: { signal: { maxInputChars: 999999999 } } },
      { sources: { email: { providerId: {} } } },
      { defaults: { minBenignScore: 0.1 } },
      { sources: { unknown: {} } },
    ]) {
      const result = await request(buildApp()).put('/api/settings').send({ untrustedContent: patch });
      expect(result.status).toBe(400);
      expect(store).toEqual(previous);
    }
    expect(updateSettingsWith).not.toHaveBeenCalled();
    expect(clearPendingMergeAssessmentHolds).not.toHaveBeenCalled();
  });
});

describe('Settings routes — actor presets round trip (#21719)', () => {
  it('stores an actor preset sent with the panel\'s own GET shape and returns it on the next read', async () => {
    store = { untrustedContent: { defaults: { classifierMode: 'required' }, sources: {} } };
    const loaded = (await request(buildApp()).get('/api/settings')).body.untrustedContent;
    const preset = { id: 'reply-draft', providerId: 'local-api', model: 'example-model', effort: null };
    const saved = await request(buildApp()).patch('/api/settings/slice').send({ slicePath: 'untrustedContent', partial: { ...loaded, actorPresets: [preset] } });
    expect(saved.status).toBe(200);
    expect(store.untrustedContent.actorPresets).toEqual([preset]);
    expect((await request(buildApp()).get('/api/settings')).body.untrustedContent.actorPresets).toEqual([preset]);
  });
});

it('stores a positive whole audio track limit and rejects invalid replacements', async () => {
  store = {};
  const app = buildApp();
  expect((await request(app).put('/api/settings').send({ videoAudioTrackLimit: 450 })).status).toBe(200);
  for (const invalid of [0, -1, 1.25, '400', null]) {
    expect((await request(app).put('/api/settings').send({ videoAudioTrackLimit: invalid })).status).toBe(400);
  }
  expect((await request(app).get('/api/settings')).body.videoAudioTrackLimit).toBe(450);
});

describe('Settings routes — saved film looks', () => {
  it('fills a saved look sent by preset name from the preset (#28422)', async () => {
    const res = await request(buildApp()).put('/api/settings')
      .send({ filmLookPresets: [{ id: 'tape', label: 'Tape', look: { preset: 'vhs' } }] });
    expect(res.status).toBe(200);
    expect(store.filmLookPresets[0].look).toEqual(filmLookPreset('vhs'));
  });
});

describe('Settings routes — theme mode', () => {
  beforeEach(() => {
    store = { theme: 'kestrel-neon' };
    vi.clearAllMocks();
  });

  it('round trips both theme modes with the theme id through the settings API', async () => {
    const app = buildApp();
    expect((await request(app).get('/api/settings')).body.themeMode).toBeUndefined();
    for (const themeMode of ['system', 'manual']) {
      const payload = { theme: 'kestrel-neon-day', themeMode };
      const put = await request(app).put('/api/settings').send(payload);
      expect(put.status).toBe(200);
      expect(put.body).toMatchObject(payload);
      expect((await request(app).get('/api/settings')).body).toMatchObject(payload);
    }
  });

  it.each(['automatic', null, true])('rejects invalid theme mode %j before writing', async (themeMode) => {
    const response = await request(buildApp()).put('/api/settings').send({ themeMode });
    expect(response.status).toBe(400);
    expect(store).toEqual({ theme: 'kestrel-neon' });
    expect(updateSettingsWith).not.toHaveBeenCalled();
  });
});

describe('Settings routes — theme effects', () => {
  beforeEach(() => {
    store = { theme: 'kestrel-neon' };
    vi.clearAllMocks();
  });

  it('round trips the theme effects preference through the settings API', async () => {
    const app = buildApp();
    expect((await request(app).get('/api/settings')).body.themeEffects).toBeUndefined();
    for (const themeEffects of [false, true]) {
      const put = await request(app).put('/api/settings').send({ themeEffects });
      expect(put.status).toBe(200);
      expect(put.body).toMatchObject({ themeEffects });
      expect((await request(app).get('/api/settings')).body).toMatchObject({ themeEffects });
    }
  });

  it.each(['off', null, 1])('rejects non-boolean theme effects %j before writing', async (themeEffects) => {
    const response = await request(buildApp()).put('/api/settings').send({ themeEffects });
    expect(response.status).toBe(400);
    expect(store).toEqual({ theme: 'kestrel-neon' });
    expect(updateSettingsWith).not.toHaveBeenCalled();
  });
});

describe('Settings routes — apiAccess slice', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('drops the retired native usage account selection slice instead of persisting it', async () => {
    const saved = await request(buildApp()).put('/api/settings').send({ theme: 'dark', usageNativeAccountSelections: [{ family: 'codex' }] });
    expect(saved.status).toBe(200);
    expect(saved.body.usageNativeAccountSelections).toBeUndefined();
    expect(store.usageNativeAccountSelections).toBeUndefined();
  });

  // A tab from before the memory scan was removed, or a restore dump, still carries its model assignment (#25801).
  it('loads and saves settings that still contain the retired memoryClassifier assignment', async () => {
    const memoryClassifier = { providerId: 'ollama', model: 'example-model' };
    store = { ...store, memoryClassifier };
    const loaded = await request(buildApp()).get('/api/settings');
    expect(loaded.status).toBe(200);

    const saved = await request(buildApp()).put('/api/settings').send({ ...loaded.body, theme: 'dark', memoryClassifier });
    expect(saved.status).toBe(200);
    expect(store.theme).toBe('dark');
  });

  it('saves other settings on an install with a stored onboarding value, and never writes one an older client echoes', async () => {
    store = { onboarding: { welcomeRevision: 1, recipes: {} } };
    const saved = await request(buildApp()).put('/api/settings').send({ theme: 'dark', onboarding: { welcomeRevision: 0 } });
    expect(saved.status).toBe(200);
    expect(store).toMatchObject({ theme: 'dark', onboarding: { welcomeRevision: 1, recipes: {} } });
  });

  it('drops the retired calendarSync assignment instead of persisting or rejecting it', async () => {
    const saved = await request(buildApp()).put('/api/settings').send({ theme: 'dark', calendarSync: { providerId: 'example-cli', model: 'example-model' } });
    expect(saved.status).toBe(200);
    expect(saved.body.calendarSync).toBeUndefined();
    expect(store.calendarSync).toBeUndefined();
  });

  it('accepts a valid apiAccess patch alongside retired SDAPI settings', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ apiAccess: {
        voice: { exposed: true, requireAuth: false },
        sdapi: { exposed: true, requireAuth: false },
      } });
    expect(res.status).toBe(200);
    expect(res.body.apiAccess).toEqual({
      voice: { exposed: true, requireAuth: false },
      sdapi: { exposed: true, requireAuth: false },
    });
  });

  it('rejects a non-boolean exposed flag', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ apiAccess: { voice: { exposed: 'yes' } } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('rejects unknown keys inside an apiAccess entry (strict)', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ apiAccess: { voice: { open: true } } });
    expect(res.status).toBe(400);
  });

  it('rejects an unknown API id (strict)', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ apiAccess: { elevenlabs: { exposed: true } } });
    expect(res.status).toBe(400);
  });

  it('GET returns apiAccess (not stripped like secrets)', async () => {
    store = { apiAccess: { sdapi: { exposed: true, requireAuth: false } } };
    const res = await request(buildApp()).get('/api/settings');
    expect(res.status).toBe(200);
    expect(res.body.apiAccess.sdapi.exposed).toBe(true);
  });
});

describe('Settings routes — instance feature participation', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('lists local feature participation with the backward-compatible default', async () => {
    const res = await request(buildApp()).get('/api/settings/features');

    expect(res.status).toBe(200);
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'post', label: 'Brain Training', enabled: true }));
    // Integration-backed features ride the same list; the suite pins their
    // detector responses so this default is independent of this host's setup.
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'datadog', enabled: false, source: 'auto' }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'jira', enabled: false, source: 'auto' }));
    expect(res.body.features).toContainEqual(expect.objectContaining({
      id: 'eidoverse',
      enabled: false,
      setup: expect.objectContaining({ installed: false }),
    }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'cos-task-templates', enabled: false, source: 'default' }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'health', enabled: true }));
    // #40 — iMessage and Signal join the comms group, defaulting to enabled
    // with no settings write, exactly like an existing install saw before.
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'imessage', enabled: true, group: 'comms' }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'signal', enabled: true, group: 'comms' }));
    expect(res.body.groups).toContainEqual(expect.objectContaining({ id: 'comms', enabled: true }));
  });

  it('lists an integration-backed feature as auto-enabled when its detector finds configuration', async () => {
    hasConfiguredDatadogInstances.mockResolvedValueOnce(true);

    const res = await request(buildApp()).get('/api/settings/features');

    expect(res.status).toBe(200);
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'datadog', enabled: true, source: 'auto' }));
  });

  it('detects each integration independently, so one configured integration does not enable another', async () => {
    hasConfiguredJiraInstances.mockResolvedValueOnce(true);

    const res = await request(buildApp()).get('/api/settings/features');

    expect(res.status).toBe(200);
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'jira', enabled: true, source: 'auto' }));
    // Detection is per-feature; a configured JIRA must not switch Datadog on.
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'datadog', enabled: false, source: 'auto' }));
  });

  it('keeps an explicit opt-out off even when the integration is configured', async () => {
    hasConfiguredJiraInstances.mockResolvedValueOnce(true);
    store = { instanceFeatures: { jira: { enabled: false } } };

    const res = await request(buildApp()).get('/api/settings/features');

    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'jira', enabled: false, source: 'explicit' }));
  });

  it('updates one feature without replacing unrelated settings', async () => {
    store = { theme: 'dark', instanceFeatures: { post: { enabled: true } } };

    const res = await request(buildApp())
      .put('/api/settings/features/post')
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'post', enabled: false }));
    expect(store).toEqual({ theme: 'dark', instanceFeatures: { post: { enabled: false } } });
  });

  it('reconciles Eidoverse when the general settings save changes its feature gate', async () => {
    const res = await request(buildApp()).put('/api/settings')
      .send({ instanceFeatures: { eidoverse: { enabled: true } } });
    expect(res.status).toBe(200);
    expect(store.instanceFeatures.eidoverse.enabled).toBe(true);
    expect(reconcileEidoverseRuntime).toHaveBeenCalledOnce();
  });

  // #8114: turning iTerm2 sessions off must drop the live connection now, and a
  // reconcile failure must not turn the already-saved toggle into a 500.
  it('reconciles the iTerm2 bridge when its feature is toggled, without failing the save', async () => {
    reconcileItermBridge.mockRejectedValueOnce(new Error('bridge exploded'));
    const res = await request(buildApp())
      .put('/api/settings/features/iterm')
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(reconcileItermBridge).toHaveBeenCalledWith({ reason: 'feature-toggle' });
  });

  it('reconciles Docker containment when its feature is toggled, without failing the save', async () => {
    reconcileDockerContainment.mockRejectedValueOnce(new Error('docker exploded'));
    const res = await request(buildApp())
      .put('/api/settings/features/docker-containment')
      .send({ enabled: true });

    expect(res.status).toBe(200);
    expect(reconcileDockerContainment).toHaveBeenCalledWith({ enabled: true, reason: 'feature-toggle' });
  });

  it('stops web research when its feature is turned off, from either save, without failing the save', async () => {
    const app = buildApp();
    reconcileResearch.mockRejectedValueOnce(new Error('stop failed'));
    expect((await request(app).put('/api/settings/features/brain-research').send({ enabled: false })).status).toBe(200);
    expect(reconcileResearch).toHaveBeenCalledExactlyOnceWith({ enabled: false });

    store = { instanceFeatures: { 'brain-research': { enabled: true } } };
    reconcileResearch.mockClear();
    expect((await request(app).put('/api/settings').send({ timezone: 'UTC' })).status).toBe(200);
    expect(reconcileResearch).not.toHaveBeenCalled();
    expect((await request(app).put('/api/settings').send({ instanceFeatures: { 'brain-research': { enabled: false } } })).status).toBe(200);
    expect(reconcileResearch).toHaveBeenCalledExactlyOnceWith({ enabled: false });
  });

  it('installs the rigging runtime when rigging is turned on, and removes it when turned off', async () => {
    let res = await request(buildApp()).put('/api/settings/features/rigging').send({ enabled: true });
    expect(res.status).toBe(200);
    expect(reconcileRiggingRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));

    res = await request(buildApp()).put('/api/settings/features/rigging').send({ enabled: false });
    expect(res.status).toBe(200);
    expect(reconcileRiggingRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('reconciles the rigging runtime on a bulk save only when its toggle changes', async () => {
    const app = buildApp();
    await request(app).put('/api/settings').send({ instanceFeatures: { rigging: { enabled: true } } });
    expect(reconcileRiggingRuntime).toHaveBeenCalledTimes(1);
    await request(app).put('/api/settings').send({ instanceFeatures: { rigging: { enabled: true } } });
    expect(reconcileRiggingRuntime).toHaveBeenCalledTimes(1);
  });

  it('installs or removes Docker on an explicit containment choice only', async () => {
    const app = buildApp();
    const { reconcileDockerInstall } = await import('../services/dockerInstall.js');
    await request(app).put('/api/settings/features/docker-containment').send({ enabled: true });
    expect(reconcileDockerInstall).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
    await request(app).put('/api/settings/features/docker-containment').send({ enabled: null });
    expect(reconcileDockerInstall).toHaveBeenCalledTimes(1);
  });

  it('installs or removes FaceTime Audio software on its toggle, per-feature and on a bulk save', async () => {
    const app = buildApp();
    await request(app).put('/api/settings/features/facetime').send({ enabled: true });
    expect(reconcileFaceTimeSoftware).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
    const calls = reconcileFaceTimeSoftware.mock.calls.length;
    await request(app).put('/api/settings').send({ instanceFeatures: { facetime: { enabled: false } } });
    expect(reconcileFaceTimeSoftware).toHaveBeenCalledTimes(calls + 1);
    expect(reconcileFaceTimeSoftware).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
    expect(reconcileRiggingRuntime).not.toHaveBeenCalled();
  });

  // #21391: bulk settings saves must reconcile iTerm2 and Docker containment
  // live runtimes when their feature gates change, and stay quiet otherwise.
  it('reconciles iTerm2 on PUT /api/settings when instanceFeatures.iterm changes, after persisting', async () => {
    const app = buildApp();

    // undefined -> true
    let res = await request(app).put('/api/settings').send({ instanceFeatures: { iterm: { enabled: true } } });
    expect(res.status).toBe(200);
    expect(reconcileItermBridge).toHaveBeenCalledTimes(1);
    expect(reconcileItermBridge).toHaveBeenCalledWith({ reason: 'feature-toggle' });
    expect(reconcileDockerContainment).not.toHaveBeenCalled();
    expect(updateSettingsWith.mock.invocationCallOrder[0]).toBeLessThan(reconcileItermBridge.mock.invocationCallOrder[0]);

    // true -> false (reconciler rejection must not fail the already-persisted save)
    vi.clearAllMocks();
    reconcileItermBridge.mockRejectedValueOnce(new Error('bridge exploded'));
    res = await request(app).put('/api/settings').send({ instanceFeatures: { iterm: { enabled: false } } });
    expect(res.status).toBe(200);
    expect(store.instanceFeatures.iterm.enabled).toBe(false);
    expect(reconcileItermBridge).toHaveBeenCalledWith({ reason: 'feature-toggle' });

    // false -> undefined (clearing explicit opt-out can re-enable auto-detection)
    vi.clearAllMocks();
    res = await request(app).put('/api/settings').send({ instanceFeatures: { iterm: {} } });
    expect(res.status).toBe(200);
    expect(reconcileItermBridge).toHaveBeenCalledWith({ reason: 'feature-toggle' });

    // undefined -> false (explicitly disabling an auto-detected macOS install)
    vi.clearAllMocks();
    res = await request(app).put('/api/settings').send({ instanceFeatures: { iterm: { enabled: false } } });
    expect(res.status).toBe(200);
    expect(reconcileItermBridge).toHaveBeenCalledWith({ reason: 'feature-toggle' });
  });

  it('reconciles Docker containment on PUT /api/settings only when effective enabled state changes', async () => {
    const app = buildApp();

    // undefined -> false stays off: zero Docker calls on untouched/off installs.
    let res = await request(app).put('/api/settings').send({ instanceFeatures: { 'docker-containment': { enabled: false } } });
    expect(res.status).toBe(200);
    expect(reconcileDockerContainment).not.toHaveBeenCalled();
    expect(reconcileItermBridge).not.toHaveBeenCalled();

    // false -> true arms after persisting.
    vi.clearAllMocks();
    res = await request(app).put('/api/settings').send({ instanceFeatures: { 'docker-containment': { enabled: true } } });
    expect(res.status).toBe(200);
    expect(reconcileDockerContainment).toHaveBeenCalledTimes(1);
    expect(reconcileDockerContainment).toHaveBeenCalledWith({ enabled: true, reason: 'feature-toggle' });
    expect(reconcileItermBridge).not.toHaveBeenCalled();
    expect(updateSettingsWith.mock.invocationCallOrder[0]).toBeLessThan(reconcileDockerContainment.mock.invocationCallOrder[0]);

    // true -> false disarms without failing the save when reconcile rejects.
    vi.clearAllMocks();
    reconcileDockerContainment.mockRejectedValueOnce(new Error('docker exploded'));
    res = await request(app).put('/api/settings').send({ instanceFeatures: { 'docker-containment': { enabled: false } } });
    expect(res.status).toBe(200);
    expect(store.instanceFeatures['docker-containment'].enabled).toBe(false);
    expect(reconcileDockerContainment).toHaveBeenCalledWith({ enabled: false, reason: 'feature-toggle' });

    // true -> undefined (clearing explicit opt-in falls back to defaultEnabled: false).
    store = { instanceFeatures: { 'docker-containment': { enabled: true } } };
    vi.clearAllMocks();
    res = await request(app).put('/api/settings').send({ instanceFeatures: { 'docker-containment': {} } });
    expect(res.status).toBe(200);
    expect(reconcileDockerContainment).toHaveBeenCalledWith({ enabled: false, reason: 'feature-toggle' });
  });

  it('does not invoke iTerm2 or Docker containment reconcilers on unrelated PUT or PATCH slice saves', async () => {
    store = {
      instanceFeatures: {
        iterm: { enabled: true },
        'docker-containment': { enabled: true },
      },
    };
    const app = buildApp();

    // Unrelated top-level PUT leaves both flags unchanged.
    expect((await request(app).put('/api/settings').send({ timezone: 'UTC' })).status).toBe(200);
    // Whole-form PUT echoing unchanged flags is also a no-op.
    expect((await request(app).put('/api/settings').send({
      instanceFeatures: { iterm: { enabled: true }, 'docker-containment': { enabled: true }, post: { enabled: false } },
    })).status).toBe(200);
    // Unrelated PATCH /api/settings/slice goes through saveSettingsPatch without reconciling either runtime.
    expect((await request(app).patch('/api/settings/slice').send({
      slicePath: 'autoUpdate',
      partial: { enabled: true },
    })).status).toBe(200);

    expect(reconcileItermBridge).not.toHaveBeenCalled();
    expect(reconcileDockerContainment).not.toHaveBeenCalled();
  });

  it('installs and explicitly enables Eidoverse from its consent endpoint', async () => {
    const worldsRepoUrl = 'https://github.com/example-owner/eidoverse-worlds';
    const res = await request(buildApp())
      .post('/api/settings/features/eidoverse/install')
      .send({ worldsRepoUrl });

    expect(res.status).toBe(201);
    expect(installEidoverse).toHaveBeenCalledWith({ worldsRepoUrl });
    expect(store.instanceFeatures.eidoverse.enabled).toBe(true);
    expect(store.instanceFeatures.eidoverse.worldsRepoUrl).toBe(worldsRepoUrl);
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'eidoverse', enabled: true }));
  });

  it.each(['feature/worlds', ''])('persists and forwards clone branch %j', async (worldsBranch) => {
    const worldsRepoUrl = 'https://github.com/example-owner/eidoverse-worlds';
    const res = await request(buildApp())
      .post('/api/settings/features/eidoverse/install')
      .send({ worldsRepoUrl, worldsBranch });

    expect(res.status).toBe(201);
    expect(installEidoverse).toHaveBeenCalledWith({ worldsRepoUrl, worldsBranch });
    expect(store.instanceFeatures.eidoverse.worldsBranch).toBe(worldsBranch);
    expect(res.body.features.find(feature => feature.id === 'eidoverse').setup.worldsBranch).toBe(worldsBranch);
  });

  it('updates the installed Eidoverse source without changing feature participation', async () => {
    const worldsRepoUrl = 'git@github.com:example-owner/eidoverse-worlds.git';
    store = { instanceFeatures: { eidoverse: { enabled: true } } };

    const res = await request(buildApp())
      .put('/api/settings/features/eidoverse/source')
      .send({ worldsRepoUrl });

    expect(res.status).toBe(200);
    expect(setEidoverseWorldsOrigin).toHaveBeenCalledWith(worldsRepoUrl, undefined);
    expect(store.instanceFeatures.eidoverse).toMatchObject({ enabled: true, worldsRepoUrl });
  });

  it('rejects an invalid Eidoverse source update before mutating the checkout', async () => {
    const res = await request(buildApp())
      .put('/api/settings/features/eidoverse/source')
      .send({ worldsRepoUrl: 'https://example.com/not-github' });

    expect(res.status).toBe(400);
    expect(setEidoverseWorldsOrigin).not.toHaveBeenCalled();
  });

  it('opens the Eidoverse host bridge only after verifying the managed app installation', async () => {
    const res = await request(buildApp()).post('/api/settings/features/eidoverse/host');

    expect(res.status).toBe(200);
    expect(assertEidoverseInstalled).toHaveBeenCalledOnce();
    expect(ensureEidoverseHost).toHaveBeenCalledOnce();
    expect(res.body).toEqual({ running: true, protocol: 'https', port: 5563 });
  });

  it.each([
    [{ status: 'waiting restart' }, 'EIDOVERSE_RUNTIME_EXITING', /exiting on start.*PM2 error log/],
    [{ status: 'online' }, 'EIDOVERSE_NOT_READY', /did not become ready in time/],
  ])('explains a host readiness timeout with PM2 state %j', async (runtime, code, error) => {
    const { createEidoverseHost } = await vi.importActual('../services/eidoverse/eidoverseHost.js');
    const host = createEidoverseHost({ readRuntime: async () => runtime });
    vi.mocked(ensureEidoverseHost).mockImplementationOnce(() => host.waitUntilReady({ attempts: 0 }));
    const app = buildApp();
    app.use((err, _req, res, _next) => sendErrorResponse(res, err));

    const res = await request(app).post('/api/settings/features/eidoverse/host');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code, error: expect.stringMatching(error) });
  });

  it('rejects a non-GitHub Worlds repository', async () => {
    const res = await request(buildApp())
      .post('/api/settings/features/eidoverse/install')
      .send({ worldsRepoUrl: 'https://example.com/untrusted.git' });

    expect(res.status).toBe(400);
    expect(installEidoverse).not.toHaveBeenCalled();
  });

  it('rejects unexpected install payload fields', async () => {
    const res = await request(buildApp())
      .post('/api/settings/features/eidoverse/install')
      .send({
        worldsRepoUrl: 'https://github.com/example-owner/eidoverse-worlds',
        repository: 'unexpected',
      });

    expect(res.status).toBe(400);
    expect(installEidoverse).not.toHaveBeenCalled();
  });

  it('clears a grouped feature override back to inherit with enabled: null', async () => {
    store = { instanceFeatures: { facetime: { enabled: true } } };

    const res = await request(buildApp())
      .put('/api/settings/features/facetime')
      .send({ enabled: null });

    expect(res.status).toBe(200);
    expect(store).toEqual({ instanceFeatures: {} });
    // This suite doesn't mock voice/facetimeBridge.js, so only the storage and
    // the no-longer-`explicit` source are pinned — the resolved boolean depends
    // on the real (unmocked) detector's answer on the machine running the test.
    const facetime = res.body.features.find((f) => f.id === 'facetime');
    expect(facetime.source).not.toBe('explicit');
  });

  it('does not install or remove FaceTime software when a feature clears to inherit (enabled: null)', async () => {
    // comms group off makes the inherited value resolve to false: the route must
    // still leave host software alone, because only an explicit on/off acts.
    store = { instanceFeatures: { facetime: { enabled: true } }, instanceFeatureGroups: { comms: { enabled: false } } };
    reconcileFaceTimeSoftware.mockClear();

    const res = await request(buildApp())
      .put('/api/settings/features/facetime')
      .send({ enabled: null });

    expect(res.status).toBe(200);
    expect(reconcileFaceTimeSoftware).not.toHaveBeenCalled();
  });

  it('uses iMessage as a grouped feature with no override to prove the same clear-to-inherit path on a feature with no detector', async () => {
    store = { instanceFeatures: { imessage: { enabled: false } } };

    const res = await request(buildApp())
      .put('/api/settings/features/imessage')
      .send({ enabled: null });

    expect(res.status).toBe(200);
    expect(store).toEqual({ instanceFeatures: {} });
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'imessage', enabled: true, source: 'default' }));
  });

  it('toggles the comms feature group and reflects it on the group and member list', async () => {
    const res = await request(buildApp())
      .put('/api/settings/features/groups/comms')
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(store).toEqual({ instanceFeatureGroups: { comms: { enabled: false } } });
    expect(res.body.groups).toContainEqual(expect.objectContaining({ id: 'comms', enabled: false }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'imessage', enabled: false, source: 'group-off' }));
  });

  it('lets an explicit per-feature override outrank an off group', async () => {
    store = { instanceFeatureGroups: { comms: { enabled: false } } };

    const res = await request(buildApp())
      .put('/api/settings/features/imessage')
      .send({ enabled: true });

    expect(res.status).toBe(200);
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'imessage', enabled: true, source: 'explicit' }));
    // Signal has no override of its own, so it stays hidden by the off group.
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'signal', enabled: false, source: 'group-off' }));
  });

  it('rejects an unknown feature group id and a non-boolean group enabled value', async () => {
    const unknown = await request(buildApp())
      .put('/api/settings/features/groups/not-registered')
      .send({ enabled: false });
    const malformed = await request(buildApp())
      .put('/api/settings/features/groups/comms')
      .send({ enabled: 'false' });
    // Unlike the per-feature route, a group has no inherit state of its own —
    // null is rejected rather than treated as a third value.
    const nullEnabled = await request(buildApp())
      .put('/api/settings/features/groups/comms')
      .send({ enabled: null });

    expect(unknown.status).toBe(400);
    expect(malformed.status).toBe(400);
    expect(nullEnabled.status).toBe(400);
    expect(unknown.body.code).toBe('VALIDATION_ERROR');
    expect(malformed.body.code).toBe('VALIDATION_ERROR');
    expect(nullEnabled.body.code).toBe('VALIDATION_ERROR');
  });

  it('validates the instanceFeatureGroups slice on the generic settings PUT', async () => {
    const ok = await request(buildApp())
      .put('/api/settings')
      .send({ instanceFeatureGroups: { comms: { enabled: false } } });
    const malformed = await request(buildApp())
      .put('/api/settings')
      .send({ instanceFeatureGroups: { comms: { enabled: 'nope' } } });
    const unknownGroup = await request(buildApp())
      .put('/api/settings')
      .send({ instanceFeatureGroups: { 'not-a-group': { enabled: false } } });

    expect(ok.status).toBe(200);
    expect(store.instanceFeatureGroups).toEqual({ comms: { enabled: false } });
    expect(malformed.status).toBe(400);
    expect(unknownGroup.status).toBe(400);
  });

  it('rejects unknown feature ids and malformed enabled values', async () => {
    const unknown = await request(buildApp())
      .put('/api/settings/features/not-registered')
      .send({ enabled: false });
    const malformed = await request(buildApp())
      .put('/api/settings/features/post')
      .send({ enabled: 'false' });

    expect(unknown.status).toBe(400);
    expect(malformed.status).toBe(400);
    expect(unknown.body.code).toBe('VALIDATION_ERROR');
    expect(malformed.body.code).toBe('VALIDATION_ERROR');
  });

  it('updates navDomains and hideFirstRunCard atomically via PUT /api/settings/features/domains without mutating instanceFeatures', async () => {
    store.instanceFeatures = { post: { enabled: true }, health: { enabled: true } };

    const res = await request(buildApp())
      .put('/api/settings/features/domains')
      .send({
        domains: {
          create: true,
          models: true,
          health: false,
          'brain-training': false,
          devtools: false,
        },
        hideFirstRunCard: true,
      });

    expect(res.status).toBe(200);
    expect(store.hideFirstRunCard).toBe(true);
    expect(store.navDomains).toMatchObject({
      create: { enabled: true },
      models: { enabled: true },
      health: { enabled: false },
      'brain-training': { enabled: false },
      devtools: { enabled: false },
    });
    expect(store.instanceFeatures).toEqual({ post: { enabled: true }, health: { enabled: true } });
    expect(res.body.domains).toContainEqual(expect.objectContaining({ id: 'health', enabled: false }));
    expect(res.body.domains).toContainEqual(expect.objectContaining({ id: 'brain-training', enabled: false }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'post', enabled: true }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'health', enabled: true }));
  });

  it('rejects malformed or unknown domain updates on PUT /api/settings/features/domains', async () => {
    const empty = await request(buildApp())
      .put('/api/settings/features/domains')
      .send({ domains: {} });
    const unknown = await request(buildApp())
      .put('/api/settings/features/domains')
      .send({ domains: { 'not-a-domain': false } });
    const malformed = await request(buildApp())
      .put('/api/settings/features/domains')
      .send({ domains: { create: 'false' } });

    expect(empty.status).toBe(400);
    expect(unknown.status).toBe(400);
    expect(malformed.status).toBe(400);
    expect(empty.body.code).toBe('VALIDATION_ERROR');
    expect(unknown.body.code).toBe('VALIDATION_ERROR');
    expect(malformed.body.code).toBe('VALIDATION_ERROR');
  });
});
