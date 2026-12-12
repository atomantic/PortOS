import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Server } from '../lib/realtime/server.js';
import { io as connect } from '../lib/realtime/nodeClient.js';

const createShellSession = vi.fn(() => 'sess-1');
const resizeSession = vi.fn(() => true);
vi.mock('../services/shell.js', () => ({
  createShellSession,
  resizeSession,
  submitToSession: vi.fn(),
  attachSession: vi.fn(),
  detachSocketSessions: vi.fn()
}));
vi.mock('../lib/aiToolkit/internal/codexModelListProbe.js', () => ({ probeCodexModelsViaAppServer: vi.fn() }));
vi.mock('../services/provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../lib/commandExists.js', async (importOriginal) => ({
  ...await importOriginal(),
  commandOutput: vi.fn(),
}));

const { commandOutput } = await import('../lib/commandExists.js');
const { getProviderById } = await import('../services/provider/providers.js');
const { probeCodexModelsViaAppServer } = await import('../lib/aiToolkit/internal/codexModelListProbe.js');
const { registerShellHandlers } = await import('./shell.js');

const setup = () => {
  const handlers = {};
  const socket = { on: (event, fn) => { handlers[event] = fn; }, emit: vi.fn() };
  registerShellHandlers(socket, {});
  return { handlers, socket };
};

describe('shell:start payload validation', () => {
  beforeEach(() => {
    createShellSession.mockClear();
    commandOutput.mockReset();
  });

  afterEach(() => vi.unstubAllEnvs());

  it('validates the saved shell speed, records only the request and refuses unsupported authentication', async () => {
    const provider = { id: 'codex-tui', type: 'tui', command: 'codex', codexAuthMode: 'chatgpt', defaultModel: 'alpha', executionOptions: { serviceTier: 'fast' } };
    getProviderById.mockResolvedValue(provider);
    probeCodexModelsViaAppServer.mockResolvedValue({ accountType: 'chatgpt', requirements: null, config: {}, models: [{ id: 'alpha', serviceTiers: [{ id: 'fast' }] }] });
    const { handlers, socket } = setup();
    await handlers['shell:start']({ providerId: provider.id });
    expect(createShellSession).toHaveBeenCalledWith(socket, expect.objectContaining({ executionOptions: expect.objectContaining({ requested: { serviceTier: 'fast' }, effective: {}, confirmation: 'requested/unconfirmed' }) }));
    createShellSession.mockClear();
    probeCodexModelsViaAppServer.mockResolvedValue({ accountType: 'apiKey', config: {}, models: [] });
    await handlers['shell:start']({ providerId: provider.id });
    expect(createShellSession).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('shell:error', expect.objectContaining({ error: expect.stringContaining('ChatGPT') }));
  });

  it('opens OpenCode 2 full-screen with the selected agent, model and local endpoint in private server config', async () => {
    getProviderById.mockResolvedValue({
      id: 'opencode-splash-tui', type: 'tui', command: 'opencode', splashBacked: true, defaultModel: 'inkling2-mini',
      args: ['--agent=plan', '--continue'], contextWindow: 65_536,
      envVars: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          permission: 'ask',
          provider: { splash: { options: { baseURL: 'http://127.0.0.1:8001/v1', apiKey: 'fixture-key' } } },
        }),
      },
    });
    vi.stubEnv('PORTOS_API_TOKEN', 'example-portos');
    commandOutput.mockResolvedValue('opencode v2.4.1');
    const { handlers, socket } = setup();
    await handlers['shell:start']({ providerId: 'opencode-splash-tui', cwd: '/tmp/project' });
    expect(commandOutput).toHaveBeenCalledWith(expect.stringMatching(/opencode(?:\.exe|\.cmd)?$/i), ['--version'], expect.objectContaining({ cwd: '/tmp/project' }));
    expect(commandOutput.mock.lastCall[2].env).not.toHaveProperty('PORTOS_API_TOKEN');
    const [, opts] = createShellSession.mock.calls[0];
    expect(opts.initialCommand).toMatch(/ --standalone --continue$/);
    expect(opts.initialCommand).not.toMatch(/--(?:agent|model)|fixture-key/);
    expect(JSON.parse(opts.env.OPENCODE_CONFIG_CONTENT)).toMatchObject({
      default_agent: 'plan',
      model: 'splash/inkling2-mini',
      permission: { '*': 'ask', plan_enter: 'deny' },
      provider: {
        splash: {
          options: { baseURL: 'http://127.0.0.1:8001/v1', apiKey: 'fixture-key' },
          models: { 'inkling2-mini': expect.anything() },
        },
      },
    });
    expect(socket.emit).toHaveBeenCalledWith('shell:started', { sessionId: 'sess-1' });
  });

  it('retains a saved v2 model pin and defaults the role to build', async () => {
    getProviderById.mockResolvedValue({
      id: 'opencode-tui', type: 'tui', command: 'opencode',
      defaultModel: 'test/default', args: ['--standalone', '-m', 'test/pinned'],
    });
    commandOutput.mockResolvedValue('2.0.0');
    const { handlers } = setup();
    await handlers['shell:start']({ providerId: 'opencode-tui' });
    const [, opts] = createShellSession.mock.calls[0];
    expect(opts.initialCommand.match(/--standalone/g)).toHaveLength(1);
    expect(opts.initialCommand).not.toContain('test/pinned');
    expect(JSON.parse(opts.env.OPENCODE_CONFIG_CONTENT)).toEqual({ model: 'test/pinned', default_agent: 'build' });
  });

  it.each(['1.19.5', null])('keeps the existing OpenCode TUI invocation for %s', async (version) => {
    getProviderById.mockResolvedValue({ id: 'opencode-tui', type: 'tui', command: 'opencode', defaultModel: 'test/default' });
    commandOutput.mockResolvedValue(version);
    const { handlers } = setup();
    await handlers['shell:start']({ providerId: 'opencode-tui' });
    expect(createShellSession.mock.calls[0][1].initialCommand).toBe('opencode --agent build --model test/default');
  });

  it('does not silently route a v2 preset through a server that ignores its inline config', async () => {
    getProviderById.mockResolvedValue({ id: 'opencode-tui', type: 'tui', command: 'opencode', args: ['--server=https://example.invalid'] });
    commandOutput.mockResolvedValue('opencode v2.4.1');
    const { handlers, socket } = setup();
    await handlers['shell:start']({ providerId: 'opencode-tui' });
    expect(createShellSession).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('shell:error', { error: expect.stringContaining('Remove --server') });
  });

  it('hands a plain initialCommand to the service to inject after the shell is ready', async () => {
    const { handlers, socket } = setup();
    await handlers['shell:start']({ cwd: '/tmp/app', initialCommand: 'claude' });
    expect(createShellSession).toHaveBeenCalledWith(socket, expect.objectContaining({ initialCommand: 'claude', waitForPromptReady: true }));
    expect(createShellSession.mock.calls.at(-1)[1]).not.toHaveProperty('exitWithCommand');
  });

  it('passes neither command option when the start carries no command', async () => {
    const { handlers, socket } = setup();
    await handlers['shell:start']({ cwd: '/tmp/app' });
    const [, opts] = createShellSession.mock.calls.at(-1);
    expect(opts).not.toHaveProperty('initialCommand');
    expect(opts).not.toHaveProperty('waitForPromptReady');
    expect(socket.emit).toHaveBeenCalledWith('shell:started', { sessionId: 'sess-1' });
  });

  it('rejects a non-string cwd on shell:error without creating a session', async () => {
    const { handlers, socket } = setup();
    await handlers['shell:start']({ cwd: { not: 'a string' } });
    expect(createShellSession).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('shell:error', expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });

  it('still starts a session for an absent payload', async () => {
    const { handlers, socket } = setup();
    await handlers['shell:start'](undefined);
    expect(createShellSession).toHaveBeenCalledTimes(1);
    expect(socket.emit).toHaveBeenCalledWith('shell:started', { sessionId: 'sess-1' });
  });

  it('aborts shell:start without creating a PTY when the socket disconnects during provider launch preparation', async () => {
    let resolveVersion;
    getProviderById.mockResolvedValue({
      id: 'opencode-tui', type: 'tui', command: 'opencode', defaultModel: 'test/default',
    });
    commandOutput.mockImplementationOnce(() => new Promise((resolve) => { resolveVersion = resolve; }));
    const { handlers, socket } = setup();

    const pending = handlers['shell:start']({ providerId: 'opencode-tui', cwd: '/tmp/project' });
    await vi.waitFor(() => expect(resolveVersion).toBeTypeOf('function'));
    socket.disconnected = true;
    resolveVersion('opencode v2.4.1');
    await pending;

    expect(createShellSession).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalled();
  });

  it('aborts shell:start before probing the provider when the socket disconnects during provider lookup', async () => {
    let resolveProvider;
    getProviderById.mockImplementationOnce(() => new Promise((resolve) => { resolveProvider = resolve; }));
    const { handlers, socket } = setup();

    const pending = handlers['shell:start']({ providerId: 'opencode-tui' });
    await vi.waitFor(() => expect(resolveProvider).toBeTypeOf('function'));
    socket.connected = false;
    resolveProvider({ id: 'opencode-tui', type: 'tui', command: 'opencode', defaultModel: 'test/default' });
    await pending;

    expect(commandOutput).not.toHaveBeenCalled();
    expect(createShellSession).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalled();
  });

  it('starts the default shell across Socket.IO when the client emits undefined options', async () => {
    const http = createServer();
    const server = new Server(http);
    server.on('connection', registerShellHandlers);
    let client;
    try {
      http.listen(0, '127.0.0.1');
      await once(http, 'listening');
      client = connect(`http://127.0.0.1:${http.address().port}`, {
        transports: ['websocket'], reconnection: false
      });
      await once(client, 'connect');
      const started = once(client, 'shell:started', { signal: AbortSignal.timeout(2000) });
      // This is the Shell page's empty-options emit: the wire turns undefined into null.
      client.emit('shell:start', undefined);
      expect(await started).toEqual([{ sessionId: 'sess-1' }]);
      expect(createShellSession).toHaveBeenCalledTimes(1);
    } finally {
      client?.disconnect();
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe('shell:resize handler', () => {
  beforeEach(() => resizeSession.mockClear());

  it('resizes session when resizeSession succeeds', () => {
    resizeSession.mockReturnValueOnce(true);
    const { handlers, socket } = setup();
    handlers['shell:resize']({ sessionId: 'sess-1', cols: 100, rows: 30 });
    expect(resizeSession).toHaveBeenCalledWith('sess-1', 100, 30);
    expect(socket.emit).not.toHaveBeenCalledWith('shell:error', expect.anything());
  });

  it('emits shell:error when resizeSession returns false', () => {
    resizeSession.mockReturnValueOnce(false);
    const { handlers, socket } = setup();
    handlers['shell:resize']({ sessionId: 'sess-1', cols: 100, rows: 30 });
    expect(resizeSession).toHaveBeenCalledWith('sess-1', 100, 30);
    expect(socket.emit).toHaveBeenCalledWith('shell:error', {
      sessionId: 'sess-1',
      error: 'Session not found or resize failed'
    });
  });
});
