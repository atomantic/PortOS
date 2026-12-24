import { afterEach, describe, it, expect, vi } from 'vitest';
import { withCodexShippedModels } from './codexShippedModels.js';
import { EventEmitter } from 'node:events';

// A fake child speaks the JSON-RPC handshake back, so this pins the PROTOCOL
// (initialize → initialized + model/list, hidden filtering, error/timeout/exit
// handling) rather than whether `codex` happens to be installed.
vi.mock('../../childProcess.js', async (importOriginal) => ({
  ...await importOriginal(),
  spawn: vi.fn(),
}));
const { spawn } = await import('../../childProcess.js');
const { probeCodexModelsViaAppServer } = await import('./codexModelListProbe.js');

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.stdout = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

describe('probeCodexModelsViaAppServer', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([null, { command: 'codex', envVars: { OPENAI_API_KEY: 'example-override' } }])(
    'lists models with only the selected vendor credentials (provider %j)',
    async (provider) => {
      vi.stubEnv('OPENAI_API_KEY', 'example-ambient');
      vi.stubEnv('PRIVACY_VAULT_KEY', 'example-vault');
      const child = fakeChild();
      spawn.mockReturnValue(child);

      const pending = probeCodexModelsViaAppServer('codex', ['app-server'], provider);

      const [, , { env }] = spawn.mock.lastCall;
      expect(env.OPENAI_API_KEY).toBe(provider?.envVars.OPENAI_API_KEY ?? 'example-ambient');
      expect(env).not.toHaveProperty('PRIVACY_VAULT_KEY');
      child.stdout.emit('data', JSON.stringify({ id: 1, result: {} }) + '\n');
      child.stdout.emit('data', JSON.stringify({ id: 2, result: { data: ['example-model'] } }) + '\n');
      await expect(pending).resolves.toContain('example-model');
    },
  );

  it('drives initialize → initialized + model/list, filters hidden entries, and de-dupes', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);

    const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null);
    // Handshake starts with `initialize`.
    expect(JSON.parse(child.stdin.write.mock.calls[0][0])).toMatchObject({ id: 1, method: 'initialize' });

    child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
    // `initialized` (a notification) then the `model/list` request follow.
    expect(JSON.parse(child.stdin.write.mock.calls[1][0])).toMatchObject({ method: 'initialized' });
    expect(JSON.parse(child.stdin.write.mock.calls[2][0])).toMatchObject({ id: 2, method: 'model/list' });

    child.stdout.emit('data', `${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: { data: [{ id: 'gpt-6-astra' }, { id: 'gpt-6-hidden', hidden: true }, 'gpt-6-sol', 'gpt-6-sol'] },
    })}\n`);

    await expect(promise).resolves.toEqual(withCodexShippedModels(['gpt-6-astra', 'gpt-6-sol']));
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('does not create a stderr pipe that can block on verbose app-server output', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);

    const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null);
    expect(spawn.mock.calls.at(-1)[2].stdio).toEqual(['pipe', 'pipe', 'ignore']);
    // stderr is discarded by the OS instead of waiting for a reader after its
    // pipe buffer fills, including when the child writes far more than 64 KiB.
    child.stdout.emit('data', `${JSON.stringify({ id: 1, result: {} })}\n`);
    child.stdout.emit('data', `${JSON.stringify({ id: 2, result: { data: ['gpt-6-astra'] } })}\n`);
    await expect(promise).resolves.toContain('gpt-6-astra');
  });

  it('escalates a timed out process and cancels escalation after exit', async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      child.exitCode = null;
      child.signalCode = null;
      spawn.mockReturnValue(child);
      const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null, { timeoutMs: 10 });
      const rejected = expect(promise).rejects.toMatchObject({ probeFailure: 'timeout' });
      await vi.advanceTimersByTimeAsync(10);
      await rejected;
      expect(child.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
      await vi.advanceTimersByTimeAsync(1000);
      expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');

      const exitingChild = fakeChild();
      exitingChild.exitCode = null;
      exitingChild.signalCode = null;
      spawn.mockReturnValue(exitingChild);
      const exitPromise = probeCodexModelsViaAppServer('codex', ['app-server'], null, { timeoutMs: 10 });
      const exitRejected = expect(exitPromise).rejects.toMatchObject({ probeFailure: 'timeout' });
      await vi.advanceTimersByTimeAsync(10);
      await exitRejected;
      exitingChild.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(1000);
      expect(exitingChild.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads account and managed configuration, following catalog pages without starting a turn', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null, { includeDetails: true, cwd: '/tmp' });
    const reply = (id, result) => child.stdout.emit('data', `${JSON.stringify({ id, result })}\n`);
    expect(spawn.mock.calls.at(-1)[2]).toMatchObject({ cwd: '/tmp', env: { PWD: '/tmp' } });
    reply(1, {});
    reply(3, { account: { type: 'chatgpt' } });
    reply(4, { requirements: { featureRequirements: { fast_mode: false } } });
    reply(5, { config: { model_provider: 'openai' } });
    reply(10, { data: [{ id: 'alpha', serviceTiers: [{ id: 'fast' }] }], nextCursor: 'page2' });
    reply(11, { data: [{ id: 'beta', serviceTiers: [] }] });
    await expect(promise).resolves.toMatchObject({ accountType: 'chatgpt', requirements: { featureRequirements: { fast_mode: false } }, models: [{ id: 'alpha' }, { id: 'beta' }] });
    const requests = child.stdin.write.mock.calls.map(([line]) => JSON.parse(line));
    expect(requests.map(request => request.method)).toEqual(['initialize', 'initialized', 'account/read', 'configRequirements/read', 'config/read', 'model/list', 'model/list']);
    expect(requests.at(-1).params).toEqual({ cursor: 'page2' });
  });

  it('rejects with the RPC error message when model/list answers one', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);

    const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null);
    child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
    child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 2, error: { message: 'not signed in' } })}\n`);

    await expect(promise).rejects.toThrow(/not signed in/);
  });

  it('rejects when the catalog answers with no usable ids', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);

    const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null);
    child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
    child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { data: [] } })}\n`);

    await expect(promise).rejects.toThrow(/returned no model ids/);
  });

  it('rejects when the process exits before answering', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);

    const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null);
    child.emit('exit', 1, null);

    await expect(promise).rejects.toThrow(/exited prematurely with code 1/);
  });

  it('rejects when the child cannot be spawned at all', async () => {
    spawn.mockImplementation(() => { throw new Error('ENOENT'); });

    await expect(probeCodexModelsViaAppServer('codex', ['app-server'], null)).rejects.toMatchObject({ probeFailure: 'launch', message: expect.stringContaining('failed to spawn') });
  });

  it('classifies an asynchronous spawn failure', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null);
    child.emit('error', new Error('synthetic launch failure'));
    await expect(promise).rejects.toMatchObject({ probeFailure: 'launch' });
  });

  it.each([
    [[], 'initialize'],
    [[[1, {}]], 'account/read'],
    [[[1, {}], [3, { account: { type: 'chatgpt' } }]], 'configRequirements/read'],
    [[[1, {}], [3, {}], [4, { requirements: null }]], 'config/read'],
    [[[1, {}], [3, {}], [4, { requirements: null }], [5, { config: {} }], [10, { data: [], nextCursor: 'private-cursor' }]], 'model/list'],
  ])('classifies a stalled capability probe at its latest RPC (%j)', async (replies, probeStage) => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      spawn.mockReturnValue(child);
      const promise = probeCodexModelsViaAppServer('/private/codex', ['app-server'], null, { timeoutMs: 50, includeDetails: true });
      for (const [id, result] of replies) child.stdout.emit('data', JSON.stringify({ id, result }) + '\n');
      const rejected = expect(promise).rejects.toMatchObject({ probeFailure: 'timeout', probeStage, message: `Codex app-server timed out waiting for ${probeStage}` });
      await vi.advanceTimersByTimeAsync(50);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies a missing capability RPC', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null, { includeDetails: true });
    child.stdout.emit('data', JSON.stringify({ id: 1, result: {} }) + '\n');
    child.stdout.emit('data', JSON.stringify({ id: 3, error: { code: -32601, message: 'synthetic RPC detail' } }) + '\n');
    await expect(promise).rejects.toMatchObject({ probeFailure: 'required_rpc' });
  });

  it('settles only once even if exit and a late message both arrive', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);

    const promise = probeCodexModelsViaAppServer('codex', ['app-server'], null);
    child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
    child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { data: ['gpt-6-astra'] } })}\n`);
    child.emit('exit', 0, null); // must not flip an already-settled resolution to a rejection

    await expect(promise).resolves.toEqual(withCodexShippedModels(['gpt-6-astra']));
  });
});
