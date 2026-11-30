import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import http, { Router, createApp, json, raw } from './index.js';
import { contentType, lookup } from './mimeTypes.js';
import { closeLoopbackServer, startLoopbackServer } from '../testHelper.js';

// What the express parity table (parity.test.js) cannot show: the owned
// framework's deliberate differences, and paths a well-behaved client never
// takes (aborted uploads, a client leaving mid-file).

const servers = [];
const roots = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeLoopbackServer));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function serve(app) {
  const server = await startLoopbackServer(app);
  servers.push(server);
  return server.address().port;
}

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('deliberate differences from express', () => {
  it('sends no X-Powered-By header unless the app enables it', async () => {
    const app = createApp();
    app.get('/', (req, res) => res.send('ok'));
    expect((await get(await serve(app), '/')).headers['x-powered-by']).toBeUndefined();
    app.enable('x-powered-by');
    expect((await get(await serve(app), '/')).headers['x-powered-by']).toBe('Express');
  });

  it('has no urlencoded parser', () => {
    expect(http.urlencoded).toBeUndefined();
    expect(http.text).toBeUndefined();
  });

  it('refuses settings it does not implement instead of ignoring them', () => {
    const app = createApp();
    expect(() => app.set('query parser', 'extended')).toThrow(/unsupported value for query parser/);
    expect(() => app.set('trust proxy', 'loopback')).toThrow(/unsupported value for trust proxy/);
  });

  it('treats an extension named after an Object.prototype member as unknown', () => {
    expect(lookup('constructor')).toBe(false);
    expect(contentType('constructor')).toBe(false);
  });
});

describe('trust proxy', () => {
  it('ignores X-Forwarded-* by default and honours them when trusted', async () => {
    const app = createApp();
    app.get('/', (req, res) => res.json({ ip: req.ip, ips: req.ips, protocol: req.protocol, hostname: req.hostname }));
    const headers = { 'x-forwarded-for': '192.0.2.10, 192.0.2.20', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'proxy.example.com' };
    const port = await serve(app);
    expect(JSON.parse((await get(port, '/', headers)).text)).toEqual({ ip: '127.0.0.1', ips: [], protocol: 'http', hostname: '127.0.0.1' });
    app.set('trust proxy', true);
    expect(JSON.parse((await get(port, '/', headers)).text)).toEqual({ ip: '192.0.2.10', ips: ['192.0.2.10', '192.0.2.20'], protocol: 'https', hostname: 'proxy.example.com' });
    app.set('trust proxy', 1);
    expect(JSON.parse((await get(port, '/', headers)).text).ip).toBe('192.0.2.20');
  });

  it('lets a mounted app inherit the parent setting unless it set its own', async () => {
    const parent = createApp();
    parent.set('trust proxy', true);
    const inherits = createApp();
    inherits.get('/', (req, res) => res.send(req.ip));
    const own = createApp();
    own.set('trust proxy', false);
    own.get('/', (req, res) => res.send(req.ip));
    parent.use('/inherits', inherits);
    parent.use('/own', own);
    const port = await serve(parent);
    const headers = { 'x-forwarded-for': '192.0.2.30' };
    expect((await get(port, '/inherits', headers)).text).toBe('192.0.2.30');
    expect((await get(port, '/own', headers)).text).toBe('127.0.0.1');
  });
});

describe('router shape', () => {
  it('exposes routes on router.stack as router 2 does', () => {
    const router = Router();
    const handler = (req, res) => res.end();
    router.get('/items/:id', handler);
    router.use((req, res, next) => next());
    expect(router.stack).toHaveLength(2);
    expect(router.stack[0].route.path).toBe('/items/:id');
    expect(router.stack[0].route.methods.get).toBe(true);
    expect(router.stack[0].route.stack[0].handle).toBe(handler);
    expect(router.stack[1].route).toBeUndefined();
    expect(typeof new Router().use).toBe('function');
    expect(typeof router.bind).toBe('function');
  });

  it('serves json escape and replacer settings', async () => {
    const app = createApp();
    app.set('json escape', true);
    app.set('json replacer', (key, value) => (key === 'secret' ? undefined : value));
    app.get('/', (req, res) => res.json({ html: '<a>&</a>', secret: 'x' }));
    expect((await get(await serve(app), '/')).text).toBe('{"html":"\\u003ca\\u003e\\u0026\\u003c/a\\u003e"}');
  });
});

describe('listen', () => {
  it('reports a listen error to the callback once', async () => {
    const first = await serve(createApp());
    const errors = [];
    await new Promise((resolve) => {
      const server = createApp().listen(first, '127.0.0.1', (err) => {
        errors.push(err);
        server.close();
        resolve();
      });
    });
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('EADDRINUSE');
  });
});

describe('body reading', () => {
  it('answers an upload the client abandons with request.aborted', async () => {
    const req = Object.assign(new Readable({ read() {} }), { headers: { 'content-type': 'application/json', 'content-length': '10' } });
    const result = new Promise((resolve) => json()(req, {}, resolve));
    req.push(Buffer.from('{"a'));
    await new Promise((resolve) => setImmediate(resolve));
    req.emit('aborted');
    const err = await result;
    expect(err).toMatchObject({ status: 400, type: 'request.aborted', code: 'ECONNABORTED', expected: 10, received: 3 });
  });

  it('leaves a plain object request without a body untouched', () => {
    const req = { headers: {} };
    let called = 0;
    json()(req, {}, () => { called++; });
    raw()(req, {}, () => { called++; });
    expect(called).toBe(2);
    expect('body' in req).toBe(true);
    expect(req.body).toBeUndefined();
  });

  it('does not swallow an over-limit chunked body sent over a raw socket', async () => {
    const app = createApp();
    app.post('/', json({ limit: '8b' }), (req, res) => res.json(req.body));
    app.use((err, req, res, next) => res.status(err.status).json({ type: err.type }));
    const port = await serve(app);
    const reply = await new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      let data = '';
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
      socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n');
      socket.write('5\r\n{"a":\r\n8\r\n"bbbbbb"\r\n1\r\n}\r\n0\r\n\r\n');
    });
    expect(reply).toMatch(/^HTTP\/1\.1 413/);
    expect(reply).toContain('"type":"entity.too.large"');
  });
});

describe('file streaming', () => {
  // Which error a vanished client produces is a race (express 5.3.0 shows the
  // same): ECONNABORTED when the socket closes first, EPIPE when a write fails
  // first. Both are the class sendFile's default callback drops instead of
  // forwarding to the error middleware.
  it('reports a client-gone error when the client leaves before the file finished', async () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-http-'));
    roots.push(root);
    const file = join(root, 'big.bin');
    writeFileSync(file, Buffer.alloc(8 * 1024 * 1024, 1));
    let settle;
    const settled = new Promise((resolve) => { settle = resolve; });
    const app = createApp();
    app.get('/big', (req, res) => res.sendFile(file, settle));
    const port = await serve(app);
    await new Promise((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/big', agent: false }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => {});
      req.end();
    });
    const err = await settled;
    expect(err).toBeInstanceOf(Error);
    expect(err.code === 'ECONNABORTED' || err.syscall === 'write').toBe(true);
  });
});
