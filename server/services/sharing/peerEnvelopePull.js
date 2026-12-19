// Shared fetch → byte-cap → Zod-validate step for the full-sync peer pull sweeps (media library, CoS
// history/tasks, eidoverse foundations). Keep imports narrow so the lightweight sweeps
// stay out of the asset graph (see importScoping.test.js).
//
// `peerFetch`'s `maxBytes` only stream-caps the HTTPS shim; a plain-HTTP peer delegates to native
// fetch, which ignores it, so a chunked body would buffer unbounded. The declared content-length is
// the fast path and `readPeerBody` caps the streamed read.

import { peerLogLabel } from '../instances/peerRecord.js';
import { peerFetch, readPeerBody } from '../../lib/peer/peerHttpClient.js';
import { RESPONSE_TOO_LARGE } from '../../lib/httpClient.js';
import { withAbortTimeout } from '../../lib/abortTimeout.js';

/**
 * @param {object} peer
 * @param {string} url
 * @param {{ maxBytes:number, timeoutMs:number, headers?:object, schema:{safeParse:Function}, label:string }} opts
 *   `label` names the payload in logs.
 * @returns {Promise<{ ok:true, data:any } | { ok:false, skipped:'unreachable'|'too-large'|'invalid' }>}
 */
export async function fetchPeerJsonEnvelope(peer, url, { maxBytes, timeoutMs, headers, schema, label }) {
  const res = await withAbortTimeout(timeoutMs, (signal) =>
    peerFetch(url, { signal, maxBytes, ...(headers ? { headers } : {}) }, peer))
    .catch(() => null);
  if (!res || !res.ok) return { ok: false, skipped: 'unreachable' };
  const declaredLen = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    console.log(`⚠️ peerSync: ${label} from ${peerLogLabel()} too large (${declaredLen} > ${maxBytes}) — skipping`);
    return { ok: false, skipped: 'too-large' };
  }
  let tooLarge = false;
  const body = await readPeerBody(res, 'json', { maxBytes }).catch((err) => {
    tooLarge = err?.code === RESPONSE_TOO_LARGE;
    return null;
  });
  if (tooLarge) {
    console.log(`⚠️ peerSync: ${label} from ${peerLogLabel()} streamed past ${maxBytes} bytes — skipping`);
    return { ok: false, skipped: 'too-large' };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    console.log(`⚠️ peerSync: ${label} from ${peerLogLabel()} failed validation — skipping`);
    return { ok: false, skipped: 'invalid' };
  }
  return { ok: true, data: parsed.data };
}
