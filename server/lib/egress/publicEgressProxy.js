/**
 * Per-job loopback forward proxy that confines an external fetcher (yt-dlp and
 * the ffmpeg it drives) to public http(s) hosts (#23782).
 *
 * Vetting the first URL is not enough when another program does the fetching:
 * a public page can redirect to the loopback HTTP mirror, or serve an HLS/DASH
 * playlist whose segments point at cloud metadata or the LAN. Routed through
 * this proxy, EVERY request — first hop, redirect hop, playlist, segment — is
 * resolved with the strict SSRF posture (`blockPrivate`) and connected to the
 * vetted address itself, so a DNS answer that changes after the check can't
 * redirect the connect (rebinding).
 *
 * Plain http arrives in absolute form and is forwarded; https arrives as a
 * CONNECT tunnel whose host:port is vetted and pinned the same way. The
 * listener binds 127.0.0.1 only and every request must carry this job's
 * random credential, so another local process can't borrow the egress path.
 */

import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { constantEqual, hashToken } from '../../../lib/portosAuthCore.js';
import { resolvePublicHttpUrl } from '../safeUrlFetch.js';
import { logSafeUrl } from './logSafeUrl.js';

const PROXY_USER = 'portos';
const PROXY_REALM = 'Basic realm="portos-egress"';
const UPSTREAM_IDLE_MS = 120_000;
// RFC 9110 hop-by-hop fields, plus the proxy's own credential, never cross the proxy.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
// host:port or [ipv6]:port — the only CONNECT authority shape we accept.
const CONNECT_AUTHORITY = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):(\d{1,5})$/i;

const strictResolve = (href) => resolvePublicHttpUrl(href, { blockPrivate: true });

function forwardableHeaders(headers) {
  const named = String(headers.connection || '').split(',').map((h) => h.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers)
    .filter(([key]) => !HOP_BY_HOP.has(key) && !named.includes(key)));
}

/**
 * Start a proxy for one job.
 *
 * @param {object} [opts]
 * @param {(href: string) => Promise<{safe: boolean, address?: string|null, family?: number}>} [opts.resolveTarget]
 *   SSRF resolver; defaults to the strict public-only resolver. Tests inject a
 *   stand-in for a public host because they have no network.
 * @returns {Promise<{ url: string, close: () => Promise<void> }>} `url` carries
 *   the credential (`http://portos:<token>@127.0.0.1:<port>`).
 */
export async function startPublicEgressProxy({ resolveTarget = strictResolve } = {}) {
  const token = randomBytes(24).toString('hex');
  const expected = hashToken(`${PROXY_USER}:${token}`);
  const sockets = new Set();

  const authorized = (header) => {
    const match = /^Basic\s+(\S+)$/i.exec(String(header || ''));
    return Boolean(match) && constantEqual(hashToken(Buffer.from(match[1], 'base64').toString()), expected);
  };

  // The vetted connect target: the resolved address for a name, or the literal
  // itself (already classified) for an IP. null when the target is refused.
  const vet = async (href) => {
    const resolved = await resolveTarget(href).catch(() => null);
    if (!resolved?.safe) {
      console.log(`🛡️ Egress proxy refused ${logSafeUrl(href)}`);
      return null;
    }
    return { host: resolved.address ?? new URL(href).hostname.replace(/^\[|\]$/g, '') };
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
    vet(target.href).then((pinned) => {
      if (!pinned) return refuse(403, 'destination is not a public address');
      const upstream = http.request({
        host: pinned.host,
        port: target.port || 80,
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers: { ...forwardableHeaders(req.headers), host: target.host, connection: 'close' },
        agent: false,
        timeout: UPSTREAM_IDLE_MS,
      }, (up) => {
        res.writeHead(up.statusCode, up.statusMessage, forwardableHeaders(up.headers));
        up.pipe(res);
      });
      upstream.on('timeout', () => upstream.destroy(new Error('upstream idle timeout')));
      upstream.on('error', () => refuse(502, 'upstream request failed'));
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    }).catch(() => refuse(502, 'upstream request failed'));
  });

  server.on('connect', (req, client, head) => {
    client.on('error', () => {});
    const reply = (status, text, extra = '') => client.end(`HTTP/1.1 ${status} ${text}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
    if (!authorized(req.headers['proxy-authorization'])) {
      return reply(407, 'Proxy Authentication Required', `Proxy-Authenticate: ${PROXY_REALM}\r\n`);
    }
    const match = CONNECT_AUTHORITY.exec(String(req.url || ''));
    const port = match ? Number(match[2]) : 0;
    if (!match || port < 1 || port > 65535 || !URL.canParse(`https://${match[1]}:${port}/`)) {
      return reply(400, 'Bad Request');
    }
    vet(`https://${match[1]}:${port}/`).then((pinned) => {
      if (!pinned) return reply(403, 'Forbidden');
      let established = false;
      const upstream = net.connect({ host: pinned.host, port }, () => {
        established = true;
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.setTimeout(UPSTREAM_IDLE_MS, () => upstream.destroy());
      upstream.on('error', () => (established ? client.destroy() : reply(502, 'Bad Gateway')));
      client.on('close', () => upstream.destroy());
    }).catch(() => reply(502, 'Bad Gateway'));
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address();

  return {
    url: `http://${PROXY_USER}:${token}@127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}
