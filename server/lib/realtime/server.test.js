import { once } from 'node:events';
import http from 'node:http';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Server } from './server.js';
import { io } from './nodeClient.js';

// Owned-server contracts beyond wire parity (parity.test.js): failure
// isolation, multi-listener attach and the hooks other PortOS modules read.

const cleanups = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()();
});

const listen = async (httpServer) => {
  await new Promise((resolve) => { httpServer.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${httpServer.address().port}`;
};

const start = async (opts) => {
  const httpServer = http.createServer();
  const ioServer = new Server(httpServer, opts);
  const url = await listen(httpServer);
  cleanups.push(async () => {
    httpServer.closeAllConnections();
    await ioServer.close();
  });
  return { httpServer, ioServer, url };
};

const client = (url, opts = {}) => {
  const socket = io(url, { forceNew: true, transports: ['websocket'], reconnection: false, ...opts });
  cleanups.push(() => socket.disconnect());
  return socket;
};

const next = (emitter, event) => new Promise((resolve) => { emitter.once(event, (...args) => resolve(args)); });

describe('owned realtime server', () => {
  it('logs a throwing or rejecting handler instead of crashing, and keeps serving', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ioServer, url } = await start();
    ioServer.on('connection', (socket) => {
      socket.on('boom', () => { throw new Error('handler bug'); });
      socket.on('reject', async () => { throw new Error('async bug'); });
      socket.on('echo', (value, ack) => ack(value));
    });
    const socket = client(url);
    await next(socket, 'connect');
    socket.emit('boom');
    socket.emit('reject');
    const [echoed] = await new Promise((resolve) => { socket.emit('echo', 'still-here', (...args) => resolve(args)); });
    expect(echoed).toBe('still-here');
    expect(errors.mock.calls.map(([line]) => line)).toEqual([
      "❌ realtime socket 'boom' listener threw: handler bug",
      "❌ realtime socket 'reject' listener rejected: async bug",
    ]);
  });

  it('refuses the connection when an io.use middleware throws or rejects', async () => {
    const { ioServer, url } = await start();
    ioServer.use(async () => { throw Object.assign(new Error('gate failed'), { data: { code: 'GATE' } }); });
    const socket = client(url);
    const [err] = await next(socket, 'connect_error');
    expect({ message: err.message, data: err.data }).toEqual({ message: 'gate failed', data: { code: 'GATE' } });
  });

  it.each([
    ['binary data', Buffer.from([1])],
    ['a binary event header', '451-["sample",{"_placeholder":true,"num":0}]'],
    ['an ordinary event', '42["sample"]'],
    ['a disconnect', '41'],
  ])('closes on %s before CONNECT', async (_kind, frame) => {
    const { ioServer, url } = await start();
    const ws = new WebSocket(`${url.replace('http:', 'ws:')}/socket.io/?EIO=4&transport=websocket`);
    cleanups.push(() => ws.terminate());
    const closed = next(ws, 'close');
    await next(ws, 'message');
    ws.send(frame);
    await closed;
    expect(ioServer.engine.clientsCount).toBe(0);
  });

  it('closes on an event while namespace admission is pending', async () => {
    const { ioServer, url } = await start();
    const admission = Promise.withResolvers();
    const entered = Promise.withResolvers();
    ioServer.use((_socket, done) => {
      entered.resolve();
      void admission.promise.then(() => done());
    });
    const connected = vi.fn();
    ioServer.on('connection', connected);
    const ws = new WebSocket(`${url.replace('http:', 'ws:')}/socket.io/?EIO=4&transport=websocket`);
    cleanups.push(() => ws.terminate());
    const closed = next(ws, 'close');
    await next(ws, 'message');
    ws.send('40');
    await entered.promise;
    ws.send('42["sample"]');
    await closed;
    admission.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(connected).not.toHaveBeenCalled();
    expect(ioServer.engine.clientsCount).toBe(0);
  });

  it('caps the total attachment bytes using the serving transport limit', async () => {
    const { ioServer, url } = await start({ maxHttpBufferSize: 256 });
    const received = vi.fn((first, second, ack) => ack(first, second));
    ioServer.on('connection', (socket) => socket.on('sample', received));
    const socket = client(url);
    await next(socket, 'connect');
    const first = Buffer.alloc(128, 1);
    const second = Buffer.alloc(128, 2);
    expect(await socket.timeout(1000).emitWithAck('sample', first, second)).toEqual(first);
    expect(received).toHaveBeenCalledExactlyOnceWith(first, second, expect.any(Function));

    const disconnected = next(socket, 'disconnect');
    socket.emit('sample', first, Buffer.alloc(129), () => {});
    await disconnected;
    expect(received).toHaveBeenCalledTimes(1);
  });

  it.each(['synchronous', 'asynchronous'])(
    'keeps a single namespace connection when connect() is repeated during %s admission',
    async (admission) => {
      const { ioServer, url } = await start();
      let finishAdmission;
      const enteredAdmission = new Promise((resolve) => {
        ioServer.use((_socket, done) => {
          if (admission === 'synchronous') done();
          else finishAdmission = done;
          resolve();
        });
      });
      const admitConnection = vi.fn((socket) => {
        socket.emit('ready', socket.id);
        socket.on('whoami', (ack) => ack(socket.id));
      });
      ioServer.on('connection', admitConnection);

      const socket = client(url, { autoConnect: false });
      const connected = vi.fn();
      const disconnected = vi.fn();
      const ready = vi.fn();
      socket.on('connect', connected).on('disconnect', disconnected).on('ready', ready);
      const opened = next(socket, 'connect');
      socket.connect();
      socket.io.once('open', () => socket.connect());
      await enteredAdmission;
      if (finishAdmission) {
        socket.connect();
        finishAdmission();
      }

      await opened;
      const id = await socket.timeout(1000).emitWithAck('whoami');
      expect(ioServer.sockets.sockets.size).toBe(1);
      expect(admitConnection).toHaveBeenCalledTimes(1);
      expect(connected).toHaveBeenCalledTimes(1);
      expect(disconnected).not.toHaveBeenCalled();
      expect(ready.mock.calls).toEqual([[id]]);
      expect(id).toBe(socket.id);
    },
  );

  it.each([0, 150])('reconnects after a same-POST disconnect with %i ms admission', async (delay) => {
    const { ioServer, url } = await start();
    const namespace = ioServer.of('/side');
    const engineOpened = next(ioServer.engine, 'connection');
    let admissionStartedAt;
    let admittedAt;
    namespace.use((_socket, done) => {
      admissionStartedAt = performance.now();
      const admit = () => {
        admittedAt = performance.now();
        done();
      };
      if (delay) setTimeout(admit, delay);
      else admit();
    });
    const root = client(url, { transports: ['polling'] });
    await next(root, 'connect');
    const [serverEngine] = await engineOpened;
    const socket = root.io.socket('/side');
    cleanups.push(() => socket.disconnect());
    await next(socket, 'connect');
    const previousId = socket.id;
    const engine = root.io.engine;
    if (!engine.transport.writable) await next(engine, 'drain');
    const send = vi.spyOn(engine.transport, 'send');
    const reconnect = next(socket, 'connect');
    const startedAt = performance.now();
    // Hold the polling writer so both frames are decoded from a single POST.
    engine.transport.writable = false;
    socket.disconnect().connect();
    engine.transport.writable = true;
    engine.flush();
    expect(send.mock.calls[0][0].map(({ data }) => data)).toEqual(['1/side,', '0/side,']);
    await reconnect;

    expect(admissionStartedAt - startedAt).toBeLessThan(100);
    expect(performance.now() - (delay ? admittedAt : startedAt)).toBeLessThan(100);
    expect(socket.id).not.toBe(previousId);
    expect([...namespace.sockets.keys()]).toEqual([socket.id]);
    expect(root.io.engine.id).toBe(serverEngine.id);
    expect(root.connected).toBe(true);
  });

  it('re-sends just once when a namespace handshake receives no reply', async () => {
    const { ioServer, url } = await start();
    const namespace = ioServer.of('/silent');
    const admission = vi.fn();
    namespace.use(admission);
    const engineOpened = next(ioServer.engine, 'connection');
    const root = client(url);
    await next(root, 'connect');
    const [engine] = await engineOpened;
    const received = vi.fn();
    engine.on('data', received);
    root.io.timeout(50);

    const socket = root.io.socket('/silent');
    cleanups.push(() => socket.disconnect());
    const [error] = await next(socket, 'connect_error');
    expect(error).toEqual(new Error('timeout'));
    expect(received.mock.calls).toEqual([['0/silent,'], ['0/silent,']]);
    expect(admission).toHaveBeenCalledTimes(1);
    expect(namespace.sockets.size).toBe(0);
    expect(root.connected).toBe(true);

    // A late handshake response can still establish the single pending socket.
    const opened = next(socket, 'connect');
    admission.mock.calls[0][1]();
    await opened;
    expect([...namespace.sockets.keys()]).toEqual([socket.id]);
  });

  it('replaces a pending auth callback when disconnect and connect share a tick', async () => {
    const { ioServer, url } = await start();
    const namespace = ioServer.of('/side');
    const root = client(url);
    await next(root, 'connect');
    const auth = vi.fn();
    const socket = root.io.socket('/side', { auth });
    cleanups.push(() => socket.disconnect());
    const previous = auth.mock.calls[0][0];
    const opened = next(socket, 'connect');

    socket.disconnect().connect();
    previous({ session: 'old' });
    auth.mock.calls[1][0]({ session: 'new' });
    await opened;
    expect(namespace.sockets.get(socket.id).handshake.auth).toEqual({ session: 'new' });
  });

  it('retries a refused namespace on the existing transport after auth changes', async () => {
    const { ioServer, url } = await start();
    ioServer.of('/protected').use((socket, done) => {
      if (socket.handshake.auth.signedIn) done();
      else done(Object.assign(new Error('auth required'), { data: { code: 'AUTH_REQUIRED' } }));
    });
    const root = client(url);
    await next(root, 'connect');

    const socket = root.io.socket('/protected');
    const [err] = await next(socket, 'connect_error');
    expect(err.data).toEqual({ code: 'AUTH_REQUIRED' });
    expect(root.connected).toBe(true);

    socket.auth = { signedIn: true };
    const opened = next(socket, 'connect');
    socket.connect();
    await opened;
    expect(ioServer.of('/protected').sockets.has(socket.id)).toBe(true);
  });

  it('issues distinct 20-character base64url session ids', async () => {
    const { ioServer, url } = await start();
    const ids = [];
    ioServer.engine.on('connection', (conn) => ids.push(conn.id));
    const a = client(url);
    const b = client(url);
    await Promise.all([next(a, 'connect'), next(b, 'connect')]);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.every((id) => /^[A-Za-z0-9_-]{20}$/.test(id))).toBe(true);
  });

  it('rejects an oversized event or attachment and keeps the next event decodable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ioServer, url } = await start({ maxHttpBufferSize: 128 });
    const connected = next(ioServer, 'connection');
    const socket = client(url);
    await next(socket, 'connect');
    const [serverSocket] = await connected;
    const oversized = vi.fn();
    socket.on('fixture:text', oversized);
    socket.on('fixture:binary', oversized);
    const later = next(socket, 'fixture:later');

    serverSocket.emit('fixture:text', 'é'.repeat(64));
    ioServer.emit('fixture:binary', Buffer.alloc(129));
    serverSocket.emit('fixture:later', 'ready');

    expect(await later).toEqual(['ready']);
    expect(oversized).not.toHaveBeenCalled();
    expect(socket.connected).toBe(true);
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(/"fixture:text" packet \(14[0-9] bytes\)/)],
      [expect.stringContaining('"fixture:binary" packet (129 bytes)')],
    ]);
  });

  it('limits a stalled session by payload bytes and lets the existing client reconnect', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { ioServer, url } = await start({ maxHttpBufferSize: 4096, maxWriteBufferBytes: 4096 });
    const firstConnection = next(ioServer, 'connection');
    const socket = client(url, {
      reconnection: true, reconnectionDelay: 10, reconnectionDelayMax: 10, randomizationFactor: 0,
    });
    const clientConnected = next(socket, 'connect');
    const [first] = await firstConnection;
    await clientConnected;
    const { conn } = first;

    // Model a transport that has stopped reporting write completion. Neither
    // the OS socket buffer size nor the heartbeat determines this test's cap.
    conn.transport.writable = false;
    const payload = 'é'.repeat(500);
    const received = [];
    socket.on('stream', (value) => received.push(value));
    for (let index = 0; index < 4; index++) first.emit('stream', payload);
    expect(conn.readyState).toBe('open');

    const receivedBatch = new Promise((resolve) => {
      socket.on('stream', () => { if (received.length === 4) resolve(); });
    });
    conn.transport.writable = true;
    conn.transport.emit('ready');
    await receivedBatch;
    expect(received).toEqual(Array(4).fill(payload));

    conn.transport.writable = false;
    conn.send(payload);
    conn.send(Buffer.alloc(3096));
    expect(conn.readyState).toBe('open');
    const disconnected = next(first, 'disconnect');
    const reconnected = next(socket, 'connect');
    const secondConnection = next(ioServer, 'connection');
    conn.send(Buffer.alloc(1));
    expect(await disconnected).toEqual(['write buffer overflow', undefined]);
    expect(conn.writeBuffer).toEqual([]);
    expect(conn.request.websocket._socket.destroyed).toBe(true);
    expect(log.mock.calls.filter(([line]) => line.includes('write buffer overflow'))).toEqual([
      [expect.stringContaining(`${conn.id} write buffer overflow (4096 bytes queued, 4097 bytes attempted)`)],
    ]);

    const [second] = await secondConnection;
    await reconnected;
    expect(second.conn.id).not.toBe(conn.id);
    const afterReconnect = next(socket, 'stream');
    second.emit('stream', payload);
    expect(await afterReconnect).toEqual([payload]);
  });

  it('ignores a pong before the ping and destroys the TCP socket at the heartbeat deadline', async () => {
    const { ioServer, url } = await start({ pingInterval: 100, pingTimeout: 200 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const connected = next(ioServer.engine, 'connection');
    const ws = new WebSocket(`${url.replace('http:', 'ws:')}/socket.io/?EIO=4&transport=websocket`);
    cleanups.push(() => ws.terminate());
    const [[conn]] = await Promise.all([connected, once(ws, 'open')]);
    const tcp = conn.request.websocket._socket;
    const closed = next(conn, 'close');
    const tcpClosed = next(tcp, 'close');
    const heartbeat = vi.fn();
    conn.on('heartbeat', heartbeat);
    const packets = [];
    conn.on('packetCreate', ({ type }) => packets.push(type));

    vi.advanceTimersByTime(50);
    conn.transport.onPacket({ type: 'pong' });
    expect(heartbeat).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(packets).toEqual(['ping']);
    vi.advanceTimersByTime(200);
    expect(await closed).toEqual(['ping timeout', undefined]);
    expect(tcp.destroyed).toBe(true);
    await tcpClosed;
  });

  it('serves connections from every attached server and closes the last one', async () => {
    const primary = http.createServer();
    const mirror = http.createServer();
    const ioServer = new Server(primary, { serveClient: false });
    ioServer.attach(mirror);
    const [primaryUrl, mirrorUrl] = [await listen(primary), await listen(mirror)];
    cleanups.push(() => new Promise((resolve) => {
      primary.closeAllConnections();
      primary.close(() => resolve());
    }));
    const connections = [];
    ioServer.on('connection', (socket) => connections.push(socket.id));
    const a = client(primaryUrl);
    const b = client(mirrorUrl);
    await Promise.all([next(a, 'connect'), next(b, 'connect')]);
    mirror.closeAllConnections();
    await ioServer.close();
    expect({ connections: connections.length, httpServer: ioServer.httpServer === mirror, mirrorListening: mirror.listening, primaryListening: primary.listening })
      .toEqual({ connections: 2, httpServer: true, mirrorListening: false, primaryListening: true });
  });

  it('keeps the upgrade-listener source markers upgradeFallback.js detects', async () => {
    const { httpServer } = await start({ destroyUpgrade: false });
    const sources = httpServer.listeners('upgrade').map((fn) => fn.toString());
    expect(sources.some((src) => src.includes('handleUpgrade') && src.includes('destroyUpgrade'))).toBe(true);
  });

  it('rejects options and namespaces it does not implement', () => {
    expect(() => new Server({ connectionStateRecovery: {} })).toThrow("does not support the 'connectionStateRecovery' option");
    expect(() => new Server({}).of(/dynamic-.*/)).toThrow('does not support dynamic namespaces');
  });
});
