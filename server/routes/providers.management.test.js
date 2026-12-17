import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { Router } from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, errorEvents } from '../lib/errorHandler.js';
import { staticImportClosure, specifierMatchesPackage } from '../lib/staticImportGraph.js';
import { runtimeUpdateEvents } from '../services/runtimeUpdateEvents.js';
import { createPortOSProviderRoutes } from './providers.js';

const SERVER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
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
