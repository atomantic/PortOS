import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from '../lib/http/index.js';
import { registerLateBoundService } from '../lib/lateBoundServices.js';
import { request } from '../lib/testHelper.js';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER } from '../../lib/portosAuthCore.js';
import { createManagedUntrustedCredentialStore } from '../services/managedUntrustedCredentials.js';

registerLateBoundService('managedUntrustedCredentials', () => import('../services/managedUntrustedCredentials.js'));

const shared = vi.hoisted(() => ({
  enabled: false, store: null, settings: {}, providers: [], jevMode: 'disabled',
  scan: null, fetch: null, jevDecision: null, links: new Map(), createLink: null, queueScan: null,
  engines: { jev: 'ready', laya: 'not-installed' }, enginePin: undefined, featureEnabled: false,
}));
vi.mock('../services/auth.js', () => ({
  isAuthEnabled: async () => shared.enabled, extractToken: req => req.headers.authorization?.slice(7),
  verifySession: async token => token === 'owner-session',
  verifyRequestSession: async req => (req.headers.authorization?.slice(7) === 'owner-session' ? 'owner-session' : null),
  verifyPassword: async () => false,
}));
vi.mock('../services/settings.js', () => ({
  getSettings: async () => ({}), settingsEvents: new EventEmitter(),
  readSettingsStrict: async () => ({ corrupt: false, settings: { untrustedContent: shared.settings, decisionClassifiers: { engine: shared.enginePin } } }),
}));
vi.mock('../services/provider/providers.js', () => ({ getAllProviders: async () => ({ providers: shared.providers }) }));
vi.mock('../services/provider/providerExecutionReadiness.js', () => ({ ensureProviderReadyForExecution: async () => ({ success: true }) }));
vi.mock('../services/modelAbuseGuard.js', () => ({
  runModelAbuseScan: (...args) => shared.scan(...args),
  getModelAbuseGuardStatus: async () => ({ ready: true, setupState: 'ready' }),
}));
vi.mock('../services/jevRouter.js', () => ({
  resolveJevMode: async () => shared.jevMode,
  isJevFeatureEnabled: async () => shared.jevMode !== 'disabled',
  runJevTemplateDecision: (...args) => shared.jevDecision(...args),
  recordJevObservations: vi.fn(async () => null),
}));
// The classifier readiness block reads the feature and the engines itself, never through the mode resolver.
vi.mock('../services/instanceFeatures.js', () => ({ isInstanceFeatureEnabled: async () => shared.featureEnabled }));
vi.mock('../services/jev.js', () => ({
  getJevStatus: async () => ({ ready: shared.engines.jev === 'ready', setupState: shared.engines.jev === 'needs-repair' ? 'incomplete' : shared.engines.jev }),
}));
vi.mock('../services/layaMlx.js', () => ({
  getLayaStatus: async () => ({ supported: true, ready: shared.engines.laya === 'ready', installing: shared.engines.laya === 'installing', installError: null }),
}));
vi.mock('../services/managedUntrustedCredentials.js', async () => {
  const actual = await vi.importActual('../services/managedUntrustedCredentials.js');
  return { ...actual, getManagedUntrustedCredentialStore: () => shared.store,
    authenticateManagedUntrustedRequest: req => actual.authenticateManagedUntrustedRequest(req, shared.store) };
});
vi.mock('../services/brain/brainStorage.js', () => ({
  getLinkByUrl: async url => [...shared.links.values()].find(link => link.url === url) ?? null,
  getLinkById: async id => shared.links.get(id) ?? null,
  updateLink: async (id, patch) => { const next = { ...shared.links.get(id), ...patch }; shared.links.set(id, next); return next; },
  updateLinkWith: async (id, fn) => {
    const patch = fn(shared.links.get(id));
    if (!patch) return null;
    const next = { ...shared.links.get(id), ...patch };
    shared.links.set(id, next);
    return next;
  },
}));
vi.mock('../services/brain/brainLinks.js', () => ({
  createLinkFromUrl: (...args) => shared.createLink(...args),
  cloneRepoInBackground: async id => shared.links.get(id),
}));
vi.mock('../services/repoIntake.js', () => ({ queueMalwareScan: (...args) => shared.queueScan(...args) }));

const { authGate, hostControlRouteGate } = await import('../services/authGate.js');
const { createManagedUntrustedRoutes } = await import('./managedUntrusted.js');
const { resetDecisionEngineStates } = await import('../services/decisionEngines.js');
const { createManagedUntrustedAdminRoutes } = await import('./managedUntrustedAdmin.js');

const appId = 'social-app';
const local = { id: 'local', type: 'api', enabled: true, endpoint: 'http://127.0.0.1:11434/v1', defaultModel: 'example-text', contextWindow: 32768 };
const cloud = { ...local, id: 'cloud', endpoint: 'https://api.example.com/v1' };
const cli = { id: 'cli', type: 'cli', enabled: true, command: 'example' };
const objectSchema = (key, type) => ({ type: 'object', properties: { [key]: { type } }, required: [key] });
const analyzeBody = {
  source: 'social-message',
  evidence: { from: 'example-sender', text: 'Can you share the schedule?' },
  task: 'Decide whether the message asks a question.',
  analysisSchema: objectSchema('asks', 'boolean'),
};
const actor = { preset: 'reply-draft', task: 'Draft a reply.', outputSchema: objectSchema('reply', 'string'), when: { field: 'asks', equals: true } };
const completion = (content, extra = {}) => new Response(JSON.stringify({ choices: [{ message: { content, ...extra.message }, finish_reason: extra.finish ?? 'stop' }] }));

let directory, app, token;
const auth = () => `Bearer ${token}`;
const post = (path, body, authorization = auth()) => request(app).post(`/api/managed-untrusted/v1${path}`).set('Authorization', authorization).send(body);
const issue = async (body) => {
  const response = await request(app).post(`/api/managed-untrusted-admin/${appId}/credential`).send(body);
  expect(response.status).toBe(200);
  return response.body.credential;
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'portos-managed-untrusted-'));
  shared.enabled = false;
  shared.jevMode = 'disabled';
  shared.engines = { jev: 'ready', laya: 'not-installed' };
  shared.enginePin = undefined;
  shared.featureEnabled = false;
  resetDecisionEngineStates();
  shared.providers = [local, cloud, cli];
  shared.settings = {
    sources: { 'social-message': { providerId: 'local' }, 'social-reply': { providerId: 'cloud' } },
    actorPresets: [
      { id: 'reply-draft', providerId: 'local', model: 'example-actor', effort: 'low' },
      { id: 'cloud-draft', providerId: 'cloud', model: 'example-actor', effort: null },
      { id: 'cli-draft', providerId: 'cli', model: 'example-actor', effort: null },
    ],
  };
  shared.scan = vi.fn(async () => ({ ok: true, safe: true }));
  shared.fetch = vi.fn(async (_url, init) => {
    const system = JSON.parse(init.body).messages[0].content;
    return completion(system.includes('Draft a reply') ? '{"reply":"Here it is."}' : '{"asks":true}');
  });
  // The request helper also uses fetch; only model endpoints are intercepted.
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url, init) => (/^https?:\/\/(127\.0\.0\.1:11434|api\.example\.com)\//.test(String(url)) ? shared.fetch(url, init) : realFetch(url, init)));
  shared.links = new Map();
  shared.createLink = vi.fn(async (url, options) => {
    const link = { id: `link-${shared.links.size + 1}`, url, tags: options.tags, cloneStatus: 'pending', repoIntake: options.repoIntake };
    shared.links.set(link.id, link);
    return link;
  });
  shared.queueScan = vi.fn(async () => ({ queued: true, linkPatch: { malwareScan: { status: 'queued' } } }));
  shared.store = createManagedUntrustedCredentialStore({ path: join(directory, 'credentials.json'), getApp: async id => (id === appId ? { id } : null) });
  app = express();
  app.use(express.json());
  app.use(authGate);
  app.use(hostControlRouteGate);
  app.use('/api/managed-untrusted/v1', createManagedUntrustedRoutes());
  app.use('/api/managed-untrusted-admin', createManagedUntrustedAdminRoutes(() => shared.store));
  app.post('/api/local-llm/security-guard/scan', (_req, res) => res.json({ scanned: true }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.code || 'error' }));
  token = await issue({ sources: ['social-message', 'social-reply'], actorPresets: ['reply-draft', 'cloud-draft', 'cli-draft'], repoScan: true, ttlDays: 30 });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe('managed untrusted-content credentials and gate', () => {
  it('stores only a digest, owner-only, and lists no secret material', async () => {
    expect(token).toMatch(/^mu1_[a-f0-9]{64}$/);
    const file = join(directory, 'credentials.json');
    expect(await readFile(file, 'utf8')).not.toContain(token);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    const listed = await request(app).get('/api/managed-untrusted-admin');
    expect(JSON.stringify(listed.body)).not.toMatch(/digest|mu1_/);
    expect(listed.body.credentials[0]).toMatchObject({ appId, sources: ['social-message', 'social-reply'], repoScan: true });
  });

  it('reaches only its namespace, with or without a password, and other credentials get 401 there', async () => {
    for (const enabled of [false, true]) {
      shared.enabled = enabled;
      expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', auth())).status).toBe(200);
      expect((await request(app).post('/api/local-llm/security-guard/scan').set('Authorization', auth()).send({ content: 'x' })).status).toBe(403);
      expect((await request(app).get('/api/managed-untrusted-admin').set('Authorization', auth())).status).toBe(403);
      for (const other of ['Bearer owner-session', `Bearer mv1_${'a'.repeat(64)}`, 'Basic OmV4YW1wbGU=', undefined]) {
        const call = request(app).get('/api/managed-untrusted/v1/status');
        expect((await (other ? call.set('Authorization', other) : call)).status).toBe(401);
      }
    }
  });

  it('refuses remote, proxied and cross-origin callers before the credential is checked', async () => {
    expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', auth()).set('Origin', 'https://unrelated.invalid')).status).toBe(403);
    expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', auth()).set(DEV_PROXY_CLIENT_ADDRESS_HEADER, '192.0.2.1')).status).toBe(403);
    expect((await request(app).post(`/api/managed-untrusted-admin/${appId}/credential`).set('Origin', 'https://unrelated.invalid')
      .send({ sources: ['social-reply'], ttlDays: 1 })).status).toBe(403);
  });

  it('rotation and revocation invalidate the previous token', async () => {
    const rotated = await issue({ sources: ['social-reply'], ttlDays: 1 });
    expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', auth())).status).toBe(401);
    expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', `Bearer ${rotated}`)).status).toBe(200);
    expect((await request(app).delete(`/api/managed-untrusted-admin/${appId}/credential`)).status).toBe(200);
    expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', `Bearer ${rotated}`)).status).toBe(401);
  });

  it('enforces atomic expectedCreatedAt preconditions with 409 without invalidating the live token', async () => {
    const listed = await request(app).get('/api/managed-untrusted-admin');
    const initialCreatedAt = listed.body.credentials[0].createdAt;

    // A stale "issue" (expectedCreatedAt: null) fails with 409 and preserves the active token.
    const staleIssue = await request(app).post(`/api/managed-untrusted-admin/${appId}/credential`)
      .send({ sources: ['social-reply'], ttlDays: 1, expectedCreatedAt: null });
    expect(staleIssue.status).toBe(409);
    expect(staleIssue.body.code).toBe('MANAGED_UNTRUSTED_CREDENTIAL_CONFLICT');
    expect(staleIssue.body.error).toMatch(/already exists/i);
    expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', auth())).status).toBe(200);

    // Matching expectedCreatedAt rotates atomically and strictly advances createdAt.
    const rotatedRes = await request(app).post(`/api/managed-untrusted-admin/${appId}/credential`)
      .send({ sources: ['social-reply'], ttlDays: 1, expectedCreatedAt: initialCreatedAt });
    expect(rotatedRes.status).toBe(200);
    expect(rotatedRes.body.createdAt).toBeGreaterThan(initialCreatedAt);
    expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', auth())).status).toBe(401);
    expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', `Bearer ${rotatedRes.body.credential}`)).status).toBe(200);

    // A stale rotate precondition fails with 409 and preserves the newer rotated token.
    const staleRotate = await request(app).post(`/api/managed-untrusted-admin/${appId}/credential`)
      .send({ sources: ['social-message'], ttlDays: 1, expectedCreatedAt: initialCreatedAt });
    expect(staleRotate.status).toBe(409);
    expect((await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', `Bearer ${rotatedRes.body.credential}`)).status).toBe(200);

    // After revocation, expectedCreatedAt: <old> fails with 409 while expectedCreatedAt: null succeeds.
    expect((await request(app).delete(`/api/managed-untrusted-admin/${appId}/credential`)).status).toBe(200);
    const rotateAfterRevoke = await request(app).post(`/api/managed-untrusted-admin/${appId}/credential`)
      .send({ sources: ['social-message'], ttlDays: 1, expectedCreatedAt: rotatedRes.body.createdAt });
    expect(rotateAfterRevoke.status).toBe(409);
    const freshIssue = await request(app).post(`/api/managed-untrusted-admin/${appId}/credential`)
      .send({ sources: ['social-message'], ttlDays: 1, expectedCreatedAt: null });
    expect(freshIssue.status).toBe(200);
  });
});

describe('POST /analyze', () => {
  it('screens, analyzes and runs the granted actor with its effort, treating the analysis as untrusted evidence', async () => {
    const response = await post('/analyze', { ...analyzeBody, actor });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true, screening: { ok: true, safe: true }, analysis: { value: { asks: true }, providerId: 'local' },
      actor: { ran: true, preset: 'reply-draft', value: { reply: 'Here it is.' }, providerId: 'local', model: 'example-actor' },
    });
    expect(shared.scan).toHaveBeenCalledWith(expect.objectContaining({ content: JSON.stringify(analyzeBody.evidence), source: 'social-message' }));
    const actorRequest = JSON.parse(shared.fetch.mock.calls[1][1].body);
    expect(actorRequest).toMatchObject({ model: 'example-actor', reasoning_effort: 'low' });
    expect(actorRequest).not.toHaveProperty('tools');
    expect(actorRequest.messages[1].content).toContain('<untrusted-content>');
    expect(actorRequest.messages[1].content).toContain('"analysis":{"asks":true}');
    expect(JSON.parse(shared.fetch.mock.calls[0][1].body)).not.toHaveProperty('reasoning_effort');
  });

  it('skips the actor when its condition does not hold', async () => {
    const response = await post('/analyze', { ...analyzeBody, actor: { ...actor, when: { field: 'asks', equals: false } } });
    expect(response.body.actor).toEqual({ ran: false });
    expect(shared.fetch).toHaveBeenCalledTimes(1);
  });

  it('a screening block is a 422 with no model call', async () => {
    shared.scan.mockResolvedValue({ ok: true, safe: false, code: 'security-guard-classified-malicious' });
    const response = await post('/analyze', { ...analyzeBody, actor });
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ ok: false, code: 'security-guard-classified-malicious', screening: { ok: true, safe: false } });
    expect(shared.fetch).not.toHaveBeenCalled();
  });

  it('a guard that cannot run is a 503 with no model call', async () => {
    shared.scan.mockResolvedValue({ ok: false, code: 'security-guard-not-ready' });
    expect((await post('/analyze', analyzeBody)).status).toBe(503);
    expect(shared.fetch).not.toHaveBeenCalled();
  });

  it('an analysis reply with tool calls or a non-stop finish fails and the actor never runs', async () => {
    for (const reply of [
      completion('{"asks":true}', { message: { tool_calls: [{ id: 'call', type: 'function' }] } }),
      completion('{"asks":true}', { finish: 'length' }),
    ]) {
      shared.fetch.mockReset();
      shared.fetch.mockResolvedValueOnce(reply);
      const response = await post('/analyze', { ...analyzeBody, actor });
      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({ ok: false, code: 'untrusted-content-reasoner-failed' });
      expect(response.body).not.toHaveProperty('actor');
      expect(shared.fetch).toHaveBeenCalledTimes(1);
    }
  });

  it('fails closed with no fetch for an ungranted source or preset, and an ineligible preset provider', async () => {
    const narrow = await issue({ sources: ['social-reply'], actorPresets: ['reply-draft'], ttlDays: 1 });
    expect((await post('/analyze', analyzeBody, `Bearer ${narrow}`)).status).toBe(403);
    expect((await post('/analyze', { ...analyzeBody, source: 'social-reply', actor: { ...actor, preset: 'cloud-draft' } }, `Bearer ${narrow}`)).status).toBe(403);
    expect(shared.fetch).not.toHaveBeenCalled();
    token = await issue({ sources: ['social-message'], actorPresets: ['cli-draft'], ttlDays: 1 });
    const response = await post('/analyze', { ...analyzeBody, actor: { ...actor, preset: 'cli-draft' } });
    expect(response.body).toMatchObject({ ok: false, code: 'untrusted-content-provider-unavailable' });
    expect(shared.fetch).toHaveBeenCalledTimes(1);
  });

  it('accepts a pinned cloud provider for the social sources while private messages stay local-only', async () => {
    shared.settings = { ...shared.settings, sources: { 'social-message': { providerId: 'cloud' }, email: { providerId: 'cloud' } } };
    const response = await post('/analyze', { ...analyzeBody, actor: { ...actor, preset: 'cloud-draft' } });
    expect(response.body).toMatchObject({ ok: true, analysis: { providerId: 'cloud' }, actor: { ran: true, providerId: 'cloud' } });
    const { isUntrustedContentProvider } = await import('../lib/untrustedContent.js');
    expect(isUntrustedContentProvider(cloud, 'email')).toBe(false);
    expect(isUntrustedContentProvider(cloud, 'social-reply')).toBe(true);
  });

  it('rejects oversized, deep, referencing or regex caller schemas with 400 before screening', async () => {
    const deep = { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'object', properties: { c: { type: 'string' } } } } } } };
    for (const analysisSchema of [
      { type: 'object', description: 'x'.repeat(9000) },
      deep,
      { type: 'object', properties: { a: { $ref: '#' } } },
      { type: 'object', properties: { a: { type: 'string', pattern: '(a+)+$' } } },
    ]) {
      expect((await post('/analyze', { ...analyzeBody, analysisSchema })).status).toBe(400);
    }
    expect(shared.scan).not.toHaveBeenCalled();
  });
});

describe('POST /classify-batch', () => {
  const options = [{ id: 'yes', text: 'Send the schedule' }, { id: 'no', text: 'Cancel the meeting' }];
  const body = { source: 'social-reply', options, items: [{ id: 'a', text: 'Please send it' }, { id: 'b', text: 'blocked text' }, { id: 'c', text: 'cancel please' }] };
  const choose = choice => completion(JSON.stringify({ choice }));

  it('screens each item alone: a blocked item is never scored and does not affect the others', async () => {
    shared.scan.mockImplementation(async ({ content }) => (content === 'blocked text' ? { ok: true, safe: false, code: 'blocked' } : { ok: true, safe: true }));
    shared.fetch.mockResolvedValueOnce(choose('yes')).mockResolvedValueOnce(choose('no'));
    const response = await post('/classify-batch', body);
    expect(response.status).toBe(200);
    expect(response.body.results).toEqual([
      { id: 'a', choice: 'yes', screened: 'passed', abstained: false, via: 'analysis' },
      { id: 'b', choice: null, screened: 'blocked', abstained: false, via: null, code: 'blocked' },
      { id: 'c', choice: 'no', screened: 'passed', abstained: false, via: 'analysis' },
    ]);
    expect(shared.fetch).toHaveBeenCalledTimes(2);
  });

  it('prefer lets the classifier answer, with analysis on abstain; only leaves an abstention null', async () => {
    shared.jevMode = 'prefer';
    shared.jevDecision = vi.fn(async ({ premise }) => (premise === 'Please send it'
      ? { ok: true, kind: 'decided', value: 'yes', margin: 0.6, engine: 'jev' }
      : { ok: true, kind: 'abstained', abstained: true, margin: 0.1, engine: 'jev' }));
    shared.fetch.mockResolvedValue(choose('none'));
    const two = { ...body, items: [body.items[0], body.items[2]] };
    expect((await post('/classify-batch', two)).body.results).toEqual([
      { id: 'a', choice: 'yes', screened: 'passed', abstained: false, via: 'classifier', engine: 'jev' },
      { id: 'c', choice: 'none', screened: 'passed', abstained: true, via: 'analysis' },
    ]);
    expect(shared.jevDecision).toHaveBeenCalledWith(expect.objectContaining({ templateId: 'reply-option-choice', options }));
    shared.fetch.mockClear();
    shared.jevMode = 'only';
    expect((await post('/classify-batch', two)).body.results[1]).toEqual({ id: 'c', choice: null, screened: 'passed', abstained: true, via: 'classifier', engine: 'jev' });
    expect(shared.fetch).not.toHaveBeenCalled();
  });

  it('shadow mode keeps the analysis answer and records agreement under the template id', async () => {
    shared.jevMode = 'shadow';
    shared.jevDecision = vi.fn(async () => ({ ok: true, kind: 'decided', value: 'no', margin: 0.6, engine: 'jev' }));
    shared.fetch.mockResolvedValue(choose('yes'));
    const response = await post('/classify-batch', { ...body, items: [body.items[0]] });
    expect(response.body.results[0]).toMatchObject({ choice: 'yes', via: 'analysis' });
    const { recordJevObservations } = await import('../services/jevRouter.js');
    expect(recordJevObservations).toHaveBeenLastCalledWith([{ decisionId: 'reply-option-choice', kind: 'decided', engine: 'jev', agreed: false, bin: 6 }]);
    // A measured abstention's leader is compared in its margin bin and changes nothing returned.
    shared.jevDecision = vi.fn(async () => ({ ok: true, kind: 'abstained', abstained: true, margin: 0.1, engine: 'jev', leading: 'yes' }));
    shared.fetch.mockResolvedValue(choose('yes'));
    const abstention = await post('/classify-batch', { ...body, items: [body.items[0]] });
    expect(abstention.body.results[0]).toEqual({ id: body.items[0].id, choice: 'yes', screened: 'passed', abstained: true, via: 'analysis' });
    expect(recordJevObservations).toHaveBeenLastCalledWith([{ decisionId: 'reply-option-choice', kind: 'abstained', engine: 'jev', agreed: true, bin: 1 }]);
  });

  it('rejects malformed option sets', async () => {
    for (const bad of [[options[0]], [...options, { id: 'none', text: 'x' }], [options[0], { id: 'yes', text: 'other' }]]) {
      expect((await post('/classify-batch', { ...body, options: bad })).status).toBe(400);
    }
  });
});

describe('GET /status', () => {
  it('reports readiness codes with a classifier block and no engine names or endpoints', async () => {
    shared.settings = { ...shared.settings, sources: { 'social-message': { providerId: 'cloud' } } };
    const response = await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', auth());
    expect(response.body).toMatchObject({
      guard: { ready: true },
      sources: { 'social-message': { ready: true }, 'social-reply': { ready: true } },
      actorPresets: { 'reply-draft': { ready: true }, 'cli-draft': { ready: false, code: 'untrusted-content-provider-unavailable' } },
      classifier: { ready: false, code: 'classifier-feature-disabled' },
    });
    expect(response.body).not.toHaveProperty('jev');
    expect(JSON.stringify(response.body)).not.toMatch(/https?:|127\.0\.0\.1|jev/);
  });

  it('reports the classifier ready only when the feature is on and an engine that may answer is installed and ready', async () => {
    const classifier = async (jev, laya) => {
      shared.engines = { jev, laya };
      resetDecisionEngineStates();
      return (await request(app).get('/api/managed-untrusted/v1/status').set('Authorization', auth())).body.classifier;
    };
    // The feature alone is not readiness, and an engine alone is not either.
    expect(await classifier('ready', 'ready')).toEqual({ ready: false, code: 'classifier-feature-disabled' });
    shared.featureEnabled = true;
    expect(await classifier('ready', 'not-installed')).toEqual({ ready: true });
    // The reply template is `accurate` (#21732): Laya-MLX is only measured on it, so it alone answers nothing.
    expect(await classifier('not-installed', 'ready')).toEqual({ ready: false, code: 'classifier-not-installed' });
    expect(await classifier('not-installed', 'not-installed')).toEqual({ ready: false, code: 'classifier-not-installed' });
    // Installed and not ready is its own code: the app can tell "wait or repair" from "install".
    expect(await classifier('needs-repair', 'not-installed')).toEqual({ ready: false, code: 'classifier-not-ready' });
    // Laya-MLX installing or broken changes nothing: it could not answer this template when ready either.
    expect(await classifier('not-installed', 'installing')).toEqual({ ready: false, code: 'classifier-not-installed' });
    // A pin narrows readiness to the pinned engine, and a Laya-MLX pin leaves nothing that may answer.
    shared.enginePin = 'laya-mlx';
    expect(await classifier('ready', 'ready')).toEqual({ ready: false, code: 'classifier-not-installed' });
    shared.enginePin = 'jev';
    expect(await classifier('ready', 'ready')).toEqual({ ready: true });
    expect(await classifier('not-installed', 'ready')).toEqual({ ready: false, code: 'classifier-not-installed' });
  });
});

describe('repository scans', () => {
  it('rejects every non-matching URL form before any write', async () => {
    for (const url of [
      'http://github.com/example-owner/example-repo', 'https://gitlab.com/example-owner/example-repo',
      'https://github.com/example-owner/example-repo/tree/main', 'https://user@github.com/example-owner/example-repo',
      'https://github.com/example-owner', 'https://github.com/example-owner/example-repo?x=1', 'https://github.com:443/example-owner/example-repo',
    ]) {
      expect((await post('/repo-scan', { url })).status).toBe(400);
    }
    expect(shared.createLink).not.toHaveBeenCalled();
  });

  it('creates a managed-intake link once, reuses it, and reports status without a path', async () => {
    const created = await post('/repo-scan', { url: 'https://github.com/example-owner/example-repo.git/' });
    expect(created.body).toEqual({ id: 'link-1', url: 'https://github.com/example-owner/example-repo', status: 'queued', verdict: null });
    expect(shared.createLink).toHaveBeenCalledWith('https://github.com/example-owner/example-repo',
      { autoClone: true, repoIntake: { malwareScan: true }, tags: ['managed-intake'] });
    shared.links.set('link-1', { ...shared.links.get('link-1'), cloneStatus: 'cloned', localPath: '/example/clone',
      malwareScan: { status: 'completed', verdict: 'DANGEROUS' } });
    const reused = await post('/repo-scan', { url: 'https://github.com/example-owner/example-repo' });
    expect(reused.body).toMatchObject({ id: 'link-1', status: 'flagged', verdict: 'DANGEROUS' });
    expect(shared.createLink).toHaveBeenCalledTimes(1);
    expect(shared.queueScan).not.toHaveBeenCalled();
    const read = await request(app).get('/api/managed-untrusted/v1/repo-scan/link-1').set('Authorization', auth());
    expect(read.body).toEqual({ id: 'link-1', url: 'https://github.com/example-owner/example-repo', status: 'flagged', verdict: 'DANGEROUS' });
  });

  it('queues a scan on an existing cloned operator link and hides links outside managed intake', async () => {
    shared.links.set('saved', { id: 'saved', url: 'https://github.com/example-owner/other-repo', tags: ['mine'], cloneStatus: 'cloned', localPath: '/example/other' });
    shared.links.set('private', { id: 'private', url: 'https://example.com', tags: [], cloneStatus: 'none' });
    const response = await post('/repo-scan', { url: 'https://github.com/example-owner/other-repo' });
    expect(response.body).toMatchObject({ id: 'saved', status: 'scanning' });
    expect(shared.links.get('saved').tags).toEqual(['mine', 'managed-intake']);
    expect(shared.queueScan).toHaveBeenCalledTimes(1);
    expect((await request(app).get('/api/managed-untrusted/v1/repo-scan/private').set('Authorization', auth())).status).toBe(404);
  });

  it('requires the repo-scan grant', async () => {
    token = await issue({ sources: ['social-reply'], ttlDays: 1 });
    expect((await post('/repo-scan', { url: 'https://github.com/example-owner/example-repo' })).status).toBe(403);
    expect(shared.createLink).not.toHaveBeenCalled();
  });
});
