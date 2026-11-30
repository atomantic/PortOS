/**
 * The request prototype every incoming request gets: `get`, `query`, `path`, `ip`, `secure`, `protocol`, `fresh`, `range` and friends.
 *
 * Ported from express 5.3.0 `lib/request.js` (MIT, see LICENSE.upstream).
 * `req.query` is re-parsed on every read with `node:querystring` (a
 * null-prototype object), as Express's default "simple" query parser does.
 * `ip`, `protocol` and `hostname` honour the app's `trust proxy fn`; PortOS
 * leaves it at its default (`false`), so they describe the socket and the Host
 * header and ignore `X-Forwarded-*`.
 */

import { IncomingMessage } from 'node:http';
import { isFresh, parseRange } from './conditional.js';
import { parseUrl } from './requestUrl.js';

/** The X-Forwarded-For chain nearest-first after the socket address, cut at the first untrusted hop (proxy-addr's `alladdrs`). */
function forwardedAddresses(req, trust) {
  const header = req.headers['x-forwarded-for'] || '';
  const proxyAddrs = [];
  let end = header.length;
  let start = header.length;
  for (let i = header.length - 1; i >= 0; i--) {
    switch (header.charCodeAt(i)) {
      case 0x20:
        if (start === end) start = end = i;
        break;
      case 0x2c:
        if (start !== end) proxyAddrs.push(header.substring(start, end));
        start = end = i;
        break;
      default:
        start = i;
        break;
    }
  }
  if (start !== end) proxyAddrs.push(header.substring(start, end));
  const addrs = [req.socket ? req.socket.remoteAddress : req.connection?.remoteAddress, ...proxyAddrs];
  for (let i = 0; i < addrs.length - 1; i++) {
    if (!trust(addrs[i], i)) {
      addrs.length = i + 1;
      break;
    }
  }
  return addrs;
}

const request = Object.create(IncomingMessage.prototype);

const defineGetter = (name, getter) => Object.defineProperty(request, name, { configurable: true, enumerable: true, get: getter });

request.get = function header(name) {
  if (!name) throw new TypeError('name argument is required to req.get');
  if (typeof name !== 'string') throw new TypeError('name must be a string to req.get');
  const lc = name.toLowerCase();
  if (lc === 'referer' || lc === 'referrer') return this.headers.referrer || this.headers.referer;
  return this.headers[lc];
};
request.header = request.get;

/** Parse the Range header against `size` (range-parser rules); undefined without a Range header. */
request.range = function range(size, options) {
  const value = this.get('Range');
  if (!value) return undefined;
  return parseRange(size, value, options);
};

defineGetter('query', function query() {
  const queryparse = this.app.get('query parser fn');
  if (!queryparse) return Object.create(null);
  return queryparse(parseUrl(this).query);
});

defineGetter('protocol', function protocol() {
  const proto = this.socket.encrypted ? 'https' : 'http';
  const trust = this.app.get('trust proxy fn');
  if (!trust(this.socket.remoteAddress, 0)) return proto;
  const header = this.get('X-Forwarded-Proto') || proto;
  const index = header.indexOf(',');
  return index !== -1 ? header.substring(0, index).trim() : header.trim();
});

defineGetter('secure', function secure() {
  return this.protocol === 'https';
});

defineGetter('ip', function ip() {
  const addrs = forwardedAddresses(this, this.app.get('trust proxy fn'));
  return addrs[addrs.length - 1];
});

defineGetter('ips', function ips() {
  const addrs = forwardedAddresses(this, this.app.get('trust proxy fn'));
  addrs.reverse().pop();
  return addrs;
});

defineGetter('path', function path() {
  return parseUrl(this).pathname;
});

defineGetter('host', function host() {
  const trust = this.app.get('trust proxy fn');
  let val = this.get('X-Forwarded-Host');
  if (!val || !trust(this.socket.remoteAddress, 0)) val = this.get('Host');
  else if (val.indexOf(',') !== -1) val = val.substring(0, val.indexOf(',')).trimEnd();
  return val || undefined;
});

defineGetter('hostname', function hostname() {
  const host = this.host;
  if (!host) return undefined;
  const offset = host[0] === '[' ? host.indexOf(']') + 1 : 0;
  const index = host.indexOf(':', offset);
  return index !== -1 ? host.substring(0, index) : host;
});

defineGetter('fresh', function fresh() {
  const method = this.method;
  const res = this.res;
  const status = res.statusCode;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'QUERY') return false;
  if ((status >= 200 && status < 300) || status === 304) {
    return isFresh(this.headers, { etag: res.get('ETag'), 'last-modified': res.get('Last-Modified') });
  }
  return false;
});

defineGetter('stale', function stale() {
  return !this.fresh;
});

defineGetter('xhr', function xhr() {
  return (this.get('X-Requested-With') || '').toLowerCase() === 'xmlhttprequest';
});

export default request;
