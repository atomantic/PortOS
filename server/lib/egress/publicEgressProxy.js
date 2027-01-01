/**
 * Per-job loopback forward proxy that confines an external fetcher (yt-dlp with its ffmpeg, a web-only AI CLI)
 * to public http(s) hosts (#23782, #28183).
 *
 * Vetting the first URL is not enough when another program does the fetching:
 * a public page can redirect to the loopback HTTP mirror, or serve an HLS/DASH
 * playlist whose segments point at cloud metadata or the LAN. Routed through
 * this proxy, EVERY request — first hop, redirect hop, playlist, segment — is
 * resolved once with the strict SSRF posture (`blockPrivate`), refused when any
 * answer is private, and connected to a vetted address itself, so a DNS answer
 * that changes after the check can't redirect the connect (rebinding).
 *
 * Plain http arrives in absolute form and is forwarded; https arrives as a
 * CONNECT tunnel whose host:port is vetted and pinned the same way, and is never
 * decrypted. The listener binds 127.0.0.1 only and every request must carry this
 * job's random credential, so another local process can't borrow the egress path.
 *
 * With an `upstream` proxy the check still happens here, and the upstream is asked
 * for a tunnel to the vetted ADDRESS, so its own DNS has no say. Some proxies
 * admit host names only; one that refuses the address is then asked by name. That
 * second request is the limit of the promise: the name passed the check here, but
 * the upstream resolves it again and its own rules decide what it may reach.
 */

import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { pipeline } from 'node:stream';
import { constantEqual, hashToken } from '../../../lib/portosAuthCore.js';
import { buildPinnedLookup, resolvePublicHttpUrl } from '../safeUrlFetch.js';
import { logSafeUrl } from './logSafeUrl.js';
import { bypassesProxy, openUpstreamTunnel, unbracket } from './upstreamProxy.js';

const PROXY_USER = 'portos';
const PROXY_REALM = 'Basic realm="portos-egress"';
const DEFAULT_IDLE_MS = 120_000;
// RFC 9110 hop-by-hop fields, plus the proxy's own credential, never cross the proxy.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
// host:port or [ipv6]:port — the only CONNECT authority shape we accept.
const CONNECT_AUTHORITY = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+):(\d{1,5})$/i;

const strictResolve = (href) => resolvePublicHttpUrl(href, { blockPrivate: true, allAddresses: true });

/**
 * This machine's own routable addresses, and the IPv6 /64 each one sits in. A
 * home network has public IPv6 addresses behind the router's firewall, so a name
 * pointing at one reaches the LAN although the address itself is public.
 */
function ownNetwork(interfaces) {
  const own = new net.BlockList();
  for (const { address, family, internal } of Object.values(interfaces).flat()) {
    if (internal) continue;
    if (family === 'IPv6') own.addSubnet(address.replace(/%.*$/, ''), 64, 'ipv6');
    else own.addAddress(address);
  }
  return ({ address }) => own.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

function forwardableHeaders(headers) {
  const named = String(headers.connection || '').split(',').map((h) => h.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers)
    .filter(([key]) => !HOP_BY_HOP.has(key) && !named.includes(key)));
}

/**
 * Start a proxy for one job.
 *
 * @param {object} [opts]
 * @param {(href: string) => Promise<{safe: boolean, address?: string|null, family?: number, addresses?: object[]}>} [opts.resolveTarget]
 *   SSRF resolver; defaults to the strict public-only resolver. Tests inject a
 *   stand-in for a public host because they have no network.
 * @param {ReturnType<typeof import('./upstreamProxy.js').upstreamProxyFromEnv>} [opts.upstream] - the user's own
 *   proxy to chain to. It may sit on a private address: the user chose it, a page did not.
 * @param {string[]} [opts.trustedHosts] - exact `host:port` targets the USER configured, such as a model gateway
 *   on the LAN. They skip the address check, so never derive one from fetched content.
 * @param {number} [opts.idleMs] - end a connection silent for this long; 0 leaves that to `close()`.
 * @param {() => object} [opts.interfaces] - `os.networkInterfaces`, injectable for tests.
 * @returns {Promise<{ url: string, close: () => Promise<void> }>} `url` carries
 *   the credential (`http://portos:<token>@127.0.0.1:<port>`).
 */
export async function startPublicEgressProxy({
  resolveTarget = strictResolve, upstream = null, trustedHosts = [], idleMs = DEFAULT_IDLE_MS, interfaces = networkInterfaces,
} = {}) {
  const token = randomBytes(24).toString('hex');
  const expected = hashToken(`${PROXY_USER}:${token}`);
  const trusted = new Set(trustedHosts.map((host) => host.toLowerCase()));
  const sockets = new Set();
  let closed = false;

  // Every socket of this proxy, both sides. An unheard socket 'error' would end the server process.
  const track = (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    if (closed) socket.destroy();
  };

  const authorized = (header) => {
    const match = /^Basic\s+(\S+)$/i.exec(String(header || ''));
    return Boolean(match) && constantEqual(hashToken(Buffer.from(match[1], 'base64').toString()), expected);
  };

  const refusal = (status, message) => Object.assign(new Error(message), { status });

  // The addresses `target` may be connected to: the vetted answers for a name, or the literal itself.
  const vet = async (target) => {
    const resolved = await resolveTarget(target.href).catch(() => null);
    const addresses = resolved?.addresses ?? [{ address: resolved?.address ?? unbracket(target.hostname), family: resolved?.family }];
    if (!resolved?.safe || addresses.some(ownNetwork(interfaces()))) {
      console.log(`🛡️ Egress proxy refused ${logSafeUrl(target.href)}`);
      throw refusal(403, 'destination is not a public address');
    }
    return addresses;
  };

  const connectDirect = (host, port, addresses) => new Promise((resolve, reject) => {
    const [first] = addresses ?? [];
    const socket = net.connect({ host, port, ...(first ? { lookup: buildPinnedLookup(first.address, first.family, addresses) } : {}) });
    track(socket);
    socket.once('error', reject);
    socket.once('connect', () => resolve({ socket, head: Buffer.alloc(0) }));
    socket.once('close', () => reject(new Error('connection closed')));
  });

  const connectUpstream = async (name, port, addresses) => {
    const tunnel = (host) => openUpstreamTunnel(upstream, `${host}:${port}`, track);
    if (!addresses) return tunnel(name);
    // IPv4 first: the upstream's network decides which family works, not this machine's.
    const { address } = addresses.find((entry) => net.isIPv4(entry.address)) ?? addresses[0];
    const literal = net.isIPv6(address) ? `[${address}]` : address;
    return tunnel(literal).catch((error) => {
      // Only a refusal of the address itself (4xx) is worth asking again by name; see the header.
      if (literal === name || closed || !(error.status >= 400 && error.status < 500) || error.status === 407) throw error;
      return tunnel(name);
    });
  };

  // Vet `target` and open a raw connection to it. Rejects with a `status` for the client.
  const open = async (target) => {
    const port = Number(target.port || (target.protocol === 'http:' ? 80 : 443));
    const addresses = trusted.has(`${target.hostname}:${port}`) ? null : await vet(target);
    if (closed) throw refusal(502, 'proxy closed');
    const chained = upstream && !bypassesProxy(target, upstream.noProxy);
    const connection = await (chained
      ? connectUpstream(target.hostname, port, addresses)
      : connectDirect(unbracket(target.hostname), port, addresses)
    ).catch((error) => {
      if (error.status === 407) console.log('🛡️ Egress proxy: the configured upstream proxy rejected its credentials');
      throw refusal(502, 'upstream connection failed');
    });
    connection.socket.setTimeout(idleMs, () => connection.socket.destroy());
    return connection;
  };

  const forward = async (target, req, res) => {
    const { socket } = await open(target);
    if (res.destroyed) return socket.destroy();
    res.on('close', () => socket.destroy());
    const outgoing = http.request({
      createConnection: () => socket,
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: { ...forwardableHeaders(req.headers), host: target.host, connection: 'close' },
    });
    await new Promise((resolve, reject) => {
      outgoing.on('error', reject);
      const noResponse = () => reject(new Error('no response'));
      outgoing.on('close', noResponse);
      outgoing.on('response', (incoming) => {
        outgoing.off('close', noResponse);
        // writeHead throws on a status code or header that the parser let through. The reason phrase
        // is dropped: it carries no meaning and may hold any byte.
        try { res.writeHead(incoming.statusCode, forwardableHeaders(incoming.headers)); }
        catch (error) { reject(error); return; }
        pipeline(incoming, res, () => resolve());
      });
      pipeline(req, outgoing, () => {});
    }).finally(() => socket.destroy());
  };

  const server = http.createServer((req, res) => {
    const refuse = (status, message, headers = {}) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'content-type': 'text/plain', connection: 'close', ...headers });
      res.end(`portos egress proxy: ${message}\n`);
    };
    if (!authorized(req.headers['proxy-authorization'])) {
      return refuse(407, 'proxy credential required', { 'proxy-authenticate': PROXY_REALM });
    }
    // Absolute form only (`GET http://host/path`); https must use CONNECT.
    const target = URL.canParse(req.url) ? new URL(req.url) : null;
    if (!target || target.protocol !== 'http:' || target.username || target.password) {
      return refuse(400, 'only absolute http:// requests are forwarded');
    }
    forward(target, req, res).catch((error) => refuse(error.status ?? 502, error.status ? error.message : 'upstream request failed'));
  });

  server.on('connect', (req, client, head) => {
    const reply = (status, text, extra = '') => client.end(`HTTP/1.1 ${status} ${text}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
    if (!authorized(req.headers['proxy-authorization'])) {
      return reply(407, 'Proxy Authentication Required', `Proxy-Authenticate: ${PROXY_REALM}\r\n`);
    }
    const match = CONNECT_AUTHORITY.exec(String(req.url || ''));
    const port = match ? Number(match[2]) : 0;
    const href = `https://${match?.[1]}:${port}/`;
    if (!match || port < 1 || port > 65535 || !URL.canParse(href)) return reply(400, 'Bad Request');
    open(new URL(href)).then(({ socket, head: first }) => {
      if (client.destroyed) return socket.destroy();
      client.on('close', () => socket.destroy());
      socket.on('error', () => client.destroy());
      socket.on('close', () => client.end());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (first.length) client.write(first);
      if (head.length) socket.write(head);
      socket.pipe(client);
      client.pipe(socket);
    }).catch((error) => (error.status === 403 ? reply(403, 'Forbidden') : reply(502, 'Bad Gateway')));
  });

  server.on('connection', track);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  // A failed accept (no free file descriptor, for example) loses that connection, not the server process.
  server.on('error', (error) => console.error(`❌ Egress proxy listener: ${error.code || error.name}`));
  const { port } = server.address();

  return {
    url: `http://${PROXY_USER}:${token}@127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      closed = true;
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}
