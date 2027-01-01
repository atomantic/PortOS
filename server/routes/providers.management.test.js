import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { Router } from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, errorEvents } from '../lib/errorHandler.js';
import { staticImportClosure, specifierMatchesPackage } from '../lib/staticImportGraph.js';
import { runtimeUpdateEvents } from '../services/runtimeUpdateEvents.js';
import { splashInventoryForRequest } from './providers/presenter.js';
import { createPortOSProviderRoutes } from './providers.js';

const SERVER_DIR = dirname(import.meta.dirname);
const abs = (relative) => join(SERVER_DIR, ...relative.split('/'));

// Synthetic fixtures — never a record read out of a running install.
const CLAUDE_OLLAMA = {
  id: 'claude-ollama',
  name: 'Claude Ollama',
  type: 'cli',
  command: 'claude',
  ollamaBacked: true,
  models: ['example-model:8b'],
  enabled: true,
  envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434', ANTHROPIC_AUTH_TOKEN: 'example-token' },
  secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'],
};
const CLAUDE_OLLAMA_TUI = { ...CLAUDE_OLLAMA, id: 'claude-ollama-tui', type: 'tui', enabled: false };
const REMOTE_API = {
  id: 'remote-ollama',
  name: 'Remote Ollama',
  type: 'api',
  endpoint: 'https://ollama.example.com/v1',
  apiKey: 'example-remote-key',
  models: [],
  enabled: true,
};

function appWith(providerService, options) {
  const toolkit = { services: { providers: providerService }, routes: { providers: Router() } };
  const app = express();
  app.use(express.json());
  app.use('/api/providers', createPortOSProviderRoutes(toolkit, options));
  app.use(errorMiddleware);
  return app;
}

const providersFixture = () => ({
  activeProvider: 'claude-ollama',
  providers: [CLAUDE_OLLAMA, CLAUDE_OLLAMA_TUI, REMOTE_API],
});

describe('GET /api/providers', () => {
  it('shares one lazy Splash inventory read only within an authorized request', async () => {
    const context = method => ({ headers: {}, portosAuthContext: { enabled: true, authenticated: true, method } });
    expect(splashInventoryForRequest(context('peer'))).toBeNull();
    const manager = await import('../services/splashServerManager.js');
    const inventory = vi.spyOn(manager, 'readSplashLocalCandidates').mockResolvedValue([]);
    try {
      const read = splashInventoryForRequest(context('session'));
      expect(inventory).not.toHaveBeenCalled();
      expect(await Promise.all([read(), read()])).toEqual([[], []]);
      expect(inventory).toHaveBeenCalledTimes(1);
    } finally {
      inventory.mockRestore();
    }
  });

  it('keeps the provider-list envelope, ordering and sanitization', async () => {
    const res = await request(appWith({ getAllProviders: vi.fn().mockResolvedValue(providersFixture()) }))
      .get('/api/providers');

    expect(res.status).toBe(200);
    expect(res.body.activeProvider).toBe('claude-ollama');
    expect(res.body.providers.map((p) => p.id))
      .toEqual(['claude-ollama', 'claude-ollama-tui', 'remote-ollama']);
    expect(res.body.providers[0].hasApiKey).toBe(false);
    expect(res.body.providers[0].executionModes).toBeDefined();
  });

  it('projects the host context budget and per-model overrides for policy previews', async () => {
    vi.stubEnv('OLLAMA_URL', REMOTE_API.endpoint);
    vi.stubEnv('OLLAMA_CONTEXT_LENGTH', '32768');
    const local = {
      id: 'ollama', type: 'api', endpoint: 'http://127.0.0.1:11434/v1',
      enabled: true, numCtx: 0, modelNumCtx: { wide: 65_536 },
      modelContextWindows: { wide: 49_152 }, defaultModel: 'small',
      apiKey: 'example-local-key',
    };
    try {
      const getAllProviders = vi.fn().mockResolvedValue({ providers: [local, REMOTE_API, CLAUDE_OLLAMA] });
      const res = await request(appWith({ getAllProviders })).get('/api/providers');
      expect(res.status).toBe(200);
      const [projected, remote, cli] = res.body.providers;
      expect(projected.untrustedContentWindows).toEqual({
        defaultWindow: 4_096, byModel: { wide: 49_152 },
      });
      expect(projected).toMatchObject({ hasApiKey: true });
      expect(projected).not.toHaveProperty('apiKey');
      expect(remote.untrustedContentWindows).toEqual({ defaultWindow: 32_768, byModel: {} });
      expect(cli).not.toHaveProperty('untrustedContentWindows');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('publishes runnerCommandAllowed for CLI/TUI providers including PORTOS_COS_TRUSTED_BIN_DIRS', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const trustedDir = mkdtempSync(join(tmpdir(), 'portos-trusted-bin-'));
    const trustedCodex = join(trustedDir, 'codex');
    writeFileSync(trustedCodex, '#!/bin/sh\n', { mode: 0o755 });
    const legacyCodex = {
      id: 'legacy-codex',
      name: 'Legacy Codex',
      type: 'cli',
      command: trustedCodex,
      enabled: true,
      envVars: { PATH: '/opt/tools/bin:/usr/bin' },
      secretEnvVars: [],
    };
    try {
      vi.stubEnv('PORTOS_COS_TRUSTED_BIN_DIRS', '');
      const getAllProviders = vi.fn().mockResolvedValue({
        activeProvider: 'claude-ollama',
        providers: [CLAUDE_OLLAMA, legacyCodex, REMOTE_API],
      });
      const strictRes = await request(appWith({ getAllProviders })).get('/api/providers');
      expect(strictRes.status).toBe(200);
      expect(strictRes.body.providers[0].runnerCommandAllowed).toBe(true);
      expect(strictRes.body.providers[1].runnerCommandAllowed).toBe(false);
      expect(strictRes.body.providers[2]).not.toHaveProperty('runnerCommandAllowed');

      vi.stubEnv('PORTOS_COS_TRUSTED_BIN_DIRS', trustedDir);
      const trustedRes = await request(appWith({ getAllProviders })).get('/api/providers');
      expect(trustedRes.status).toBe(200);
      expect(trustedRes.body.providers[1].runnerCommandAllowed).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(trustedDir, { recursive: true, force: true });
    }
  });

});

describe('GET /api/providers local catalog sync', () => {
  it('answers with the list as it stands after the sync rewrote a catalog', async () => {
    const stale = providersFixture();
    const fresh = providersFixture();
    fresh.providers[0] = { ...CLAUDE_OLLAMA, models: ['example-model:8b', 'example-new:3b'] };
    const getAllProviders = vi.fn().mockResolvedValueOnce(stale).mockResolvedValueOnce(fresh);
    const syncProviderCatalogs = vi.fn().mockResolvedValue(true);
    const res = await request(appWith({ getAllProviders }, { syncProviderCatalogs })).get('/api/providers');

    expect(res.status).toBe(200);
    expect(syncProviderCatalogs).toHaveBeenCalledWith(stale.providers);
    expect(res.body.providers[0].models).toEqual(['example-model:8b', 'example-new:3b']);
  });

  it('reads the list once when nothing changed', async () => {
    const getAllProviders = vi.fn().mockResolvedValue(providersFixture());
    const res = await request(appWith({ getAllProviders }, { syncProviderCatalogs: vi.fn().mockResolvedValue(false) }))
      .get('/api/providers');

    expect(res.status).toBe(200);
    expect(getAllProviders).toHaveBeenCalledTimes(1);
  });
});

describe('the provider graph builder contacts no AI provider and launches no runtime', () => {
  it('builds the graph from modules that cannot spawn a process or open a socket', () => {
    // The AI Provider Usage Policy in AGENTS.md: the graph builder must have no
    // way to call out. Nothing in its static
    // import closure can spawn, pty, or reach an AI provider service.
    const closure = staticImportClosure(abs('lib/provider/providerGraphPreview.js'));
    const forbidden = ['child_process', 'node:child_process', 'node-pty', 'node:net', 'node:dgram'];
    for (const pkg of closure.packages) {
      expect(forbidden.some((banned) => specifierMatchesPackage(pkg, banned))).toBe(false);
    }
    expect([...closure.files].filter((file) => file.includes('/services/'))).toEqual([]);

    // Positive control: the walk really does see packages, so a resolver gap
    // cannot make the negative assertions above pass vacuously. It names a
    // builtin because the closure no longer reaches the OpenCode config builder
    // (and through it zod) now that runtime checks read a leaf table (#18697).
    expect(closure.packages.has('node:util')).toBe(true);
    expect(closure.files.has(abs('lib/provider/providerConnections.js'))).toBe(true);
  });
});

// A harness that runs both headlessly and interactively is ONE program on one
// backend, but `providers.json` stores one execution mode per record — so
// configuring both used to mean adding the same command twice from /ai/new and
// hoping the two records matched closely enough for `providerModeGroups` to
// pair them. `modes` on the create body mints the pair from one submit; what
// the ROUTE owns is dispatching on it, the response envelope, and sanitizing
// every record in it. The ids, names and per-mode fields the split produces are
// pinned where they are decided, in `lib/aiToolkit/providers.*.test.js`.
describe('POST /api/providers — creating both execution modes at once', () => {
  const PAIR = [
    { id: 'example-agent', name: 'Example Agent', type: 'cli', command: 'example', apiKey: 'sk-secret' },
    { id: 'example-agent-tui', name: 'Example Agent TUI', type: 'tui', command: 'example', apiKey: 'sk-secret' },
  ];
  const BODY = {
    name: 'Example Agent',
    type: 'cli',
    command: 'example',
    args: ['--print'],
    modes: { cli: {}, tui: { args: ['--interactive'], tuiPromptDelayMs: 3000 } },
  };
  const pairService = () => ({
    createProvider: vi.fn().mockResolvedValue(PAIR[0]),
    createProviderModes: vi.fn().mockResolvedValue(PAIR),
  });

  it('answers with every created record, sanitized', async () => {
    const service = pairService();
    const res = await request(appWith(service)).post('/api/providers').send(BODY);

    expect(res.status).toBe(201);
    expect(service.createProviderModes).toHaveBeenCalledWith(expect.objectContaining({ modes: BODY.modes }));
    expect(service.createProvider).not.toHaveBeenCalled();
    expect(res.body.providers.map((provider) => provider.id)).toEqual(['example-agent', 'example-agent-tui']);
    // Redaction has to cover the SECOND record too — it carries the same key.
    expect(res.body.providers.every((provider) => provider.apiKey === undefined)).toBe(true);
    expect(res.body.providers.every((provider) => provider.hasApiKey === true)).toBe(true);
  });

  it('leaves the single-mode response a bare provider object', async () => {
    // A caller reading `.id` off a create must not have to know about `modes`,
    // which is why the pair answer is a distinct shape rather than always-array.
    const service = pairService();
    const { modes: _modes, ...single } = BODY;
    const res = await request(appWith(service)).post('/api/providers').send(single);

    expect(res.status).toBe(201);
    expect(res.body.providers).toBeUndefined();
    expect(res.body.id).toBe('example-agent');
    expect(service.createProviderModes).not.toHaveBeenCalled();
  });

  it('never lets `modes` reach the service through an update', async () => {
    // Pairing describes two records being MINTED together, which a PATCH
    // against one existing record cannot mean — so the key is dropped rather
    // than half-acted on.
    const updateProvider = vi.fn().mockResolvedValue(PAIR[0]);
    const app = appWith({ getProviderById: vi.fn().mockResolvedValue(PAIR[0]), updateProvider });

    const res = await request(app).put('/api/providers/example-agent').send({ enabled: true, modes: BODY.modes });
    expect(res.status).toBe(200);
    expect(updateProvider.mock.calls[0][1]).not.toHaveProperty('modes');
  });
});


describe('POST /api/providers — conflict and name validation', () => {
  const body = { name: 'Example Agent', type: 'cli', command: 'example' };

  it('answers a duplicate id with 409 PROVIDER_EXISTS rather than a 500', async () => {
    const createProvider = vi.fn().mockRejectedValue(
      Object.assign(new Error('Provider with this ID already exists'), { status: 409, code: 'PROVIDER_EXISTS' }),
    );
    const res = await request(appWith({ createProvider })).post('/api/providers').send(body);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROVIDER_EXISTS');
  });

  it('answers a punctuation-only name with 400 INVALID_PROVIDER_ID', async () => {
    const createProvider = vi.fn().mockRejectedValue(
      Object.assign(new Error('Provider name must include at least one letter or digit, or specify an explicit id'), { status: 400, code: 'INVALID_PROVIDER_ID' }),
    );
    const res = await request(appWith({ createProvider })).post('/api/providers').send({ ...body, name: '!!!' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_PROVIDER_ID');
  });

  it('rejects a whitespace-only name at the validation boundary', async () => {
    const createProvider = vi.fn();
    const res = await request(appWith({ createProvider })).post('/api/providers').send({ ...body, name: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(createProvider).not.toHaveBeenCalled();
  });
});

describe('POST /api/providers — a provider must name what it runs', () => {
  const createProvider = () => vi.fn().mockImplementation(async (record) => record);
  const send = (service, body) => request(appWith({ createProvider: service })).post('/api/providers').send(body);

  it.each([
    ['a cli provider without a command', { name: 'Example', type: 'cli' }, 'command'],
    ['a cli provider with only spaces as its command', { name: 'Example', type: 'cli', command: '   ' }, 'command'],
    ['a tui provider with an empty command', { name: 'Example', type: 'tui', command: '' }, 'command'],
    ['an api provider without an endpoint', { name: 'Example', type: 'api' }, 'endpoint'],
  ])('refuses %s with 400 VALIDATION_ERROR, names the field, and stores nothing', async (_label, body, field) => {
    const service = createProvider();
    const res = await send(service, body);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(res.body.context.details).toEqual([expect.objectContaining({ path: field })]);
    expect(service).not.toHaveBeenCalled();
  });

  it.each([
    ['cli', { name: 'Example', type: 'cli', command: 'example' }],
    ['tui', { name: 'Example', type: 'tui', command: 'example' }],
    ['api', { name: 'Example', type: 'api', endpoint: 'https://api.example.com/v1' }],
  ])('accepts a complete %s provider', async (_type, body) => {
    const service = createProvider();
    const res = await send(service, body);

    expect(res.status).toBe(201);
    expect(service).toHaveBeenCalledTimes(1);
  });

  it('accepts a derived preset body with no command, which the service fills in from its instance', async () => {
    const service = createProvider();
    const res = await send(service, { name: 'Example Preset', type: 'cli', harnessId: 'example-harness', method: 'cli', serviceId: 'example-service' });

    expect(res.status).toBe(201);
    expect(service).toHaveBeenCalledTimes(1);
  });
});

describe('PUT /api/providers/:id — a single-field update needs no command or endpoint', () => {
  it('applies one changed field to a stored provider that already lacks a command', async () => {
    const stored = { id: 'example-cli', name: 'Example CLI', type: 'cli', command: null };
    const updateProvider = vi.fn().mockResolvedValue({ ...stored, enabled: false });
    const res = await request(appWith({ getProviderById: vi.fn().mockResolvedValue(stored), updateProvider }))
      .put('/api/providers/example-cli').send({ enabled: false });

    expect(res.status).toBe(200);
    expect(updateProvider.mock.calls[0][1]).toEqual({ enabled: false });
  });
});

describe('provider configuration invalidation', () => {
  const handleExpectedError = () => {};
  beforeEach(() => errorEvents.on('error', handleExpectedError));
  afterEach(() => errorEvents.off('error', handleExpectedError));
  it('notifies websocket clients after successful writes, but not reads or rejected writes', async () => {
    const setActiveProvider = vi.fn().mockResolvedValue(CLAUDE_OLLAMA);
    const app = appWith({ setActiveProvider, getAllProviders: vi.fn().mockResolvedValue(providersFixture()),
      getProviderById: vi.fn().mockResolvedValue(CLAUDE_OLLAMA), updateProvider: vi.fn().mockResolvedValue({ ...CLAUDE_OLLAMA, enabled: false }) });
    const updates = vi.spyOn(runtimeUpdateEvents, 'emit');
    const emit = vi.fn();
    app.set('io', recordingOperatorIo(emit));
    expect((await request(app).get('/api/providers')).status).toBe(200);
    expect(emit).not.toHaveBeenCalledWith('providers:changed');
    expect(updates).not.toHaveBeenCalled();
    expect((await request(app).put('/api/providers/active').send({ id: 'claude-ollama' })).status).toBe(200);
    expect(emit).toHaveBeenCalledWith('providers:changed');
    expect(updates).not.toHaveBeenCalled();
    expect((await request(app).put('/api/providers/claude-ollama').send({ enabled: false })).status).toBe(200);
    expect(updates).toHaveBeenCalledWith('changed');
    updates.mockClear();
    emit.mockClear();
    expect((await request(app).put('/api/providers/active').send({})).status).toBe(400);
    expect(emit).not.toHaveBeenCalledWith('providers:changed');
    expect(updates).not.toHaveBeenCalled();
    updates.mockRestore();
  });
});

describe('provider body validation errors', () => {
  it('reports the bounded validation context on PUT /active, PUT /:id and POST /', async () => {
    const app = appWith({ getProviderById: vi.fn().mockResolvedValue(CLAUDE_OLLAMA) });
    const responses = [
      await request(app).put('/api/providers/active').send({}),
      await request(app).put('/api/providers/claude-ollama').send({ timeout: 'abc' }),
      await request(app).post('/api/providers').send({ timeout: 'abc' }),
    ];
    for (const res of responses) {
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(res.body.context.details.length).toBeGreaterThan(0);
    }
    const many = await request(app).post('/api/providers')
      .send({ name: 1, type: 1, timeout: 'abc', enabled: 'abc', command: 1 });
    expect(many.body.context).toMatchObject({ issueCount: 5, truncated: false });
  });
});

describe('credential-named provider env vars', () => {
  // Synthetic record: the Secret box was left off for a hand-entered key.
  const stored = () => ({
    id: 'example-cli',
    name: 'Example CLI',
    type: 'cli',
    command: 'example',
    models: [],
    enabled: true,
    envVars: { OPENAI_API_KEY: 'sk-example-real', EXAMPLE_BASE_URL: 'http://localhost:1234' },
    secretEnvVars: [],
  });

  it('masks a credential-named var that is not in secretEnvVars, but not a base URL', async () => {
    const res = await request(appWith({ getProviderById: vi.fn().mockResolvedValue(stored()) }))
      .get('/api/providers/example-cli');

    expect(res.status).toBe(200);
    expect(res.body.envVars.OPENAI_API_KEY).toBe('***');
    expect(res.body.envVars.EXAMPLE_BASE_URL).toBe('http://localhost:1234');
    expect(JSON.stringify(res.body)).not.toContain('sk-example-real');
  });

  it('keeps the stored key when a save resends ***, and replaces it for a new value', async () => {
    const updateProvider = vi.fn(async (_id, next) => next);
    const app = appWith({ getProviderById: vi.fn().mockResolvedValue(stored()), updateProvider });

    const kept = await request(app).put('/api/providers/example-cli')
      .send({ envVars: { OPENAI_API_KEY: '***', EXAMPLE_BASE_URL: 'http://localhost:1234' } });
    expect(kept.status).toBe(200);
    expect(updateProvider.mock.calls[0][1].envVars.OPENAI_API_KEY).toBe('sk-example-real');

    const replaced = await request(app).put('/api/providers/example-cli')
      .send({ envVars: { OPENAI_API_KEY: 'sk-example-new' } });
    expect(replaced.status).toBe(200);
    expect(updateProvider.mock.calls[1][1].envVars.OPENAI_API_KEY).toBe('sk-example-new');
  });
});

describe('PortOS provider status routes', () => {
  const statusApp = (providers, providerStatus) => {
    const toolkit = { services: { providers, providerStatus }, routes: { providers: Router() } };
    const app = express();
    app.use(express.json());
    app.use('/api/providers', createPortOSProviderRoutes(toolkit));
    app.use(errorMiddleware);
    return app;
  };

  it('returns normalized API-window metadata without raw headers', async () => {
    const app = statusApp({}, {
      getAllStatuses: () => ({
        providers: {
          example: {
            available: false,
            reason: 'rate-limit',
            rateLimitWindow: {
              observedAt: '2026-08-26T12:00:00.000Z',
              remaining: 0,
              limit: 100,
              rawHeaders: { authorization: 'secret-value' },
            },
          },
        },
      }),
      getTimeUntilRecovery: () => '1m',
    });

    const response = await request(app).get('/api/providers/status');

    expect(response.status).toBe(200);
    expect(response.body.providers.example.rateLimitWindow).toEqual({
      observedAt: '2026-08-26T12:00:00.000Z',
      remaining: 0,
      limit: 100,
    });
    expect(JSON.stringify(response.body)).not.toContain('headers');
    expect(JSON.stringify(response.body)).not.toContain('secret-value');
  });

  it('recovers the toolkit status instance used by run routing', async () => {
    const markAvailable = vi.fn(async () => ({ available: true, reason: 'ok' }));
    const app = statusApp(
      { getProviderById: async id => id === 'example-provider' ? { id } : null },
      { markAvailable },
    );

    for (const id of ['missing-provider', 'a'.repeat(300), 'has space', '00000000-0000-4000-8000-000000000000']) {
      const missing = await request(app).post(`/api/providers/${encodeURIComponent(id)}/status/recover`);
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe('NOT_FOUND');
    }
    expect(markAvailable).not.toHaveBeenCalled();

    const response = await request(app).post('/api/providers/example-provider/status/recover');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, status: { available: true, reason: 'ok' } });
    expect(markAvailable).toHaveBeenCalledWith('example-provider');
  });
});

// The PortOS provider routes SHADOW the toolkit's own GET handlers, so the
// toolkit's scoping never reaches the client on its own — `presentProvider` has
// to apply it too.
describe('provider payloads carry the model-access-scoped catalog', () => {
  const CATALOG = ['meta/llama-3.3-70b-instruct', 'nvidia/nemotron-4-340b-instruct', 'moonshotai/kimi-k2.5'];
  const NVIDIA = {
    id: 'nvidia-nim',
    name: 'NVIDIA NIM',
    type: 'api',
    endpoint: 'https://integrate.api.nvidia.com/v1',
    apiKey: 'nvapi-secret',
    envVars: {},
    models: CATALOG,
    defaultModel: 'moonshotai/kimi-k2.5',
    modelAccess: { mode: 'allow', patterns: ['meta/*'] },
  };
  const WRAPPER = {
    id: 'opencode-nvidia-nim', name: 'NVIDIA NIM via OpenCode', type: 'cli',
    command: 'opencode', gatewayBacked: 'nvidia-nim', envVars: {}, models: CATALOG,
  };
  const resolved = { ...WRAPPER, modelAccessEffective: { mode: 'allow', patterns: ['meta/*'] }, modelAccessSource: 'nvidia-nim' };

  it('marks only the providers that can run with web access alone, overriding stored claims', async () => {
    const providers = [{ ...NVIDIA, webOnlyOneShot: true },
      { id: 'headless', type: 'cli', command: 'claude', models: ['example-model'] },
      { id: 'interactive', type: 'tui', command: 'claude', models: ['example-model'], webOnlyOneShot: true },
      { id: 'agent', type: 'cli', command: 'codex', models: ['example-model'], webOnlyOneShot: true }];
    const res = await request(appWith({ getAllProviders: vi.fn().mockResolvedValue({ providers }) })).get('/api/providers');
    expect(res.body.providers.map(p => [p.id, p.webOnlyOneShot])).toEqual([['nvidia-nim', false], ['headless', true], ['interactive', false], ['agent', false]]);
  });

  it('offers an honest tool-free authoring capability, overriding stored claims', async () => {
    const providers = [NVIDIA,
      { id: 'headless', type: 'cli', command: 'claude', models: ['example-model'] },
      { id: 'interactive', type: 'tui', command: 'claude', models: ['example-model'], toolFreeOneShot: true },
      { id: 'agent', type: 'cli', command: 'codex', models: ['example-model'], toolFreeOneShot: true }];
    const app = appWith({ getAllProviders: vi.fn().mockResolvedValue({ providers }) });
    const res = await request(app).get('/api/providers');
    expect(res.status).toBe(200);
    expect(res.body.providers.map(p => [p.id, p.toolFreeOneShot])).toEqual([['nvidia-nim', true], ['headless', true], ['interactive', false], ['agent', false]]);
  });

  it('derives Autofixer eligibility from the configured CLI rather than a saved flag', async () => {
    const providers = [
      { id: 'example-coder', type: 'cli', command: '/example/bin/codex' },
      { id: 'example-tui', type: 'tui', command: 'codex', autofixerEligible: true },
      { id: 'example-other', type: 'cli', command: 'gemini', autofixerEligible: true },
      { id: 'example-disabled', type: 'cli', command: 'claude', enabled: false },
    ];
    const app = appWith({ getAllProviders: vi.fn().mockResolvedValue({ providers }) });
    const res = await request(app).get('/api/providers');
    expect(res.status).toBe(200);
    expect(res.body.providers.map(provider => provider.autofixerEligible)).toEqual([true, false, false, false]);
  });

  it('GET / narrows models, keeps the full catalog, and still strips the key', async () => {
    const app = appWith({
      getAllProviders: vi.fn().mockResolvedValue({ activeProvider: 'nvidia-nim', providers: [NVIDIA] }),
    });

    const res = await request(app).get('/api/providers');
    expect(res.status).toBe(200);
    const [provider] = res.body.providers;
    expect(provider.models).toEqual(['meta/llama-3.3-70b-instruct', 'moonshotai/kimi-k2.5']);
    expect(provider.modelCatalog).toEqual(CATALOG);
    expect(provider.modelAccessHiddenCount).toBe(1);
    expect(provider.apiKey).toBeUndefined();
    expect(provider.hasApiKey).toBe(true);
  });

  it('GET /:id and GET /active scope the same way', async () => {
    const app = appWith({
      getProviderById: vi.fn().mockResolvedValue(NVIDIA),
      getActiveProvider: vi.fn().mockResolvedValue(NVIDIA),
    });

    for (const path of ['/api/providers/nvidia-nim', '/api/providers/active']) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(200);
      expect(res.body.models, path).toEqual(['meta/llama-3.3-70b-instruct', 'moonshotai/kimi-k2.5']);
    }
  });

  it('a provider with no policy serializes exactly as before', async () => {
    const plain = { ...NVIDIA, modelAccess: undefined };
    const app = appWith({ getAllProviders: vi.fn().mockResolvedValue({ activeProvider: 'nvidia-nim', providers: [plain] }) });

    const [provider] = (await request(app).get('/api/providers')).body.providers;
    expect(provider.models).toEqual(CATALOG);
    expect(provider).not.toHaveProperty('modelCatalog');
    expect(provider).not.toHaveProperty('modelAccessHiddenCount');
  });

  it('PUT /:id returns the inherited scope', async () => {
    const app = appWith({
      getProviderById: vi.fn().mockResolvedValue(resolved),
      updateProvider: vi.fn().mockResolvedValue({ ...WRAPPER, name: 'Renamed' }),
    });
    const res = await request(app).put('/api/providers/opencode-nvidia-nim').send({ name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(res.body.models).toEqual(['meta/llama-3.3-70b-instruct']);
    expect(res.body.modelAccessSource).toBe('nvidia-nim');
  });

  it('a policy the write just SET outranks the inherited one carried forward', async () => {
    const app = appWith({
      getProviderById: vi.fn().mockResolvedValue(resolved),
      updateProvider: vi.fn().mockResolvedValue({ ...WRAPPER, modelAccess: { mode: 'allow', patterns: ['moonshotai/*'] } }),
    });
    const res = await request(app).put('/api/providers/opencode-nvidia-nim')
      .send({ modelAccess: { mode: 'allow', patterns: ['moonshotai/*'] } });
    expect(res.body.models).toEqual(['moonshotai/kimi-k2.5']);
  });

  it('POST /:id/refresh-models returns the inherited scope over the fresh catalog', async () => {
    const app = appWith({
      getProviderById: vi.fn().mockResolvedValue(resolved),
      refreshProviderModels: vi.fn().mockResolvedValue({ ...WRAPPER, models: [...CATALOG, 'meta/llama-4-scout'] }),
    });
    const res = await request(app).post('/api/providers/opencode-nvidia-nim/refresh-models');
    expect(res.status).toBe(200);
    expect(res.body.models).toEqual(['meta/llama-3.3-70b-instruct', 'meta/llama-4-scout']);
    expect(res.body.modelCatalog).toEqual([...CATALOG, 'meta/llama-4-scout']);
  });
});
