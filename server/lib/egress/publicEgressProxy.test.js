import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';

// A name that resolves to a private address must be refused like a literal
// one: the proxy vets the resolved address, not the spelling.
const dnsAnswers = {
  'rebind.test': ['192.168.1.10'],
  'loopback.test': ['127.0.0.1'],
  'link-local.test': ['169.254.10.10'],
  'tailnet.test': ['100.64.0.5'],
  'tailnet6.test': ['fd7a:115c:a1e0::5'],
  'mixed.test': ['93.184.216.34', '10.0.0.5'],
};
vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn(async (hostname) => {
      const answers = dnsAnswers[hostname];
      if (!answers) throw Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
      // A list of lists is one answer per lookup: the name changes its mind.
      return (Array.isArray(answers[0]) ? answers.shift() : answers).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    }),
  },
}));

const { startPublicEgressProxy } = await import('./publicEgressProxy.js');
const { resolvePublicHttpUrl } = await import('../safeUrlFetch.js');
const { default: dns } = await import('node:dns/promises');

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
  : resolvePublicHttpUrl(href, { blockPrivate: true, allAddresses: true }));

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
    ['a name resolving to loopback', () => `loopback.test:${secret.address().port}`],
    ['a name resolving to a link-local address', () => 'link-local.test:443'],
    ['a name resolving to a tailnet address', () => 'tailnet.test:443'],
    ['a name resolving to a tailnet IPv6 address', () => 'tailnet6.test:443'],
    ['a name with one private answer among public ones', () => 'mixed.test:443'],
    ['decimal IPv4', () => `2130706433:${secret.address().port}`],
    ['hex IPv4', () => `0x7f000001:${secret.address().port}`],
    ['octal IPv4', () => `0177.0.0.1:${secret.address().port}`],
    ['short IPv4', () => `127.1:${secret.address().port}`],
    ['IPv4-mapped IPv6', () => `[::ffff:127.0.0.1]:${secret.address().port}`],
    ['NAT64 over a private IPv4', () => '[64:ff9b::a00:5]:443'],
    ['the unspecified address', () => `0.0.0.0:${secret.address().port}`],
    ['the unspecified IPv6 address', () => `[::]:${secret.address().port}`],
    ['a tailnet IPv6 literal', () => '[fd7a:115c:a1e0::5]:443'],
    ['an IPv6 link-local literal', () => '[fe80::1]:443'],
    ['multicast', () => '224.0.0.1:80'],
    ['a user name in the authority', () => 'user@example.com:443'],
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

describe('startPublicEgressProxy — the checked address is the connected address', () => {
  // Records what a connection would dial, and dials the local origin instead.
  const recordDials = () => {
    const dialed = [];
    const connect = net.connect.bind(net);
    const spy = vi.spyOn(net, 'connect').mockImplementation((options, ...rest) => {
      if (!options.lookup) return connect(options, ...rest);
      options.lookup(options.host, { all: true }, (_error, addresses) => dialed.push(...addresses.map(({ address }) => address)));
      return connect({ host: '127.0.0.1', port: origin.address().port });
    });
    return { dialed, restore: () => spy.mockRestore() };
  };

  it('ignores a DNS answer that turns private after the check', async () => {
    dnsAnswers['flip.test'] = [['93.184.216.34'], ['127.0.0.1'], ['127.0.0.1']];
    dns.lookup.mockClear();
    const { dialed, restore } = recordDials();
    const proxy = await startPublicEgressProxy();
    proxies.push(proxy);
    // The test client dials without a lookup option, so only the proxy's own connection is recorded.
    const { status, socket } = await connectVia(proxy, 'flip.test:443').finally(restore);
    expect(status).toBe(200);
    socket.destroy();
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(dialed).toEqual(['93.184.216.34']);
    // The next request is checked afresh, so the changed answer is refused.
    expect((await connectVia(proxy, 'flip.test:443')).status).toBe(403);
  });

  it('falls back to another vetted address when the first one is dead', async () => {
    const addresses = [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }];
    const proxy = await startProxy({ resolveTarget: async () => ({ safe: true, ...addresses[0], addresses }) });
    const res = await viaProxy(proxy, `http://${ORIGIN_HOST}:${origin.address().port}/clip`);
    expect(res.body).toBe('public GET /clip');
  });

  it('refuses a public address of this machine or its IPv6 network', async () => {
    const proxy = await startProxy({
      interfaces: () => ({ en0: [
        { address: '2606:4700:1:2::5', family: 'IPv6', internal: false },
        { address: '203.0.113.9', family: 'IPv4', internal: false },
      ] }),
    });
    for (const authority of ['[2606:4700:1:2::99]:5555', '203.0.113.9:5555']) {
      expect((await connectVia(proxy, authority)).status).toBe(403);
    }
  });
});

describe('startPublicEgressProxy — hostile peers', () => {
  const rawServer = async (reply) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => reply(socket));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server;
  };

  it.each([
    ['a status code below 100', (s) => s.end('HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n')],
    ['an unasked protocol switch', (s) => s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: upgrade\r\n\r\n')],
    ['a hang-up before any response', (s) => s.destroy()],
  ])('answers 502 to %s', async (_label, reply) => {
    const server = await rawServer(reply);
    const proxy = await startProxy();
    const res = await viaProxy(proxy, `http://${ORIGIN_HOST}:${server.address().port}/`);
    expect(res.status).toBe(502);
    await closeServer(server);
  });

  it('forwards a response whose reason phrase holds a control character', async () => {
    const server = await rawServer((s) => s.end('HTTP/1.1 200 O\x01K\r\nContent-Length: 2\r\n\r\nhi'));
    const proxy = await startProxy();
    expect(await viaProxy(proxy, `http://${ORIGIN_HOST}:${server.address().port}/`)).toMatchObject({ status: 200, body: 'hi' });
    await closeServer(server);
  });

  it('ends the client connection when the origin dies mid-body', async () => {
    const server = await rawServer((s) => { s.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart'); setTimeout(() => s.destroy(), 20); });
    const proxy = await startProxy();
    const { port } = new URL(proxy.url);
    const client = net.connect(Number(port), '127.0.0.1');
    client.on('error', () => {});
    client.resume();
    client.write(`GET http://${ORIGIN_HOST}:${server.address().port}/ HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${authHeader(proxy.url)}\r\n\r\n`);
    await once(client, 'close');
    await closeServer(server);
  });

  it('survives malformed requests', async () => {
    const proxy = await startProxy();
    const { port } = new URL(proxy.url);
    for (const bytes of ['NONSENSE\r\n\r\n', 'CONNECT \r\n\r\n', `CONNECT http://${ORIGIN_HOST}/ HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${authHeader(proxy.url)}\r\n\r\n`]) {
      const client = net.connect(Number(port), '127.0.0.1');
      client.on('error', () => {});
      let raw = '';
      client.on('data', (chunk) => { raw += chunk; });
      client.write(bytes);
      await once(client, 'end');
      client.destroy();
      expect(raw).toMatch(/^HTTP\/1\.1 4\d\d /);
    }
    expect((await viaProxy(proxy, `http://${ORIGIN_HOST}:${origin.address().port}/clip`)).status).toBe(200);
  });

  it('drops hop-by-hop headers and those the Connection header names', async () => {
    let seen;
    const server = await listen((req, res) => { seen = req.headers; res.setHeader('x-hop', '1'); res.setHeader('connection', 'x-hop'); res.end('ok'); });
    const proxy = await startProxy();
    const res = await new Promise((resolve, reject) => {
      http.request({
        host: '127.0.0.1', port: new URL(proxy.url).port, path: `http://${ORIGIN_HOST}:${server.address().port}/`, agent: false,
        headers: { 'proxy-authorization': authHeader(proxy.url), connection: 'close, x-secret', 'x-secret': '1', te: 'trailers', 'x-kept': '1' },
      }, (r) => { r.resume(); resolve(r); }).on('error', reject).end();
    });
    expect(seen).toMatchObject({ 'x-kept': '1', host: `${ORIGIN_HOST}:${server.address().port}` });
    for (const name of ['x-secret', 'te', 'proxy-authorization']) expect(seen).not.toHaveProperty(name);
    expect(res.headers).not.toHaveProperty('x-hop');
    await closeServer(server);
  });
});

describe('startPublicEgressProxy — close', () => {
  it('ends an open tunnel and is safe to call twice', async () => {
    const proxy = await startPublicEgressProxy({ resolveTarget, idleMs: 0 });
    const { socket } = await connectVia(proxy, `${ORIGIN_HOST}:${origin.address().port}`);
    socket.on('error', () => {});
    socket.resume();
    const ended = once(socket, 'close');
    await proxy.close();
    await ended;
    await proxy.close();
  });

  it('opens no connection for a request whose check finishes after the close', async () => {
    let finishCheck;
    const proxy = await startPublicEgressProxy({ resolveTarget: () => new Promise((resolve) => { finishCheck = resolve; }) });
    const before = secretHits;
    viaProxy(proxy, `http://${ORIGIN_HOST}:${secret.address().port}/`).catch(() => {});
    await vi.waitFor(() => expect(finishCheck).toBeTypeOf('function'));
    await proxy.close();
    finishCheck({ safe: true, address: '127.0.0.1', family: 4 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(secretHits).toBe(before);
  });
});

describe('startPublicEgressProxy — chained to an upstream proxy', () => {
  const PUBLIC = '93.184.216.34';
  const upstreams = [];
  afterEach(async () => { await Promise.all(upstreams.splice(0).map(closeServer)); });

  // The user's own proxy. Every tunnel it grants ends at the local origin.
  const startUpstream = async (answer = () => 200) => {
    const asked = [];
    const server = await listen((_req, res) => res.writeHead(405).end());
    server.on('connect', (req, client) => {
      client.on('error', () => {});
      asked.push({ target: req.url, auth: req.headers['proxy-authorization'] });
      const status = answer(req.url);
      if (status !== 200) return client.end(`HTTP/1.1 ${status} No\r\nContent-Length: 0\r\n\r\n`);
      const out = net.connect(origin.address().port, '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); out.pipe(client); client.pipe(out); });
      out.on('error', () => client.destroy());
      client.on('close', () => out.destroy());
    });
    upstreams.push(server);
    return { asked, upstream: { url: new URL(`http://127.0.0.1:${server.address().port}`), credential: 'user:p@ss', noProxy: '' } };
  };
  const chained = (upstream, opts = {}) => startPublicEgressProxy({ upstream, ...opts }).then((proxy) => { proxies.push(proxy); return proxy; });
  const connectStatus = async (proxy, authority) => {
    const { status, socket } = await connectVia(proxy, authority);
    socket?.destroy();
    return status;
  };
  beforeAll(() => { dnsAnswers['public.test'] = ['2606:4700::1', PUBLIC]; });

  it('asks for the checked address, with the upstream credentials', async () => {
    const { asked, upstream } = await startUpstream();
    const proxy = await chained(upstream);
    expect(await connectStatus(proxy, 'public.test:443')).toBe(200);
    expect(asked).toEqual([{ target: `${PUBLIC}:443`, auth: `Basic ${Buffer.from('user:p@ss').toString('base64')}` }]);
  });

  it('forwards plain http through the tunnel without leaking either credential', async () => {
    const { asked, upstream } = await startUpstream();
    const res = await viaProxy(await chained(upstream), 'http://public.test/clip');
    expect(res).toMatchObject({ status: 200, body: 'public GET /clip' });
    expect(res.headers['x-seen-auth']).toBe('no');
    expect(asked[0].target).toBe(`${PUBLIC}:80`);
  });

  it('never asks for a name that resolves to a private address', async () => {
    const { asked, upstream } = await startUpstream();
    expect(await connectStatus(await chained(upstream), 'rebind.test:443')).toBe(403);
    expect(asked).toEqual([]);
  });

  it('asks by name only when the upstream refuses the address', async () => {
    const { asked, upstream } = await startUpstream((target) => (/^[\d.]+:/.test(target) ? 403 : 200));
    expect(await connectStatus(await chained(upstream), 'public.test:443')).toBe(200);
    expect(asked.map(({ target }) => target)).toEqual([`${PUBLIC}:443`, 'public.test:443']);
  });

  it.each([502, 407])('does not retry by name after a %s, and reports a bad gateway', async (status) => {
    const { asked, upstream } = await startUpstream(() => status);
    expect(await connectStatus(await chained(upstream), 'public.test:443')).toBe(502);
    expect(asked).toHaveLength(1);
  });

  it('connects directly to a host the user exempted from the upstream', async () => {
    const { asked, upstream } = await startUpstream();
    const proxy = await chained({ ...upstream, noProxy: '.test' }, { resolveTarget });
    expect(await connectStatus(proxy, `${ORIGIN_HOST}:${origin.address().port}`)).toBe(200);
    expect(asked).toEqual([]);
  });

  it('passes a trusted host by name without a local lookup', async () => {
    const { asked, upstream } = await startUpstream();
    const proxy = await chained(upstream, { trustedHosts: ['api.nowhere.test:443'] });
    expect(await connectStatus(proxy, 'api.nowhere.test:443')).toBe(200);
    expect(asked[0].target).toBe('api.nowhere.test:443');
    expect(await connectStatus(proxy, 'api.nowhere.test:444')).toBe(403);
  });
});
