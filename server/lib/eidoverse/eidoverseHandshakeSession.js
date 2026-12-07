/** Read the human's Eidoverse sign-in from a same-origin PortOS Socket.IO handshake. */
import { isCrossOrigin, parseCookie } from '../../../lib/portosAuthCore.js';
import { PEER_SOCKET_ROOM } from '../socketAudience.js';

const SESSION = /^[a-f0-9]{64}$/;

/**
 * The Worlds `ew_sess` HttpOnly cookie may prove an existing world owner. It is
 * accepted only from this install's own page, never from an event body, and
 * callers must keep it in memory: never log, persist or echo it.
 */
export function eidoverseSessionFromHandshake(handshake) {
  const headers = handshake?.headers;
  if (!headers) return null;
  const site = headers['sec-fetch-site'];
  const sameOrigin = !isCrossOrigin({ headers })
    && (site === 'same-origin' || Boolean(headers.origin && headers.host))
    && !['cross-site', 'same-site'].includes(site);
  const session = sameOrigin ? parseCookie(headers.cookie, 'ew_sess') : null;
  return SESSION.test(session ?? '') ? session : null;
}

/** Distinct sessions carried by connected operator sockets (peer relays excluded). */
export function connectedEidoverseSessions(io) {
  const sessions = new Set();
  for (const socket of io?.of?.('/')?.sockets?.values() ?? []) {
    if (socket.rooms?.has(PEER_SOCKET_ROOM)) continue;
    const session = eidoverseSessionFromHandshake(socket.handshake);
    if (session) sessions.add(session);
  }
  return [...sessions];
}
