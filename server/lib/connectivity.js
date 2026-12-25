/**
 * Local port-reachability probe over bare TCP connect, never rejecting: `isPortReachable`.
 *
 * `isPortReachable({host?, port, timeoutMs?})` dials ONE address to answer
 * "is anything listening there yet?"; use it rather than a bind probe whenever another process is
 * expected to own the port, since a bind probe can win the race and kill that process with
 * `EADDRINUSE`.
 *
 * Deliberately NOT a DNS lookup and NOT HTTP/TLS. It never rejects: callers use it as
 * a gate and a failed probe proves nothing.
 */

import net from 'node:net';

export const DEFAULT_PORT_PROBE_TIMEOUT_MS = 500;

// Resolve on connect; reject on error/timeout. The socket timeout guarantees a terminal
// event even if the caller abandons the promise, so no path leaks a socket/fd.
function probeHost({ host, port }, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.removeAllListeners();
      socket.destroy();
      ok ? resolve() : reject(new Error('unreachable'));
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * Is anything listening on `host:port`? Never rejects. Prefer this over a *bind*
 * probe when another process should own the port: a bind can win the race and
 * make that process die with `EADDRINUSE`.
 */
export function isPortReachable({ host = '127.0.0.1', port, timeoutMs = DEFAULT_PORT_PROBE_TIMEOUT_MS } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return probeHost({ host, port }, timeoutMs).then(() => true, () => false);
}
