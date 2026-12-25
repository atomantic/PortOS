/**
 * Start a Node server with a Tailscale or other TLS certificate, with optional loopback HTTP
 * access.
 *
 * An install without a certificate uses HTTP. The loopback mirror gives localhost clients
 * access without the certificate warning associated with the Tailscale IP.
 *
 * Canonical source: PortOS (atomantic/PortOS:lib/tailscale-https.js).
 * PortOS's "Upgrade to TLS" action copies this file verbatim into a managed
 * app's repo, so apps stay self-contained and can run without PortOS.
 *
 * Usage:
 *   import { createTailscaleServers, watchCertReload } from './lib/tailscale-https.js';
 *
 *   const { server, mirror, httpsEnabled } = createTailscaleServers(app, {
 *     certDir: join(DATA_DIR, 'certs')
 *   });
 *   io.attach(server);
 *   if (mirror) io.attach(mirror);
 *   server.listen(PORT, HOST, () => console.log(`up on :${PORT}`));
 *   if (mirror) mirror.listen(MIRROR_PORT, '127.0.0.1');
 *   if (httpsEnabled) watchCertReload(server, CERT_DIR);
 *
 * No side effects at import time — safe to require in any Node project.
 */
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { existsSync, readFileSync, watch } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';

// `cert.pem` + `key.pem` can exist but be empty / partially-written / otherwise
// unparseable when a prior provisioner (tailscale cert, openssl, certbot) was
// interrupted mid-write. createHttpsServer crashes on bad PEMs, taking the
// whole server with it — so we validate parseability here and treat invalid
// files as "no cert", letting createTailscaleServers degrade to plain HTTP
// instead of refusing to boot. createSecureContext is what the HTTPS server
// uses internally, so its acceptance rules are the right thing to mirror.
function loadCert(certDir) {
  if (!certDir) return null;
  const certPath = join(certDir, 'cert.pem');
  const keyPath = join(certDir, 'key.pem');
  if (!existsSync(certPath) || !existsSync(keyPath)) return null;
  let cert, key;
  try {
    cert = readFileSync(certPath);
    key = readFileSync(keyPath);
    createSecureContext({ cert, key });
  } catch {
    return null;
  }
  return { cert, key, certPath, keyPath };
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
export const DEFAULT_HEADERS_TIMEOUT_MS = 60_000;

/**
 * Create the listener(s) for a Node HTTP request handler (express/koa/http).
 * Does NOT call .listen() — the caller wires up Socket.IO / error handlers
 * first, then listens when ready.
 *
 * @param {import('http').RequestListener} handler - express app or plain handler
 * @param {object} [opts]
 * @param {number} [opts.requestTimeout=DEFAULT_REQUEST_TIMEOUT_MS] - total time in ms to receive a request; 0 disables it
 * @param {string} [opts.certDir] - dir containing cert.pem + key.pem
 * @param {boolean} [opts.httpMirror] - when HTTPS is active, also create a plain-HTTP
 *   sibling server bound to 127.0.0.1 for local dev without cert warnings.
 *   Defaults to true when HTTPS is active.
 * @returns {{ server: import('http').Server, mirror: import('http').Server|null, httpsEnabled: boolean }}
 */
export function createTailscaleServers(handler, opts = {}) {
  const { certDir, httpMirror = true, requestTimeout = DEFAULT_REQUEST_TIMEOUT_MS } = opts;
  // Node scans for incomplete headers periodically. Keep the scan close
  // to the deadline; the default interval can delay a 60s cutoff by 30s.
  const httpOptions = {
    requestTimeout,
    headersTimeout: DEFAULT_HEADERS_TIMEOUT_MS,
    connectionsCheckingInterval: 5_000,
  };
  const credentials = loadCert(certDir);
  const httpsEnabled = Boolean(credentials);

  const server = httpsEnabled
    ? createHttpsServer({ ...httpOptions, cert: credentials.cert, key: credentials.key }, handler)
    : createHttpServer(httpOptions, handler);

  const mirror = httpsEnabled && httpMirror ? createHttpServer(httpOptions, handler) : null;

  return { server, mirror, httpsEnabled };
}

/**
 * Watch the cert directory and hot-swap the HTTPS server's SecureContext
 * when they change. Use this when an external process (Tailscale CLI, certbot,
 * ACME client) rotates the cert — new TLS handshakes pick up the renewed cert
 * without a restart. Returns an unsubscribe fn.
 *
 * @param {import('https').Server} httpsServer
 * @param {string} certDir
 * @param {object} [opts]
 * @param {(msg: string) => void} [opts.log=console.log]
 * @returns {() => void} stop — cancels the watcher
 */
export function watchCertReload(httpsServer, certDir, opts = {}) {
  const log = opts.log || console.log;
  if (!httpsServer || typeof httpsServer.setSecureContext !== 'function') {
    return () => {};
  }
  const certPath = join(certDir, 'cert.pem');
  const keyPath = join(certDir, 'key.pem');

  let pending = null;
  const reload = () => {
    clearTimeout(pending);
    pending = setTimeout(() => {
      if (!existsSync(certPath) || !existsSync(keyPath)) return;
      try {
        httpsServer.setSecureContext({
          cert: readFileSync(certPath),
          key: readFileSync(keyPath)
        });
        log(`🔒 cert hot-reloaded from ${certDir}`);
      } catch (err) {
        log(`⚠️ cert reload failed: ${err.message}`);
      }
    }, 500);
  };

  // Watch the directory, not the files: Tailscale/certbot rotate via temp+rename,
  // which unlinks the watched inode so a per-file watcher goes silent after the
  // first rotation. A null filename (some platforms) reloads conservatively.
  let watcher = null;
  try {
    watcher = watch(certDir, (_event, filename) => {
      if (!filename || filename === 'cert.pem' || filename === 'key.pem') reload();
    });
    watcher.on('error', (err) => {
      log(`⚠️ cert watch error on ${certDir}: ${err.message}`);
      watcher.close();
    });
  } catch (err) {
    log(`⚠️ failed to watch ${certDir}: ${err.message}`);
  }

  return () => {
    clearTimeout(pending);
    watcher?.close();
  };
}

/**
 * True when `certDir` contains a usable cert+key pair.
 * @param {string} certDir
 */
export function hasTailscaleCert(certDir) {
  return Boolean(loadCert(certDir));
}
