/** Fetch one public web page and turn it into plain text, behind the strict public-address guard. */

import { htmlToText } from './htmlToText.js';
import { fetchPublicText } from './safeUrlFetch.js';

const PAGE_TYPES = ['', 'text/html', 'text/plain', 'application/xhtml+xml'];
const isPageType = (contentType) => PAGE_TYPES.includes(contentType);

/**
 * Every hop is vetted as public-only and the body is size and time limited. Never throws.
 *
 * `accepts(contentType)` decides which bodies are read. Resolves to
 * `{ text, contentType, url }` (the raw body and the address it came from) or
 * `{ failure, status? }`, where `failure` is `unsafe`, `status`, `type`, `size`,
 * `timeout`, `failed` (network error or refused redirect) or `unreadable`.
 */
export async function fetchPageText(url, { maxBytes, timeoutMs, signal, accepts = isPageType }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const bounded = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let contentType = '';
  let responseUrl = url;
  let refusal = null;
  try {
    const text = await fetchPublicText(url, {
      blockPrivate: true,
      timeoutMs,
      maxBytes,
      signal: bounded,
      acceptResponse(response, finalUrl) {
        responseUrl = finalUrl;
        contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (!response.ok || response.status === 206) refusal = { failure: 'status', status: response.status };
        else if (!accepts(contentType)) refusal = { failure: 'type' };
        return !refusal;
      },
      onOversize() { refusal = { failure: 'size' }; },
    });
    if (text != null) return { text, contentType, url: responseUrl };
    return bounded.aborted ? { failure: 'timeout' } : refusal ?? { failure: 'failed' };
  } catch (error) {
    if (bounded.aborted) return { failure: 'timeout' };
    return { failure: error.code === 'UNSAFE_URL' || error.status === 400 ? 'unsafe' : 'unreadable' };
  }
}

/**
 * The text of a fetched page, one line per rendered block. Source-code line wrapping in HTML is
 * whitespace; only block boundaries split it. `options` go to `htmlToText`.
 */
export const renderPageText = (text, contentType, options) => (contentType === 'text/plain'
  ? text
  : htmlToText(text.replace(/\s+/gu, ' ').trim(), { ...options, pageBlocks: true }));
