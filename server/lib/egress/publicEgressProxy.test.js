import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';

// A name that resolves to a private address must be refused like a literal
// one: the proxy vets the resolved address, not the spelling.
vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn(async (hostname) => {
      if (hostname === 'rebind.test') return { address: '192.168.1.10', family: 4 };
      throw Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
    }),
  },
}));

const { startPublicEgressProxy } = await import('./publicEgressProxy.js');
const { resolvePublicHttpUrl } = await import('../safeUrlFetch.js');

const listen = async (handler) => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
};
const closeServer = (server) => new Promise((resolve) => {
  server.closeAllConnections?.();
  server.close(() => resolve());
});

// The test origin lives on loopback (no network in tests), so the only
// injected piece is the resolver: `origin.test` stands in for a public host
// whose vetted address is the local origin. Everything else goes through the
// real strict SSRF resolver.
const ORIGIN_HOST = 'origin.test';
const resolveTarget = async (href) => (new URL(href).hostname === ORIGIN_HOST
  ? { safe: true, address: '127.0.0.1', family: 4 }
  : resolvePublicHttpUrl(href, { blockPrivate: true }));

let origin;
let secret;
let secretHits = 0;
const proxies = [];

beforeAll(async () => {
  // Stands in for a loopback-only service (e.g. the :5553 HTTP mirror).
  secret = await listen((req, res) => {
    secretHits += 1;
    res.end('host secret');
  });
  origin = await listen((req, res) => {
    if (req.url === '/redirect-loopback') {
      res.writeHead(302, { location: `http://127.0.0.1:${secret.address().port}/admin` });
      return res.end();
    }
    if (req.url === '/playlist.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      return res.end(`#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:${secret.address().port}/seg.ts\n`);
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'x-seen-auth': req.headers['proxy-authorization'] ? 'yes' : 'no' });
    res.end(`public ${req.method} ${req.url}`);
  });
});

afterEach(async () => {
  await Promise.all(proxies.splice(0).map((p) => p.close()));
});

afterAll(async () => {
  await closeServer(origin);
  await closeServer(secret);
});

const startProxy = async (opts = {}) => {
  const proxy = await startPublicEgressProxy({ resolveTarget, ...opts });
  proxies.push(proxy);
  return proxy;
};

const authHeader = (proxyUrl) => {
  const { username, password } = new URL(proxyUrl);
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
};

// Absolute-form request through the proxy, the way yt-dlp and ffmpeg send
// plain-http requests to an HTTP proxy.
const viaProxy = (proxy, target, { auth = authHeader(proxy.url) } = {}) => new Promise((resolve, reject) => {
  const { port } = new URL(proxy.url);
  const req = http.request({
    host: '127.0.0.1', port, method: 'GET', path: target, agent: false,
    headers: { host: new URL(target).host, ...(auth ? { 'proxy-authorization': auth } : {}) },
  }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end();
});

// Raw CONNECT, returning the proxy's status line and the open socket.
const connectVia = (proxy, authority, { auth = authHeader(proxy.url) } = {}) => new Promise((resolve, reject) => {
  const { port } = new URL(proxy.url);
  const req = http.request({
    host: '127.0.0.1', port, method: 'CONNECT', path: authority, agent: false,
    headers: auth ? { 'proxy-authorization': auth } : {},
  });
  req.on('connect', (res, socket) => resolve({ status: res.statusCode, headers: res.headers, socket }));
  req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode, headers: res.headers }); });
  req.on('error', reject);
  req.end();
});

describe('startPublicEgressProxy — listener and credential', () => {
  it('binds loopback only and embeds a per-job credential in its URL', async () => {
    const a = await startProxy();
    const b = await startProxy();
    const url = new URL(a.url);
    expect(url.protocol).toBe('http:');
    expect(url.hostname).toBe('127.0.0.1');
    expect(url.password).toMatch(/^[0-9a-f]{32,}$/);
    expect(new URL(b.url).password).not.toBe(url.password);
  });

  it('answers 407 to a request without the credential and forwards nothing', async () => {
    const proxy = await startProxy();
    const res = await viaProxy(proxy, `http://${ORIGIN_HOST}:${origin.address().port}/`, { auth: null });
    expect(res.status).toBe(407);
    expect(res.headers['proxy-authenticate']).toMatch(/^Basic /);
  });

  it('refuses another job\'s credential', async () => {
    const proxy = await startProxy();
    const other = await startProxy();
    const res = await viaProxy(proxy, `http://${ORIGIN_HOST}:${origin.address().port}/`, { auth: authHeader(other.url) });
    expect(res.status).toBe(407);
  });

  it('refuses an unauthenticated CONNECT', async () => {
    const proxy = await startProxy();
    const res = await connectVia(proxy, `${ORIGIN_HOST}:${origin.address().port}`, { auth: null });
    expect(res.status).toBe(407);
    res.socket?.destroy();
  });

  it('stops accepting connections once closed', async () => {
    const proxy = await startPublicEgressProxy({ resolveTarget });
    const { port } = new URL(proxy.url);
    await proxy.close();
    await expect(new Promise((resolve, reject) => {
      const s = net.connect({ host: '127.0.0.1', port: Number(port) }, () => { s.destroy(); resolve('connected'); });
      s.on('error', reject);
    })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });
});

describe('startPublicEgressProxy — plain http forwarding', () => {
  it('forwards a vetted public request without leaking the proxy credential upstream', async () => {
    const proxy = await startProxy();
    const res = await viaProxy(proxy, `http://${ORIGIN_HOST}:${origin.address().port}/clip?x=1`);
    expect(res.status).toBe(200);
    expect(res.body).toBe('public GET /clip?x=1');
    expect(res.headers['x-seen-auth']).toBe('no');
  });

  it('passes a redirect through but refuses the loopback hop it points at', async () => {
    const proxy = await startProxy();
    const before = secretHits;
    const first = await viaProxy(proxy, `http://${ORIGIN_HOST}:${origin.address().port}/redirect-loopback`);
    expect(first.status).toBe(302);
    const hop = await viaProxy(proxy, first.headers.location);
    expect(hop.status).toBe(403);
    expect(secretHits).toBe(before);
  });

  it('refuses a playlist segment that points at loopback', async () => {
    const proxy = await startProxy();
    const before = secretHits;
    const playlist = await viaProxy(proxy, `http://${ORIGIN_HOST}:${origin.address().port}/playlist.m3u8`);
    const segment = playlist.body.split('\n').find((line) => line.startsWith('http://'));
    expect((await viaProxy(proxy, segment)).status).toBe(403);
    expect(secretHits).toBe(before);
  });

  it.each([
    ['cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['a private LAN literal', 'http://192.168.1.10/'],
    ['a tailnet (CGNAT) literal', 'http://100.64.0.5/'],
    ['a name resolving to a private address', 'http://rebind.test/'],
    ['an unresolvable name', 'http://nowhere.test/'],
  ])('refuses %s', async (_label, target) => {
    const proxy = await startProxy();
    expect((await viaProxy(proxy, target)).status).toBe(403);
  });

  it('refuses non-http schemes and origin-form requests', async () => {
    const proxy = await startProxy();
    expect((await viaProxy(proxy, 'ftp://example.com/file')).status).toBe(400);
    const { port } = new URL(proxy.url);
    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/etc/passwd', agent: false,
        headers: { 'proxy-authorization': authHeader(proxy.url) },
      }, (r) => { r.resume(); resolve(r.statusCode); });
      req.on('error', reject);
      req.end();
    });
    expect(res).toBe(400);
  });
});

describe('startPublicEgressProxy — CONNECT tunnels', () => {
  it('tunnels to a vetted public host:port', async () => {
    const proxy = await startProxy();
    const { status, socket } = await connectVia(proxy, `${ORIGIN_HOST}:${origin.address().port}`);
    expect(status).toBe(200);
    socket.write(`GET /tunneled HTTP/1.1\r\nHost: ${ORIGIN_HOST}\r\nConnection: close\r\n\r\n`);
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (c) => { raw += c; });
    await once(socket, 'end');
    expect(raw).toMatch(/^HTTP\/1\.1 200 [\s\S]*public GET \/tunneled/);
  });

  it.each([
    ['loopback', () => `127.0.0.1:${secret.address().port}`],
    ['IPv6 loopback', () => '[::1]:443'],
    ['cloud metadata', () => '169.254.169.254:80'],
    ['a private LAN literal', () => '10.0.0.5:443'],
    ['a name resolving to a private address', () => 'rebind.test:443'],
    ['an authority without a port', () => 'example.com'],
    ['an out-of-range port', () => 'example.com:99999'],
  ])('refuses a tunnel to %s', async (_label, authority) => {
    const proxy = await startProxy();
    const before = secretHits;
    const res = await connectVia(proxy, authority());
    expect(res.status).toBeGreaterThanOrEqual(400);
    res.socket?.destroy();
    expect(secretHits).toBe(before);
  });
});
