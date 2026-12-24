// Bun `--preload` module for the managed Eidoverse sequencer: binds it to loopback, refuses other sites' browser
// requests, and trusts typed names there.
//
// Upstream hardcodes `hostname: "0.0.0.0"` and reads no bind-address variable,
// and PortOS does not edit the external checkout (#17865). Everything that needs
// the sequencer reaches it on 127.0.0.1. Must stay importable by Bun with no
// PortOS runtime state: it runs inside the third-party process. Under Node
// (tests) there is no global `Bun`.
//
// A running sequencer keeps the code it was started with, and PortOS replaces it
// only when this file's path changes: rename the file when a change here must
// reach running installs (`RETIRED_PRELOAD_FILES` in eidoverseStartCommand.js).
import { EIDOVERSE_PORT } from './eidoversePort.js';

const LOOPBACK = '127.0.0.1';
const LOOPBACK_AUTHORITY = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

// Bun falls back to these variables when `serve` gets no port.
const requestedPort = (options, env) => Number(
  options?.port ?? env.BUN_PORT ?? env.PORT ?? env.NODE_PORT ?? 3000,
);

/**
 * Loopback keeps other machines out, not web pages open in a browser on this
 * one: CORS does not cover WebSockets or simple requests, and a rebound name
 * makes a page same-origin. The PortOS proxy admits the operator first, then
 * sends the loopback Host and `X-Forwarded-Host`; a page can set that header
 * only after a CORS preflight, which is refused here. Clients that are not
 * browsers send no Origin.
 */
function isForeignBrowserRequest(headers) {
  const host = headers.get('host') ?? '';
  if (!LOOPBACK_AUTHORITY.test(host)) return true;
  const origin = headers.get('origin');
  return origin !== null && !headers.has('x-forwarded-host') && origin !== `http://${host}`;
}

// Upstream answers every route, WebSocket upgrades included, from `fetch`.
const refuseForeign = (fetch) => function guardedFetch(req, ...rest) {
  if (isForeignBrowserRequest(req.headers)) {
    return new Response('Open Eidoverse through PortOS. Requests from other sites are refused.', { status: 403 });
  }
  return fetch.call(this, req, ...rest);
};

export function installLoopbackServe(bun, env = process.env) {
  const serve = bun.serve;
  bun.serve = (options, ...rest) => serve.call(
    bun,
    requestedPort(options, env) === EIDOVERSE_PORT
      ? { ...options, hostname: LOOPBACK, fetch: refuseForeign(options.fetch) }
      : options,
    ...rest,
  );
}

/**
 * A PortOS install has one human and no Eidoverse sign-in, so a name is the
 * stable identity PortOS grants Owner to. Upstream warns this is for private
 * servers only: it is set only for the managed port, which is bound to loopback
 * and refuses other sites' pages above. The PortOS proxy admits the operator
 * alone and rewrites federated visitors to guests, which TRUST_NAMES never
 * applies to. An operator's own value is kept.
 */
export function trustNamesOnLoopback(env = process.env) {
  if (Number(env.PORT) === EIDOVERSE_PORT && env.TRUST_NAMES === undefined) env.TRUST_NAMES = '1';
}

if (globalThis.Bun) {
  trustNamesOnLoopback();
  installLoopbackServe(globalThis.Bun);
}
