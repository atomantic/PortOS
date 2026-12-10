/** Read the configured native app listener without launching commands or making HTTP requests. */

import { connect } from 'node:net';

const LOOPBACK_UNAVAILABLE_CODES = new Set(['EAFNOSUPPORT', 'EPROTONOSUPPORT', 'EADDRNOTAVAIL']);

function probeLoopback(host, port) {
  return new Promise(resolve => {
    const socket = connect({ host, port });
    const finish = (status) => { socket.destroy(); resolve(status); };
    socket.once('connect', () => finish('online'));
    socket.once('error', ({ code }) => {
      // A literal IPv6 loopback has no route when IPv6 is disabled. Do not
      // classify other unreachable errors (or IPv4 network failures) as a stop.
      const unavailable = LOOPBACK_UNAVAILABLE_CODES.has(code) || (host === '::1' && code === 'ENETUNREACH');
      finish(code === 'ECONNREFUSED' ? 'refused' : unavailable ? 'unavailable' : 'unknown');
    });
    socket.setTimeout(500, () => finish('unknown'));
  });
}

// Literal loopback addresses only: no DNS, HTTP, custom headers or remote access.
// Probe in parallel so the second family cannot extend the socket timeout.
export async function readAppLifecycleStatus(app) {
  const port = app.lifecycle?.statusPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'unknown';
  const states = await Promise.all([probeLoopback('127.0.0.1', port), probeLoopback('::1', port)]);
  if (states.includes('online')) return 'online';
  // A disabled address family cannot host the app, but an ambiguous socket
  // error (including a timeout) is not evidence that the app is stopped.
  return states.includes('refused') && !states.includes('unknown') ? 'stopped' : 'unknown';
}
