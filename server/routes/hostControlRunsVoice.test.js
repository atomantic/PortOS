import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { callRoute, hostControlApp } from '../test/helpers/hostControlTestHarness.js';

const auth = vi.hoisted(() => ({ enabled: false, session: false }));
vi.mock('../services/auth.js', () => ({
  isAuthEnabled: vi.fn(async () => auth.enabled),
  verifyRequestSession: vi.fn(async () => auth.session),
  verifyRequestSessionIdentity: vi.fn(async () => auth.session
    ? { kind: 'session', sessionId: 'example-session', label: null }
    : null),
  verifyPassword: vi.fn(async () => true),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({ security: { passwordRiskAcknowledged: true } })),
}));
vi.mock('../services/voice/config.js', () => ({
  getVoiceConfig: vi.fn(async () => ({
    enabled: true,
    llm: { provider: 'example-cli', model: 'test-model', usePersonality: false, systemPrompt: 'sys',
      tools: { enabled: true, maxIterations: 1 }, codeAgent: { enabled: true } },
  })),
}));
vi.mock('../services/appProcessStatus.js', () => ({ annotateExpectedExit: async (processes) => processes }));
vi.mock('../services/pm2.js', () => ({
  listProcesses: vi.fn(async () => [{ name: 'example-api', status: 'online' }]),
  restartApp: vi.fn(async () => {}),
}));
vi.mock('../services/cos/cosTaskStore.js', () => ({
  addTask: vi.fn(async () => ({ id: 'example-task' })),
  reviveBlockedTask: vi.fn(),
}));
vi.mock('../services/cos/cos.js', () => ({
  isRunning: () => true,
}));
vi.mock('../services/provider/providers.js', () => ({
  getActiveProvider: vi.fn(async () => ({ id: 'example-cli', type: 'cli', enabled: true })),
  getProviderById: vi.fn(), getAllProviders: vi.fn(),
}));
vi.mock('../services/promptRunner.js', () => ({
  runPromptThroughProvider: vi.fn(),
  assertVisionRunUsedImages: vi.fn((_result, provider) => provider),
}));
vi.mock('../services/brain/brain.js', () => ({
  captureThought: vi.fn(async () => ({ inboxLog: { id: 'example-inbox' } }))
}));
vi.mock('../services/brain/brainStorage.js', async (importOriginal) => ({
  ...await importOriginal(),
  getInboxLog: vi.fn(async () => []),
  listInboxEntries: vi.fn(async () => [])
}));
vi.mock('../services/apps.js', () => ({
  getActiveApps: vi.fn(async () => [{ id: 'example-app', name: 'Example App' }]),
}));
vi.mock('../services/workspaceContext.js', () => ({
  snapshotOnRepoSwitch: vi.fn(async () => ({ appId: 'previous-app' })),
  restoreContext: vi.fn(async () => ({ saved: true, restorable: { shellSessions: [] } })),
}));
const submitObservedImage = vi.hoisted(() => vi.fn(async () => ({
  body: { mode: 'external' },
  completion: Promise.resolve({ status: 'completed', result: { path: '/data/images/example.png', filename: 'example.png' } }),
})));
vi.mock('../services/imageGen/submitJob.js', () => ({ submitObservedImage }));
vi.mock('../services/voice/stt.js', () => ({
  transcribe: vi.fn(async () => ({ text: 'restart the example service', latencyMs: 1 })),
}));
vi.mock('../services/voice/tts.js', () => ({ synthesize: vi.fn(async () => ({ wav: Buffer.alloc(8), latencyMs: 1 })) }));
vi.mock('../services/voice/llm.js', () => ({ streamChat: vi.fn() }));
// Only replace the call transport/endpoint detector; real socket handlers,
// pipeline, tool dispatcher, auth predicates, and tool bodies run end to end.
const callHost = vi.hoisted(() => ({ socket: null }));
vi.mock('../services/voice/callSession.js', () => ({
  attachHost: (socket) => { callHost.socket = socket; return { ok: true, state: {} }; },
  getCallHost: () => callHost.socket, isCallActive: () => true,
  // Call-host frames are dropped unless the session is already in a turn.
  // These cases exercise tool authority on that path, not the idle gate.
  getCallState: () => ({ state: 'listening', active: true }), getCallContext: () => null,
  peekCallOpeningLine: () => null, clearCallOpeningLine: vi.fn(),
  detachHost: vi.fn(), endCall: vi.fn(), markListening: vi.fn(), markSpeaking: vi.fn(),
  noteCallerSpeech: vi.fn(), recordTurn: vi.fn(), setCallStateListener: vi.fn(),
}));
vi.mock('../services/voice/callEndpointing.js', async (importOriginal) => ({
  ...await importOriginal(),
  createCallEndpointer: () => ({ speaking: false, push: () => ({ pcm: new Int16Array(16) }), reset() {} }),
}));
vi.mock('../services/voice/captureSession.js', () => ({
  isCaptureActive: () => false, getCaptureHost: () => null,
  attachCaptureHost: vi.fn(), detachCaptureHost: vi.fn(), endCapture: vi.fn(),
  recordUtterance: vi.fn(), setCaptureStateListener: vi.fn(), startCapture: vi.fn(),
}));

import { socketAuthGate } from '../services/authGate.js';
import { createRunsRoutes } from '../lib/aiToolkit/routes/runs.js';
import paletteRoutes from './palette.js';
import { registerVoiceHandlers } from '../sockets/voice.js';
import { dispatchTool } from '../services/voice/tools.js';
import { streamChat } from '../services/voice/llm.js';
import { listProcesses, restartApp } from '../services/pm2.js';
import { addTask } from '../services/cos/cosTaskStore.js';
import { captureThought } from '../services/brain/brain.js';
import { snapshotOnRepoSwitch } from '../services/workspaceContext.js';
import { getProviderById } from '../services/provider/providers.js';
import { runPromptThroughProvider } from '../services/promptRunner.js';

const runner = {
  createRun: vi.fn(), executeCliRun: vi.fn(), executeTuiRun: vi.fn(), executeApiRun: vi.fn(),
};
const mounts = [
  ['/api/runs', createRunsRoutes(runner, { Router, asyncHandler, ServerError })],
  ['/api/palette', paletteRoutes],
];
// This suite fakes the whole auth service (a session flag), so it drives the
// harness's app and request helpers directly rather than its principal loop.
const send = async (address, path, body) => callRoute(await hostControlApp(address, mounts), ['post', path, body]);
const runBody = { providerId: 'example-provider', prompt: 'Fix the example test', workspacePath: '/example/repo' };
// [tool, args, the host effect it must not reach without authority]
const hostTools = [
  ['pm2_restart', { name: 'example-api' }, restartApp],
  ['pm2_status', {}, listProcesses],
  ['dispatch_code_agent', { task: 'Fix the example test' }, addTask],
  // HTTP twins are gated whole-operation: POST /api/brain/capture (#11036),
  // POST /api/image-gen/generate (#9667), and POST /api/workspace-contexts/:appId/*.
  ['brain_capture', { text: 'https://github.com/example/example-repo' }, captureThought],
  ['image_generate', { prompt: 'An example lighthouse at dusk' }, submitObservedImage],
  ['workspace_switch', { workspace: 'Example App' }, snapshotOnRepoSwitch],
];
const expectNoHostEffects = () => {
  for (const [, , effect] of hostTools) expect(effect).not.toHaveBeenCalled();
};
const responseFor = (name, args) => ({ text: '', model: 'test-model', toolCalls: [
  { id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } },
] });
const socketFor = async (address) => {
  const handlers = new Map();
  const socket = {
    id: 'example-socket', data: {}, handshake: { address, headers: {} },
    on: (event, fn) => handlers.set(event, fn), emit: vi.fn(),
    fire: (event, payload) => handlers.get(event)?.(payload),
  };
  await socketAuthGate(socket, (err) => { if (err) throw err; });
  registerVoiceHandlers(socket);
  return socket;
};
const fireTurn = async (socket, event) => {
  const forged = { hasHostControl: true, portosLocalConnection: true, authenticated: true };
  if (event === 'voice:call:audio') await socket.fire('voice:call:attach');
  await socket.fire(event, { text: 'restart the example service', audio: Buffer.alloc(8), pcm: Buffer.alloc(32), ...forged });
};

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
  auth.session = false;
  callHost.socket = null;
});

describe('Runs and palette host authority (#8834)', () => {
  it('refuses remote password-free Runs before creating metadata or resolving any runner/fallback', async () => {
    const response = await send('192.0.2.10', '/api/runs', runBody);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    for (const sink of Object.values(runner)) expect(sink).not.toHaveBeenCalled();
  });

  it.each(['cli', 'tui', 'api'])('allows local and session Runs with %s fallback', async (type) => {
    runner.createRun.mockResolvedValue({ runId: 'example-run', provider: { type }, metadata: {}, usedFallback: true, fallbackModel: 'fallback-model' });
    for (const address of ['127.0.0.1', '192.0.2.10']) {
      auth.enabled = address !== '127.0.0.1';
      auth.session = auth.enabled;
      expect((await send(address, '/api/runs', runBody)).status).toBe(202);
    }
    const sink = { cli: runner.executeCliRun, tui: runner.executeTuiRun, api: runner.executeApiRun }[type];
    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink.mock.calls[0][0]).toMatchObject(type === 'api'
      ? { model: 'fallback-model' } : { provider: { defaultModel: 'fallback-model' } });
  });

  it.each(hostTools)('protects palette %s from a remote caller forging authority, allowing local/session', async (name, args, effect) => {
    const response = await send('192.0.2.10', `/api/palette/action/${name}`,
      { args: { ...args, hasHostControl: true }, hasHostControl: true });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expectNoHostEffects();
    for (const address of ['127.0.0.1', '192.0.2.10']) {
      auth.enabled = address !== '127.0.0.1';
      auth.session = auth.enabled;
      expect((await send(address, `/api/palette/action/${name}`, { args })).status).toBe(200);
    }
    expect(effect).toHaveBeenCalledTimes(2);
  });

  it('does not grant host tools authority from missing or JSON-shaped contexts, while local read tools stay usable', async () => {
    for (const [name, args] of hostTools) {
      for (const ctx of [undefined, { hasHostControl: true }, { hasHostControl: () => false }]) {
        await expect(dispatchTool(name, { ...args, hasHostControl: true }, ctx)).rejects.toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
      }
    }
    expectNoHostEffects();
    expect((await send('127.0.0.1', '/api/palette/action/pm2_status', {})).status).toBe(200);
    expect(listProcesses).toHaveBeenCalledTimes(1);
  });
});

describe.each(['voice:text', 'voice:turn', 'voice:call:audio'])('%s tool authority', (event) => {
  it.each(hostTools)('rejects forged remote authority for %s through the real pipeline', async (name, args) => {
    streamChat.mockResolvedValue(responseFor(name, { ...args, hasHostControl: true }));
    const socket = await socketFor('192.0.2.10');
    await fireTurn(socket, event);
    expect(streamChat).toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('voice:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN', message: expect.stringContaining('operator session') }));
    expectNoHostEffects();
  });

  it('allows local/operator tools but rechecks a revoked session after the model responds', async () => {
    const [name, args] = hostTools[0];
    streamChat.mockResolvedValue(responseFor(name, args));
    await fireTurn(await socketFor('127.0.0.1'), event);
    auth.enabled = true;
    auth.session = true;
    const operator = await socketFor('192.0.2.10');
    await fireTurn(operator, event);
    expect(restartApp).toHaveBeenCalledTimes(2);
    streamChat.mockImplementationOnce(async () => {
      auth.session = false;
      return responseFor(name, args);
    });
    await fireTurn(operator, event);
    expect(restartApp).toHaveBeenCalledTimes(2);
    expect(operator.emit).toHaveBeenCalledWith('voice:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN' }));
  });

  it('keeps non-host tools usable when operator authority expires during an admitted turn', async () => {
    auth.enabled = true;
    auth.session = true;
    const socket = await socketFor('192.0.2.10');
    streamChat.mockImplementationOnce(async () => {
      auth.session = false;
      return responseFor('time_now', {});
    });
    await fireTurn(socket, event);
    expect(streamChat).toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalledWith('voice:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN' }));
    expect(socket.emit).toHaveBeenCalledWith('voice:tool', expect.objectContaining({
      name: 'time_now',
      result: expect.objectContaining({ ok: true }),
    }));
  });
});

describe('voice screenshot description authority', () => {
  it.each([
    { caller: 'remote password-free', address: '192.0.2.10', enabled: false, allowed: false },
    { caller: 'local password-free', address: '127.0.0.1', enabled: false, allowed: true },
    { caller: 'verified operator session', address: '192.0.2.10', enabled: true, allowed: true },
  ])('requires host control for CLI vision ($caller)', async ({ address, enabled, allowed }) => {
    auth.enabled = enabled;
    auth.session = enabled;
    getProviderById.mockResolvedValue({ id: 'example-cli', type: 'cli', command: 'claude', defaultModel: 'example-vision' });
    runPromptThroughProvider.mockResolvedValue({ text: 'An example chart.' });
    streamChat.mockResolvedValue(responseFor('ui_describe_visually', { question: 'What is on the chart?' }));
    const socket = await socketFor(address);
    socket.emit.mockImplementation((event, payload) => {
      if (event === 'voice:screenshot:request') {
        socket.fire('voice:screenshot:result', { requestId: payload.requestId, dataUrl: 'data:image/png;base64,Zm9v' });
      }
    });

    await socket.fire('voice:text', { text: 'Describe this chart' });

    expect(runPromptThroughProvider).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) {
      expect(socket.emit).toHaveBeenCalledWith('voice:tool', expect.objectContaining({
        name: 'ui_describe_visually', result: expect.objectContaining({ ok: true, content: 'An example chart.' }),
      }));
    } else {
      expect(socket.emit).toHaveBeenCalledWith('voice:error', expect.objectContaining({
        stage: 'tool', code: 'HOST_CONTROL_FORBIDDEN',
      }));
    }
  });
});
