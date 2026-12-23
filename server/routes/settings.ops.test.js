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

  it('updates and deletes a custom profile through its URL', async () => {
    const path = '/api/settings/orchestration-profiles';
    const profile = {
      id: 'custom-team',
      name: 'Custom Team',
      profile: { architect: { effort: 'high' }, reviewer: { effort: 'low' } },
    };
    const app = buildApp();
    expect((await request(app).post(path).send(profile)).status).toBe(201);
    const updated = await request(app).put(`${path}/custom-team`).send({
      id: 'other-team',
      name: 'Renamed Team',
      profile: { reviewer: { effort: 'medium' } },
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({
      ...profile,
      name: 'Renamed Team',
      isBuiltin: false,
      profile: { ...profile.profile, reviewer: { effort: 'medium' } },
    });
    const list = await request(app).get(path);
    expect(list.status).toBe(200);
    expect(list.body.filter(({ id }) => ['custom-team', 'other-team'].includes(id))).toEqual([updated.body]);

    const removed = await request(app).delete(`${path}/custom-team`);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ success: true, deleted: 'custom-team' });
    const remaining = await request(app).get(path);
    expect(remaining.status).toBe(200);
    expect(remaining.body).not.toContainEqual(expect.objectContaining({ id: 'custom-team' }));
  });

  it.each([
    ['put', 'missing-team', { name: 'New Name' }, 404, 'not found'],
    ['delete', 'missing-team', undefined, 404, 'not found'],
    ['delete', 'heavy-planner', undefined, 400, 'Cannot delete built-in'],
    ['put', 'heavy-planner', { profile: { reviewer: { effort: 'invalid-rung' } } }, 400, 'Validation failed'],
  ])('%s rejects profile %s with payload %j (HTTP %i)', async (method, id, payload, status, message) => {
    const req = request(buildApp())[method](`/api/settings/orchestration-profiles/${id}`);
    const res = await (payload ? req.send(payload) : req);
    expect(res.status).toBe(status);
    expect(res.body.error).toContain(message);
    expect(store.orchestrationProfiles).toBeUndefined();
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
