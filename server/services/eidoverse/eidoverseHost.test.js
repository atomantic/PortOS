import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER, HOST_CONTROL_FORBIDDEN_MESSAGE } from '../../../lib/portosAuthCore.js';
import { PORTS } from '../../lib/ports.js';
import { createEidoverseHost } from './eidoverseHost.js';

// The bridge reaches the world config through a deferred `await import()`, so
// the stub stands in for the whole config graph without loading it here.
const HOST_DESCRIPTOR = Object.freeze({
  id: 'hst_0123456789ab',
  kind: 'portos',
  label: 'Luminous Systems Garden',
  version: '9.9.9',
  caps: { eido: false },
});
const readEidoverseHostDescriptor = vi.fn(async () => HOST_DESCRIPTOR);
vi.mock('./eidoverseWorld.js', () => ({
  readEidoverseHostDescriptor: (...args) => readEidoverseHostDescriptor(...args),
}));

const auth = vi.hoisted(() => ({ enabled: false, readable: true }));
vi.mock('../auth.js', async () => {
  const { extractTokens } = await import('../../../lib/portosAuthCore.js');
  return {
    isAuthEnabled: async () => auth.enabled,
    verifyRequestSession: async (req) => {
      if (!auth.readable) throw new Error('session store unreadable');
      return extractTokens(req).find((token) => token === 'operator-session') ?? null;
    },
    verifyPassword: async (password) => password === 'instance-password',
  };
});
vi.mock('./eidoverseTravel.js', () => ({ getEidoverseGuestSession: async () => null }));

const bridges = [];
const upstreamServers = [];
const webSocketServers = [];
const webSocketClients = [];

const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  upstreamServers.push(server);
  return server.address().port;
};

const closeServer = (server) => new Promise((resolve, reject) => {
  server.close((error) => (error ? reject(error) : resolve()));
});

// `fetch` refuses to set Host, and Host is the whole input to the origin the
// bridge derives — so the raw client is the only way to ask these questions.
const rawGet = (port, path, hostHeader) => new Promise((settle, reject) => {
  const probe = httpRequest({ host: '127.0.0.1', port, path, headers: { host: hostHeader } }, (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => (response.statusCode === 200
      ? settle(body)
      : reject(new Error(`unexpected status ${response.statusCode}`))));
  });
  probe.once('error', reject);
  probe.end();
});

/** 101 when the upgrade is admitted, else the HTTP refusal status. */
const upgradeStatus = (port, path, headers = {}) => new Promise((settle, reject) => {
  const client = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  webSocketClients.push(client);
  client.once('open', () => settle(101));
  client.once('unexpected-response', (_req, response) => {
    response.resume();
    response.socket.once('close', () => settle(response.statusCode));
  });
  client.once('error', reject);
});

const rawRequest = (port, path, headers) => new Promise((settle, reject) => {
  const probe = httpRequest({ host: '127.0.0.1', port, path, headers }, (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => settle({ status: response.statusCode, body }));
  });
  probe.once('error', reject);
  probe.end();
});

const listenRecordingUpstream = async () => {
  const reached = [];
  const upstream = createServer((req, res) => {
    reached.push(req.url);
    res.end('sequencer');
  });
  const webSocketServer = new WebSocketServer({ server: upstream });
  webSocketServers.push(webSocketServer);
  webSocketServer.on('connection', (_socket, req) => reached.push(req.url));
  return { reached, upstreamPort: await listen(upstream) };
};
const FOREIGN_BROWSERS = [
  ['a cross-origin page', { origin: 'https://attacker.example' }],
  ['a sandboxed page', { origin: 'null' }],
  ['a DNS-rebound page', { host: 'rebound.attacker.example', origin: 'http://rebound.attacker.example' }],
];
const REFUSED_CREDENTIALS = [
  ['no credentials', {}],
  ['a stale session', { cookie: 'portos_auth=stale' }],
  ['the instance password as Basic', { authorization: `Basic ${Buffer.from(':instance-password').toString('base64')}` }],
  ['a peer credential', { 'x-portos-peer-auth': 'peer', 'x-portos-instance-id': 'peer-instance' }],
  ['a guest cookie with no visit behind it', { cookie: 'portos_eidoverse_guest=unknown-ticket' }],
];
const OPERATOR_CREDENTIALS = [
  ['a session cookie', { cookie: 'portos_auth_5555=operator-session' }],
  ['a Bearer session', { authorization: 'Bearer operator-session' }],
];

const startBridge = async (targetPort) => {
  const bridge = createEidoverseHost({ targetPort, listenHost: '127.0.0.1', listenPort: 0, certDir: null });
  bridges.push(bridge);
  return (await bridge.start()).port;
};

afterEach(async () => {
  auth.enabled = false;
  auth.readable = true;
  vi.unstubAllEnvs();
  webSocketClients.splice(0).forEach((client) => client.terminate());
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  await Promise.all(webSocketServers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  await Promise.all(upstreamServers.splice(0).map(closeServer));
});

describe('Eidoverse host bridge admission', () => {
  const PATHS = ['/', '/ws', '/upload', '/auth', '/seat-profile', '/snap', '/geom', '/host', '/embed-config', '/anything-else'];
  const UPGRADES = ['/ws', '/', '/anything-else'];

  it.each(REFUSED_CREDENTIALS)('refuses HTTP and WebSocket given %s when a password is set', async (_label, headers) => {
    auth.enabled = true;
    const { reached, upstreamPort } = await listenRecordingUpstream();
    const port = await startBridge(upstreamPort);

    for (const path of PATHS) expect((await rawRequest(port, path, headers)).status, path).toBe(401);
    for (const path of UPGRADES) expect(await upgradeStatus(port, path, headers), path).toBe(401);
    expect(reached).toEqual([]);
  });

  it.each(FOREIGN_BROWSERS.flatMap(([label, headers]) => [true, false].map((enabled) => [label, enabled, headers])))(
    'refuses %s with password enabled=%s, even carrying a live session', async (_label, enabled, foreign) => {
      auth.enabled = enabled;
      const { reached, upstreamPort } = await listenRecordingUpstream();
      const port = await startBridge(upstreamPort);
      const headers = { ...foreign, cookie: 'portos_auth=operator-session' };

      for (const path of PATHS) expect((await rawRequest(port, path, headers)).status, path).toBe(403);
      for (const path of UPGRADES) expect(await upgradeStatus(port, path, headers), path).toBe(403);
      expect(reached).toEqual([]);
    },
  );

  it.each(OPERATOR_CREDENTIALS)('admits an operator with %s when a password is set', async (_label, credentials) => {
    auth.enabled = true;
    const { reached, upstreamPort } = await listenRecordingUpstream();
    const port = await startBridge(upstreamPort);
    const headers = { ...credentials, origin: `http://127.0.0.1:${port}` };

    expect((await rawRequest(port, '/main.js', headers)).status).toBe(200);
    expect(await upgradeStatus(port, '/ws', headers)).toBe(101);
    await vi.waitFor(() => expect(reached).toEqual(['/main.js', '/ws']));
  });

  it('refuses remote callers on password-free :5563 bridge HTTP and WebSocket requests', async () => {
    auth.enabled = false;
    const { reached, upstreamPort } = await listenRecordingUpstream();
    const port = await startBridge(upstreamPort);
    const remoteHeaders = { [DEV_PROXY_CLIENT_ADDRESS_HEADER]: '192.0.2.10' };

    for (const path of PATHS) {
      const res = await rawRequest(port, path, remoteHeaders);
      expect(res.status, path).toBe(403);
      expect(res.body, path).toBe(HOST_CONTROL_FORBIDDEN_MESSAGE);
    }
    for (const path of UPGRADES) {
      expect(await upgradeStatus(port, path, remoteHeaders), path).toBe(403);
    }
    expect(reached).toEqual([]);
  });

  it.each([false, true])('refuses originless cross-site requests on :5563 while preserving same-site bridge embeds (auth enabled: %s)', async (enabled) => {
    auth.enabled = enabled;
    const { reached, upstreamPort } = await listenRecordingUpstream();
    const port = await startBridge(upstreamPort);
    const baseHeaders = enabled ? { cookie: 'portos_auth_5555=operator-session' } : {};

    const crossSite = { ...baseHeaders, 'sec-fetch-site': 'cross-site' };
    for (const path of ['/', '/logout', '/embed-config']) {
      const res = await rawRequest(port, path, crossSite);
      expect(res.status, path).toBe(403);
      expect(res.body, path).toBe(HOST_CONTROL_FORBIDDEN_MESSAGE);
    }
    expect(await upgradeStatus(port, '/ws', crossSite)).toBe(403);
    expect(reached).toEqual([]);

    // Same-site iframe embeds from :5555 to :5563 carry Sec-Fetch-Site: same-site without Origin.
    const sameSite = { ...baseHeaders, 'sec-fetch-site': 'same-site' };
    expect((await rawRequest(port, '/main.js', sameSite)).status).toBe(200);
    expect((await rawRequest(port, '/embed-config', sameSite)).status).toBe(200);
    await vi.waitFor(() => expect(reached).toEqual(['/main.js']));
  });
});

describe('Eidoverse host bridge', () => {
  it('forwards HTTP responses and the browser-facing scheme to the managed app', async () => {
    const upstreamPort = await listen(createServer((req, res) => {
      const forwardedScheme = req.headers['x-forwarded-proto'];
      res.writeHead(201, {
        'content-type': 'application/json',
        ...(forwardedScheme ? { 'x-forwarded-proto-seen': forwardedScheme } : {}),
      });
      res.end(JSON.stringify({ path: req.url, host: req.headers.host }));
    }));
    const bridge = createEidoverseHost({
      targetPort: upstreamPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
      certDir: null,
    });
    bridges.push(bridge);

    const host = await bridge.start();
    expect(await bridge.waitUntilReady({ attempts: 1 })).toEqual(host);
    const response = await fetch(`http://127.0.0.1:${host.port}/worlds/example?mode=join`);

    expect(response.status).toBe(201);
    expect(response.headers.get('x-forwarded-proto-seen')).toBe('http');
    expect(await response.json()).toEqual({
      path: '/worlds/example?mode=join',
      host: `127.0.0.1:${upstreamPort}`,
    });
    expect(host).toEqual({ running: true, protocol: 'http', port: expect.any(Number) });
  });

  it('returns an honest 502 when Eidoverse is not listening', async () => {
    const reserved = createServer();
    const unusedPort = await listen(reserved);
    upstreamServers.pop();
    await closeServer(reserved);
    const bridge = createEidoverseHost({
      targetPort: unusedPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
      certDir: null,
    });
    bridges.push(bridge);

    const host = await bridge.start();
    const response = await fetch(`http://127.0.0.1:${host.port}/`);

    expect(response.status).toBe(502);
    expect(await response.text()).toBe('Eidoverse Worlds is not running.');
  });

  it('passes the Eidoverse WebSocket exchange through the same host', async () => {
    const upstream = createServer();
    const webSocketServer = new WebSocketServer({ server: upstream });
    webSocketServers.push(webSocketServer);
    webSocketServer.on('connection', (socket, req) => {
      socket.on('message', (message) => socket.send(`echo:${message}`));
      socket.send(`scheme:${req.headers['x-forwarded-proto']}`);
    });
    const upstreamPort = await listen(upstream);
    const bridge = createEidoverseHost({
      targetPort: upstreamPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
      certDir: null,
    });
    bridges.push(bridge);

    const host = await bridge.start();
    const client = new WebSocket(`ws://127.0.0.1:${host.port}/ws`);
    webSocketClients.push(client);
    const firstMessage = once(client, 'message');
    await once(client, 'open');
    expect(String((await firstMessage)[0])).toBe('scheme:http');

    const echo = once(client, 'message');
    client.send('hello');
    expect(String((await echo)[0])).toBe('echo:hello');
    client.close();
    await once(client, 'close');
    webSocketClients.pop();
  });

  it('answers GET /host itself, so the descriptor never reaches the sequencer', async () => {
    const upstreamRequests = [];
    const upstreamPort = await listen(createServer((req, res) => {
      upstreamRequests.push(req.url);
      res.writeHead(200);
      res.end('sequencer');
    }));
    const bridge = createEidoverseHost({
      targetPort: upstreamPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
      certDir: null,
    });
    bridges.push(bridge);

    const host = await bridge.start();
    const response = await fetch(`http://127.0.0.1:${host.port}/host?probe=1`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.json()).toEqual(HOST_DESCRIPTOR);
    // A forwarded request would have shown up here; the whole point is that it
    // does not, so the upstream checkout needs no change to serve this.
    expect(upstreamRequests).toEqual([]);
  });

  // The renderer takes its trusted parent origin from GET /embed-config and
  // stays permanently dormant without one. The external checkout answers that
  // from a single static env var, which cannot name one install reachable as
  // localhost, a LAN address AND a MagicDNS name — so PortOS answers instead,
  // from the hostname the browser actually used plus its own scheme and port.
  it('answers GET /embed-config with the PortOS page origin the browser reached it by', async () => {
    const upstreamRequests = [];
    const upstreamPort = await listen(createServer((req, res) => {
      upstreamRequests.push(req.url);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ parentOrigin: null }));
    }));
    const bridge = createEidoverseHost({
      targetPort: upstreamPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
      certDir: null,
    });
    bridges.push(bridge);
    vi.stubEnv('PORT', '5599');

    const host = await bridge.start();
    const response = await fetch(`http://127.0.0.1:${host.port}/embed-config`);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    // The bridge's own port is never the answer — the parent is the PortOS page.
    expect(await response.json()).toEqual({ parentOrigin: 'http://127.0.0.1:5599' });
    // Forwarding it would hand back the checkout's unset value and leave the
    // renderer with no embedder at all.
    expect(upstreamRequests).toEqual([]);

    const posted = await fetch(`http://127.0.0.1:${host.port}/embed-config`, { method: 'POST' });
    expect(posted.status).toBe(405);
    expect(upstreamRequests).toEqual([]);
  });

  // The Host header is a real input matrix, and each shape below reaches a
  // different branch of the parse. An origin the browser would not have
  // produced is worse than none: it never matches, so the frame bridge is
  // silently dormant with nothing to point at.
  it.each([
    ['[::1]:5563', '5599', 'http://[::1]:5599'],
    ['[::1]', '5599', 'http://[::1]:5599'],
    ['host-alpha.example-tailnet.ts.net', '5599', 'http://host-alpha.example-tailnet.ts.net:5599'],
    // Unset PORT falls back to the port PortOS actually serves on.
    ['host-alpha.example-tailnet.ts.net', undefined, `http://host-alpha.example-tailnet.ts.net:${PORTS.API}`],
  ])('derives the parent origin from Host %s', async (hostHeader, port, expected) => {
    const upstreamPort = await listen(createServer((_req, res) => {
      res.writeHead(200);
      res.end('sequencer');
    }));
    const bridge = createEidoverseHost({
      targetPort: upstreamPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
      certDir: null,
    });
    bridges.push(bridge);
    if (port === undefined) vi.stubEnv('PORT', '');
    else vi.stubEnv('PORT', port);

    const host = await bridge.start();
    expect(JSON.parse(await rawGet(host.port, '/embed-config', hostHeader)))
      .toEqual({ parentOrigin: expected });
  });

  it('names no embedder when the request carries no usable host', async () => {
    const upstreamPort = await listen(createServer((_req, res) => {
      res.writeHead(200);
      res.end('sequencer');
    }));
    const bridge = createEidoverseHost({
      targetPort: upstreamPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
      certDir: null,
    });
    bridges.push(bridge);

    const host = await bridge.start();
    // A repaired origin would be a silent mismatch at handshake time: the
    // browser compares with ===, so an unusable host must resolve to "nobody".
    expect(JSON.parse(await rawGet(host.port, '/embed-config', 'not a hostname')))
      .toEqual({ parentOrigin: null });
  });

  it('refuses to write through the descriptor path, and reports an unreadable descriptor honestly', async () => {
    const upstreamRequests = [];
    const upstreamPort = await listen(createServer((req, res) => {
      upstreamRequests.push(req.url);
      res.writeHead(200);
      res.end('sequencer');
    }));
    const bridge = createEidoverseHost({
      targetPort: upstreamPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
      certDir: null,
    });
    bridges.push(bridge);

    const host = await bridge.start();
    const posted = await fetch(`http://127.0.0.1:${host.port}/host`, { method: 'POST' });
    expect(posted.status).toBe(405);

    readEidoverseHostDescriptor.mockRejectedValueOnce(new Error('config unreadable'));
    const failed = await fetch(`http://127.0.0.1:${host.port}/host`);
    expect(failed.status).toBe(503);
    // Neither the refusal nor the failure may fall through to the sequencer.
    expect(upstreamRequests).toEqual([]);
  });

  // A managed app on PortOS's reserved :5563 bound 127.0.0.1 explicitly while
  // this bridge bound the wildcard. macOS/BSD allow both, and the specific bind
  // wins every connection — so the bridge logged "listening", served nothing,
  // and the Eidoverse page rendered the other app's UI instead of the world.
  it('refuses to start when another process already serves the port, rather than binding to silence', async () => {
    const squatter = createServer((_req, res) => {
      res.writeHead(200);
      res.end('a different app');
    });
    const contestedPort = await listen(squatter);

    const bridge = createEidoverseHost({
      targetPort: contestedPort,
      listenHost: '0.0.0.0',
      listenPort: contestedPort,
      certDir: null,
    });
    bridges.push(bridge);

    await expect(bridge.start()).rejects.toMatchObject({
      code: 'EIDOVERSE_HOST_PORT_CONFLICT',
      status: 409,
    });
  });
});
