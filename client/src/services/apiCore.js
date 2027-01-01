/**
 * `request()` and `uploadBody()` (stream File/Blob multipart; legacy base64 JSON) + stable PortOS-app
 * id.
 *
 * Shared error / toast handling.
 */

import toast from '../components/ui/Toast';
import { signInToast } from '../lib/signInToast.js';
import { formatCount } from '../lib/formatters.js';
import { trackRequest } from './actionFeedback.js';
import { isDatabaseUnavailableCode, reportDatabaseUnavailable } from './databaseStatus.js';

export const API_BASE = '/api';
export const SILENT_REQUEST_HEADER = 'X-PortOS-Silent';

// Stable ID for the PortOS baseline app (mirrors server PORTOS_APP_ID). Defined
// in the dependency-free lib/appIdentity.js and re-exported here so callers that
// only need the id don't drag this module's React import along with it.
export { PORTOS_APP_ID } from '../lib/appIdentity.js';

// Bounce to /login when the auth gate (server: services/authGate.js) rejects a
// request with 401 + AUTH_REQUIRED. Shared by request() AND the streaming-fetch
// helpers (apiLocalLlm.streamLocalLlmTest, etc.) that bypass request() to read a
// stream body but must still honor session expiry — otherwise a session that
// lapses mid-feature just errors in place instead of re-authenticating.
export function maybeRedirectToLogin(response, error) {
  if (response.status === 401 && error?.code === 'AUTH_REQUIRED' && typeof window !== 'undefined') {
    if (!window.location.pathname.startsWith('/login')) {
      const next = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.replace(`/login?next=${next}`);
    }
  }
}

// PortOS answers every /api error with JSON, so a bodyless 502/503/504 came
// from a proxy in front of it (the Vite dev proxy, `tailscale serve`) while the
// server was down or restarting. Say that instead of a bare status code.
const GATEWAY_STATUSES = new Set([502, 503, 504]);
const bodylessError = (status) => (GATEWAY_STATUSES.has(status)
  ? { error: `No response from the PortOS server (HTTP ${status}) — it may be restarting. Try again in a moment.`, code: 'SERVER_UNREACHABLE' }
  : {});

// Shared `!response.ok` envelope: parse the server's JSON error body, bounce to
// /login on session expiry, and throw an Error carrying `.code`/`.status`/
// `.context` from the response. Toasting is NOT done here — request() does its
// own (with `silent` support); the streaming/blob callers that bypass request()
// to read a raw Response deliberately surface their own errors instead.
export async function throwApiError(response) {
  // A valid JSON body that isn't an object (e.g. a bare `null`) parses
  // successfully but has no `.error`/`.code`/`.context` to read — fall back
  // to the same HTTP-status shape used when the body isn't JSON at all.
  const parsedError = await response.json().catch(() => null);
  const error =
    parsedError && typeof parsedError === 'object' ? parsedError : bodylessError(response.status);
  // Auth gate (server: services/authGate.js) returns 401 with code AUTH_REQUIRED
  // for any /api request without a valid session. Bounce to /login so the
  // user can re-authenticate; skip if we're already there.
  maybeRedirectToLogin(response, error);
  const message = error.error || (response.status === 408 ? 'Request timed out' : `HTTP ${response.status}`);
  const details = error?.context?.details;
  const notes = Array.isArray(details) ? details.slice(0, 3)
    .map((detail) => (detail?.path ? `${detail.path}: ${detail.message}` : detail?.message))
    .filter((note) => typeof note === 'string' && note.trim()) : [];
  const { issueCount, issueCountIsLowerBound, truncated } = error.context ?? {};
  if (Number.isSafeInteger(issueCount) && issueCount > notes.length) {
    const more = issueCount - notes.length;
    const count = `${issueCountIsLowerBound ? 'at least ' : ''}${formatCount(more)}`;
    notes.push(`and ${count} more validation ${more === 1 ? 'issue' : 'issues'}`);
  } else if (truncated) {
    notes.push('additional validation details omitted');
  }
  const err = new Error(notes.length ? `${message} — ${notes.join('; ')}` : message);
  err.code = error?.code;
  err.status = response.status;
  // Forward structured context the server attached to the error (e.g.
  // ERR_PARTIAL_COMMIT_ISSUES carries `{ universeId, seriesId,
  // arcAlreadyPersisted, skipArcOnRetry }` so the Importer client can
  // shape its retry without re-overwriting persisted state).
  if (error?.context) err.context = error.context;
  throw err;
}

// Streaming callers use the same structured validation messages as request().
export const throwStreamApiError = throwApiError;

// A request started from a tap marks the tapped button busy until it settles
// (services/actionFeedback.js), so every action responds at once.
export function request(endpoint, options = {}) {
  return trackRequest(performRequest(endpoint, options));
}

// Shell bootstrap reads (settings, voice config, capabilities) are fetched by
// several concurrently mounted components. Share one in-flight request per key;
// the entry clears on settle so later calls (e.g. after a socket push) refetch.
// Each caller gets its own clone so one consumer's mutation can't leak into another.
const inflightReads = new Map();
// Options that change error handling are part of the key, so a silent caller never
// joins (or starts) a flight whose failure toasts, and vice versa.
//
// With `signalSafe`, `start` is shared by every joiner, so it must NOT capture any
// one caller's `options.signal`. A caller's signal only rejects that caller's own wait: it never
// aborts the shared request that peers (or a remount) are still reading.
// `ttlMs` keeps a successful result for later sequential callers (e.g. a lazy route
// chunk mounting just after the sidebar read settled); `invalidateReads` drops it.
export function singleFlightRead(endpoint, start, options = {}, { ttlMs = 0, signalSafe = false } = {}) {
  // Default: a caller-owned signal bypasses sharing, because most `start` closures
  // forward `options.signal` into the request. `signalSafe` callers guarantee theirs doesn't.
  if (options.signal && !signalSafe) return start();
  const key = `${endpoint}|silent:${!!options.silent}|hco:${!!options.hostControlOptional}`;
  let entry = inflightReads.get(key);
  if (entry?.expiresAt && entry.expiresAt <= Date.now()) {
    inflightReads.delete(key);
    entry = undefined;
  }
  if (!entry) {
    const created = { expiresAt: 0 };
    created.promise = start().then(
      (value) => {
        if (inflightReads.get(key) !== created) return value;
        if (ttlMs > 0) created.expiresAt = Date.now() + ttlMs;
        else inflightReads.delete(key);
        return value;
      },
      (error) => {
        if (inflightReads.get(key) === created) inflightReads.delete(key);
        throw error;
      }
    );
    inflightReads.set(key, created);
    entry = created;
  }
  const { signal } = options;
  const shared = signal
    ? Promise.race([
        entry.promise,
        new Promise((_, reject) => {
          const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        }),
      ])
    : entry.promise;
  return shared.then((value) => (value && typeof value === 'object' ? structuredClone(value) : value));
}

/** Drop cached and in-flight shared reads whose endpoint starts with `prefix`. */
export function invalidateReads(prefix) {
  for (const key of [...inflightReads.keys()]) {
    if (key.startsWith(prefix)) inflightReads.delete(key);
  }
}

export function createServerUnreachableError(cause) {
  return Object.assign(new Error('Server unreachable — check your connection and try again', { cause }), {
    code: 'SERVER_UNREACHABLE',
  });
}

export function createRequestTimeoutError(timeoutMs, cause) {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return Object.assign(
    new Error(`Request timed out after ${seconds}s — try again`, cause ? { cause } : undefined),
    { code: 'REQUEST_TIMEOUT', status: 408, timeoutMs },
  );
}

function mapFetchFailure(error, signal) {
  if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'SERVER_UNREACHABLE' || error?.code === 'REQUEST_TIMEOUT') throw error;
  throw createServerUnreachableError(error);
}

// Leave HTTP responses intact for callers that read the body, headers or a
// feature-specific status. Browser authentication uses the same-origin cookie.
// Callers for proven safe reads may pass an explicit positive `timeoutMs` to
// bound waiting for response headers; `callerSignal` stays linked through body
// consumption so caller cancellation still aborts body reads.
export function rawFetch(endpoint, options = {}) {
  const { timeoutMs, signal: callerSignal, ...rest } = options;
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;

  if (!hasTimeout) {
    const fetchOptions = { credentials: 'same-origin', ...rest };
    if (callerSignal !== undefined) fetchOptions.signal = callerSignal;
    return fetch(`${API_BASE}${endpoint}`, fetchOptions)
      .catch((error) => mapFetchFailure(error, callerSignal));
  }

  const timeoutController = new AbortController();
  let timedOut = false;
  let timer = null;

  if (!callerSignal?.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(createRequestTimeoutError(timeoutMs));
    }, timeoutMs);
  }

  const signal = callerSignal
    ? AbortSignal.any([callerSignal, timeoutController.signal])
    : timeoutController.signal;

  return fetch(`${API_BASE}${endpoint}`, {
    credentials: 'same-origin',
    ...rest,
    signal,
  }).then(
    (response) => {
      clearTimeout(timer);
      return response;
    },
    (error) => {
      clearTimeout(timer);
      if (timedOut && !callerSignal?.aborted) {
        throw createRequestTimeoutError(timeoutMs, error);
      }
      return mapFetchFailure(error, callerSignal);
    },
  );
}

// Toast and `error.toasted` contract for a failed request, shared by
// `performRequest` and wrappers that share one silent request between callers
// (services/apiProviderListCache.js). Callers must have handled caller-initiated
// aborts and reported database outages already.
export function presentRequestError(err, { silent = false, hostControlOptional = false } = {}) {
  // The inline DatabaseStatusBanner owns database outages: no toast.
  if (isDatabaseUnavailableCode(err.code)) {
    if (!silent) err.toasted = true;
    return;
  }
  // A host-control refusal surfaces even from a silent caller: the operator
  // pressed a button that ran nothing. A `hostControlOptional` read was not a
  // button press and shows the refusal itself.
  if (err.code === 'HOST_CONTROL_FORBIDDEN') {
    if (!hostControlOptional) toast.error(err.message);
    err.toasted = !hostControlOptional;
    return;
  }
  if (silent) return;
  // The user has seen it, so a caller that ignores the rejection is not a
  // defect to report (lib/clientErrorReporter.js).
  err.toasted = true;
  // Platform unavailability is a warning, not an error
  if (err.code === 'PLATFORM_UNAVAILABLE') {
    toast(err.message, { icon: '⚠️' });
  } else if (err.code !== 'AUTH_REQUIRED') {
    signInToast('error', err.message, err.context?.livePath);
  }
}

async function performRequest(endpoint, options = {}) {
  // `hostControlOptional` marks a background read whose caller renders its own
  // "needs operator authority" state, so a host-control refusal does not toast.
  const { silent, responseType, hostControlOptional, ...fetchOptions } = options;
  // Skip the JSON content-type header for FormData bodies — the browser must
  // set `multipart/form-data; boundary=…` itself, and any pre-supplied value
  // (including ours) suppresses the auto-boundary and breaks the upload.
  const isFormData = fetchOptions.body instanceof FormData;
  const baseHeaders = isFormData ? {} : { 'Content-Type': 'application/json' };
  const config = {
    ...fetchOptions,
    headers: {
      ...baseHeaders,
      ...(silent ? { [SILENT_REQUEST_HEADER]: '1' } : {}),
      ...fetchOptions.headers
    }
  };

  let response;
  try {
    response = await rawFetch(endpoint, config);
    if (!response.ok) await throwApiError(response);
  } catch (err) {
    // Caller-initiated cancellation belongs to the caller and has no toast;
    // timeout aborts carry `REQUEST_TIMEOUT` and surface normally.
    if (config.signal?.aborted || (err?.name === 'AbortError' && err?.code !== 'REQUEST_TIMEOUT')) throw err;
    // Route database outages into the single inline DatabaseStatusBanner
    // instead of stacking identical error toasts across concurrent widgets.
    if (isDatabaseUnavailableCode(err.code)) reportDatabaseUnavailable(err.message);
    presentRequestError(err, { silent, hostControlOptional });
    throw err;
  }

  // Handle 204 No Content
  if (response.status === 204) {
    return null;
  }

  if (responseType === 'response') return response;
  if (responseType === 'arraybuffer') {
    return response.arrayBuffer();
  }
  // `responseType: 'text'` returns the raw body so callers (e.g. catalog
  // export, which may be JSON, markdown, or YAML) get a string they can
  // wrap in a Blob and trigger a download from. JSON.parse on the caller
  // side when needed.
  if (responseType === 'text') {
    return response.text();
  }
  if (responseType === 'blob') {
    return response.blob();
  }

  return response.json();
}

// Search
// Query string from a filter object, dropping absent/empty values so a cleared
// filter never reaches the server as `?q=`. Returns '' when nothing is set.
export const queryString = (params = {}) => {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    qs.set(key, String(value));
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : '';
};

export const search = (q, options) => request(`/search?q=${encodeURIComponent(q)}`, options);

// Default export for simplified imports
export default {
  get: (endpoint, options) => request(endpoint, { method: 'GET', ...options }),
  post: (endpoint, body, options) => request(endpoint, {
    method: 'POST',
    body: JSON.stringify(body),
    ...options
  }),
  put: (endpoint, body, options) => request(endpoint, {
    method: 'PUT',
    body: JSON.stringify(body),
    ...options
  }),
  delete: (endpoint, options) => request(endpoint, { method: 'DELETE', ...options })
};

// File/Blob uploads stream as multipart; retain base64 JSON for older callers.
export function uploadBody(data, filename) {
  if (data instanceof Blob) {
    const body = new FormData();
    body.append('file', data, filename || data.name || 'upload');
    return body;
  }
  return JSON.stringify({ data, ...(filename ? { filename } : {}) });
}

// A password-free install refuses an operator-only read from another device
// (HOST_CONTROL_FORBIDDEN). Callers that show it inline pass `hostControlOptional`.
export const isHostControlRefusal = (err) => err?.code === 'HOST_CONTROL_FORBIDDEN';

export function isServerUnreachable(err) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!err) return false;
  if (err.code === 'SERVER_UNREACHABLE' || err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND') return true;
  if (err.status === 502 || err.status === 503 || err.status === 504) return true;
  const msg = typeof err === 'string' ? err : err.message || '';
  return /server unreachable|failed to fetch|networkerror|load failed|econnrefused|net::err/i.test(msg);
}

export async function openStreamResponse(fetchPromise, signal) {
  const response = await fetchPromise.catch((error) => mapFetchFailure(error, signal));
  if (!response.ok) await throwStreamApiError(response);
  if (typeof response.body?.getReader !== 'function') throw new Error('This browser cannot read a streamed response');
  return response;
}

function consumeSseFrame(frame, onFrame) {
  let event = 'message';
  const dataLines = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim() || 'message';
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (dataLines.length) return onFrame({ event, data: dataLines.join('\n') });
}

function consumeNdjsonFrame(data, onFrame) {
  if (data.trim()) return onFrame({ event: 'message', data });
}

// Returns true when the caller stops on a frame and false on EOF.
export async function readStreamFrames(response, { format, fatal = false, maxPendingLength = Infinity, allowUnterminatedFrame = true, onFrame }) {
  const decoder = new TextDecoder('utf-8', { fatal });
  const reader = response.body.getReader();
  const separator = format === 'sse' ? /\r?\n\r?\n/ : /\r?\n/;
  const consume = format === 'sse' ? consumeSseFrame : consumeNdjsonFrame;
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      try {
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      } catch (cause) {
        throw Object.assign(new Error('Stream contained invalid UTF-8', { cause }), { code: 'INVALID_STREAM_UTF8' });
      }
      const frames = buffer.split(separator);
      buffer = frames.pop() ?? '';
      if (done && allowUnterminatedFrame) frames.push(buffer);
      for (const frame of frames) {
        if (consume(frame, onFrame) === true) return true;
      }
      if (done) return false;
      if (buffer.length > maxPendingLength) throw new Error('Stream frame exceeded its size limit');
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock?.();
  }
}

// NDJSON callbacks receive decoded JSON values. The shared frame reader owns
// decoder state, cancellation and releasing the reader. Avatar frames are
// newline-delimited, so a partial record at EOF is discarded.
export async function readNdjsonStream(response, onEvent, { maxPendingLength } = {}) {
  if (!response.ok) await throwApiError(response);
  if (!response.body) return;
  await readStreamFrames(response, {
    format: 'ndjson',
    maxPendingLength,
    allowUnterminatedFrame: false,
    onFrame: ({ data }) => { onEvent(JSON.parse(data)); },
  });
}
