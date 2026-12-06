import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { registerLateBoundService } from '../lib/lateBoundServices.js';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { sendErrorResponse } from '../lib/errorHandler.js';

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
vi.mock('../services/prWatcher.js', () => ({ clearPendingMergeAssessmentHolds }));

const syncSoftwareAutoMaintenanceSchedule = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../services/software/softwareAutoMaintenance.js', () => ({ syncSoftwareAutoMaintenanceSchedule }));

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
// The Beeper feature toggle now reconciles the sweep + realtime transport
// against the gate it just moved (fork issue #1). Mocked here because the real
// module reaches the whole Beeper service graph; what a reconcile actually does
// is covered by services/beeper/beeperArming.test.js.
vi.mock('../services/beeper/beeperArming.js', () => ({
  reconcileBeeperIngestion: vi.fn(async () => ({ armed: false, changed: false })),
}));
// The interval-change half of fork issue #79: a Beeper save that changes only
// `intervalMinutes` restarts the scheduler directly rather than going through
// `reconcileBeeperIngestion` (that stays reserved for an `enabled` flip). Mocked
// for the same reason `beeperArming.js` is above — what a restart actually does
// is covered by services/beeper/beeperScheduler.test.js.
// `isBeeperSchedulerRegistered` defaults to `false` (mimicking a scheduler
// that was never registered) so the existing interval-change tests below,
// which never set this, keep exercising that path; the fork issue #94 test
// under "beeper sync-toggle arming" overrides it to `true` for the
// already-registered case.
vi.mock('../services/beeper/beeperScheduler.js', () => ({
  restartBeeperScheduler: vi.fn(async () => {}),
  isBeeperSchedulerRegistered: vi.fn(() => false),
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
import { resolveReviewLoopOptions } from '../services/codeReview.js';
import { buildReviewLoopFollowUpSection, reviewPolicyToLoopMetadata } from '../services/promptSections/reviewLifecycle.js';
import { buildReviewWithArgs } from '../lib/reviewerConfig.js';
import { hostControlRouteGate } from '../services/authGate.js';
import codeReviewRoutes from './codeReview.js';
import { reconcileBeeperIngestion } from '../services/beeper/beeperArming.js';
import { reconcileItermBridge } from '../services/itermBridge.js';
import { reconcileDockerContainment } from '../services/dockerContainment.js';
import { restartBeeperScheduler, isBeeperSchedulerRegistered } from '../services/beeper/beeperScheduler.js';
import { updateSettingsWith } from '../services/settings.js';
import { updateAiAssignment } from '../services/aiAssignments.js';
import { hasConfiguredInstances as hasConfiguredDatadogInstances } from '../services/datadog.js';
import { hasConfiguredInstances as hasConfiguredJiraInstances } from '../services/jira.js';
import { assertEidoverseInstalled, installEidoverse, setEidoverseWorldsOrigin } from '../services/eidoverse/eidoverse.js';
import { ensureEidoverseHost } from '../services/eidoverse/eidoverseHost.js';

const buildApp = () => {
  const app = express();
  app.put('/api/settings', express.json({ strict: false }));
  app.use(express.json());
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
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'post', label: 'POST', enabled: true }));
    // Integration-backed features ride the same list; the suite pins their
    // detector responses so this default is independent of this host's setup.
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'datadog', enabled: false, source: 'auto' }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'jira', enabled: false, source: 'auto' }));
    expect(res.body.features).toContainEqual(expect.objectContaining({
      id: 'eidoverse',
      enabled: false,
      setup: expect.objectContaining({ installed: false }),
    }));
    // GSD and OpenClaw ship disabled by default; the install opts in.
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'gsd', enabled: false }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'cos-task-templates', enabled: false, source: 'default' }));
    expect(res.body.features).toContainEqual(expect.objectContaining({ id: 'openclaw', enabled: false }));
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
    // Only Beeper's own gate is reconciled; an unrelated toggle must not reach
    // into the Beeper service graph at all.
    expect(reconcileBeeperIngestion).not.toHaveBeenCalled();
  });

  it('reconciles Eidoverse when the general settings save changes its feature gate', async () => {
    const res = await request(buildApp()).put('/api/settings')
      .send({ instanceFeatures: { eidoverse: { enabled: true } } });
    expect(res.status).toBe(200);
    expect(store.instanceFeatures.eidoverse.enabled).toBe(true);
    expect(reconcileEidoverseRuntime).toHaveBeenCalledOnce();
  });

  // Fork issue #1, final live pass: the Beeper sweep + realtime transport arm on
  // the instance feature plus a token, and that gate was read at boot only — so
  // turning the feature on left both down until the next restart.
  it('reconciles Beeper ingestion when the Beeper feature is toggled', async () => {
    const res = await request(buildApp())
      .put('/api/settings/features/beeper')
      .send({ enabled: true });

    expect(res.status).toBe(200);
    expect(reconcileBeeperIngestion).toHaveBeenCalledWith({ reason: 'feature-toggle' });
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

  // Beeper sits in the Comms group, so the group toggle moves the same gate.
  it('reconciles Beeper ingestion when the Comms group is toggled', async () => {
    const res = await request(buildApp())
      .put('/api/settings/features/groups/comms')
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(reconcileBeeperIngestion).toHaveBeenCalledWith({ reason: 'feature-group-toggle' });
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
});

// A peer that satisfies every durable gate the routing policy checks: enabled,
// enabled as a provider, allowlisted for the routed pair, and on the tailnet.
const routablePeer = (overrides = {}) => ({
  id: 'peer-1',
  name: 'Render Box',
  host: 'render-box.tailnet-example.ts.net',
  enabled: true,
  mediaProvider: { enabled: true, imageModels: [{ engine: 'ltx', modelId: 'ltx-1' }], videoModels: [] },
  ...overrides,
});

describe('Settings routes — agent context and federated media provider slices', () => {
  beforeEach(() => {
    store = {};
    peers = [];
    vi.clearAllMocks();
  });

  it('accepts and returns a strict disabled-by-default context configuration', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ agentContext: { enabled: true, profile: 'metadata', scopes: ['navigation', 'workspaces'] } });
    expect(res.status).toBe(200);
    expect(res.body.agentContext).toEqual({
      enabled: true,
      profile: 'metadata',
      scopes: ['navigation', 'workspaces'],
    });
  });

  it('rejects unknown, empty, duplicate, and misspelled scopes', async () => {
    for (const agentContext of [
      { enabled: true, scopes: [] },
      { enabled: true, scopes: ['brain', 'brain'] },
      { enabled: true, scopes: ['privacy-vault'] },
      { enabled: true, scopes: ['navigation'], extra: true },
    ]) {
      const res = await request(buildApp()).put('/api/settings').send({ agentContext });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
  });

  it('accepts a disabled-by-default provider config and preserves future federation keys', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ federation: {
        strictPullAuthorization: true,
        futureFederationField: 'preserve',
        mediaProvider: {
          enabled: false,
          maxQueuedJobs: 2,
          audioModels: [{ engine: 'minimax-music3', modelId: 'minimax-music3', futureModelField: true }],
          futureProviderField: 'preserve',
        },
      } });
    expect(res.status).toBe(200);
    expect(res.body.federation.mediaProvider).toMatchObject({
      enabled: false,
      maxQueuedJobs: 2,
      futureProviderField: 'preserve',
    });
    expect(res.body.federation.futureFederationField).toBe('preserve');
  });

  // #4703 — Sharing owns federation.mediaProvider + strictPullAuthorization,
  // Instances owns federation.mediaRouting. Each now patches ONLY the sub-keys
  // it owns; the server carries the rest of the slice forward. Two saves issued
  // from the same stale page load must therefore both survive.
  it('merges federation sub-keys so two writes from the same stale page load both survive', async () => {
    const app = buildApp();
    store = { federation: { strictPullAuthorization: false } };
    const route = { peerId: 'peer-1', engine: 'ltx', modelId: 'ltx-1' };
    peers = [routablePeer()];

    const sharing = await request(app)
      .put('/api/settings')
      .send({ federation: { strictPullAuthorization: true } });
    expect(sharing.status).toBe(200);

    // Instances never saw the toggle above — it patches its own sub-key only.
    const routing = await request(app)
      .put('/api/settings')
      .send({ federation: { mediaRouting: { image: route } } });
    expect(routing.status).toBe(200);
    expect(routing.body.federation).toEqual({
      strictPullAuthorization: true,
      mediaRouting: { image: route },
    });
  });

  it('preserves unknown federation sub-keys a patch omits (mixed-version client)', async () => {
    store = { federation: { futureFederationField: 'preserve', strictPullAuthorization: true } };
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ federation: { mediaProvider: { enabled: true } } });
    expect(res.status).toBe(200);
    expect(res.body.federation).toEqual({
      futureFederationField: 'preserve',
      strictPullAuthorization: true,
      mediaProvider: { enabled: true },
    });
  });

  it('applies an intentional federation sub-key clear rather than restoring the stored value', async () => {
    store = { federation: {
      mediaRouting: { image: { peerId: 'peer-1', engine: 'ltx', modelId: 'ltx-1' } },
      strictPullAuthorization: true,
    } };
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ federation: { mediaRouting: {} } });
    expect(res.status).toBe(200);
    expect(res.body.federation).toEqual({ mediaRouting: {}, strictPullAuthorization: true });
  });

  // #4348 — a standing route is validated where it is SAVED, not only where it
  // is used. An unattended render has no human at the moment it fails, so a
  // route that can never run must not reach disk in the first place.
  it('saves a standing route to an allowlisted model on an enabled tailnet provider', async () => {
    peers = [routablePeer()];
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ federation: { mediaRouting: { image: { peerId: ' peer-1 ', engine: ' ltx ', modelId: ' ltx-1 ' } } } });
    expect(res.status).toBe(200);
    expect(res.body.federation.mediaRouting.image).toEqual({ peerId: 'peer-1', engine: 'ltx', modelId: 'ltx-1' });
  });

  it('refuses a standing route whose model was never allowlisted for that peer', async () => {
    peers = [routablePeer()];
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ federation: { mediaRouting: { image: { peerId: 'peer-1', engine: 'ltx', modelId: 'not-allowlisted' } } } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEDIA_PROVIDER_MODEL_NOT_ALLOWED');
    expect(store.federation).toBeUndefined();
  });

  it('refuses a standing route to a peer reachable outside the tailnet (ADR rule 5)', async () => {
    peers = [routablePeer({ host: undefined, address: '192.0.2.10' })];
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ federation: { mediaRouting: { image: { peerId: 'peer-1', engine: 'ltx', modelId: 'ltx-1' } } } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEDIA_ROUTING_PEER_NOT_TAILNET');
  });

  // Clearing must survive whatever happened to the peer, or a bad route becomes
  // permanent — the exact failure a save-time gate would otherwise create.
  it('still clears a route whose peer has since been unregistered', async () => {
    store = { federation: { mediaRouting: { image: { peerId: 'peer-1', engine: 'ltx', modelId: 'ltx-1' } } } };
    peers = [];
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ federation: { mediaRouting: { image: null } } });
    expect(res.status).toBe(200);
    expect(res.body.federation.mediaRouting).toEqual({ image: null });
  });

  it('rejects invalid limits and duplicate engine/model pairs', async () => {
    const invalidLimit = await request(buildApp())
      .put('/api/settings')
      .send({ federation: { mediaProvider: { maxQueuedJobs: 0 } } });
    expect(invalidLimit.status).toBe(400);

    const duplicate = await request(buildApp())
      .put('/api/settings')
      .send({ federation: { mediaProvider: { audioModels: [
        { engine: 'musicgen', modelId: 'm' },
        { engine: 'musicgen', modelId: 'm' },
      ] } } });
    expect(duplicate.status).toBe(400);
  });
});

describe('Settings routes — imageGen.grok slice (#2859)', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('accepts a valid grok slice and persists it', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ imageGen: { grok: { enabled: true, grokPath: '/usr/local/bin/grok', aspectRatio: '16:9' } } });
    expect(res.status).toBe(200);
    expect(res.body.imageGen.grok.enabled).toBe(true);
    expect(res.body.imageGen.grok.aspectRatio).toBe('16:9');
  });

  it('accepts empty-string UI sentinels for path and ratio', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ imageGen: { grok: { enabled: false, grokPath: '', aspectRatio: '' } } });
    expect(res.status).toBe(200);
  });

  it('rejects a malformed aspect ratio (would land verbatim in the grok prompt)', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ imageGen: { grok: { aspectRatio: '16:9; rm -rf /' } } });
    expect(res.status).toBe(400);
  });

  it('rejects a non-boolean enabled gate', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ imageGen: { grok: { enabled: 'yes' } } });
    expect(res.status).toBe(400);
  });

  it('leaves an imageGen patch without a grok key unvalidated (polymorphic parent)', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ imageGen: { mode: 'local' } });
    expect(res.status).toBe(200);
  });
});

describe('Settings routes — imageGen.agy slice', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('accepts a valid Agy slice and persists the selected model', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ imageGen: { agy: { enabled: true, agyPath: '/usr/local/bin/agy', model: 'gemini/image-v2' } } });
    expect(res.status).toBe(200);
    expect(res.body.imageGen.agy).toEqual(expect.objectContaining({
      enabled: true,
      model: 'gemini/image-v2',
    }));
  });

  it('accepts empty-string UI sentinels for path and model', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ imageGen: { agy: { enabled: false, agyPath: '', model: '' } } });
    expect(res.status).toBe(200);
  });

  it('rejects a model id containing shell syntax', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ imageGen: { agy: { model: 'gemini; rm -rf /' } } });
    expect(res.status).toBe(400);
  });
});

describe('Settings routes — imageGen.local.pythonPath (#8751)', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('refuses a pythonPath that is not a python interpreter, persisting nothing', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ imageGen: { local: { pythonPath: '/bin/sh' } } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_PYTHON_PATH');
    expect(store.imageGen).toBeUndefined();
  });

  it('accepts a venv interpreter and a cleared value', async () => {
    for (const pythonPath of ['/opt/example/.venv/bin/python3.12', '']) {
      const res = await request(buildApp())
        .put('/api/settings')
        .send({ imageGen: { local: { pythonPath } } });
      expect(res.status).toBe(200);
    }
  });
});

describe('Settings routes — renderDefaults slice (#3231)', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('accepts per-target backend + model pins and persists them', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ renderDefaults: {
        'universe-bible': { imageMode: 'codex' },
        'sprite-reference': { imageMode: 'agy', imageModel: 'gemini-3.6-flash-low' },
      } });
    expect(res.status).toBe(200);
    expect(res.body.renderDefaults).toEqual({
      'universe-bible': { imageMode: 'codex' },
      'sprite-reference': { imageMode: 'agy', imageModel: 'gemini-3.6-flash-low' },
    });
  });

  it('tolerates and preserves unknown target keys (forward compat after rollback)', async () => {
    // A newer build's target (or field) must not 400 every Image Gen save on
    // an older build — the UI round-trips the whole stored object. Unknown
    // keys pass validation and persist raw, so the newer pins survive.
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ renderDefaults: { 'future-target': { imageMode: 'codex' }, 'universe-bible': { imageMode: 'codex', futureField: 'x' } } });
    expect(res.status).toBe(200);
    expect(res.body.renderDefaults['future-target']).toEqual({ imageMode: 'codex' });
    expect(res.body.renderDefaults['universe-bible'].futureField).toBe('x');
  });

  it('rejects a non-queueable backend and a shell-syntax model id', async () => {
    const external = await request(buildApp())
      .put('/api/settings')
      .send({ renderDefaults: { 'universe-bible': { imageMode: 'external' } } });
    expect(external.status).toBe(400);
    const shell = await request(buildApp())
      .put('/api/settings')
      .send({ renderDefaults: { 'universe-bible': { imageModel: 'x; rm -rf /' } } });
    expect(shell.status).toBe(400);
  });

  it('accepts a per-target video backend pin and rejects a non-video backend (#3231 Phase 4)', async () => {
    const ok = await request(buildApp())
      .put('/api/settings')
      .send({ renderDefaults: { 'music-video': { videoMode: 'grok' } } });
    expect(ok.status).toBe(200);
    expect(ok.body.renderDefaults['music-video']).toEqual({ videoMode: 'grok' });
    const bad = await request(buildApp())
      .put('/api/settings')
      .send({ renderDefaults: { 'music-video': { videoMode: 'codex' } } });
    expect(bad.status).toBe(400);
  });
});

describe('Settings routes — videoGen slice (#3231 Phase 4)', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('accepts the install-wide video pin fields and the null clear', async () => {
    // NOTE: the settings PUT replaces top-level slices wholesale, so sibling-key
    // preservation (defaultModelId surviving a mode-only save) is the CLIENT's
    // job — ImageGenTab round-trips the loaded slice (videoGenSliceRef); the
    // client suite pins that wire body. This test only pins schema acceptance.
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ videoGen: { mode: 'grok', defaultModelId: 'ltx23_distilled_q4' } });
    expect(res.status).toBe(200);
    expect(res.body.videoGen).toEqual({ mode: 'grok', defaultModelId: 'ltx23_distilled_q4' });
    // Clearing via null is the intentional no-pin state.
    const cleared = await request(buildApp())
      .put('/api/settings')
      .send({ videoGen: { mode: null } });
    expect(cleared.status).toBe(200);
  });

  it('rejects a non-video backend as the install-wide video pin', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ videoGen: { mode: 'codex' } });
    expect(res.status).toBe(400);
  });
});

describe('Settings routes — beeper slice (#30)', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('accepts a valid beeper slice and persists it', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, intervalMinutes: 10, baseUrl: 'http://127.0.0.1:23373', attachmentBudgetGb: 5 } });
    expect(res.status).toBe(200);
    expect(res.body.beeper).toEqual({ enabled: true, intervalMinutes: 10, baseUrl: 'http://127.0.0.1:23373', attachmentBudgetGb: 5 });
  });

  it('rejects a non-boolean enabled gate', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: 'yes' } });
    expect(res.status).toBe(400);
  });

  it('rejects an out-of-range interval', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { intervalMinutes: 0 } });
    expect(res.status).toBe(400);
  });

  // The security-load-bearing case (#30/#31): this slice must never add a
  // plaintext write path for the token, and `.strict()` is what enforces it —
  // a client attempting to smuggle one through the generic settings route
  // gets a 400, not a silent write to disk.
  it('rejects a beeper patch that carries a token — no plaintext write path through this route', async () => {
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, token: 'smuggled-token' } });
    expect(res.status).toBe(400);
  });

  it('never echoes a stored beeper token back on GET /api/settings', async () => {
    store = { beeper: { enabled: true, token: 'super-secret-token' } };
    const res = await request(buildApp()).get('/api/settings');
    expect(res.status).toBe(200);
    expect(res.body.beeper.token).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/super-secret-token/);
  });

  it('redacts the Topaz key from settings and preserves it across unrelated video settings updates', async () => {
    store = { videoGen: { topaz: { apiKey: 'private-topaz-key' } } };
    const read = await request(buildApp()).get('/api/settings');
    expect(JSON.stringify(read.body)).not.toContain('private-topaz-key');
    const saved = await request(buildApp()).put('/api/settings').send({ videoGen: { topaz: {} } });
    expect(saved.status).toBe(200);
    expect(store.videoGen.topaz.apiKey).toBe('private-topaz-key');
    expect(JSON.stringify(saved.body)).not.toContain('private-topaz-key');
  });

  // Without this, the generic top-level shallow merge would REPLACE
  // current.beeper wholesale and silently wipe out a token stored by another
  // write path (#31's vault, or a hand-edited settings.json) the instant the
  // user saves an unrelated field like `enabled` from this slice's settings
  // card — same posture as imageGen.hfToken / civitai.apiKey above. The
  // ordinary ingestion-config fields (baseUrl, intervalMinutes,
  // attachmentBudgetGb) follow the existing iMessage/Signal convention
  // instead: the settings card always PUTs its complete known slice, so
  // there's no separate "don't drop this on a partial patch" guard for them.
  it('preserves a stored token across a beeper patch that only touches other fields', async () => {
    store = { beeper: { enabled: false, token: 'existing-token' } };
    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true } });
    expect(res.status).toBe(200);
    // The response itself redacts the token (see the GET test above); assert
    // against the mocked store, which reflects what was actually persisted.
    expect(store.beeper).toEqual({ enabled: true, token: 'existing-token' });
  });
});

// The general settings PUT persists `settings.beeper.enabled` but, unlike the
// feature and comms-group toggles above, used to never reconcile arming — so a
// save made right after connecting (enabled still false at that point) left
// the sweep unregistered until the next restart. These pin the fix: reconcile
// only fires when the effective (boolean-coerced) value actually changes.
describe('Settings routes — beeper sync-toggle arming', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('reconnects after a saved endpoint change without requiring a sync-toggle change', async () => {
    store = { beeper: { enabled: true, intervalMinutes: 5, baseUrl: 'http://127.0.0.1:23373' } };
    const res = await request(buildApp()).put('/api/settings').send({
      beeper: { ...store.beeper, baseUrl: 'http://127.0.0.1:23374' },
    });
    expect(res.status).toBe(200);
    expect(reconcileBeeperIngestion).toHaveBeenCalledWith({ reason: 'connection-settings', restartSocket: true });
    expect(updateSettingsWith.mock.invocationCallOrder[0]).toBeLessThan(reconcileBeeperIngestion.mock.invocationCallOrder[0]);
  });

  it('reconciles a group gate changed through the general settings route', async () => {
    store = { instanceFeatureGroups: { comms: { enabled: true } } };
    const res = await request(buildApp()).put('/api/settings').send({
      instanceFeatureGroups: { comms: { enabled: false } },
    });
    expect(res.status).toBe(200);
    expect(reconcileBeeperIngestion).toHaveBeenCalledWith({ reason: 'connection-settings', restartSocket: false });
  });

  it('reconciles once, after the settings are persisted, when enabled flips false→true', async () => {
    store = { beeper: { enabled: false, intervalMinutes: 5 } };

    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, intervalMinutes: 5 } });

    expect(res.status).toBe(200);
    expect(reconcileBeeperIngestion).toHaveBeenCalledTimes(1);
    expect(reconcileBeeperIngestion).toHaveBeenCalledWith({ reason: 'sync-toggle' });
    // Ordering: the write must land before the reconcile fires, so the
    // scheduler's own settings re-read (and the reconcile itself) see the
    // value that was actually persisted, not the request body.
    const [writeOrder] = updateSettingsWith.mock.invocationCallOrder;
    const [reconcileOrder] = reconcileBeeperIngestion.mock.invocationCallOrder;
    expect(writeOrder).toBeLessThan(reconcileOrder);
  });

  // Registering the scheduler is `reconcileBeeperArming`'s job; stopping it on
  // a true→false flip is not — `reconcileBeeperIngestion` only disarms on the
  // feature+token gate, not on this opt-in (see beeperArming.js), so it is the
  // scheduler's own per-tick `getBeeperSyncConfig()` re-read that actually
  // stops runs here. This still calls reconcile, for symmetry and so the
  // transition is logged/serialized on the same tail as every other trigger.
  it('reconciles once when enabled flips true→false', async () => {
    store = { beeper: { enabled: true, intervalMinutes: 5 } };

    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: false, intervalMinutes: 5 } });

    expect(res.status).toBe(200);
    expect(reconcileBeeperIngestion).toHaveBeenCalledTimes(1);
    expect(reconcileBeeperIngestion).toHaveBeenCalledWith({ reason: 'sync-toggle' });
  });

  it('does not reconcile arming when a save leaves enabled unchanged (interval-only)', async () => {
    store = { beeper: { enabled: true, intervalMinutes: 5 } };

    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, intervalMinutes: 15 } });

    expect(res.status).toBe(200);
    expect(reconcileBeeperIngestion).not.toHaveBeenCalled();
  });

  it('does not fail the PUT when the reconcile rejects', async () => {
    reconcileBeeperIngestion.mockRejectedValueOnce(new Error('boom'));
    store = { beeper: { enabled: false, intervalMinutes: 5 } };

    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, intervalMinutes: 5 } });

    expect(res.status).toBe(200);
    expect(res.body.beeper.enabled).toBe(true);
  });

  // Fork issue #94: a true→false save leaves the scheduler registered (see
  // "reconciles once when enabled flips true→false" above) — it just gates
  // per tick — so a false→true flip right after finds
  // `isBeeperSchedulerRegistered()` already true and the reconcile is a no-op
  // for the scheduler. When this save also changes the interval, the still-
  // registered event is holding the stale `intervalMs`, so the route has to
  // restart the scheduler explicitly, after reconciling, to pick up what was
  // just persisted.
  it('restarts the scheduler, after reconciling, when enabled flips and the interval changes on an already-registered scheduler', async () => {
    isBeeperSchedulerRegistered.mockReturnValueOnce(true);
    store = { beeper: { enabled: false, intervalMinutes: 5 } };

    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, intervalMinutes: 15 } });

    expect(res.status).toBe(200);
    expect(reconcileBeeperIngestion).toHaveBeenCalledTimes(1);
    expect(restartBeeperScheduler).toHaveBeenCalledTimes(1);
    const [reconcileOrder] = reconcileBeeperIngestion.mock.invocationCallOrder;
    const [restartOrder] = restartBeeperScheduler.mock.invocationCallOrder;
    expect(reconcileOrder).toBeLessThan(restartOrder);
  });
});

// Fork issue #79's other half: an interval-only save (no `enabled` flip) used
// to take effect only at the next process restart, because the registered
// event's `intervalMs` is locked in at `schedule()` time and
// `startBeeperScheduler()` deliberately no-ops once `beeper-sync` is already
// registered. `restartBeeperScheduler()` (cancel, then register fresh) is the
// fix; this describe block pins WHEN the route calls it, not what it does —
// that lives in services/beeper/beeperScheduler.test.js.
describe('Settings routes — beeper interval change', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('restarts the scheduler, after the settings are persisted, when only the interval changes', async () => {
    store = { beeper: { enabled: true, intervalMinutes: 5 } };

    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, intervalMinutes: 15 } });

    expect(res.status).toBe(200);
    expect(restartBeeperScheduler).toHaveBeenCalledTimes(1);
    expect(reconcileBeeperIngestion).not.toHaveBeenCalled();
    // Same ordering requirement as the arming reconcile: the restart has to
    // read the interval AFTER it lands on disk, or a fast save/restart race
    // could re-register against the value that was about to be overwritten.
    const [writeOrder] = updateSettingsWith.mock.invocationCallOrder;
    const [restartOrder] = restartBeeperScheduler.mock.invocationCallOrder;
    expect(writeOrder).toBeLessThan(restartOrder);
  });

  it('does not restart the scheduler when the interval is unchanged', async () => {
    store = { beeper: { enabled: true, intervalMinutes: 5 } };

    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, intervalMinutes: 5 } });

    expect(res.status).toBe(200);
    expect(restartBeeperScheduler).not.toHaveBeenCalled();
  });

  // With the scheduler not yet registered (`isBeeperSchedulerRegistered()`
  // defaults to `false` in this file's mock — a fresh install / first
  // enable), the `enabled`-flip branch's reconcile does the fresh
  // registration itself and picks up the just-persisted interval, so
  // restarting the scheduler too would just cancel and re-register a second
  // time for nothing. When the scheduler IS already registered going in, the
  // route restarts it explicitly — see the "already-registered scheduler"
  // test under "beeper sync-toggle arming" above (fork issue #94).
  it('does not also restart the scheduler when enabled flips, even if the interval changed in the same save', async () => {
    store = { beeper: { enabled: false, intervalMinutes: 5 } };

    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, intervalMinutes: 15 } });

    expect(res.status).toBe(200);
    expect(reconcileBeeperIngestion).toHaveBeenCalledTimes(1);
    expect(restartBeeperScheduler).not.toHaveBeenCalled();
  });

  it('does not fail the PUT when the scheduler restart rejects', async () => {
    restartBeeperScheduler.mockRejectedValueOnce(new Error('boom'));
    store = { beeper: { enabled: true, intervalMinutes: 5 } };

    const res = await request(buildApp())
      .put('/api/settings')
      .send({ beeper: { enabled: true, intervalMinutes: 20 } });

    expect(res.status).toBe(200);
    expect(res.body.beeper.intervalMinutes).toBe(20);
  });
});

describe('Settings routes — credential inventory', () => {
  it('returns presence and source without secret values', async () => {
    const { getCredentialInventory } = await import('../services/credentialInventory.js');
    getCredentialInventory.mockResolvedValueOnce({
      headline: 'Most of PortOS works with no key at all.',
      credentials: [{
        id: 'huggingface',
        label: 'Hugging Face',
        unlocks: 'Downloads',
        tier: 'free',
        getUrl: 'https://huggingface.co/settings/tokens',
        configurePath: '/media/image?settings=1',
        feature: null,
        configured: true,
        source: 'settings',
        unavailableFeatures: [],
      }],
    });
    const res = await request(buildApp()).get('/api/settings/credentials');
    expect(res.status).toBe(200);
    expect(res.body.headline).toMatch(/no key at all/i);
    expect(res.body.credentials[0]).toMatchObject({ id: 'huggingface', configured: true, source: 'settings' });
    expect(JSON.stringify(res.body)).not.toMatch(/hf_|sk-|ghp_/);
  });
});

describe('Settings routes — hideFirstRunCard (#5640)', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('accepts a boolean durable suppress on the general settings record', async () => {
    const res = await request(buildApp()).put('/api/settings').send({ hideFirstRunCard: true });
    expect(res.status).toBe(200);
    expect(res.body.hideFirstRunCard).toBe(true);
  });

  it('rejects a non-boolean hideFirstRunCard', async () => {
    const res = await request(buildApp()).put('/api/settings').send({ hideFirstRunCard: 'yes' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });
});

describe('Settings routes — orchestration profiles (#5992)', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  it('GET /api/settings/orchestration-profiles returns profiles including built-ins', async () => {
    const res = await request(buildApp()).get('/api/settings/orchestration-profiles');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.some(p => p.id === 'heavy-planner')).toBe(true);
  });

  it('POST /api/settings/orchestration-profiles saves a valid profile', async () => {
    const payload = {
      id: 'custom-team',
      name: 'Custom Team',
      description: 'Opus + Sonnet',
      profile: {
        architect: { provider: 'anthropic', model: 'claude-3-opus', effort: 'max' },
        implementer: { provider: 'anthropic', model: 'claude-3-5-sonnet', effort: 'low' },
      },
    };
    const res = await request(buildApp()).post('/api/settings/orchestration-profiles').send(payload);
    expect(res.status).toBe(201);
    expect(res.body.id).toBe('custom-team');
    expect(store.orchestrationProfiles?.some(p => p.id === 'custom-team')).toBe(true);
  });

  it('POST rejects an invalid role reasoning effort', async () => {
    const payload = {
      id: 'bad-effort',
      name: 'Bad',
      profile: {
        architect: { effort: 'invalid-rung' },
      },
    };
    const res = await request(buildApp()).post('/api/settings/orchestration-profiles').send(payload);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('PUT /api/settings validates orchestrationProfiles array', async () => {
    const res = await request(buildApp()).put('/api/settings').send({
      orchestrationProfiles: [{
        id: 'valid',
        name: 'Valid Profile',
        profile: {
          architect: { effort: 'high' },
        },
      }],
    });
    expect(res.status).toBe(200);
  });
});


it('accepts only registered private keys and never returns the submitted secret', async () => {
  const { getCredentialInventory } = await import('../services/credentialInventory.js');
  getCredentialInventory.mockResolvedValue({ credentials: [{ id: 'civitai', configured: true, source: 'settings', editable: true }] });
  const app = buildApp();
  const result = await request(app).put('/api/settings/credentials/civitai').send({ value: 'example-private-key' });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ configured: true });
  expect(JSON.stringify(result.body)).not.toContain('example-private-key');
  expect(store.civitai.apiKey).toBe('example-private-key');
  const publicSettings = await request(app).get('/api/settings');
  expect(JSON.stringify(publicSettings.body)).not.toContain('example-private-key');
  expect((await request(app).put('/api/settings/credentials/auth').send({ value: 'example' })).status).toBe(400);
  expect((await request(app).put('/api/settings/credentials/civitai').send({ value: {}, extra: true })).status).toBe(400);
  await request(app).put('/api/settings/credentials/civitai').send({ value: '' });
  expect(store.civitai.apiKey).toBe('');
});

it.each([
  ['higgsfield', 'Higgsfield'], ['fal', 'fal.ai'], ['runway', 'Runway'], ['reactor', 'reactor.inc'], ['google-cloud', 'Google'],
])('refuses a %s key that cannot go in an HTTP header, naming the setting and never echoing it', async (id, label) => {
  const app = buildApp();
  const goodKey = 'key_id:key_secret-123';
  for (const bad of ['abc\u{1F600}def', 'abc def', `${goodKey}\n`]) {
    store = {};
    const res = await request(app).put(`/api/settings/credentials/${id}`).send({ value: bad });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain(`The ${label} API key contains characters that cannot be sent`);
    expect(JSON.stringify(res.body)).not.toContain('abc');
    expect(JSON.stringify(store)).not.toContain('abc');
  }
  expect((await request(app).put(`/api/settings/credentials/${id}`).send({ value: goodKey })).status).toBe(200);
});

describe('PUT /api/settings/credentials/:id per-credential rules (#21638)', () => {
  beforeEach(() => { store = {}; telegramInit.mockClear(); });

  it('refuses a Hugging Face token without the hf_ format, accepts one, and still clears with an empty value', async () => {
    const app = buildApp();
    const bad = await request(app).put('/api/settings/credentials/huggingface').send({ value: 'example-not-hf' });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('Token must look like `hf_…`');
    expect(JSON.stringify(bad.body)).not.toContain('example-not-hf');
    expect(store.imageGen?.hfToken).toBeUndefined();
    expect((await request(app).put('/api/settings/credentials/huggingface').send({ value: 'hf_exampleToken123' })).status).toBe(200);
    expect(store.imageGen.hfToken).toBe('hf_exampleToken123');
    expect((await request(app).put('/api/settings/credentials/huggingface').send({ value: '' })).status).toBe(200);
    expect(store.imageGen.hfToken).toBe('');
  });

  it('applies the Civitai length rule', async () => {
    const res = await request(buildApp()).put('/api/settings/credentials/civitai').send({ value: 'x'.repeat(257) });
    expect(res.status).toBe(400);
    expect(store.civitai?.apiKey).toBeUndefined();
  });

  it('starts the Telegram bot on save and stops it on clear without a restart', async () => {
    const app = buildApp();
    expect((await request(app).put('/api/settings/credentials/telegram').send({ value: '123:example-token' })).status).toBe(200);
    expect(store.secrets.telegram.token).toBe('123:example-token');
    expect(telegramInit).toHaveBeenCalledExactlyOnceWith(false);
    telegramInit.mockClear();
    expect((await request(app).put('/api/settings/credentials/telegram').send({ value: '' })).status).toBe(200);
    expect(store.secrets.telegram.token).toBe('');
    expect(telegramInit).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('refuses a Telegram token while the MCP bridge is active', async () => {
    store = { telegram: { method: 'mcp-bridge' } };
    const res = await request(buildApp()).put('/api/settings/credentials/telegram').send({ value: '123:example-token' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TELEGRAM_METHOD_MISMATCH');
    expect(store.secrets?.telegram?.token).toBeUndefined();
    expect(telegramInit).not.toHaveBeenCalled();
  });
});

it('still accepts a Google service account JSON credential, whitespace and all', async () => {
  const app = buildApp();
  const json = '{\n  "type": "service_account",\n  "private_key": "-----BEGIN\\nabc"\n}';
  expect((await request(app).put('/api/settings/credentials/google-cloud').send({ value: json })).status).toBe(200);
});

describe('Settings routes — optional networking preference', () => {
  beforeEach(() => { store = {}; vi.clearAllMocks(); });
  it('persists all supported choices and rejects invalid preferences without replacing the saved choice', async () => {
    for (const networkSetupPreference of ['tailscale', 'tailcat', 'none']) {
      const saved = await request(buildApp()).put('/api/settings').send({ networkSetupPreference });
      expect(saved.status).toBe(200);
      const loaded = await request(buildApp()).get('/api/settings');
      expect(loaded.body.networkSetupPreference).toBe(networkSetupPreference);
    }
    const invalid = await request(buildApp()).put('/api/settings').send({ networkSetupPreference: 'invalid' });
    expect(invalid.status).toBe(400);
    expect(store.networkSetupPreference).toBe('none');
  });
});

describe('Settings routes — backup schedule resolution (#6632)', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  // The stored slice is sparse — the user only ever typed a destination. The
  // screen used to read that as "disabled, 02:00" while the scheduler read it as
  // "enabled, midnight", so the screen's next save cancelled a running schedule.
  it('projects the scheduler-compatible effective schedule for a destination-only config', async () => {
    store = { backup: { destPath: '/example-backups' } };
    const res = await request(buildApp()).get('/api/settings');
    expect(res.body.backup).toMatchObject({
      destPath: '/example-backups',
      enabled: true,
      cronExpression: '0 0 * * *'
    });
  });

  it('leaves an explicit disable and a custom cron untouched', async () => {
    store = { backup: { destPath: '/example-backups', enabled: false, cronExpression: '0 3 * * *' } };
    const res = await request(buildApp()).get('/api/settings');
    expect(res.body.backup).toMatchObject({ enabled: false, cronExpression: '0 3 * * *' });
  });

  it('resolves a null destination when none is configured', async () => {
    const res = await request(buildApp()).get('/api/settings');
    expect(res.body.backup).toMatchObject({ destPath: null, enabled: true, cronExpression: '0 0 * * *' });
  });

  // #8334: an install that predates the retention setting has no stored value —
  // that must resolve to unlimited (null), never to the new-install default of
  // 30. A migration/reference-seed is what gives a genuinely new install 30 on
  // disk; the resolver itself must never invent that default for an absence.
  it('resolves retentionCount to null (unlimited) when absent', async () => {
    store = { backup: { destPath: '/example-backups' } };
    const res = await request(buildApp()).get('/api/settings');
    expect(res.body.backup.retentionCount).toBeNull();
  });

  it('preserves an explicitly stored retentionCount', async () => {
    store = { backup: { destPath: '/example-backups', retentionCount: 14 } };
    const res = await request(buildApp()).get('/api/settings');
    expect(res.body.backup.retentionCount).toBe(14);
  });

  it('rejects an out-of-range retentionCount on save', async () => {
    const res = await request(buildApp()).put('/api/settings').send({ backup: { retentionCount: 366 } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('accepts an explicit null retentionCount (operator choosing Unlimited) on save', async () => {
    store = { backup: { destPath: '/example-backups', retentionCount: 30 } };
    const res = await request(buildApp()).put('/api/settings').send({ backup: { retentionCount: null } });
    expect(res.status).toBe(200);
    expect(store.backup.retentionCount).toBeNull();
  });

  // Resolution is read-time only: the sparse shape survives on disk, so an older
  // peer/client reading settings.json still sees exactly what it wrote.
  it('does not persist the resolved values back into the store', async () => {
    store = { backup: { destPath: '/example-backups' } };
    await request(buildApp()).get('/api/settings');
    expect(store.backup).toEqual({ destPath: '/example-backups' });
  });

  // The round trip the bug actually took: read the effective values, edit only an
  // exclusion, save. The saved slice must still register the same schedule.
  it('keeps schedule eligibility when only an exclusion is edited and saved back', async () => {
    store = { backup: { destPath: '/example-backups' } };
    const loaded = await request(buildApp()).get('/api/settings');
    const saved = await request(buildApp())
      .put('/api/settings')
      .send({ backup: { ...loaded.body.backup, excludePaths: ['/scratch'] } });
    expect(saved.status).toBe(200);
    expect(store.backup).toMatchObject({ enabled: true, cronExpression: '0 0 * * *', destPath: '/example-backups' });
  });
});

describe('Settings routes — backup excludePaths bounds (#7241)', () => {
  beforeEach(() => {
    store = {};
    vi.clearAllMocks();
  });

  // These are rsync filter patterns handed straight to `--exclude`. A `..`
  // segment walks out of the data root and a NUL truncates the argument, so the
  // boundary rejects rather than sanitizes — a silently-trimmed pattern would
  // exclude something other than what the user typed.
  it.each([
    ['a parent-directory escape', ['../../etc']],
    ['a nested parent-directory escape', ['a/../../b']],
    ['a NUL byte', [`repos${String.fromCharCode(0)}/etc`]],
    ['a blank entry', ['']],
    ['a pattern that overflows the cap once anchored', ['x'.repeat(256)]],
    ['a pattern far past the cap', ['/'.padEnd(300, 'x')]],
  ])('rejects %s', async (_label, excludePaths) => {
    const res = await request(buildApp()).put('/api/settings').send({ backup: { excludePaths } });
    expect(res.status).toBe(400);
    expect(store.backup).toBeUndefined();
  });

  it('accepts anchored and wildcard-led patterns and stores them as typed', async () => {
    const excludePaths = ['/repos/', '**/raw/', 'cache/'];
    const res = await request(buildApp()).put('/api/settings').send({ backup: { excludePaths } });
    expect(res.status).toBe(200);
    // Stored verbatim — anchoring is a read-time concern in
    // `computeEffectiveExcludes`, so nothing is rewritten under the user.
    expect(store.backup.excludePaths).toEqual(excludePaths);
  });
});

it('generic settings updates cannot replace the password-risk revision', async () => {
  store = { passwordRiskRevision: 'current-revision' };
  const res = await request(buildApp()).put('/api/settings').send({ passwordRiskRevision: 'old-revision' });
  expect(res.status).toBe(200);
  expect(store.passwordRiskRevision).toBe('current-revision');
});

describe('autofixer settings slice', () => {
  beforeEach(() => {
    reviewerProviders.current = [
      { id: 'example-cli', type: 'cli', command: 'codex' },
      { id: 'unsupported-cli', type: 'cli', command: 'gemini' },
    ];
  });
  afterEach(() => { reviewerProviders.current = []; });

  it('round-trips promotion options without losing provider selection on independent saves', async () => {
    const app = buildApp();
    expect((await request(app).put('/api/settings').send({ autofixer: { providerId: 'example-cli', model: 'example-model' } })).status).toBe(200);
    expect((await request(app).put('/api/settings').send({ autofixer: { autoPromote: true, verifyCommand: 'npm test' } })).status).toBe(200);
    expect((await request(app).put('/api/settings').send({ autofixer: { model: 'another-model' } })).status).toBe(200);
    const loaded = await request(app).get('/api/settings');
    expect(loaded.body.autofixer).toEqual({ providerId: 'example-cli', model: 'another-model', autoPromote: true, verifyCommand: 'npm test' });
    expect((await request(app).put('/api/settings').send({ autofixer: { autoPromote: 'true' } })).status).toBe(400);
    expect((await request(app).get('/api/settings')).body.autofixer).toEqual(loaded.body.autofixer);
  });

  it('refuses an unsupported Autofixer provider before saving and allows clearing the pin', async () => {
    store = { autofixer: { providerId: 'example-cli', autoPromote: true } };
    const app = buildApp();
    const refused = await request(app).put('/api/settings').send({ autofixer: { providerId: 'unsupported-cli' } });
    expect([refused.status, refused.body.code]).toEqual([400, 'VALIDATION_ERROR']);
    expect(store.autofixer).toEqual({ providerId: 'example-cli', autoPromote: true });

    const cleared = await request(app).put('/api/settings').send({ autofixer: { providerId: '' } });
    expect(cleared.status).toBe(200);
    expect(cleared.body.autofixer).toEqual({ autoPromote: true });
  });
});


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
    ['beeper', { enabled: true, intervalMinutes: 5 }, { enabled: false }],
    ['calendarSync', { providerId: 'example-cli', model: 'example-model' }, { model: 'other-model' }],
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

  it('runs the Beeper arming reconcile for a slice PATCH exactly as for a PUT', async () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ beeper: { enabled: false, intervalMinutes: 5 } }));
    actual.__resetSettingsCache();
    expect((await patch(buildApp(), 'beeper', { enabled: true })).status).toBe(200);
    expect(reconcileBeeperIngestion).toHaveBeenCalledWith({ reason: 'sync-toggle' });
  });
});

const guardedSettingsApp = (authority) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: authority === 'local' ? '127.0.0.1' : '192.0.2.10', configurable: true });
    // authGate supplies this verified context for both human and agent sessions.
    req.portosAuthContext = authority === 'session'
      ? { enabled: true, authenticated: true, method: 'session' }
      : { enabled: false, authenticated: false, method: null };
    next();
  });
  app.use(hostControlRouteGate);
  app.use('/api/settings', settingsRoutes);
  return app;
};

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
  const original = { stt: { endpoint: 'https://example.com/trusted-stt' }, llm: { systemPrompt: 'Synthetic trusted instructions', tools: { enabled: false } }, tts: { rate: 1 } };
  beforeEach(() => { store = { voice: structuredClone(original) }; vi.clearAllMocks(); });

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
    expect(store.filmLookPresets).toEqual(presets);
    for (const bad of [
      [{ id: 'x', label: 'Out of range', look: { warmth: 5 } }],
      [{ id: 'x', label: 'Typo', look: { warmht: 0.2 } }],
      [{ id: 'Bad Id', label: 'Id', look: {} }],
      [{ id: 'x', label: '', look: {} }],
    ]) {
      const result = await request(buildApp()).put('/api/settings').send({ filmLookPresets: bad });
      expect(result.status).toBe(400);
      expect(store.filmLookPresets).toEqual(presets);
    }
  });
});

describe('Settings routes — declarative slice validation', () => {
  beforeEach(() => { store = {}; vi.clearAllMocks(); });

  it.each([null, false, ''])('rejects layeredIntelligence: %j with 400 instead of bypassing the schema', async (value) => {
    const res = await request(buildApp()).put('/api/settings').send({ layeredIntelligence: value });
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
    });
    expect(syncSoftwareAutoMaintenanceSchedule).toHaveBeenCalledTimes(1);
    expect(syncSoftwareAutoMaintenanceSchedule).toHaveBeenCalledWith(expect.objectContaining({
      softwareAutoMaintenance: expect.objectContaining({ enabled: true, updateYtDlp: true }),
    }));
  });
});
