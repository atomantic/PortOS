/**
 * Send one `/api/peer-media` command to a peer and classify the answers every command shares.
 */
import { peerFetch, readPeerBody } from './peerHttpClient.js';
import { peerBaseUrl } from './peerUrl.js';
import { withAbortTimeout } from '../abortTimeout.js';

// Written out in full: the peer API surface guard reads these literals.
const COMMAND_PATHS = { delete: '/api/peer-media/delete', release: '/api/peer-media/release' };

/** Resolves `{ res, body }` (`body` null when unreadable), or `{ unreachable }` with the answer to return. */
export async function postPeerMediaCommand(peer, action, payload, timeoutMs) {
  let res;
  try {
    res = await withAbortTimeout(timeoutMs, (signal) => peerFetch(`${peerBaseUrl(peer)}${COMMAND_PATHS[action]}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }, peer));
  } catch (err) {
    return { unreachable: { outcome: 'unreachable', detail: err?.message || String(err) } };
  }
  const body = await readPeerBody(res, 'json', { maxBytes: 64 * 1024, idleTimeoutMs: 5000 }).catch(() => null);
  return { res, body };
}

/** The answer for a reply no command recognizes: a 5xx other than 501 is worth a retry. */
export function peerCommandFailure(res, body) {
  const detail = `http-${res.status}${body?.code ? ` ${body.code}` : ''}`;
  return { outcome: res.status >= 500 && res.status !== 501 ? 'unreachable' : 'error', detail };
}
