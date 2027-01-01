/**
 * The user's own HTTP(S) proxy, for an egress guard that must chain to it: read it from the environment, match its
 * exclusions and open a CONNECT tunnel through it.
 */

import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

const CONNECT_TIMEOUT_MS = 30_000;
/** A URL hostname without the brackets of an IPv6 literal. */
export const unbracket = (host) => host.replace(/^\[(.*)\]$/, '$1');

// Claude Code's own order. It never reads ALL_PROXY, so that one is not an upstream here either.
const PROXY_KEYS = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY'];
const NO_PROXY_KEYS = ['no_proxy', 'NO_PROXY'];

// The first layer that sets any of `keys` decides, so an empty value turns an outer setting off.
function firstSetting(layers, keys) {
  const layer = layers.find((env) => keys.some((key) => env?.[key] != null));
  return keys.map((key) => layer?.[key]).find(Boolean) || '';
}

function parseUpstream(value) {
  const text = String(value).trim();
  const href = /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  try {
    const url = new URL(href);
    if (!['http:', 'https:'].includes(url.protocol)) throw new TypeError();
    const credential = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    return { url, credential: credential === ':' ? null : credential };
  } catch {
    // Never quote the value: it can hold a password.
    throw new TypeError('The configured proxy cannot be used for a web-only run. Set HTTPS_PROXY to an http:// or https:// proxy URL.');
  }
}

/**
 * The upstream proxy configured in `layers` (highest precedence first), or null.
 * Throws on a value that is not an HTTP(S) proxy URL, so a run never silently
 * skips a proxy the user set.
 *
 * @returns {{ url: URL, credential: string|null, noProxy: string } | null}
 */
export function upstreamProxyFromEnv(...layers) {
  const value = firstSetting(layers, PROXY_KEYS);
  return value ? { ...parseUpstream(value), noProxy: firstSetting(layers, NO_PROXY_KEYS) } : null;
}

/** Whether the `NO_PROXY` list `exclusions` exempts `url` from the proxy. */
export function bypassesProxy(url, exclusions) {
  const host = unbracket(url.hostname).toLowerCase();
  return exclusions.split(/[\s,]+/).some((exclusion) => {
    if (exclusion === '*') return true;
    if (!exclusion) return false;
    const port = isIP(unbracket(exclusion)) ? null : exclusion.match(/:(\d+)$/);
    if (port && port[1] !== (url.port || (url.protocol === 'http:' ? '80' : '443'))) return false;
    const domain = unbracket(port ? exclusion.slice(0, port.index) : exclusion).toLowerCase().replace(/^\*?\./, '');
    return host === domain || (!isIP(host) && host.endsWith('.' + domain));
  });
}

/**
 * Open a tunnel to `authority` (`host:port`) through `upstream`. `onSocket` gets
 * the socket as soon as it exists, so the caller can end it at any time.
 * Rejects with `status` set when the proxy answered with a refusal.
 *
 * @returns {Promise<{ socket: import('node:net').Socket, head: Buffer }>}
 */
export function openUpstreamTunnel({ url, credential }, authority, onSocket) {
  const secure = url.protocol === 'https:';
  const host = unbracket(url.hostname);
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({
      agent: false,
      host,
      port: url.port || (secure ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      timeout: CONNECT_TIMEOUT_MS,
      // Otherwise Node derives the TLS name from the Host header, which names the target.
      ...(secure ? { servername: isIP(host) ? '' : host } : {}),
      headers: {
        host: authority,
        ...(credential ? { 'proxy-authorization': `Basic ${Buffer.from(credential).toString('base64')}` } : {}),
      },
    });
    req.on('socket', onSocket);
    req.on('connect', (res, socket, head) => {
      if (res.statusCode >= 200 && res.statusCode < 300) return resolve({ socket, head });
      socket.destroy();
      reject(Object.assign(new Error(`upstream proxy answered ${res.statusCode}`), { status: res.statusCode }));
    });
    req.on('timeout', () => req.destroy(new Error('upstream proxy timed out')));
    req.on('error', reject);
    req.end();
  });
}
