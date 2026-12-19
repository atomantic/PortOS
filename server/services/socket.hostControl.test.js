
import { observeModelResource } from './modelObservation.js';
import { authEvents, isAuthEnabled, verifyRequestSession } from './auth.js';
import { verifyPeerToken } from './authGate.js';
import { PEER_INSTANCE_HEADER } from '../lib/peer/peerHttpClient.js';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';

// Preserve installed once-only listeners across Vitest's per-test mock-call
// clearing, just as the process-wide event buses retain their subscriptions.
const queueListeners = vi.hoisted(() => ({ cos: [], review: [], brain: [], twin: [], errors: [] }));

/**
 * Tests for socket.js initSocket behavior.
 *
 * Strategy: mock all heavy imports at the system boundary (PM2, file I/O,
 * external services) so we can call the real initSocket and verify its
 * subscription / broadcast / disconnect behavior through observable socket events.
 */

vi.mock('./pm2.js', () => ({
  spawnPm2: vi.fn(() => ({ stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, on: vi.fn(), kill: vi.fn() })),
  buildEnv: vi.fn((pm2Home) => ({ PATH: '/usr/bin', ...(pm2Home ? { PM2_HOME: pm2Home } : {}) }))
}));
vi.mock('./streamingDetect.js', () => ({ streamDetection: vi.fn() }));
vi.mock('./cos/cosEvents.js', () => ({ cosEvents: { on: vi.fn((...args) => queueListeners.cos.push(args)) }, emitLog: vi.fn() }));
vi.mock('./socket/appsEvents.js', () => ({ appsEvents: { on: vi.fn() } }));
vi.mock('./apps.js', () => ({ appsEvents: { on: vi.fn() }, getAppById: vi.fn(), notifyAppsChanged: vi.fn(), updateApp: vi.fn() }));
vi.mock('./appProcessStatus.js', () => ({ resolvePm2HomeForProcess: vi.fn() }));
const processHandlers = vi.hoisted(() => ({ register: vi.fn((socket) => socket.on('processes:subscribe', vi.fn())) }));
vi.mock('../sockets/processes.js', () => ({ registerProcessHandlers: processHandlers.register }));
// logAction appends to the real history file — mock it or this suite writes to data/.
vi.mock('./history.js', () => ({ logAction: vi.fn(async () => {}) }));
vi.mock('../lib/errorHandler.js', async (importOriginal) => ({
  ...(await importOriginal()),
  errorEvents: { on: vi.fn((...args) => queueListeners.errors.push(args)) },
}));
vi.mock('./autoFixer.js', () => ({ handleErrorRecovery: vi.fn() }));
vi.mock('./pm2Standardizer.js', () => ({ analyzeApp: vi.fn(), createGitBackup: vi.fn(), applyStandardization: vi.fn(), runStandardizeFlow: vi.fn(), standardizeRefusalFor: vi.fn(() => null) }));
vi.mock('./socket/notificationEvents.js', () => ({ notificationEvents: { on: vi.fn() } }));
vi.mock('./notifications.js', () => ({ notificationEvents: { on: vi.fn() }, getNotifications: vi.fn(async () => []) }));
vi.mock('./socket/updateEvents.js', () => ({ updateEvents: { on: vi.fn() } }));
// Pin the bundle hash so the assertion does not depend on whether a dist
// happens to exist in the checkout the suite runs from.
vi.mock('../lib/buildId.js', () => ({ getBuildId: vi.fn(() => 'test-build-id') }));
vi.mock('./digitalTwin/digitalTwinEvents.js', () => ({ digitalTwinEvents: { on: vi.fn((...args) => queueListeners.twin.push(args)) } }));
vi.mock('./brain/brainEvents.js', () => ({ BRAIN_ENTITY_TYPES: ['links', 'inbox', 'memories'], brainEvents: { on: vi.fn((...args) => queueListeners.brain.push(args)) } }));
vi.mock('./instanceEvents.js', async () => ({ instanceEvents: new (await import('node:events')).EventEmitter() }));
import { instanceEvents } from './instanceEvents.js';
vi.mock('./auth.js', async (importActual) => ({
  ...(await importActual()),
  isAuthEnabled: vi.fn(async () => false),
  verifyRequestSession: vi.fn(async () => false),
}));
vi.mock('./authGate.js', async (importActual) => ({ ...(await importActual()), verifyPeerToken: vi.fn(async () => null) }));
vi.mock('./tailcatPeer.js', () => ({ attachTailcatForwardsToPeers: vi.fn(async (peers) => peers) }));
vi.mock('./reviewEvents.js', () => ({ reviewEvents: { on: vi.fn((...args) => queueListeners.review.push(args)), emit: vi.fn() } }));
vi.mock('./socket/loopEvents.js', () => ({ loopEvents: { on: vi.fn() } }));
vi.mock('./shell.js', () => ({
  createShellSession: vi.fn(),
  submitToSession: vi.fn(),
  attachSession: vi.fn(),
  subscribeSessionList: vi.fn(),
  listAllSessions: vi.fn(() => []),
  writeToSession: vi.fn(),
  changeSessionDirectory: vi.fn(() => true),
  getSession: vi.fn(() => null),
  resizeSession: vi.fn(),
  killSession: vi.fn(),
  unsubscribeSessionList: vi.fn(),
  detachSocketSessions: vi.fn(() => 0)
}));
// The shell:start provider-launch path resolves a stored provider. Mock the
// service (not lib/tuiShellLaunch.js) so the REAL command+env resolution runs.
vi.mock('./provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../lib/socketValidation.js', async (importOriginal) => {
  const actual = await importOriginal();
  const boundedEvents = new Set(['detect:start', 'logs:subscribe', 'logs:unsubscribe', 'error:recover']);
  return {
    ...actual,
    validateSocketData: vi.fn((schema, data, socket, event) =>
      boundedEvents.has(event) ? actual.validateSocketData(schema, data, socket, event) : data),
  };
});
vi.mock('./appUpdater.js', () => ({ updateApp: vi.fn() }));
vi.mock('./eidoverse/eidoverseResidentOwnerGrant.js', () => ({
  reconcileResidentIfEnabled: vi.fn(async () => ({ enrollment: { status: 'already' }, grant: { status: 'granted' } })),
}));
vi.mock('./appDeployer.js', () => ({ hasDeployScript: vi.fn(), deployApp: vi.fn(), runDeployFlow: vi.fn(), cancelDeploy: vi.fn() }));
vi.mock('../sockets/voice.js', () => ({ registerVoiceHandlers: vi.fn() }));

import { broadcastToCommandSubscribers, initSocket } from './socket.js';
import { lazySocketRegistrars } from './socket/lazySocketRegistrars.js';
import { spawnPm2 } from './pm2.js';

// Build a minimal fake socket with per-event handler capture
function makeSocket(id = 'sock-1') {
  const handlers = {};
  const emitted = [];
  return {
    id,
    connected: true,
    handlers,
    emitted,
    on(event, fn) { handlers[event] = fn; },
    emit(event, ...args) { emitted.push([event, ...args]); },
    removeAllListeners: vi.fn(),
    setMaxListeners: vi.fn(),
    join(room) { this.rooms.add(room); },
    rooms: new Set(),
    // A local operator socket as socketAuthGate marks it.
    data: { portosOperator: true },
    handshake: { headers: {} }
  };
}

// Build a minimal fake io that captures the connection handler. Broadcasts
// honor `to`/`except` room selection like Socket.IO.
function makeIo({ deliverBroadcasts = false } = {}) {
  let connectionHandler = null;
  const emitted = [];
  const targeted = [];
  const sockets = [];
  const select = (rooms, excluded) => ({
    to: (room) => select([...rooms, room], excluded),
    except: (room) => select(rooms, [...excluded, room]),
    emit(event, ...args) {
      for (const room of rooms) targeted.push([event, room]);
      emitted.push([event, ...args]);
      for (const socket of sockets) {
        const included = rooms.length === 0 || rooms.some(room => socket.rooms.has(room));
        if (included && !excluded.some(room => socket.rooms.has(room))) socket.emit(event, ...args);
      }
    },
  });
  return {
    connectionHandler: () => connectionHandler,
    emit: (event, ...args) => select([], []).emit(event, ...args),
    to: (room) => select([room], []),
    except: (room) => select([], [room]),
    targeted,
    emitted,
    on(event, fn) {
      if (event === 'connection') connectionHandler = fn;
    },
    connect(socket) {
      if (deliverBroadcasts) sockets.push(socket);
      if (connectionHandler) connectionHandler(socket);
    }
  };
}


// These suites drive the handlers directly on a fake socket, so load the lazy registrars once.
beforeAll(() => Promise.all(lazySocketRegistrars.map((registrar) => registrar.preload())));

describe('socket.js — inbound peer socket revocation (#17905)', () => {
  const peerSocket = (id, peerId, instanceId) => {
    const socket = makeSocket(id);
    socket.data = { portosAuthMethod: 'peer', portosPeerId: peerId, portosPeerInstanceId: instanceId };
    socket.disconnect = vi.fn();
    const middlewares = [];
    socket.use = (fn) => middlewares.push(fn);
    socket.runEvent = async (event) => {
      const next = vi.fn();
      await middlewares[0]([event, {}], next);
      return next;
    };
    return socket;
  };
  let io;
  let sockets;

  beforeEach(() => {
    sockets = [];
    io = { ...makeIo(), fetchSockets: async () => sockets };
    initSocket(io);
    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
  });

  afterEach(() => {
    authEvents.removeAllListeners('sessions:revoked-all');
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyPeerToken).mockResolvedValue(null);
  });

  it('disconnects only the revoked peer\'s inbound sockets', async () => {
    const revoked = peerSocket('a', 'peer-a', 'inst-a');
    const other = peerSocket('b', 'peer-b', 'inst-b');
    sockets = [revoked, other];
    instanceEvents.emit('peer:auth-revoked', { peerId: 'peer-a', instanceId: 'inst-a' });
    await vi.waitFor(() => expect(revoked.disconnect).toHaveBeenCalledWith(true));
    expect(other.disconnect).not.toHaveBeenCalled();
  });

  it('drops a peer socket whose token no longer verifies instead of subscribing it', async () => {
    const stale = peerSocket('stale', 'peer-a', 'inst-a');
    io.connect(stale);
    vi.mocked(verifyPeerToken).mockResolvedValue(null);
    const next = await stale.runEvent('peer:sync:subscribe');
    expect(next).not.toHaveBeenCalled();
    expect(stale.disconnect).toHaveBeenCalledWith(true);
  });

  it('keeps serving a peer socket whose token still verifies', async () => {
    const live = peerSocket('live', 'peer-a', 'inst-a');
    io.connect(live);
    vi.mocked(verifyPeerToken).mockResolvedValue({ id: 'peer-a' });
    const next = await live.runEvent('peer:sync:subscribe');
    expect(next).toHaveBeenCalled();
    expect(live.disconnect).not.toHaveBeenCalled();
  });
});

describe('app:deploy:cancel host control', () => {
  it('blocks a remote password-free caller and allows the existing operator session', async () => {
    const { cancelDeploy } = await import('./appDeployer.js');
    vi.mocked(cancelDeploy).mockReturnValue(true);
    const io = makeIo();
    initSocket(io);

    const socket = makeSocket('deploy-cancel');
    socket.handshake.headers = { 'x-forwarded-for': '192.0.2.10' };
    socket.use = (middleware) => { socket.middleware = middleware; };
    io.connect(socket);

    const payload = { appId: 'example-app' };
    const requestCancel = async (...args) => {
      const acknowledge = vi.fn();
      const next = vi.fn();
      await socket.middleware(['app:deploy:cancel', ...args, acknowledge], next);
      if (next.mock.calls.length) await socket.handlers['app:deploy:cancel'](...args, acknowledge);
      return { next, acknowledge };
    };

    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    const refused = await requestCancel(payload);
    expect(refused.next).not.toHaveBeenCalled();
    expect(refused.acknowledge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ok: false, code: 'HOST_CONTROL_FORBIDDEN',
    }));
    expect(cancelDeploy).not.toHaveBeenCalled();

    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    vi.mocked(verifyRequestSession).mockResolvedValue(true);
    const invalid = await requestCancel();
    expect(invalid.acknowledge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ok: false, code: 'VALIDATION_ERROR',
    }));
    expect(cancelDeploy).not.toHaveBeenCalled();

    const accepted = await requestCancel(payload);
    expect(accepted.next).toHaveBeenCalled();
    expect(accepted.acknowledge).toHaveBeenCalledExactlyOnceWith({ ok: true });
    expect(cancelDeploy).toHaveBeenCalledExactlyOnceWith('example-app');

    vi.mocked(cancelDeploy).mockReturnValueOnce(false);
    const stale = await requestCancel(payload);
    expect(stale.acknowledge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ok: false, code: 'NO_ACTIVE_DEPLOY',
    }));
    expect(socket.emitted.map(([event]) => event)).not.toContain('app:deploy:error');
  });
});

describe('logs:subscribe host-control boundary (#19168)', () => {
  let io;
  const guardedSocket = (id, remote = true) => {
    const socket = makeSocket(id);
    socket.handshake.headers = remote ? { 'x-forwarded-for': '192.0.2.10' } : {};
    socket.use = (fn) => { socket.middleware = fn; };
    socket.runEvent = async (event, payload) => {
      const next = vi.fn();
      await socket.middleware([event, payload], next);
      if (next.mock.calls.length) await socket.handlers[event](payload);
      return next;
    };
    return socket;
  };
  beforeEach(() => {
    io = makeIo();
    initSocket(io);
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(spawnPm2).mockClear();
  });
  it('refuses remote password-free log subscriptions and leaves unsubscribe available', async () => {
    const socket = guardedSocket('remote');
    io.connect(socket);
    const payload = { processName: 'portos-server', lines: 20 };
    const next = await socket.runEvent('logs:subscribe', payload);
    expect(next).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual(['logs:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN', processName: payload.processName })]);
    expect(spawnPm2).not.toHaveBeenCalled();
    expect(await socket.runEvent('logs:unsubscribe', payload)).toHaveBeenCalled();
  });
  it('allows local password-free and authenticated operator subscriptions', async () => {
    const local = guardedSocket('local', false);
    local.data.portosLocalConnection = true;
    io.connect(local);
    expect(await local.runEvent('logs:subscribe', { processName: 'portos-server', lines: 20 })).toHaveBeenCalled();
    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    vi.mocked(verifyRequestSession).mockResolvedValue(true);
    const operator = guardedSocket('operator');
    io.connect(operator);
    expect(await operator.runEvent('logs:subscribe', { processName: 'portos-server', lines: 20 })).toHaveBeenCalled();
    expect(spawnPm2).toHaveBeenCalledTimes(2);
    expect(local.emitted).toContainEqual(['logs:subscribed', expect.objectContaining({ processName: 'portos-server' })]);
    expect(operator.emitted).toContainEqual(['logs:subscribed', expect.objectContaining({ processName: 'portos-server' })]);
  });
});

describe('agent-processes:subscribe host-control boundary (#19170)', () => {
  let io;
  const connectedSocket = ({ local = false, headers = {} } = {}) => {
    const socket = makeSocket();
    socket.data.portosLocalConnection = local;
    socket.handshake.headers = headers;
    socket.use = (fn) => { socket.middleware = fn; };
    socket.runEvent = async (event, payload) => {
      const next = vi.fn();
      await socket.middleware([event, payload], next);
      if (next.mock.calls.length) await socket.handlers[event](payload);
      return next;
    };
    io.connect(socket);
    return socket;
  };

  beforeEach(() => {
    io = makeIo();
    initSocket(io);
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
  });

  it('refuses remote password-free subscriptions before dispatch and permits unsubscribe', async () => {
    const socket = connectedSocket();
    const next = await socket.runEvent('agent-processes:subscribe');
    expect(next).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual(['agent-processes:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN' })]);
    expect(await socket.runEvent('agent-processes:unsubscribe')).toHaveBeenCalled();
  });

  it('dispatches local password-free and authenticated agent sessions', async () => {
    const local = connectedSocket({ local: true });
    expect(await local.runEvent('agent-processes:subscribe')).toHaveBeenCalled();

    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    const headers = { authorization: 'Bearer example-agent-session' };
    vi.mocked(verifyRequestSession).mockImplementation(async (request) => request.headers === headers);
    const agent = connectedSocket({ headers });
    expect(await agent.runEvent('agent-processes:subscribe')).toHaveBeenCalled();
  });
});

describe('processes:subscribe host-control boundary (#19729)', () => {
  let io;
  const connectedSocket = ({ local = false, headers = {} } = {}) => {
    const socket = makeSocket();
    socket.data.portosLocalConnection = local;
    socket.handshake.headers = headers;
    socket.use = (fn) => { socket.middleware = fn; };
    socket.runEvent = async (event) => {
      const next = vi.fn();
      await socket.middleware([event], next);
      if (next.mock.calls.length) await socket.handlers[event]();
      return next;
    };
    io.connect(socket);
    return socket;
  };

  beforeEach(() => {
    io = makeIo();
    initSocket(io);
    processHandlers.register.mockClear();
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
  });

  it('refuses remote password-free subscriptions before starting process sampling', async () => {
    const remote = connectedSocket();
    const next = await remote.runEvent('processes:subscribe');
    expect(next).not.toHaveBeenCalled();
    expect(remote.emitted).toContainEqual(['processes:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN' })]);
    expect(processHandlers.register).toHaveBeenCalledTimes(1);
    expect(remote.handlers['processes:subscribe']).not.toHaveBeenCalled();
  });

  it('allows local operators and authenticated delegated agent sessions', async () => {
    const local = connectedSocket({ local: true });
    expect(await local.runEvent('processes:subscribe')).toHaveBeenCalled();

    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    const headers = { authorization: 'Bearer example-agent-session' };
    vi.mocked(verifyRequestSession).mockImplementation(async (request) => request.headers === headers);
    const agent = connectedSocket({ headers });
    expect(await agent.runEvent('processes:subscribe')).toHaveBeenCalled();
  });
});


describe('Codex account observation host-control boundary (#20300)', () => {
  it('starts sampling only for local or session-authorized subscribers', async () => {
    const io = makeIo();
    initSocket(io);
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    const probe = vi.fn(async () => ({ readiness: null }));
    const observation = observeModelResource('codex-account', probe);
    const checkSubscription = async ({ local = false, headers = {} } = {}) => {
      const socket = makeSocket();
      socket.data.portosLocalConnection = local;
      socket.handshake.headers = headers;
      socket.use = (fn) => { socket.middleware = fn; };
      io.connect(socket);
      const event = 'codex-account:subscribe';
      const next = vi.fn();
      await socket.middleware([event], next);
      if (next.mock.calls.length) {
        socket.handlers[event]();
        await observation.read();
        socket.handlers['codex-account:unsubscribe']();
      }
      return { socket, next };
    };

    const remote = await checkSubscription();
    expect(remote.next).not.toHaveBeenCalled();
    expect(remote.socket.emitted).toContainEqual(['codex-account:subscribe:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN' })]);
    expect(probe).not.toHaveBeenCalled();

    const local = await checkSubscription({ local: true });
    expect(local.next).toHaveBeenCalled();

    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    const headers = { authorization: 'Bearer example-agent-session' };
    vi.mocked(verifyRequestSession).mockImplementation(async (request) => request.headers === headers);
    const agent = await checkSubscription({ headers });
    expect(agent.next).toHaveBeenCalled();
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

describe('voice socket host-control boundary (#19169)', () => {
  const hostEvents = [
    ['voice:call:attach', 'call'],
    ['voice:call:audio', 'call'],
    ['voice:call:hangup', 'call'],
    ['voice:capture:start', 'capture'],
    ['voice:dictation:set', 'voice'],
    ['voice:output:available', 'voice'],
    ['voice:output:claim', 'voice'],
    ['voice:turn', 'turn'],
    ['voice:text', 'text'],
    ['voice:image:attach', 'voice'],
  ];
  let io;
  const connectedSocket = ({ local = false, headers = {} } = {}) => {
    const socket = makeSocket();
    socket.data.portosLocalConnection = local;
    socket.handshake.headers = headers;
    socket.use = (middleware) => { socket.middleware = middleware; };
    io.connect(socket);
    return socket;
  };

  beforeEach(() => {
    io = makeIo();
    initSocket(io);
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
  });

  afterEach(() => {
    authEvents.removeAllListeners('sessions:revoked-all');
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
  });

  const realtimeHostEvents = [
    'voice:realtime:start',
    'voice:realtime:audio',
    'voice:realtime:interrupt',
    'voice:realtime:cut',
  ];

  it.each(hostEvents)('stops %s before dispatch for a remote password-free socket', async (event, stage) => {
    const socket = connectedSocket();
    const next = vi.fn();
    await socket.middleware([event], next);
    expect(next).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual(['voice:error', expect.objectContaining({ stage, code: 'HOST_CONTROL_FORBIDDEN' })]);
  });

  it.each([
    ['voice:turn', { turnId: 'example-turn' }, 'voice:error', { stage: 'turn', turnId: 'example-turn' }],
    ['voice:text', { turnId: 'example-turn' }, 'voice:error', { stage: 'text', turnId: 'example-turn' }],
    ['voice:image:attach', { id: 'example-image' }, 'voice:image', { id: 'example-image', status: 'error' }],
  ])('correlates a refused %s request with its client state', async (event, payload, channel, extras) => {
    const socket = connectedSocket();
    const next = vi.fn();
    await socket.middleware([event, payload], next);
    expect(next).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual([channel, expect.objectContaining({ ...extras, code: 'HOST_CONTROL_FORBIDDEN' })]);
  });

  it.each(realtimeHostEvents)('stops %s before dispatch for a remote password-free socket with voice:realtime:state', async (event) => {
    const socket = connectedSocket();
    const next = vi.fn();
    await socket.middleware([event], next);
    expect(next).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual(['voice:realtime:state', expect.objectContaining({ active: false, code: 'HOST_CONTROL_FORBIDDEN' })]);
  });

  it.each([['local password-free', false], ['delegated operator session', true]])('dispatches host events for a %s socket', async (_kind, authEnabled) => {
    const headers = authEnabled ? { authorization: 'Bearer example-session' } : {};
    vi.mocked(isAuthEnabled).mockResolvedValue(authEnabled);
    vi.mocked(verifyRequestSession).mockImplementation(async (request) => request.headers === headers);
    const socket = connectedSocket({ local: !authEnabled, headers });
    for (const event of [...hostEvents.map(([e]) => e), ...realtimeHostEvents]) {
      const next = vi.fn();
      await socket.middleware([event], next);
      expect(next).toHaveBeenCalledExactlyOnceWith();
    }
    expect(socket.emitted.some(([event]) => event === 'voice:error' || event === 'voice:realtime:state')).toBe(false);
  });

  it('allows owner-scoped cleanup for password-free sockets', async () => {
    const socket = connectedSocket();
    for (const event of ['voice:call:detach', 'voice:capture:stop', 'voice:realtime:stop', 'voice:image:remove']) {
      const next = vi.fn();
      await socket.middleware([event], next);
      expect(next).toHaveBeenCalledExactlyOnceWith();
    }
  });
});

describe('command and CoS stream authorization (#19353, #23138)', () => {
  let io;
  let socket;
  const outputEvent = 'command:example-id:data';
  const output = { data: 'synthetic output', stream: 'stdout' };

  const connectSocket = ({ local = false, authMethod, headers = {} } = {}) => {
    socket = makeSocket();
    socket.data = { portosLocalConnection: local, portosAuthMethod: authMethod };
    socket.handshake.headers = headers;
    socket.disconnect = vi.fn();
    socket.use = (middleware) => { socket.middleware = middleware; };
    io.connect(socket);
  };

  const dispatch = async (event) => {
    const next = vi.fn(() => socket.handlers[event]());
    await socket.middleware([event], next);
    return next;
  };

  beforeEach(() => {
    io = makeIo();
    initSocket(io);
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(null);
  });

  afterEach(() => {
    socket.handlers.disconnect();
    authEvents.removeAllListeners('sessions:revoked-all');
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
  });

  it('refuses a remote password-free command subscriber before it receives output', async () => {
    connectSocket();
    expect(await dispatch('command:subscribe')).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual(['command:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN' })]);
    broadcastToCommandSubscribers(outputEvent, output);
    expect(socket.emitted).not.toContainEqual([outputEvent, output]);
  });

  it.each([
    ['local password-free connection', { local: true }],
    ['operator session', { headers: { cookie: 'portos_session=example-operator-session' }, authMethod: 'session' }],
    ['agent session', { headers: { authorization: 'Bearer example-agent-session' }, authMethod: 'session' }],
  ])('delivers command output to a subscribed %s', async (_name, connection) => {
    if (connection.authMethod === 'session') {
      vi.mocked(isAuthEnabled).mockResolvedValue(true);
      vi.mocked(verifyRequestSession).mockImplementation(async ({ headers }) => headers === connection.headers);
    }
    connectSocket(connection);
    expect(await dispatch('command:subscribe')).toHaveBeenCalledExactlyOnceWith();
    expect(socket.emitted).toContainEqual(['command:subscribed']);
    broadcastToCommandSubscribers(outputEvent, output);
    expect(socket.emitted).toContainEqual([outputEvent, output]);
  });

  it('disconnects an authenticated peer before adding it to the command stream', async () => {
    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    connectSocket({ authMethod: 'peer' });
    expect(await dispatch('command:subscribe')).not.toHaveBeenCalled();
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    broadcastToCommandSubscribers(outputEvent, output);
    expect(socket.emitted).not.toContainEqual([outputEvent, output]);
  });

  it.each([
    { name: 'remote auth-off caller', connection: {}, operator: false, agentOutput: false },
    { name: 'local auth-off operator', connection: { local: true }, operator: true, agentOutput: true },
    { name: 'delegated agent session', connection: { authMethod: 'session', headers: { authorization: 'Bearer example-agent' } }, operator: true, agentOutput: true },
    { name: 'paired peer with auth on', connection: { authMethod: 'peer' }, operator: false, agentOutput: true },
    { name: 'paired peer with auth off', connection: { authMethod: 'peer' }, operator: false, agentOutput: true, authEnabled: false },
    { name: 'unverified relay', connection: { headers: { [PEER_INSTANCE_HEADER.toLowerCase()]: 'example-peer' } }, operator: false, agentOutput: false },
  ])('routes CoS broadcasts according to the authority of a $name', async ({
    connection, operator, agentOutput, authEnabled = Boolean(connection.authMethod),
  }) => {
    vi.mocked(isAuthEnabled).mockResolvedValue(authEnabled);
    vi.mocked(verifyRequestSession).mockImplementation(async ({ headers }) =>
      connection.authMethod === 'session' && headers === connection.headers);
    if (connection.authMethod === 'peer') vi.mocked(verifyPeerToken).mockResolvedValueOnce({ id: 'example-peer' });
    connectSocket(connection);

    const allowed = await dispatch('cos:subscribe');
    const emitCos = (name, payload) => {
      for (const [event, handler] of queueListeners.cos) if (event === name) handler(payload);
    };
    emitCos('memory:created', { id: 'example-memory' });
    emitCos('agent:spawned', { id: 'example-agent', metadata: {} });
    emitCos('agent:output', { agentId: 'example-agent', line: 'example' });
    await Promise.resolve();

    expect(Boolean(allowed.mock.calls.length)).toBe(agentOutput);
    if (!agentOutput) {
      expect(socket.emitted).toContainEqual(['cos:subscribe:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN' })]);
    }
    expect(socket.emitted.some(([event]) => event === 'cos:memory:created')).toBe(operator);
    expect(socket.emitted.some(([event]) => event === 'cos:agent:output')).toBe(agentOutput);
  });

  it('limits password-free peer relays to allowed subscriptions even over a local connection', async () => {
    connectSocket({ local: true, authMethod: 'peer' });
    vi.mocked(verifyPeerToken).mockResolvedValueOnce({ id: 'example-peer' });
    expect(await dispatch('cos:subscribe')).toHaveBeenCalledExactlyOnceWith();
    expect(socket.emitted).toContainEqual(['cos:subscribed']);
    expect(await dispatch('notifications:subscribe')).not.toHaveBeenCalled();
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });
});

describe('fleet-host:subscribe host-control boundary (#21402)', () => {
  let io;
  const connectedSocket = ({ local = false, headers = {} } = {}) => {
    const socket = makeSocket();
    socket.data.portosLocalConnection = local;
    socket.handshake.headers = headers;
    socket.use = (fn) => { socket.middleware = fn; };
    socket.runEvent = async (event) => {
      const next = vi.fn();
      await socket.middleware([event], next);
      return next;
    };
    io.connect(socket);
    return socket;
  };

  beforeEach(() => {
    io = makeIo();
    initSocket(io);
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
  });

  afterEach(() => {
    authEvents.removeAllListeners('sessions:revoked-all');
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
  });

  it('refuses remote password-free fleet-host:subscribe with HOST_CONTROL_FORBIDDEN and leaves unsubscribe open', async () => {
    const remote = connectedSocket();
    const next = await remote.runEvent('fleet-host:subscribe');
    expect(next).not.toHaveBeenCalled();
    expect(remote.emitted).toContainEqual(['fleet-host:subscribe:error', expect.objectContaining({ code: 'HOST_CONTROL_FORBIDDEN' })]);
    expect(await remote.runEvent('fleet-host:unsubscribe')).toHaveBeenCalledExactlyOnceWith();
  });

  it('allows local password-free and authenticated operator fleet-host subscriptions', async () => {
    const local = connectedSocket({ local: true });
    expect(await local.runEvent('fleet-host:subscribe')).toHaveBeenCalledExactlyOnceWith();

    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    const headers = { authorization: 'Bearer example-agent-session' };
    vi.mocked(verifyRequestSession).mockImplementation(async (request) => request.headers === headers);
    const operator = connectedSocket({ headers });
    expect(await operator.runEvent('fleet-host:subscribe')).toHaveBeenCalledExactlyOnceWith();
  });
});
