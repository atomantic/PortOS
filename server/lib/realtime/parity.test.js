import http from 'node:http';
import net from 'node:net';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Server as OwnedServer } from './server.js';
import { io as ownedIo, Manager as OwnedManager } from './nodeClient.js';
import { buildClientBundle } from './clientBundle.js';

// Parity matrix for #20744: {owned Node client, owned browser bundle} ×
// {websocket, polling, polling → websocket upgrade} against the owned server,
// over real loopback sockets. The expected observations were recorded from
// socket.io 4.8.4 × socket.io-client 4.8.4 before those packages were removed:
// PR #20747 ran this same file with the libraries as two more implementations
// ({socket.io-client, owned Node, owned browser} × {socket.io, owned}, 260/260
// green, 211/260 failing against no-op stubs), which is the evidence that
// owned code and older peers still on the libraries interoperate
// (docs/DEPS.md). A changed expectation here is a wire-compatibility change.
// The owned browser bundle runs on Node's global fetch and WebSocket, the
// same code path a browser takes.

const SERVERS = {
  owned: (httpServer, opts) => new OwnedServer(httpServer, opts),
};

let browserClient;
const loadBrowserClient = () => {
  const root = {};
  // The served classic script publishes `io` on its root object.
  new Function('self', buildClientBundle())(root);
  return root.io;
};

const CLIENTS = {
  owned: { io: (...args) => ownedIo(...args), Manager: OwnedManager, binary: 'Buffer', headersOnWebSocket: true },
  'owned-browser': { io: (...args) => browserClient(...args), Manager: null, binary: 'ArrayBuffer', headersOnWebSocket: false },
};

const TRANSPORTS = {
  websocket: ['websocket'],
  polling: ['polling'],
  upgrade: ['polling', 'websocket'],
};

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()();
    } catch {
      // best-effort teardown
    }
  }
});

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const once = (emitter, event, timeoutMs = 3000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`timed out waiting for '${event}'`)), timeoutMs);
  emitter.once(event, (...args) => {
    clearTimeout(timer);
    resolve(args);
  });
});

const until = async (predicate, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await delay(5);
  }
};

const startServer = async (kind, opts = {}, setup = () => {}) => {
  const httpServer = http.createServer();
  const io = SERVERS[kind](httpServer, opts);
  const serverSockets = [];
  io.on('connection', (socket) => serverSockets.push(socket));
  setup(io, httpServer);
  await new Promise((resolve) => { httpServer.listen(0, '127.0.0.1', resolve); });
  const { port } = httpServer.address();
  cleanups.push(async () => {
    httpServer.closeAllConnections();
    await Promise.race([io.close(), delay(500)]);
  });
  return { io, httpServer, port, url: `http://127.0.0.1:${port}`, serverSockets };
};

const connectClient = (clientKind, url, transportKey, opts = {}) => {
  const socket = CLIENTS[clientKind].io(url, { forceNew: true, transports: TRANSPORTS[transportKey], reconnection: false, ...opts });
  cleanups.push(() => {
    socket.disconnect();
    socket.io.engine?.close();
  });
  return socket;
};

const transportName = (serverSocket) => serverSocket.conn.transport.name;

// Wait for the connection, and for the upgrade cell, for both ends to be on
// the WebSocket transport so later messages cross the upgraded connection.
const connected = async (client, server, transportKey, index = 0) => {
  if (!client.connected) await once(client, 'connect');
  await until(() => server.serverSockets[index]);
  if (transportKey === 'upgrade') {
    await until(() => transportName(server.serverSockets[index]) === 'websocket' && client.io.engine.transport.name === 'websocket');
  }
  return server.serverSockets[index];
};

const bytesOf = (value) => (value instanceof ArrayBuffer ? [...new Uint8Array(value)] : [...value]);
const kindOf = (value) => (Buffer.isBuffer(value) ? 'Buffer' : value?.constructor?.name);

// A TCP relay that can stop forwarding in both directions, so each end's
// heartbeat watchdog sees silence without either side closing.
const startFreezableProxy = async (targetPort) => {
  let frozen = false;
  const pairs = new Set();
  const proxy = net.createServer((inbound) => {
    const outbound = net.connect(targetPort, '127.0.0.1');
    pairs.add([inbound, outbound]);
    inbound.on('data', (chunk) => { if (!frozen) outbound.write(chunk); });
    outbound.on('data', (chunk) => { if (!frozen) inbound.write(chunk); });
    const end = () => {
      inbound.destroy();
      outbound.destroy();
    };
    inbound.on('error', end);
    outbound.on('error', end);
    inbound.on('close', () => { if (!frozen) outbound.destroy(); });
    outbound.on('close', () => { if (!frozen) inbound.destroy(); });
  });
  await new Promise((resolve) => { proxy.listen(0, '127.0.0.1', resolve); });
  cleanups.push(() => {
    for (const [a, b] of pairs) {
      a.destroy();
      b.destroy();
    }
    proxy.close();
  });
  return { port: proxy.address().port, freeze: () => { frozen = true; } };
};

beforeAll(() => {
  browserClient = loadBrowserClient();
});

const cells = [];
for (const clientKind of Object.keys(CLIENTS)) {
  for (const serverKind of Object.keys(SERVERS)) {
    for (const transportKey of Object.keys(TRANSPORTS)) cells.push([clientKind, serverKind, transportKey]);
  }
}

describe.each(cells)('client %s × server %s × %s', (clientKind, serverKind, transportKey) => {
  const client = CLIENTS[clientKind];
  const initialTransport = transportKey === 'websocket' ? 'websocket' : 'polling';
  const finalTransport = transportKey === 'polling' ? 'polling' : 'websocket';

  it('handshake carries auth, query, headers and the loopback address', async () => {
    const server = await startServer(serverKind);
    const socket = connectClient(clientKind, server.url, transportKey, {
      auth: { token: 'parity-token' },
      query: { q: 'v' },
      extraHeaders: { 'x-parity': 'yes' },
    });
    const serverSocket = await connected(socket, server, transportKey);
    const { handshake } = serverSocket;
    const headerVisible = initialTransport === 'polling' || client.headersOnWebSocket;
    expect({
      connected: socket.connected,
      sameId: socket.id === serverSocket.id,
      idLength: socket.id.length,
      engineIdDiffers: serverSocket.conn.id !== serverSocket.id,
      auth: handshake.auth,
      query: { q: handshake.query.q, EIO: handshake.query.EIO, transport: handshake.query.transport },
      header: handshake.headers['x-parity'],
      loopback: /^(::ffff:)?127\.0\.0\.1$/.test(handshake.address),
      secure: handshake.secure,
      url: handshake.url.startsWith('/socket.io/?'),
      request: serverSocket.request instanceof http.IncomingMessage,
      transports: [transportName(serverSocket), socket.io.engine.transport.name],
    }).toEqual({
      connected: true,
      sameId: true,
      idLength: 20,
      engineIdDiffers: true,
      auth: { token: 'parity-token' },
      query: { q: 'v', EIO: '4', transport: initialTransport },
      header: headerVisible ? 'yes' : undefined,
      loopback: true,
      secure: false,
      url: true,
      request: true,
      transports: [finalTransport, finalTransport],
    });
  });

  it('allowRequest refusal surfaces as connect_error and never opens a session', async () => {
    const connections = [];
    const server = await startServer(serverKind, { allowRequest: (_req, cb) => cb(null, false) }, (io) => {
      io.engine.on('connection', (conn) => connections.push(conn));
    });
    const socket = connectClient(clientKind, server.url, transportKey);
    const [err] = await once(socket, 'connect_error');
    expect({
      message: err.message,
      status: initialTransport === 'polling' ? err.description : 'n/a',
      connections: connections.length,
      connected: socket.connected,
    }).toEqual({
      message: initialTransport === 'polling' ? 'xhr poll error' : 'websocket error',
      status: initialTransport === 'polling' ? 403 : 'n/a',
      connections: 0,
      connected: false,
    });
  });

  it('engine middleware runs on every request and can refuse a later one', async () => {
    const calls = [];
    let refuseSessionRequests = false;
    const server = await startServer(serverKind, {}, (io) => {
      io.engine.use((req, _res, next) => {
        const hasSid = new URL(req.url, 'http://x').searchParams.has('sid');
        calls.push(hasSid);
        if (refuseSessionRequests && hasSid) next(new Error('refused'));
        else next();
      });
      io.on('connection', (s) => s.on('ping-me', (cb) => cb('pong')));
    });
    const socket = connectClient(clientKind, server.url, transportKey);
    await connected(socket, server, transportKey);
    const sawHandshake = calls[0] === false;
    const sawSessionRequest = calls.some(Boolean);
    refuseSessionRequests = true;
    const outcome = await new Promise((resolve) => {
      socket.once('disconnect', (reason) => resolve({ disconnected: reason }));
      socket.emit('ping-me', (answer) => resolve({ answer }));
    });
    expect({ sawHandshake, sawSessionRequest, outcome }).toEqual({
      sawHandshake: true,
      sawSessionRequest: transportKey !== 'websocket',
      outcome: transportKey === 'polling' ? { disconnected: 'transport error' } : { answer: 'pong' },
    });
  });

  it('io.use refusal delivers err.message and err.data to connect_error and stops reconnecting', async () => {
    const server = await startServer(serverKind, {}, (io) => {
      io.use((_socket, next) => {
        const err = new Error('auth required');
        err.data = { code: 'AUTH_REQUIRED' };
        next(err);
      });
    });
    const socket = connectClient(clientKind, server.url, transportKey, { reconnection: true, reconnectionDelay: 10 });
    const [err] = await once(socket, 'connect_error');
    await delay(60);
    expect({ message: err.message, data: err.data, connected: socket.connected, active: socket.active, sockets: server.serverSockets.length })
      .toEqual({ message: 'auth required', data: { code: 'AUTH_REQUIRED' }, connected: false, active: false, sockets: 0 });
  });

  it('namespaces share one connection and stay isolated', async () => {
    const server = await startServer(serverKind, {}, (io) => {
      io.on('connection', (s) => s.on('hello', () => s.emit('where', 'root')));
      io.of('/other').on('connection', (s) => s.on('hello', () => s.emit('where', 'other')));
    });
    const root = connectClient(clientKind, server.url, transportKey);
    await connected(root, server, transportKey);
    // Manager.socket() auto-connects the new namespace on the open manager.
    const other = root.io.socket('/other');
    await once(other, 'connect');
    const seen = [];
    root.on('where', (value) => seen.push(['root', value]));
    root.on('broadcast', (value) => seen.push(['root', value]));
    other.on('where', (value) => seen.push(['other', value]));
    other.on('broadcast', (value) => seen.push(['other', value]));
    root.emit('hello');
    await until(() => seen.length === 1);
    other.emit('hello');
    await until(() => seen.length === 2);
    server.io.emit('broadcast', 'to-root');
    server.io.of('/other').emit('broadcast', 'to-other');
    await until(() => seen.length === 4);
    const otherServerSocket = [...server.io.of('/other').sockets.values()][0];
    expect({
      seen: seen.sort(),
      sharedManager: root.io === other.io,
      sharedConnection: otherServerSocket.conn.id === server.serverSockets[0].conn.id,
      namespace: otherServerSocket.nsp.name,
    }).toEqual({
      seen: [['other', 'other'], ['other', 'to-other'], ['root', 'root'], ['root', 'to-root']],
      sharedManager: true,
      sharedConnection: true,
      namespace: '/other',
    });
  });

  it('rooms broadcast, exclude, fetch and leave', async () => {
    const server = await startServer(serverKind, {}, (io) => {
      io.on('connection', (s) => {
        s.on('join', (room, cb) => {
          s.join(room);
          cb([...s.rooms].filter((r) => r !== s.id));
        });
        s.on('leave', (room, cb) => {
          s.leave(room);
          cb([...s.rooms].filter((r) => r !== s.id));
        });
      });
    });
    const a = connectClient(clientKind, server.url, transportKey);
    await connected(a, server, transportKey, 0);
    const b = connectClient(clientKind, server.url, transportKey);
    await connected(b, server, transportKey, 1);
    const received = [];
    a.on('msg', (value) => received.push(`a:${value}`));
    b.on('msg', (value) => received.push(`b:${value}`));
    const ask = (socket, event, room) => new Promise((resolve) => { socket.emit(event, room, resolve); });
    const roomsAfterJoin = await ask(a, 'join', 'r1');
    await ask(b, 'join', 'r2');
    const inRoom = (await server.io.in('r1').fetchSockets()).map((s) => s.id);
    server.io.to('r1').emit('msg', 1);
    server.io.except('r1').emit('msg', 2);
    server.io.except('r1').except('r2').emit('msg', 3);
    server.io.to(['r1', 'r2']).emit('msg', 4);
    await until(() => received.length === 4);
    const roomsAfterLeave = await ask(a, 'leave', 'r1');
    server.io.to('r1').emit('msg', 5);
    server.io.emit('msg', 6);
    await until(() => received.length === 6);
    expect({ roomsAfterJoin, roomsAfterLeave, inRoom: inRoom[0] === a.id && inRoom.length === 1, received: received.sort() }).toEqual({
      roomsAfterJoin: ['r1'],
      roomsAfterLeave: [],
      inRoom: true,
      received: ['a:1', 'a:4', 'a:6', 'b:2', 'b:4', 'b:6'],
    });
  });

  it('acknowledges in both directions and times out unanswered acks', async () => {
    let serverResults;
    const server = await startServer(serverKind, {}, (io) => {
      io.on('connection', (s) => {
        s.on('add', (x, y, cb) => cb(x + y));
        s.on('noreply', () => {});
        s.on('volatile-ask', (payload, cb) => cb({ echoed: payload }));
        s.on('start', () => {
          const results = {};
          s.emit('ask', 'question', (answer) => {
            results.answer = answer;
            s.timeout(40).emit('ignore', (err) => {
              results.timeout = err?.message;
              s.timeout(500).emit('ask', 'again', (err2, answer2) => {
                results.withTimeout = [err2, answer2];
                serverResults = results;
              });
            });
          });
        });
      });
    });
    const socket = connectClient(clientKind, server.url, transportKey);
    await connected(socket, server, transportKey);
    socket.on('ask', (question, cb) => cb(`answer:${question}`));
    socket.on('ignore', () => {});
    const sum = await new Promise((resolve) => { socket.emit('add', 2, 3, resolve); });
    const timedOut = await new Promise((resolve) => { socket.timeout(40).emit('noreply', (err, value) => resolve([err?.message, value])); });
    const volatileAck = await new Promise((resolve) => { socket.volatile.timeout(500).emit('volatile-ask', 'p', (err, value) => resolve([err, value])); });
    socket.emit('start');
    await until(() => serverResults);
    expect({ sum, timedOut, volatileAck, serverResults }).toEqual({
      sum: 5,
      timedOut: ['operation has timed out', undefined],
      volatileAck: [null, { echoed: 'p' }],
      serverResults: { answer: 'answer:question', timeout: 'operation has timed out', withTimeout: [null, 'answer:again'] },
    });
  });

  // socket.io-client 4.8.4 calls an onAny listener with the event name, then
  // the event's arguments (manual-update-recovery.html depends on it).
  it('onAny sees every incoming event with its name and arguments', async () => {
    const server = await startServer(serverKind, {}, (io) => {
      io.on('connection', (s) => s.on('start', () => {
        s.emit('first', 1, { two: 2 });
        s.emit('second');
      }));
    });
    const socket = connectClient(clientKind, server.url, transportKey);
    await connected(socket, server, transportKey);
    const seen = [];
    const listener = (...args) => seen.push(args);
    socket.onAny(listener);
    socket.emit('start');
    await until(() => seen.length === 2);
    socket.offAny(listener);
    expect({ seen, listeners: socket.listenersAny() }).toEqual({ seen: [['first', 1, { two: 2 }], ['second']], listeners: [] });
  });

  it('nested binary payloads keep their bytes in both directions', async () => {
    let serverView;
    const server = await startServer(serverKind, {}, (io) => {
      io.on('connection', (s) => {
        s.on('upload', (payload, cb) => {
          serverView = {
            u8: [kindOf(payload.u8), bytesOf(payload.u8)],
            ab: [kindOf(payload.ab), bytesOf(payload.ab)],
            buf: [kindOf(payload.buf), bytesOf(payload.buf)],
            deep: [kindOf(payload.nested[0].deep), bytesOf(payload.nested[0].deep)],
            text: payload.text,
          };
          cb({ back: Buffer.from([9, 8]), list: [new Uint8Array([1])], text: 'ok' });
          s.emit('raw', Buffer.from([7, 7, 7]));
        });
      });
    });
    const socket = connectClient(clientKind, server.url, transportKey);
    await connected(socket, server, transportKey);
    const rawPromise = once(socket, 'raw');
    const reply = await new Promise((resolve) => {
      socket.emit('upload', {
        u8: new Uint8Array([1, 2, 3]),
        ab: new Uint8Array([4, 5]).buffer,
        buf: Buffer.from([6]),
        nested: [{ deep: new Uint8Array([250, 0, 127]) }],
        text: 'mixed',
      }, resolve);
    });
    const [raw] = await rawPromise;
    expect({
      serverView,
      reply: { back: [kindOf(reply.back), bytesOf(reply.back)], list: [kindOf(reply.list[0]), bytesOf(reply.list[0])], text: reply.text },
      raw: [kindOf(raw), bytesOf(raw)],
    }).toEqual({
      serverView: {
        u8: ['Buffer', [1, 2, 3]],
        ab: ['Buffer', [4, 5]],
        buf: ['Buffer', [6]],
        deep: ['Buffer', [250, 0, 127]],
        text: 'mixed',
      },
      reply: { back: [client.binary, [9, 8]], list: [client.binary, [1]], text: 'ok' },
      raw: [client.binary, [7, 7, 7]],
    });
  });

  // socket.io-client drops a volatile emit only while the engine's transport
  // is not writable (e.g. still opening). After a disconnect the closed
  // transport still reads writable, so volatile emits are buffered too.
  it('buffers emits until connected and drops volatile ones while the transport cannot write', async () => {
    const received = [];
    const server = await startServer(serverKind, {}, (io) => {
      io.on('connection', (s) => {
        s.on('n', (value) => received.push(`n:${value}`));
        s.on('v', (value) => received.push(`v:${value}`));
      });
    });
    const socket = connectClient(clientKind, server.url, transportKey, { reconnection: true, reconnectionDelay: 20, reconnectionDelayMax: 20, randomizationFactor: 0 });
    socket.volatile.emit('v', 'opening');
    socket.emit('n', 'opening');
    const first = await connected(socket, server, transportKey);
    await until(() => received.length >= 1);
    let reason;
    let serverReason;
    first.on('disconnect', (r) => { serverReason = r; });
    socket.once('disconnect', (r) => {
      reason = r;
      socket.volatile.emit('v', 'down');
      socket.emit('n', 'down');
    });
    first.conn.close();
    await until(() => server.serverSockets.length === 2);
    await until(() => received.length >= 3);
    await delay(30);
    expect({ reason, serverReason, received, reconnected: socket.connected }).toEqual({
      reason: 'transport close',
      serverReason: 'forced close',
      received: ['n:opening', 'v:down', 'n:down'],
      reconnected: true,
    });
  });

  it('a message over maxHttpBufferSize closes the connection', async () => {
    let serverReason;
    const server = await startServer(serverKind, { maxHttpBufferSize: 1000 }, (io) => {
      io.on('connection', (s) => s.on('disconnect', (r) => { serverReason = r; }));
    });
    const socket = connectClient(clientKind, server.url, transportKey);
    await connected(socket, server, transportKey);
    const closed = once(socket, 'disconnect');
    socket.emit('big', 'x'.repeat(5000));
    const [reason] = await closed;
    await until(() => serverReason);
    expect({ reason, serverReason }).toEqual(transportKey === 'polling'
      ? { reason: 'transport error', serverReason: 'transport close' }
      : { reason: 'transport close', serverReason: 'transport error' });
  });

  it('both ends detect a silent peer with the heartbeat', async () => {
    let serverReason;
    const server = await startServer(serverKind, { pingInterval: 100, pingTimeout: 200 }, (io) => {
      io.on('connection', (s) => s.on('disconnect', (r) => { serverReason = r; }));
    });
    const proxy = await startFreezableProxy(server.port);
    const socket = connectClient(clientKind, `http://127.0.0.1:${proxy.port}`, transportKey);
    await connected(socket, server, transportKey);
    const closed = once(socket, 'disconnect');
    proxy.freeze();
    const [reason] = await closed;
    await until(() => serverReason);
    expect({ reason, serverReason }).toEqual({ reason: 'ping timeout', serverReason: 'ping timeout' });
  });

  it('reports server- and client-initiated disconnect reasons', async () => {
    const serverReasons = [];
    const server = await startServer(serverKind, {}, (io) => {
      io.on('connection', (s) => s.on('disconnect', (r) => serverReasons.push(r)));
    });
    const observe = async (index, act) => {
      const socket = connectClient(clientKind, server.url, transportKey);
      const serverSocket = await connected(socket, server, transportKey, index);
      const closed = once(socket, 'disconnect');
      act(socket, serverSocket);
      const [reason] = await closed;
      await until(() => serverReasons.length === index + 1);
      return [reason, serverReasons[index], socket.active, socket.id];
    };
    const namespaceDisconnect = await observe(0, (_c, s) => s.disconnect());
    const closeDisconnect = await observe(1, (_c, s) => s.disconnect(true));
    const allDisconnect = await observe(2, () => server.io.disconnectSockets(true));
    const clientDisconnect = await observe(3, (c) => c.disconnect());
    expect({ namespaceDisconnect, closeDisconnect, allDisconnect, clientDisconnect }).toEqual({
      namespaceDisconnect: ['io server disconnect', 'server namespace disconnect', false, undefined],
      closeDisconnect: ['io server disconnect', 'server namespace disconnect', false, undefined],
      allDisconnect: ['io server disconnect', 'server namespace disconnect', false, undefined],
      clientDisconnect: ['io client disconnect', 'client namespace disconnect', false, undefined],
    });
  });

  it('closing the server disconnects its clients', async () => {
    let serverReason;
    const server = await startServer(serverKind, {}, (io) => {
      io.on('connection', (s) => s.on('disconnect', (r) => { serverReason = r; }));
    });
    const socket = connectClient(clientKind, server.url, transportKey);
    const serverSocket = await connected(socket, server, transportKey);
    // With polling, close while a poll is parked so the close packet has a
    // response to ride on (otherwise the next poll meets a closed listener).
    await until(() => serverSocket.conn.transport.writable);
    const closed = once(socket, 'disconnect');
    const closing = server.io.close();
    const [reason] = await closed;
    server.httpServer.closeAllConnections();
    await closing;
    expect({ reason, serverReason }).toEqual({ reason: 'transport close', serverReason: 'server shutting down' });
  });
});

describe.each(Object.keys(CLIENTS))('client %s reconnection', (clientKind) => {
  it('backs off min(delay * 2^n ± jitter, delayMax) with Math.random', () => {
    const { Manager } = CLIENTS[clientKind];
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.3);
    const io = Manager
      ? new Manager('http://127.0.0.1:9', { autoConnect: false, reconnectionDelay: 20, reconnectionDelayMax: 100 })
      : CLIENTS[clientKind].io('http://127.0.0.1:9', { autoConnect: false, forceNew: true, reconnectionDelay: 20, reconnectionDelayMax: 100 }).io;
    const delays = [0, 1, 2, 3, 4].map(() => io.backoff.duration());
    random.mockRestore();
    expect(delays).toEqual([23, 46, 92, 100, 100]);
  });

  it('multiplexes namespaces on one Manager unless the namespace is already open', () => {
    const url = 'http://127.0.0.1:9';
    const opts = { autoConnect: false };
    const root = CLIENTS[clientKind].io(url, opts);
    const other = CLIENTS[clientKind].io(`${url}/other`, opts);
    const again = CLIENTS[clientKind].io(url, opts);
    const separate = CLIENTS[clientKind].io(`${url}/other`, { ...opts, multiplex: false });
    expect({
      shared: root.io === other.io,
      reopened: again.io !== root.io,
      separate: separate.io !== other.io,
      namespaces: [root.nsp, other.nsp],
      idBeforeConnect: root.id,
    }).toEqual({ shared: true, reopened: true, separate: true, namespaces: ['/', '/other'], idBeforeConnect: undefined });
  });

  it('gives up after reconnectionAttempts with reconnect_failed', async () => {
    const closed = net.createServer();
    await new Promise((resolve) => { closed.listen(0, '127.0.0.1', resolve); });
    const { port } = closed.address();
    await new Promise((resolve) => { closed.close(resolve); });
    const socket = CLIENTS[clientKind].io(`http://127.0.0.1:${port}`, {
      forceNew: true,
      transports: ['websocket'],
      reconnectionAttempts: 3,
      reconnectionDelay: 5,
      reconnectionDelayMax: 5,
      randomizationFactor: 0,
    });
    cleanups.push(() => socket.disconnect());
    const attempts = [];
    let errors = 0;
    socket.on('connect_error', () => { errors++; });
    socket.io.on('reconnect_attempt', (n) => attempts.push(n));
    await once(socket.io, 'reconnect_failed');
    expect({ attempts, errors }).toEqual({ attempts: [1, 2, 3], errors: 4 });
  });

  it('connect() reuses one reconnection attempt during backoff', async () => {
    const server = await startServer('owned');
    const socket = CLIENTS[clientKind].io(server.url, {
      forceNew: true,
      transports: ['websocket'],
      reconnectionDelay: 150,
      reconnectionDelayMax: 150,
      randomizationFactor: 0,
    });
    cleanups.push(() => socket.disconnect());
    await connected(socket, server, 'websocket');
    const attempts = [];
    socket.io.on('reconnect_attempt', (n) => attempts.push(n));
    const closedOnce = once(socket, 'disconnect');
    server.serverSockets[0].conn.close();
    await closedOnce;
    const engineBefore = socket.io.engine;
    const reopened = once(socket, 'connect');
    socket.connect();
    const engineAfter = socket.io.engine;
    socket.connect();
    expect(socket.io.engine).toBe(engineAfter);
    expect(engineAfter).not.toBe(engineBefore);
    await reopened;
    expect(attempts).toEqual([1]);
  });
});

// --- HTTP and wire behavior of each server, independent of any client ---

const request = (port, { method = 'GET', path, headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { text += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
  });
  req.on('error', reject);
  req.end(body);
});

const corsOf = (headers) => ({
  origin: headers['access-control-allow-origin'],
  credentials: headers['access-control-allow-credentials'],
  methods: headers['access-control-allow-methods'],
});

// Write a raw HTTP upgrade and collect whatever comes back until the peer
// closes, or `waitMs` passes with the socket still open.
const rawUpgrade = (port, path, waitMs) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1');
  let data = '';
  let settled = false;
  const finish = (closed) => {
    if (settled) return;
    settled = true;
    socket.destroy();
    resolve({ data, closed });
  };
  socket.on('data', (chunk) => { data += chunk; });
  socket.on('close', () => finish(true));
  socket.on('error', () => finish(true));
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
  setTimeout(() => finish(false), waitMs);
});

const POLL = '/socket.io/?EIO=4&transport=polling';

describe.each(Object.keys(SERVERS))('server %s over HTTP', (serverKind) => {
  it('answers the polling handshake with the Engine.IO v4 open packet', async () => {
    const { port } = await startServer(serverKind);
    const res = await request(port, { path: POLL });
    const open = JSON.parse(res.body.slice(1));
    expect({
      status: res.status,
      type: res.headers['content-type'],
      cache: res.headers['cache-control'],
      prefix: res.body[0],
      sidLength: open.sid.length,
      rest: { upgrades: open.upgrades, pingInterval: open.pingInterval, pingTimeout: open.pingTimeout, maxPayload: open.maxPayload },
    }).toEqual({
      status: 200,
      type: 'text/plain; charset=UTF-8',
      cache: 'no-store',
      prefix: '0',
      sidLength: 20,
      rest: { upgrades: ['websocket'], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 },
    });
  });

  it('refuses bad requests with engine.io error codes', async () => {
    const { port } = await startServer(serverKind, {
      allowRequest: (req, cb) => cb(null, req.headers['x-refuse'] !== '1'),
    }, (io) => {
      io.engine.use((req, _res, next) => next(req.headers['x-fail'] ? new Error('middleware') : undefined));
    });
    const outcomes = await Promise.all([
      request(port, { path: POLL, headers: { 'x-refuse': '1' } }),
      request(port, { path: '/socket.io/?EIO=4&transport=carrier-pigeon' }),
      request(port, { path: `${POLL}&sid=not-a-session` }),
      request(port, { method: 'POST', path: POLL, body: '40' }),
      request(port, { path: '/socket.io/?EIO=3&transport=polling' }),
      request(port, { path: '/socket.io/?EIO=4&transport=websocket' }),
      request(port, { path: POLL, headers: { 'x-fail': '1' } }),
    ]);
    expect(outcomes.map(({ status, headers, body }) => [status, headers['content-type'], body])).toEqual([
      [403, 'application/json', '{"code":4,"message":"Forbidden"}'],
      [400, 'application/json', '{"code":0,"message":"Transport unknown"}'],
      [400, 'application/json', '{"code":1,"message":"Session ID unknown"}'],
      [400, 'application/json', '{"code":2,"message":"Bad handshake method"}'],
      [400, 'application/json', '{"code":5,"message":"Unsupported protocol version"}'],
      [400, 'application/json', '{"code":3,"message":"Bad request"}'],
      [400, 'application/json', '{"code":3,"message":"Bad request"}'],
    ]);
  });

  it('writes 400 and closes a refused WebSocket upgrade', async () => {
    const { port } = await startServer(serverKind, { allowRequest: (_req, cb) => cb(null, false) });
    const { data, closed } = await rawUpgrade(port, '/socket.io/?EIO=4&transport=websocket', 1000);
    expect({ statusLine: data.split('\r\n')[0], body: data.split('\r\n\r\n')[1], closed })
      .toEqual({ statusLine: 'HTTP/1.1 400 Bad Request', body: 'Forbidden', closed: true });
  });

  it('reflects CORS for admitted handshakes, sessions and preflights', async () => {
    const good = 'http://good.example';
    const bad = 'http://bad.example';
    const { port } = await startServer(serverKind, {
      cors: { origin: true, credentials: true },
      allowRequest: (req, cb) => cb(null, req.headers.origin !== bad),
    });
    const admitted = await request(port, { path: POLL, headers: { origin: good } });
    const { sid } = JSON.parse(admitted.body.slice(1));
    const session = await request(port, { method: 'POST', path: `${POLL}&sid=${sid}`, headers: { origin: good, 'content-type': 'text/plain;charset=UTF-8' }, body: '40' });
    const preflight = await request(port, { method: 'OPTIONS', path: POLL, headers: { origin: good, 'access-control-request-method': 'POST' } });
    const refused = await request(port, { path: POLL, headers: { origin: bad } });
    const refusedPreflight = await request(port, { method: 'OPTIONS', path: POLL, headers: { origin: bad, 'access-control-request-method': 'POST' } });
    const vary = admitted.headers.vary;
    // engine.io's `cors` middleware ran before admission and so also reflected
    // CORS on refusals (403 with the origin; a refused preflight got 204); the
    // owned server adds CORS only once a request is admitted.
    expect({
      admitted: [admitted.status, corsOf(admitted.headers), vary],
      session: [session.status, session.body, corsOf(session.headers)],
      preflight: [preflight.status, corsOf(preflight.headers)],
      refused: [refused.status, corsOf(refused.headers).origin],
      refusedPreflight: [refusedPreflight.status, corsOf(refusedPreflight.headers).origin],
    }).toEqual({
      admitted: [200, { origin: good, credentials: 'true', methods: undefined }, 'Origin'],
      session: [200, 'ok', { origin: good, credentials: 'true', methods: undefined }],
      preflight: [204, { origin: good, credentials: 'true', methods: 'GET,HEAD,PUT,PATCH,POST,DELETE' }],
      refused: [403, undefined],
      refusedPreflight: [403, undefined],
    });
  });

  it('leaves foreign upgrades alone with destroyUpgrade: false and ends them otherwise', async () => {
    const keep = await startServer(serverKind, { destroyUpgrade: false, destroyUpgradeTimeout: 20 }, (_io, httpServer) => {
      httpServer.on('upgrade', (req, socket) => {
        if (req.url === '/other') setTimeout(() => socket.end('HTTP/1.1 418 Teapot\r\nConnection: close\r\n\r\n'), 80);
      });
    });
    const destroy = await startServer(serverKind, { destroyUpgradeTimeout: 20 });
    const kept = await rawUpgrade(keep.port, '/other', 1000);
    const ended = await rawUpgrade(destroy.port, '/other', 1000);
    expect({ kept: [kept.data.split('\r\n')[0], kept.closed], ended: [ended.data, ended.closed] })
      .toEqual({ kept: ['HTTP/1.1 418 Teapot', true], ended: ['', true] });
  });

  it('serves the browser client bundle unless serveClient is false', async () => {
    const served = await startServer(serverKind);
    const off = await startServer(serverKind, { serveClient: false });
    const script = await request(served.port, { path: '/socket.io/socket.io.js' });
    const cached = await request(served.port, { path: '/socket.io/socket.io.js', headers: { 'if-none-match': script.headers.etag } });
    const missing = await request(off.port, { path: '/socket.io/socket.io.js' });
    expect({
      script: [script.status, script.headers['content-type'], script.headers['cache-control'], typeof script.headers.etag],
      cached: cached.status,
      missing: [missing.status, missing.body],
    }).toEqual({
      script: [200, 'application/javascript; charset=utf-8', 'public, max-age=0', 'string'],
      cached: 304,
      missing: [400, '{"code":0,"message":"Transport unknown"}'],
    });
  });

  it('closes a session on malformed packets without disturbing the server', async () => {
    const reasons = [];
    const server = await startServer(serverKind, {}, (io) => {
      io.on('connection', (s) => s.on('disconnect', (r) => reasons.push(r)));
    });
    const { WebSocket } = await import('ws');
    const attempt = (frames) => new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/socket.io/?EIO=4&transport=websocket`);
      const seen = [];
      ws.on('message', (data, isBinary) => {
        const text = isBinary ? '<binary>' : data.toString();
        seen.push(text);
        if (text.startsWith('0{')) ws.send('40');
        if (text.startsWith('40{')) frames.forEach((frame) => ws.send(frame));
      });
      ws.on('close', () => resolve(seen.filter((frame) => !frame.startsWith('0{') && !frame.startsWith('40{'))));
      ws.on('error', () => {});
      setTimeout(() => {
        ws.terminate();
        resolve(['still-open']);
      }, 2000);
    });
    const cases = {
      unknownEngineType: ['9'],
      unparsableEvent: ['42["open'],
      reservedEvent: ['42["disconnect"]'],
      badAttachmentIndex: ['451-["e",{"_placeholder":true,"num":3}]', Buffer.from([1])],
      tooManyAttachments: ['4511-["e"]'],
      binaryWithoutHeader: [Buffer.from([1, 2])],
      textDuringReconstruction: ['452-["e",{"_placeholder":true,"num":0},{"_placeholder":true,"num":1}]', Buffer.from([1]), '42["x"]'],
      unknownNamespace: ['42/nowhere,["e"]'],
    };
    const outcomes = {};
    for (const [name, frames] of Object.entries(cases)) outcomes[name] = await attempt(frames);
    await until(() => reasons.length === Object.keys(cases).length);
    const healthy = await request(server.port, { path: POLL });
    expect({ outcomes, reasons, healthy: healthy.status }).toEqual({
      outcomes: Object.fromEntries(Object.keys(cases).map((name) => [name, []])),
      reasons: ['parse error', ...Array(Object.keys(cases).length - 1).fill('forced close')],
      healthy: 200,
    });
  });
});
