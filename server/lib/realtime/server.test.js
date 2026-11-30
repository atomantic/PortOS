import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Server } from './server.js';
import { io } from './nodeClient.js';

// Owned-server contracts beyond wire parity (parity.test.js): failure
// isolation, multi-listener attach and the hooks other PortOS modules read.

const cleanups = [];
afterEach(async () => {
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
