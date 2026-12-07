/** Read the human's Eidoverse sign-in from a same-origin PortOS Socket.IO handshake. */
import { isCrossOrigin, parseCookie } from '../../../lib/portosAuthCore.js';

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
