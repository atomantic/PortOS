/**
 * Integration test for #8386: a peer relay socket (server/services/
 * peerSocketRelay.js) authenticates the handshake with the paired peer
 * token or the legacy Basic password, never a session. Before this fix,
 * `registerAuthHandlers`'s per-event re-check in socket.js disconnected it
 * the moment it emitted `cos:subscribe`, because that check only recognizes
 * a real operator session.
 *
 * Drives a REAL Socket.IO server (socketAuthGate + registerAuthHandlers, the
 * two files this fix touches) and a REAL socket.io-client over a loopback
 * HTTP server, so the handshake and per-event middleware run unmocked.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express from '../../lib/http/index.js';
import { Server } from '../../lib/realtime/server.js';
import { io as ioClient } from '../../lib/realtime/nodeClient.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER } from '../../../lib/portosAuthCore.js';

const { tempRoot, makeProxy, cleanup: cleanupDataRoot } = mockPathsDataRoot({ prefix: 'portos-peer-relay-auth-' });

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makeProxy(actual);
});

// Cheap scrypt params so setPassword()/verifyPassword() don't burn the test
// budget — same override authGate.test.js uses.
vi.mock('../../../lib/portosAuthCore.js', async () => {
  const actual = await vi.importActual('../../../lib/portosAuthCore.js');
  const testParams = { N: 1024, r: 8, p: 1, maxmem: 8 * 1024 * 1024 };
  const hashPassword = (password, salt) =>
    actual.__hashPasswordWithParamsForTests(password, salt, testParams);
  return {
    ...actual,
    hashPassword,
    verifyPasswordAgainst: async (auth, password) => {
      if (!auth?.enabled || !auth.passwordHash || !auth.salt || typeof password !== 'string' || password.length === 0) return false;
      return actual.constantEqual(await hashPassword(password, auth.salt), auth.passwordHash);
    },
  };
});

// Real preview sessions need a headless browser; the gate only needs to know
// whether a refusal tears down the socket's sessions.
const previewSessions = vi.hoisted(() => ({ closeForSocket: vi.fn(async () => {}) }));
vi.mock('../generatedPreview/sessions.js', () => ({
  registerGeneratedPreviewHandlers: vi.fn(),
  closeGeneratedPreviewsForSocket: previewSessions.closeForSocket,
}));

// The live view itself runs; only the browser behind it is a stand-in.
const liveTab = vi.hoisted(() => ({ listeners: new Map(), close: vi.fn(), open: vi.fn(), send: vi.fn(async () => ({})) }));
vi.mock('../browser/cdpClient.js', async () => ({
  ...(await vi.importActual('../browser/cdpClient.js')),
  listCdpPages: async () => [{ id: 'TAB1', type: 'page', url: 'https://example.com/', title: 'Example' }],
  openCdpSession: liveTab.open,
}));

const PEER_ID = 'peer-example-instance';
const PAIR_SECRET = 'p'.repeat(40);
const instanceRegistry = vi.hoisted(() => ({ data: { self: null, peers: [] } }));
vi.mock('../instanceIdentity.js', async () => ({
  ...(await vi.importActual('../instanceIdentity.js')),
  loadData: async () => instanceRegistry.data,
}));

const resetSettings = () => {
  writeFileSync(join(tempRoot, 'settings.json'), '{}\n');
  writeFileSync(join(tempRoot, 'auth-sessions.json'), '{"tokens":[]}\n');
};

let httpServer;
let ioServer;
let port;
let clients = [];
const ATTEMPT_HEADER = 'x-portos-test-handshake';
const attempts = new Map();
const clientAttempts = new WeakMap();

// Never stringify transport errors directly: their request/socket objects can
// contain credentials, URLs and circular references. Keep a bounded projection
// of error evidence, not headers, payloads, stack traces or socket identities.
const errorEvidence = (error, depth = 0) => {
  if (error == null) return undefined;
  if (typeof error === 'string') return error.replace(/https?:\/\/\S+/g, '[url]').slice(0, 240);
  if (typeof error !== 'object' || depth > 2) return undefined;
  const result = {};
  for (const key of ['name', 'message', 'type', 'code', 'status', 'statusText']) {
    if (typeof error[key] === 'string') result[key] = errorEvidence(error[key], depth + 1);
    else if (typeof error[key] === 'number') result[key] = error[key];
  }
  for (const key of ['data', 'description', 'context', 'cause', 'error']) {
    const value = errorEvidence(error[key], depth + 1);
    if (value !== undefined && (typeof value === 'string' || Object.keys(value).length)) result[key] = value;
  }
  return result;
};

const handshakeEvidence = (client, error) => ({
  error: errorEvidence(error),
  ...clientAttempts.get(client),
  client: {
    managerState: client.io._readyState,
    engineState: client.io.engine?.readyState,
    transport: client.io.engine?.transport?.name,
  },
});

const expectAuthenticationRequired = (client, error) => {
  expect(error.data?.code, `handshake evidence: ${JSON.stringify(handshakeEvidence(client, error))}`).toBe('AUTH_REQUIRED');
};
// Host-control handlers the stand-ins below actually reached (#8708).
let reached = [];

// Names the setup phase that stalls. A failure before the server exists (module
// import / password hashing under suite load) otherwise surfaces only as an
// opaque test timeout, which the socket-stage waiters below cannot name (#8484).
// The deadline sits inside the unchanged 30s test budget.
const STAGE_DEADLINE_MS = 25_000;
const stage = (name, work) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`setup stage "${name}" exceeded ${STAGE_DEADLINE_MS}ms`)), STAGE_DEADLINE_MS);
  Promise.resolve(work).then(resolve, reject).finally(() => clearTimeout(timer));
});

const setInstancePassword = async () => {
  const auth = await stage('import auth.js', import('../auth.js'));
  await stage('set instance password', auth.setPassword({ newPassword: 'instance-secret' }));
  return auth;
};

const startServer = async (engineOptions = {}, app) => {
  const { socketAuthGate } = await stage('import authGate.js', import('../authGate.js'));
  const { __testing } = await stage('import socket.js', import('../socket.js'));
  const { registerModelObservationSocket } = await import('../modelObservation.js');
  const { registerBrowserLiveHandlers } = await import('../browser/liveView.js');
  httpServer = createServer(app);
  ioServer = new Server(httpServer, engineOptions);
  ioServer.engine.on('connection_error', (error) => {
    const attempt = attempts.get(error.req?.headers[ATTEMPT_HEADER]);
    if (attempt) attempt.engineError = errorEvidence(error);
  });
  ioServer.engine.on('connection', (socket) => {
    const attempt = attempts.get(socket.request.headers[ATTEMPT_HEADER]);
    if (attempt) attempt.engineConnected = true;
  });
  ioServer.use((socket, next) => {
    const attempt = attempts.get(socket.handshake.headers[ATTEMPT_HEADER]);
    if (attempt) attempt.authEntered = true;
    return socketAuthGate(socket, (error) => {
      if (attempt) {
        attempt.authCompleted = true;
        attempt.authError = errorEvidence(error);
      }
      next(error);
    });
  });
  ioServer.on('connection', (socket) => {
    __testing.registerAuthHandlers(socket, ioServer);
    __testing.registerSubscriptionHandlers(socket, ioServer);
    registerModelObservationSocket(socket);
    registerBrowserLiveHandlers(socket);
    // Stand-in for a host-control-shaped event (server/sockets/shell.js);
    // never actually reached by a peer-authenticated socket once the auth
    // middleware above disconnects it first.
    socket.on('shell:list', () => socket.emit('shell:sessions', { sessions: [] }));
    // Stand-ins for the host-control handlers (server/sockets/shell.js,
    // iterm.js, apps.js): record that the handler ran, which the gate must
    // prevent for a caller without host-control authority.
    socket.on('shell:start', (options) => {
      reached.push(['shell:start', options?.initialCommand]);
      socket.emit('shell:started', { sessionId: 'example-session' });
    });
    socket.on('iterm:input', () => reached.push(['iterm:input']));
    socket.on('app:update', () => reached.push(['app:update']));
    socket.on('detect:start', () => { reached.push(['detect:start']); socket.emit('detect:complete', { success: true }); });
    // Stand-in for socket.js's error:recover, which queues a recovery agent (#8716).
    socket.on('error:recover', () => reached.push(['error:recover']));
    // Stand-ins for generated-preview handlers: open/seek/playback/command run
    // a headless browser and ffmpeg; close only stops work.
    for (const action of ['open', 'seek', 'playback', 'command', 'close']) {
      socket.on(`generated-preview:${action}`, () => {
        reached.push([`generated-preview:${action}`]);
        socket.emit('test:preview-reached', { action });
      });
    }
  });
  // Bind in the same address family the test clients dial.
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  port = httpServer.address().port;
};

const stopServer = async () => {
  for (const client of clients) client.close();
  clients = [];
  reached = [];
  previewSessions.closeForSocket.mockClear();
  // Tolerate partial setup (a stage failed before the server existed) so the
  // teardown error does not mask the original failure.
  if (ioServer) await new Promise((resolve) => ioServer.close(resolve));
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  ioServer = undefined;
  httpServer = undefined;
  attempts.clear();
};

const connectClient = (extraHeaders) => {
  const attemptId = String(attempts.size + 1);
  const attempt = { engineConnected: false, authEntered: false, authCompleted: false };
  attempts.set(attemptId, attempt);
  const client = ioClient(`http://127.0.0.1:${port}`, {
    reconnection: false,
    timeout: 2000,
    transports: ['websocket'],
    extraHeaders: { ...extraHeaders, [ATTEMPT_HEADER]: attemptId },
  });
  clientAttempts.set(client, attempt);
  clients.push(client);
  return client;
};

afterAll(() => {
  cleanupDataRoot();
});

// Resolves on `event`; rejects with the stage name and reason if the socket
// fails the handshake (connect_error) or drops (disconnect) while we wait, so a
// transport failure under suite load surfaces as a named stage instead of an
// opaque 30s test timeout (#8484). Waiters for those events themselves opt out.
const waitFor = (emitter, event) => new Promise((resolve, reject) => {
  const cleanup = () => {
    emitter.off(event, onEvent);
    emitter.off('connect_error', onConnectError);
    emitter.off('disconnect', onDisconnect);
  };
  const onEvent = (value) => { cleanup(); resolve(value); };
  const onConnectError = (err) => { cleanup(); reject(new Error(`awaiting "${event}": handshake evidence: ${JSON.stringify(handshakeEvidence(emitter, err))}`)); };
  const onDisconnect = (reason) => { cleanup(); reject(new Error(`awaiting "${event}": socket disconnected (${reason})`)); };
  emitter.on(event, onEvent);
  if (event !== 'connect_error') emitter.on('connect_error', onConnectError);
  if (event !== 'disconnect') emitter.on('disconnect', onDisconnect);
});

// socket.js pulls in nearly the whole server graph. Measured under CPU
// contention, that cold import alone took ~7.5s on the first test (later
// tests hit the transform cache in ~0.2s), so under full-suite load it ate the
// per-test 30s budget before any socket work began (#8484). Pay it once in a
// hook with its own budget so each test's budget covers only the socket exchange.
beforeAll(async () => {
  await import('../authGate.js');
  await import('../socket.js');
}, 120_000);

describe('peer socket relay stays connected through cos:subscribe on a password-gated peer (#8386)', () => {
  beforeEach(async () => {
    vi.resetModules();
    resetSettings();
    instanceRegistry.data = { self: null, peers: [] };
  });

  afterEach(async () => {
    await stopServer();
  });

  it('a peer-token-authenticated socket survives cos:subscribe but is disconnected by a shell:* event', async () => {
    await setInstancePassword();
    instanceRegistry.data.peers = [{ id: 'peer-record', name: 'Example Peer', instanceId: PEER_ID, enabled: true, syncSecret: PAIR_SECRET }];
    const { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } = await stage('import peerHttpClient.js', import('../../lib/peer/peerHttpClient.js'));

    await startServer();
    const client = connectClient({
      [PEER_INSTANCE_HEADER]: PEER_ID,
      [PEER_AUTH_HEADER]: derivePeerAuthToken(PAIR_SECRET, PEER_ID),
    });

    await waitFor(client, 'connect');
    const subscribed = waitFor(client, 'cos:subscribed');
    client.emit('cos:subscribe');
    await subscribed;
    expect(client.connected).toBe(true);

    const disconnected = waitFor(client, 'disconnect');
    client.emit('shell:list');
    await disconnected;
    expect(client.connected).toBe(false);
  });

  it('peer relay socket may subscribe but any other event still disconnects', async () => {
    await setInstancePassword();
    instanceRegistry.data.peers = [{ id: 'peer-record', name: 'Example Peer', instanceId: PEER_ID, enabled: true, syncSecret: PAIR_SECRET }];
    const { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } = await stage('import peerHttpClient.js', import('../../lib/peer/peerHttpClient.js'));

    await startServer();
    const client = connectClient({
      [PEER_INSTANCE_HEADER]: PEER_ID,
      [PEER_AUTH_HEADER]: derivePeerAuthToken(PAIR_SECRET, PEER_ID),
    });
    const available = waitFor(client, 'peer:sync:available');
    await waitFor(client, 'connect');
    expect(await available).toEqual({ v: 1 });

    const subscribed = waitFor(client, 'peer:sync:subscribed');
    client.emit('peer:sync:subscribe');
    await subscribed;
    const [serverSocket] = await ioServer.in('peer-sync').fetchSockets();
    expect(serverSocket.data.peerSyncInstanceId).toBe(PEER_ID);
    expect(client.connected).toBe(true);

    // A relay may listen, never push: an inbound sync frame is not on the allowlist.
    const disconnected = waitFor(client, 'disconnect');
    client.emit('peer:sync:event', { v: 1 });
    await disconnected;
    expect(client.connected).toBe(false);
  });

  it('a peer-token-authenticated socket is disconnected by command:subscribe, so it never joins the command-output audience (#12019)', async () => {
    await setInstancePassword();
    instanceRegistry.data.peers = [{ id: 'peer-record', name: 'Example Peer', instanceId: PEER_ID, enabled: true, syncSecret: PAIR_SECRET }];
    const { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } = await stage('import peerHttpClient.js', import('../../lib/peer/peerHttpClient.js'));

    await startServer();
    const client = connectClient({
      [PEER_INSTANCE_HEADER]: PEER_ID,
      [PEER_AUTH_HEADER]: derivePeerAuthToken(PAIR_SECRET, PEER_ID),
    });

    await waitFor(client, 'connect');
    const subscribedAck = vi.fn();
    client.on('command:subscribed', subscribedAck);
    const disconnected = waitFor(client, 'disconnect');
    client.emit('command:subscribe');
    await disconnected;
    expect(client.connected).toBe(false);
    expect(subscribedAck).not.toHaveBeenCalled();
  });

  it('a Basic-authenticated socket also survives cos:subscribe but is disconnected by a shell:* event', async () => {
    await setInstancePassword();

    await startServer();
    const client = connectClient({
      Authorization: `Basic ${Buffer.from(':instance-secret').toString('base64')}`,
    });

    await waitFor(client, 'connect');
    const subscribed = waitFor(client, 'cos:subscribed');
    client.emit('cos:subscribe');
    await subscribed;
    expect(client.connected).toBe(true);

    const disconnected = waitFor(client, 'disconnect');
    client.emit('shell:list');
    await disconnected;
    expect(client.connected).toBe(false);
  });

  it('an unauthenticated socket is rejected at the handshake', async () => {
    await setInstancePassword();

    await startServer();
    const client = connectClient({});
    const err = await waitFor(client, 'connect_error');
    expectAuthenticationRequired(client, err);
    expect(handshakeEvidence(client, err)).toMatchObject({
      engineConnected: true,
      authEntered: true,
      authCompleted: true,
      authError: { data: { code: 'AUTH_REQUIRED' } },
    });
  });

  it('reports a real transport refusal separately from an authentication rejection (#13370)', async () => {
    await setInstancePassword();
    // Controlled Engine.IO refusal, not a reproduction of the original
    // load-sensitive incident. It proves a transport failure cannot satisfy
    // the auth assertion and preserves evidence of the boundary it reached.
    await startServer({ allowRequest: (_request, callback) => callback(null, false) });
    const client = connectClient({ Authorization: 'Bearer synthetic-diagnostic-secret' });
    const error = await waitFor(client, 'connect_error');
    expect(handshakeEvidence(client, error)).toMatchObject({
      error: { message: 'websocket error', description: { message: 'Unexpected server response: 400' } },
      engineConnected: false,
      authEntered: false,
      authCompleted: false,
      engineError: { code: 4, message: 'Forbidden' },
    });
    expect(() => expectAuthenticationRequired(client, error)).toThrow(/handshake evidence:.*Unexpected server response: 400.*"authEntered":false/);
    expect(JSON.stringify(handshakeEvidence(client, error))).not.toContain('synthetic-diagnostic-secret');
  });

  it('revokes subscribed sockets by session ID and label while preserving other subscribers', async () => {
    const auth = await import('../auth.js');
    const firstRevocation = once(auth.authEvents, 'sessions:revoked-all');
    const operator = await auth.setPassword({ newPassword: 'instance-secret' });
    await firstRevocation;
    const browser = await auth.createSession();
    const agents = await Promise.all([auth.createSession({ label: 'agent' }), auth.createSession({ label: 'agent' })]);
    instanceRegistry.data.peers = [{ id: 'peer-record', name: 'Example Peer', instanceId: PEER_ID, enabled: true, syncSecret: PAIR_SECRET }];

    const { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } = await import('../../lib/peer/peerHttpClient.js');
    const { authGate, hostControlRouteGate } = await import('../authGate.js');
    const { default: authRoutes } = await import('../../routes/auth.js');
    const { broadcastToCommandSubscribers, __testing } = await import('../socket.js');
    const app = express();
    app.use(authGate, hostControlRouteGate);
    app.use('/api/auth', authRoutes);
    await startServer({}, app);
    __testing.registerAuthRevocationHandler(ioServer);

    const subscribe = async (headers, topic = 'command') => {
      const client = connectClient(headers);
      await waitFor(client, 'connect');
      const subscribed = waitFor(client, `${topic}:subscribed`);
      client.emit(`${topic}:subscribe`);
      await subscribed;
      return client;
    };
    const bearer = (session) => ({ Authorization: `Bearer ${session.token}` });
    const [kept, revokedBrowser, secondTab, ...agentClients] = await Promise.all([
      subscribe(bearer(operator)),
      subscribe({ cookie: `portos_auth=${browser.token}` }),
      subscribe({ cookie: `portos_auth=${browser.token}` }),
      ...agents.map((agent) => subscribe(bearer(agent))),
    ]);
    const peer = await subscribe({
      [PEER_INSTANCE_HEADER]: PEER_ID,
      [PEER_AUTH_HEADER]: derivePeerAuthToken(PAIR_SECRET, PEER_ID),
    }, 'cos');

    const expectDelivery = async (subscribers, data) => {
      const event = 'command:example-id:data';
      const deliveries = subscribers.map((client) => waitFor(client, event));
      broadcastToCommandSubscribers(event, { data, stream: 'stdout' });
      expect(await Promise.all(deliveries)).toEqual(subscribers.map(() => ({ data, stream: 'stdout' })));
    };
    const revoke = async (path, clientsToDisconnect, result) => {
      const ids = clientsToDisconnect.map((client) => client.id);
      const disconnects = clientsToDisconnect.map((client) => waitFor(client, 'disconnect'));
      const response = await fetch(`http://127.0.0.1:${port}/api/auth/sessions${path}`, {
        method: 'DELETE',
        headers: bearer(operator),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(result);
      for (const id of ids) expect(ioServer.sockets.sockets.has(id)).toBe(false);
      expect(await Promise.all(disconnects)).toEqual(ids.map(() => 'io server disconnect'));
    };

    await expectDelivery([kept, revokedBrowser, secondTab, ...agentClients], 'before revocation');
    await revoke(`/${browser.id}`, [revokedBrowser, secondTab], { ok: true });
    await expectDelivery([kept, ...agentClients], 'after ID revocation');
    await revoke('?label=agent', agentClients, { ok: true, revoked: 2 });
    await expectDelivery([kept], 'after label revocation');
    const peerSubscribed = waitFor(peer, 'cos:subscribed');
    peer.emit('cos:subscribe');
    await peerSubscribed;
  });
});

describe('host-control socket events need operator authority (#8708)', () => {
  const REMOTE_VIA_DEV_PROXY = { [DEV_PROXY_CLIENT_ADDRESS_HEADER]: '192.0.2.10' };

  beforeEach(async () => {
    vi.resetModules();
    resetSettings();
    instanceRegistry.data = { self: null, peers: [] };
  });

  afterEach(async () => {
    await stopServer();
  });

  it('auth off: a remote caller is refused every host-control event and runs nothing', async () => {
    await startServer();
    const client = connectClient(REMOTE_VIA_DEV_PROXY);
    await waitFor(client, 'connect');

    const shellRefused = waitFor(client, 'shell:error');
    client.emit('shell:start', { initialCommand: 'echo example' });
    expect(await shellRefused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });

    const itermRefused = waitFor(client, 'iterm:error');
    client.emit('iterm:input', { id: 'example-iterm', data: 'ls\r' });
    expect(await itermRefused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN', id: 'example-iterm' });

    const updateRefused = waitFor(client, 'app:update:error');
    client.emit('app:update', { appId: 'example-app' });
    expect(await updateRefused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN', appId: 'example-app' });

    const recoverRefused = waitFor(client, 'error:recover:error');
    client.emit('error:recover', { code: 'EXAMPLE_ERROR' });
    expect(await recoverRefused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });

    const detectionRefused = waitFor(client, 'detect:complete');
    client.emit('detect:start', { path: '/example/project' });
    expect(await detectionRefused).toMatchObject({ success: false, code: 'HOST_CONTROL_FORBIDDEN' });

    const readinessRefused = waitFor(client, 'readiness:subscribe:error');
    client.emit('readiness:subscribe');
    expect(await readinessRefused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });

    const voiceRefused = waitFor(client, 'voice-readiness:subscribe:error');
    client.emit('voice-readiness:subscribe');
    expect(await voiceRefused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });

    const fleetHostRefused = waitFor(client, 'fleet-host:subscribe:error');
    client.emit('fleet-host:subscribe');
    expect(await fleetHostRefused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });

    const cosRefused = waitFor(client, 'cos:subscribe:error');
    client.emit('cos:subscribe');
    expect(await cosRefused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });

    // Host probes (browser CDP/PM2, Eidoverse peer fan-out) and private
    // activity streams (#23736).
    for (const topic of ['browser', 'eidoverse-travel', 'loops', 'notifications', 'instances', 'errors']) {
      const refused = waitFor(client, `${topic}:subscribe:error`);
      client.emit(`${topic}:subscribe`);
      expect(await refused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
    }

    // Other read-only subscriptions stay open after the host-control refusals.
    const subscribed = waitFor(client, 'code-animation:subscribed');
    client.emit('code-animation:subscribe');
    await subscribed;
    expect(client.connected).toBe(true);
    expect(reached).toEqual([]);
  });

  it('auth off: a local caller keeps the activity subscriptions', async () => {
    await startServer();
    const client = connectClient({});
    await waitFor(client, 'connect');
    for (const topic of ['loops', 'notifications', 'instances', 'errors']) {
      const subscribed = waitFor(client, `${topic}:subscribed`);
      client.emit(`${topic}:subscribe`);
      await subscribed;
    }
    expect(client.connected).toBe(true);
  });

  it('operator broadcasts reach local and authenticated operators, never remote password-free sockets or peers (#23736)', async () => {
    instanceRegistry.data.peers = [{ id: 'peer-record', instanceId: PEER_ID, enabled: true, syncSecret: PAIR_SECRET }];
    const { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } = await import('../../lib/peer/peerHttpClient.js');
    const { emitToOperatorsOn } = await import('../socketIo.js');
    await startServer();

    const connectRecording = async (headers) => {
      const client = connectClient(headers);
      const received = [];
      client.on('example:operator', (payload) => received.push(payload));
      await waitFor(client, 'connect');
      return { client, received };
    };
    // Delivery is ordered per socket, so a marker sent after the broadcast
    // proves every earlier frame has arrived.
    const broadcast = async (recipients, payload) => {
      emitToOperatorsOn(ioServer, 'example:operator', payload);
      await Promise.all(recipients.map(({ client }) => {
        const marker = waitFor(client, 'example:marker');
        ioServer.sockets.sockets.get(client.id).emit('example:marker');
        return marker;
      }));
    };

    const local = await connectRecording({});
    const remote = await connectRecording(REMOTE_VIA_DEV_PROXY);
    const peer = await connectRecording({
      ...REMOTE_VIA_DEV_PROXY,
      [PEER_INSTANCE_HEADER]: PEER_ID,
      [PEER_AUTH_HEADER]: derivePeerAuthToken(PAIR_SECRET, PEER_ID),
    });
    await broadcast([local, remote, peer], { mode: 'password-free' });
    expect(local.received).toEqual([{ mode: 'password-free' }]);
    expect(remote.received).toEqual([]);
    expect(peer.received).toEqual([]);

    // With a password set, a remote browser session and a delegated
    // PORTOS_API_TOKEN session are operators; a Basic relay is not.
    const auth = await import('../auth.js');
    const { token } = await auth.setPassword({ newPassword: 'instance-secret' });
    const { resolveAgentApiEnv } = await import('../agent/agentApiAuth.js');
    const { PORTOS_API_TOKEN } = await resolveAgentApiEnv();
    const session = await connectRecording({ cookie: `portos_auth=${token}`, ...REMOTE_VIA_DEV_PROXY });
    const agent = await connectRecording({ Authorization: `Bearer ${PORTOS_API_TOKEN}`, ...REMOTE_VIA_DEV_PROXY });
    const basic = await connectRecording({ Authorization: `Basic ${Buffer.from(':instance-secret').toString('base64')}` });
    await broadcast([session, agent, basic], { mode: 'password' });
    expect(session.received).toEqual([{ mode: 'password' }]);
    expect(agent.received).toEqual([{ mode: 'password' }]);
    expect(basic.received).toEqual([]);
  });

  it('auth off: a paired relay keeps its scoped CoS subscription', async () => {
    instanceRegistry.data.peers = [{ id: 'peer-record', instanceId: PEER_ID, enabled: true, syncSecret: PAIR_SECRET }];
    const { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } = await import('../../lib/peer/peerHttpClient.js');

    await startServer();
    const client = connectClient({
      ...REMOTE_VIA_DEV_PROXY,
      [PEER_INSTANCE_HEADER]: PEER_ID,
      [PEER_AUTH_HEADER]: derivePeerAuthToken(PAIR_SECRET, PEER_ID),
    });
    await waitFor(client, 'connect');
    const subscribed = waitFor(client, 'cos:subscribed');
    client.emit('cos:subscribe');
    await subscribed;
    expect(client.connected).toBe(true);
  });

  it('auth off: a local caller can subscribe to voice readiness', async () => {
    await startServer();
    const { observeModelResource, invalidateModelObservation } = await import('../modelObservation.js');
    const probe = vi.fn(async () => ({ enabled: true }));
    const resource = observeModelResource('voice-readiness', probe);
    const client = connectClient({});
    await waitFor(client, 'connect');
    client.emit('voice-readiness:subscribe');
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    await resource.read();
    const changed = waitFor(client, 'voice-readiness:changed');
    probe.mockResolvedValueOnce({ enabled: false });
    invalidateModelObservation('voice-readiness');
    await changed;
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('auth off: a remote caller is refused every generated-preview action except close', async () => {
    await startServer();
    const client = connectClient(REMOTE_VIA_DEV_PROXY);
    await waitFor(client, 'connect');
    const requestId = '11111111-1111-4111-8111-111111111111';
    const sessionId = '22222222-2222-4222-8222-222222222222';

    for (const action of ['open', 'seek', 'playback', 'command']) {
      const refused = waitFor(client, 'generated-preview:error');
      client.emit(`generated-preview:${action}`, { requestId, sessionId });
      expect(await refused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN', requestId, sessionId });
    }
    expect(reached).toEqual([]);
    // Each refusal tore down whatever this socket still had open.
    expect(previewSessions.closeForSocket).toHaveBeenCalledTimes(4);
    expect(previewSessions.closeForSocket).toHaveBeenCalledWith(expect.any(String));

    // Close is allowed through so the client can always release its own session.
    previewSessions.closeForSocket.mockClear();
    const closed = waitFor(client, 'test:preview-reached');
    client.emit('generated-preview:close', { requestId, sessionId });
    expect(await closed).toEqual({ action: 'close' });
    expect(reached).toEqual([['generated-preview:close']]);
    expect(previewSessions.closeForSocket).not.toHaveBeenCalled();
    expect(client.connected).toBe(true);
  });

  it.each([
    ['local', {}],
    ['local through the dev proxy', { [DEV_PROXY_CLIENT_ADDRESS_HEADER]: '::ffff:127.0.0.1' }],
  ])('auth off: a %s caller keeps generated-preview', async (_label, headers) => {
    await startServer();
    const client = connectClient(headers);
    await waitFor(client, 'connect');
    for (const action of ['open', 'seek', 'playback', 'command']) {
      const reachedEvent = waitFor(client, 'test:preview-reached');
      client.emit(`generated-preview:${action}`, {});
      expect(await reachedEvent).toEqual({ action });
    }
    expect(previewSessions.closeForSocket).not.toHaveBeenCalled();
  });

  it('auth off: a local caller, direct or through the dev proxy, keeps the shell', async () => {
    await startServer();
    for (const headers of [{}, { [DEV_PROXY_CLIENT_ADDRESS_HEADER]: '::ffff:127.0.0.1' }]) {
      const client = connectClient(headers);
      await waitFor(client, 'connect');
      const started = waitFor(client, 'shell:started');
      client.emit('shell:start', { initialCommand: 'echo example' });
      await started;
    }
    expect(reached).toEqual([['shell:start', 'echo example'], ['shell:start', 'echo example']]);
  });

  it.each(['session', 'delegated agent'])('auth on: a %s socket keeps the shell; a remote connection does not change that', async (authority) => {
    const auth = await stage('import auth.js', import('../auth.js'));
    const { token } = await stage('set instance password', auth.setPassword({ newPassword: 'instance-secret' }));
    let headers = { cookie: `portos_auth=${token}` };
    if (authority === 'delegated agent') {
      const { resolveAgentApiEnv } = await stage('import agentApiAuth.js', import('../agent/agentApiAuth.js'));
      const { PORTOS_API_TOKEN } = await stage('resolve delegated agent token', resolveAgentApiEnv());
      headers = { Authorization: `Bearer ${PORTOS_API_TOKEN}` };
    }
    await startServer();
    const client = connectClient({ ...headers, ...REMOTE_VIA_DEV_PROXY });
    await waitFor(client, 'connect');
    const started = waitFor(client, 'shell:started');
    client.emit('shell:start', {});
    await started;
    const previewed = waitFor(client, 'test:preview-reached');
    client.emit('generated-preview:open', {});
    expect(await previewed).toEqual({ action: 'open' });
    expect(reached).toEqual([['shell:start', undefined], ['generated-preview:open']]);
  });

  describe('live browser view', () => {
    const viewId = '33333333-3333-4333-8333-333333333333';
    const sendFrame = () => liveTab.listeners.get('Page.screencastFrame')({ data: 'QUJD', metadata: { deviceWidth: 1280, deviceHeight: 800, offsetTop: 0 }, sessionId: 1 });
    const openLive = async (headers) => {
      const client = connectClient(headers);
      await waitFor(client, 'connect');
      const attached = waitFor(client, 'browser-live:state');
      client.emit('browser-live:open', { viewId, targetId: 'TAB1' });
      await attached;
      const frame = waitFor(client, 'browser-live:frame');
      sendFrame();
      expect(await frame).toMatchObject({ viewId, data: 'QUJD' });
      return client;
    };

    beforeEach(() => {
      liveTab.listeners.clear();
      liveTab.close.mockReset();
      liveTab.send.mockClear();
      liveTab.open.mockReset().mockImplementation(async () => ({
        send: liveTab.send, on: (method, fn) => liveTab.listeners.set(method, fn), onClose: () => {}, close: liveTab.close,
      }));
    });

    it('auth off: a remote caller is refused and never reaches the browser; a local one gets frames', async () => {
      await startServer();
      const remote = connectClient(REMOTE_VIA_DEV_PROXY);
      await waitFor(remote, 'connect');
      const refused = waitFor(remote, 'browser-live:error');
      remote.emit('browser-live:open', { viewId, targetId: 'TAB1' });
      expect(await refused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN', viewId });
      expect(liveTab.open).not.toHaveBeenCalled();
      await openLive({});
    });

    it('auth off: only a local caller can control the tab it watches', async () => {
      const controlId = '44444444-4444-4444-8444-444444444444';
      const text = { viewId, controlId, seq: 1, events: [{ type: 'text', text: 'hello' }] };
      await startServer();
      const remote = connectClient(REMOTE_VIA_DEV_PROXY);
      await waitFor(remote, 'connect');
      for (const [event, payload] of [
        ['take-control', { viewId, takeover: true }], ['input', text], ['navigate', { viewId, controlId, action: 'reload' }],
      ]) {
        const refused = waitFor(remote, 'browser-live:error');
        remote.emit(`browser-live:${event}`, payload);
        expect(await refused).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN', viewId });
      }
      const local = await openLive({});
      const granted = new Promise((resolve) => { local.on('browser-live:control', (control) => { if (control.holder === 'you') resolve(control); }); });
      local.emit('browser-live:take-control', { viewId, takeover: false });
      const done = waitFor(local, 'browser-live:input-done');
      local.emit('browser-live:input', { ...text, controlId: (await granted).controlId });
      expect(await done).toMatchObject({ seq: 1, answered: true });
      expect(liveTab.send.mock.calls.filter(([method]) => method.startsWith('Input.'))).toEqual([['Input.insertText', { text: 'hello' }]]);
    });

    it('auth on: a Basic-authenticated relay is disconnected before it reaches the browser', async () => {
      await setInstancePassword();
      await startServer();
      const client = connectClient({ Authorization: `Basic ${Buffer.from(':instance-secret').toString('base64')}` });
      await waitFor(client, 'connect');
      const disconnected = waitFor(client, 'disconnect');
      client.emit('browser-live:open', { viewId, targetId: 'TAB1' });
      await disconnected;
      expect(liveTab.open).not.toHaveBeenCalled();
    });

    it('auth on: revoking the session ends the open view', async () => {
      const auth = await stage('import auth.js', import('../auth.js'));
      const { token } = await stage('set instance password', auth.setPassword({ newPassword: 'instance-secret' }));
      await startServer();
      const { __testing } = await import('../socket.js');
      __testing.registerAuthRevocationHandler(ioServer);
      const client = await openLive({ cookie: `portos_auth=${token}`, ...REMOTE_VIA_DEV_PROXY });
      const disconnected = waitFor(client, 'disconnect');
      await auth.revokeAllSessions();
      await disconnected;
      expect(liveTab.close).toHaveBeenCalledTimes(1);
    });

    it('auth on: a session that stopped being valid gets no further frame, without sending an event itself', async () => {
      const auth = await stage('import auth.js', import('../auth.js'));
      const { token } = await stage('set instance password', auth.setPassword({ newPassword: 'instance-secret' }));
      await startServer();
      const client = await openLive({ cookie: `portos_auth=${token}` });
      // The next frame proves the first one was acknowledged, so nothing else holds back the one after it.
      const second = waitFor(client, 'browser-live:frame');
      sendFrame();
      client.emit('browser-live:ack', { viewId, seq: 1 });
      await second;
      client.emit('browser-live:ack', { viewId, seq: 2 });
      await vi.waitFor(() => expect(liveTab.send.mock.calls.filter(([method]) => method === 'Page.screencastFrameAck')).toHaveLength(2));
      const frames = vi.fn();
      client.on('browser-live:frame', frames);
      // No revocation handler is wired here, so the session goes invalid as silently as an expiry.
      await auth.revokeSession(token);
      const closed = waitFor(client, 'browser-live:closed');
      sendFrame();
      expect(await closed).toEqual({ viewId, reason: 'forbidden' });
      expect(frames).not.toHaveBeenCalled();
      expect(liveTab.close).toHaveBeenCalledTimes(1);
    });
  });

  it('preserves detection for local callers and authenticated remote operators', async () => {
    await startServer();
    const local = connectClient({});
    await waitFor(local, 'connect');
    let completed = waitFor(local, 'detect:complete');
    local.emit('detect:start', { path: '/example/project' });
    expect(await completed).toEqual({ success: true });
    const auth = await import('../auth.js');
    const { token } = await auth.setPassword({ newPassword: 'instance-secret' });
    const operator = connectClient({ Authorization: `Bearer ${token}`, ...REMOTE_VIA_DEV_PROXY });
    await waitFor(operator, 'connect');
    completed = waitFor(operator, 'detect:complete');
    operator.emit('detect:start', { path: '/example/project' });
    expect(await completed).toEqual({ success: true });
    expect(reached).toEqual([['detect:start'], ['detect:start']]);
  });

  it('auth on: a Basic-authenticated relay socket never reaches a host-control handler', async () => {
    await setInstancePassword();
    await startServer();
    const client = connectClient({ Authorization: `Basic ${Buffer.from(':instance-secret').toString('base64')}` });
    await waitFor(client, 'connect');
    const disconnected = waitFor(client, 'disconnect');
    client.emit('shell:start', { initialCommand: 'echo example' });
    await disconnected;
    expect(reached).toEqual([]);

    const previewClient = connectClient({ Authorization: `Basic ${Buffer.from(':instance-secret').toString('base64')}` });
    await waitFor(previewClient, 'connect');
    const previewDisconnected = waitFor(previewClient, 'disconnect');
    previewClient.emit('generated-preview:open', {});
    await previewDisconnected;
    expect(reached).toEqual([]);
  });
});
