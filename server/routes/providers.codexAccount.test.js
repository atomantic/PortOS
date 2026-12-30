import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { Router } from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { CODEX_ACCOUNT_STATUS } from '../lib/codexAccount.js';

// The lifecycle service owns the process; this suite asserts the ROUTE
// CONTRACT — which service call each endpoint makes, what it validates, and
// what shape reaches the browser.
vi.mock('../services/codexAppServer.js', () => ({
  getCodexAccountReadiness: vi.fn(),
  startCodexChatGptLogin: vi.fn(),
  cancelCodexChatGptLogin: vi.fn(),
  codexLogout: vi.fn(),
  peekCodexAccountReadiness: vi.fn(() => null),
  peekCodexModelCatalog: vi.fn(() => ({ models: null, fetchedAt: null, error: null })),
  listCodexModels: vi.fn(),
}));
vi.mock('../services/provider/providerRuntimeInstaller.js', async (importOriginal) => ({
  ...(await importOriginal()),
  peekProviderRuntimeStatuses: vi.fn(() => ({ codex: { id: 'codex', label: 'Codex CLI', installed: true } })),
}));

const codexAppServer = await import('../services/codexAppServer.js');
const { createPortOSProviderRoutes } = await import('./providers.js');

const CODEX = { id: 'codex', name: 'Codex CLI', type: 'cli', command: 'codex', envVars: {} };
const CLAUDE = { id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude', envVars: {} };

const READY = {
  status: CODEX_ACCOUNT_STATUS.ready,
  detail: 'Signed in on the pro plan',
  runtimeInstalled: true,
  accountFetched: true,
  account: { authMethod: 'chatgpt', planType: 'pro', usesCodexManagedCredentials: false },
  rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: null, limitName: null }, secondary: null, credits: null },
  login: null,
  error: null,
  checkedAt: 1_700_000_000_000,
};

const appWith = (providers = [CODEX, CLAUDE], { local = true } = {}) => {
  const providerService = { getAllProviders: vi.fn().mockResolvedValue({ activeProvider: 'codex', providers }) };
  const app = express();
  app.use((req, _res, next) => {
    req.portosAuthContext = { enabled: false };
    if (!local) Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.10' });
    next();
  });
  app.use(express.json());
  app.use('/api/providers', createPortOSProviderRoutes({
    services: { providers: providerService }, routes: { providers: Router() },
  }));
  app.use(errorMiddleware);
  return app;
};

beforeEach(() => {
  vi.clearAllMocks();
  codexAppServer.peekCodexAccountReadiness.mockReturnValue(null);
  codexAppServer.peekCodexModelCatalog.mockReturnValue({ models: null, fetchedAt: null, error: null });
});

describe('GET /api/providers/codex/account', () => {
  it('rejects a repeated query key with 400 (codex account, #16428)', async () => {
    const res = await request(appWith()).get('/api/providers/codex/account?fresh=1&fresh=1');
    expect(res.status).toBe(400);
  });

  it('returns the readiness verdict and honours ?fresh=1', async () => {
    codexAppServer.getCodexAccountReadiness.mockResolvedValue(READY);

    const res = await request(appWith()).get('/api/providers/codex/account');
    expect(res.status).toBe(200);
    expect(res.body.readiness.status).toBe(CODEX_ACCOUNT_STATUS.ready);
    expect(codexAppServer.getCodexAccountReadiness).toHaveBeenCalledWith({ fresh: false });

    await request(appWith()).get('/api/providers/codex/account?fresh=1');
    expect(codexAppServer.getCodexAccountReadiness).toHaveBeenLastCalledWith({ fresh: true });
  });

  it('is not shadowed by the GET /:id provider lookup', async () => {
    codexAppServer.getCodexAccountReadiness.mockResolvedValue(READY);

    const res = await request(appWith()).get('/api/providers/codex/account');

    expect(res.body.readiness).toBeTruthy();
    expect(res.body.id).toBeUndefined();
  });
});

describe('GET /api/providers', () => {
  it('attaches the ChatGPT account and catalog to subscription Codex presets only', async () => {
    const thirdParty = {
      ...CODEX, id: 'codex.cli@openai', serviceId: 'openai',
      envVars: { OPENAI_BASE_URL: 'https://api.openai.com/v1', OPENAI_API_KEY: 'test-key' }, secretEnvVars: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
    };
    const apiBilled = { ...CODEX, id: 'codex-api', codexAuthMode: 'api' };
    codexAppServer.peekCodexAccountReadiness.mockReturnValue(READY);

    const res = await request(appWith([CODEX, thirdParty, apiBilled])).get('/api/providers');

    const [subscription, ...others] = res.body.providers;
    expect(subscription).toHaveProperty('codexAccount');
    expect(subscription).toHaveProperty('codexModelCatalog');
    for (const provider of others) {
      expect(provider).not.toHaveProperty('codexAccount');
      expect(provider).not.toHaveProperty('codexModelCatalog');
    }
    // The markers the browser re-derives the verdict from survive sanitizing.
    expect(others[0]).toMatchObject({ serviceId: 'openai', envVars: { OPENAI_BASE_URL: '***' } });
    expect(others[1].codexAuthMode).toBe('api');
  });
});

describe('POST /api/providers/codex/account/login', () => {
  it('starts the browser flow and returns only the URL and login id', async () => {
    codexAppServer.startCodexChatGptLogin.mockResolvedValue({
      loginId: 'login-1', authUrl: 'https://auth.example.com/x', verificationUrl: null, userCode: null,
      startedAt: 1, expiresAt: 2,
    });

    const res = await request(appWith()).post('/api/providers/codex/account/login').send({});

    expect(res.status).toBe(200);
    expect(codexAppServer.startCodexChatGptLogin).toHaveBeenCalledWith({ deviceCode: false });
    expect(res.body.login.authUrl).toBe('https://auth.example.com/x');
  });

  it('passes the device-code opt-in through', async () => {
    codexAppServer.startCodexChatGptLogin.mockResolvedValue({ loginId: 'login-2', verificationUrl: 'https://auth.example.com/d', userCode: 'ABCD' });

    await request(appWith()).post('/api/providers/codex/account/login').send({ deviceCode: true });

    expect(codexAppServer.startCodexChatGptLogin).toHaveBeenCalledWith({ deviceCode: true });
  });

  it('rejects a non-boolean deviceCode instead of coercing it', async () => {
    const res = await request(appWith()).post('/api/providers/codex/account/login').send({ deviceCode: 'yes' });

    expect(res.status).toBe(400);
    expect(codexAppServer.startCodexChatGptLogin).not.toHaveBeenCalled();
  });
});

describe('POST /api/providers/codex/account/login/cancel', () => {
  it('cancels the named login and answers with the settled readiness', async () => {
    codexAppServer.cancelCodexChatGptLogin.mockResolvedValue({ ...READY, status: CODEX_ACCOUNT_STATUS.signedOut });

    const res = await request(appWith()).post('/api/providers/codex/account/login/cancel').send({ loginId: 'login-1' });

    expect(res.status).toBe(200);
    expect(codexAppServer.cancelCodexChatGptLogin).toHaveBeenCalledWith('login-1');
    expect(res.body.readiness.status).toBe(CODEX_ACCOUNT_STATUS.signedOut);
  });

  it('requires a login id', async () => {
    const res = await request(appWith()).post('/api/providers/codex/account/login/cancel').send({});

    expect(res.status).toBe(400);
    expect(codexAppServer.cancelCodexChatGptLogin).not.toHaveBeenCalled();
  });

  it('surfaces the service\'s 409 for a login that is no longer pending', async () => {
    const err = Object.assign(new Error('That ChatGPT sign-in is no longer in progress.'), { status: 409, code: 'CODEX_UNKNOWN_LOGIN' });
    codexAppServer.cancelCodexChatGptLogin.mockRejectedValue(err);

    const res = await request(appWith()).post('/api/providers/codex/account/login/cancel').send({ loginId: 'stale' });

    expect(res.status).toBe(409);
  });
});

describe('POST /api/providers/codex/account/logout', () => {
  it('signs out and returns the re-read readiness', async () => {
    codexAppServer.codexLogout.mockResolvedValue({ ...READY, status: CODEX_ACCOUNT_STATUS.signedOut, account: null });

    const res = await request(appWith()).post('/api/providers/codex/account/logout').send({});

    expect(res.status).toBe(200);
    expect(res.body.readiness.status).toBe(CODEX_ACCOUNT_STATUS.signedOut);
  });
});

describe('GET /api/providers decorates the Codex cards', () => {
  const byId = (res) => Object.fromEntries(res.body.providers.map((p) => [p.id, p]));

  it('publishes nothing but an unprobed null on a cold cache, and never accuses a card', async () => {
    const cards = byId(await request(appWith()).get('/api/providers'));

    expect(cards.codex.codexAccount).toBeNull();
    expect(cards.codex.prerequisitesMet).toBe(true);
    expect(cards.codex.missingPrerequisites).toEqual([]);
    // Reading the list must never be the thing that spawns an app-server.
    expect(codexAppServer.getCodexAccountReadiness).not.toHaveBeenCalled();
  });

  it('attaches the cached snapshot to Codex providers only', async () => {
    codexAppServer.peekCodexAccountReadiness.mockReturnValue(READY);

    const cards = byId(await request(appWith()).get('/api/providers'));

    expect(cards.codex.codexAccount.status).toBe(CODEX_ACCOUNT_STATUS.ready);
    expect(cards['claude-code']).not.toHaveProperty('codexAccount');
  });

  it('omits cached Codex host diagnostics for callers without host control', async () => {
    await request(appWith([CODEX], { local: false })).get('/api/providers');
    expect(codexAppServer.peekCodexAccountReadiness).toHaveBeenCalledWith({ includeDiagnostics: false });
    expect(codexAppServer.peekCodexModelCatalog).toHaveBeenCalledWith({ includeDiagnostics: false });
  });

  it('adds a presentation-only finding for a signed-out account', async () => {
    codexAppServer.peekCodexAccountReadiness.mockReturnValue({ ...READY, status: CODEX_ACCOUNT_STATUS.signedOut, account: null });

    const cards = byId(await request(appWith()).get('/api/providers'));

    expect(cards.codex.missingPrerequisites).toEqual([{ code: 'codexAccount', label: 'No ChatGPT account is signed in' }]);
    expect(cards['claude-code'].missingPrerequisites).toEqual([]);
  });

  it('publishes the model catalog as its three-state shape, on Codex cards only', async () => {
    codexAppServer.peekCodexModelCatalog.mockReturnValue({
      models: [{ id: 'gpt-5.6-terra' }],
      fetchedAt: 1_700_000_000_000,
      error: null,
    });

    const cards = byId(await request(appWith()).get('/api/providers'));

    expect(cards.codex.codexModelCatalog.models).toEqual([{ id: 'gpt-5.6-terra' }]);
    expect(cards['claude-code']).not.toHaveProperty('codexModelCatalog');
    // Cache-only: rendering the list must not be what fetches a catalog.
    expect(codexAppServer.listCodexModels).not.toHaveBeenCalled();
  });

  it('keeps a never-fetched catalog distinguishable from a fetched-empty one', async () => {
    const cold = byId(await request(appWith()).get('/api/providers'));
    expect(cold.codex.codexModelCatalog).toEqual({ models: null, fetchedAt: null, error: null });

    codexAppServer.peekCodexModelCatalog.mockReturnValue({ models: [], fetchedAt: 1_700_000_000_000, error: null });
    const empty = byId(await request(appWith()).get('/api/providers'));
    expect(empty.codex.codexModelCatalog.models).toEqual([]);
  });

  it('does not turn an unknown verdict into a finding', async () => {
    codexAppServer.peekCodexAccountReadiness.mockReturnValue({ ...READY, status: CODEX_ACCOUNT_STATUS.unknown, accountFetched: false, account: null });

    const cards = byId(await request(appWith()).get('/api/providers'));

    expect(cards.codex.missingPrerequisites).toEqual([]);
    expect(cards.codex.prerequisitesMet).toBe(true);
  });

  it('does not treat quota exhaustion as a missing prerequisite', async () => {
    codexAppServer.peekCodexAccountReadiness.mockReturnValue({
      ...READY,
      status: CODEX_ACCOUNT_STATUS.quotaExhausted,
    });

    const cards = byId(await request(appWith()).get('/api/providers'));

    expect(cards.codex.missingPrerequisites).toEqual([]);
    expect(cards.codex.prerequisitesMet).toBe(true);
  });
});

describe('GET /api/providers/codex/models', () => {
  it('rejects a repeated query key with 400 (codex models, #16428)', async () => {
    const res = await request(appWith()).get('/api/providers/codex/models?fresh=1&fresh=1');
    expect(res.status).toBe(400);
  });

  it('returns the catalog and honours ?fresh=1', async () => {
    codexAppServer.listCodexModels.mockResolvedValue({
      models: [{ id: 'model-alpha', displayName: 'Alpha', supportedEfforts: ['low', 'medium'] }],
      fetchedAt: 1_700_000_000_000,
      error: null,
    });

    const res = await request(appWith()).get('/api/providers/codex/models');
    expect(res.status).toBe(200);
    expect(res.body.models).toHaveLength(1);
    expect(codexAppServer.listCodexModels).toHaveBeenCalledWith({ fresh: false });

    await request(appWith()).get('/api/providers/codex/models?fresh=1');
    expect(codexAppServer.listCodexModels).toHaveBeenLastCalledWith({ fresh: true });
  });

  it('passes the failed-fetch sentinel through instead of publishing an empty picker', async () => {
    // `models` here is the LAST-KNOWN-GOOD list plus an `error` — the client
    // must be able to tell that from a plan that genuinely has no models (`[]`)
    // and from never having asked (`null`).
    codexAppServer.listCodexModels.mockResolvedValue({
      models: [{ id: 'model-alpha' }],
      fetchedAt: 1_700_000_000_000,
      error: { code: 'CODEX_APP_SERVER_TIMEOUT', message: 'timed out' },
    });

    const res = await request(appWith()).get('/api/providers/codex/models');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      models: [{ id: 'model-alpha' }],
      error: { code: 'CODEX_APP_SERVER_TIMEOUT' },
    });
  });
});
