/**
 * Error handling utilities for graceful server error management
 * Catches errors in async routes and emits Socket.IO events for UI alerting
 *
 * `ServerError` + `asyncHandler` middleware, plus `sendErrorResponse`/`buildErrorEnvelope` for the
 * standard `{ error, code, timestamp }` body outside a handler's catch.
 */

import { emitToOperatorsOn } from './socketAudience.js';
import { EventEmitter } from 'node:events';
import { getErrorCode, ServerError } from './http/serverError.js';
import { scrubSecretTokens } from './secretText.js';
import { redactOutput } from './commandSecurity.js';
import { isClientDisconnect } from './requestAbort.js';

export { ERROR_CODES_BY_STATUS, getErrorCode, ServerError } from './http/serverError.js';

// Global error event emitter for broadcasting errors
export const errorEvents = new EventEmitter();

// Fields commonly attached to Node system errors (e.g. ECONNREFUSED, ENOTFOUND)
// — preserved when unwrapping err.cause for diagnostic logging.
const SYSTEM_ERROR_KEYS = ['code', 'errno', 'syscall', 'hostname', 'address', 'port'];
const FILESYSTEM_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EISDIR', 'ENOTDIR', 'EPERM']);
const FILESYSTEM_ERROR_MESSAGE = 'Filesystem operation failed';
const UPSTREAM_TIMEOUT_MESSAGE = 'A service PortOS called did not answer in time. Try again in a moment.';
const UPSTREAM_UNREACHABLE_MESSAGE = 'A service PortOS called could not be reached. Check that it is running, then try again.';
const SERVER_RESTART_REQUIRED = 'SERVER_RESTART_REQUIRED';
const SERVER_RESTART_MESSAGE = 'The PortOS source changed after this server started. Restart PortOS to load the updated source.';
const reportedModuleLinkFailures = new Set();
const DATABASE_DATA_ERROR = [400, 'INVALID_VALUE', 'A value in the request is not valid.'];
const DATABASE_CONSTRAINT_ERRORS = {
  '23505': [409, 'CONFLICT', 'A record with that identifier already exists.'],
  '23503': [409, 'REFERENCE_NOT_FOUND', 'A referenced record does not exist.'],
};
const DATABASE_INTERNAL_ERROR = [500, 'INTERNAL_ERROR', 'Database operation failed.'];

// Request header sent by client `request(..., { silent: true })` to signal that
// the caller owns error presentation (or is a background poll) and non-critical
// route errors should not broadcast global Socket.IO toast notifications.
export const SILENT_REQUEST_HEADER = 'X-PortOS-Silent';

export function isSilentRequest(req) {
  const raw = req?.get?.(SILENT_REQUEST_HEADER)
    ?? req?.headers?.['x-portos-silent']
    ?? req?.headers?.[SILENT_REQUEST_HEADER];
  if (Array.isArray(raw)) {
    return raw.some((v) => {
      const normalized = String(v).trim().toLowerCase();
      return normalized === '1' || normalized === 'true';
    });
  }
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

// `scheme://user:pass@host` userinfo and credential-bearing query/fragment params
// that the token-SHAPE patterns in secretText.js cannot see (opaque values).
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi;
const URL_SECRET_PARAM_PATTERN = /([?&#;](?:access_?token|refresh_?token|id_?token|token|api_?key|apikey|key|secret|client_?secret|password|passwd|pwd|auth|authorization|signature|sig|code|session|totp)=)[^&#\s"'<>]+/gi;

/**
 * Value-level scrub for any free text that leaves the process through logs,
 * HTTP error envelopes or `error:occurred` sockets: credential-shaped tokens and
 * registered ephemeral secrets (secretText.js), `KEY=value` / JSON secret pairs
 * (commandSecurity.js), URL userinfo and URL query/fragment credentials.
 * Non-strings pass through.
 */
function scrubErrorText(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  return redactOutput(scrubSecretTokens(text))
    .replace(URL_USERINFO_PATTERN, '$1[REDACTED]@')
    .replace(URL_SECRET_PARAM_PATTERN, '$1[REDACTED]');
}

const errorMessage = (error) => scrubErrorText(error.originalMessage || error.message);

const causeSuffix = (error) =>
  error.context?.causeChain ? ` ← ${scrubErrorText(error.context.causeChain)}` : '';

const errorStack = (error) => scrubErrorText(error.originalStack || error.stack);

/**
 * Strip the `?query` and `#fragment` (whichever appears first, plus everything
 * after) from a URL or request path so tokens like `?access_token=…` or
 * `#access_token=…` from an OAuth implicit-grant callback don't leak into
 * server logs or stored error reports. Returns the input unchanged when
 * neither separator is present. Server-side `req.url` never carries a
 * fragment (browsers don't send them), so the fragment strip is a no-op
 * for the `routePath` caller — it's there for the client-error sanitizer.
 */
export function stripQueryString(url) {
  if (typeof url !== 'string') return url;
  const qIndex = url.indexOf('?');
  const hIndex = url.indexOf('#');
  const cut = (qIndex === -1)
    ? hIndex
    : (hIndex === -1 ? qIndex : Math.min(qIndex, hIndex));
  return cut === -1 ? url : url.slice(0, cut);
}

/**
 * Build the path portion of a request URL for logging. Falls back through
 * `originalUrl` → `url` → '/' and runs `stripQueryString` to keep tokens out
 * of server logs.
 */
const routePath = (req) => stripQueryString(req.originalUrl || req.url || '/');

/** Reduce a thrown value to a bounded string for model-facing failure results. */
export const boundedErrorMessage = (error, fallback = 'Request failed', maxChars = 300) =>
  String(error?.message || error || fallback).slice(0, maxChars);

const MAX_VALIDATION_DETAILS = 100;
const MAX_VALIDATION_DETAIL_BYTES = 48 * 1024;
const MAX_VALIDATION_FIELD_CHARS = 2_000;

function boundedValidationPath(path) {
  let joined = '';
  for (const [index, key] of path.entries()) {
    const segment = String(key);
    if (index > 0) joined += '.';
    const remaining = MAX_VALIDATION_FIELD_CHARS - joined.length;
    if (segment.length > remaining) return joined + segment.slice(0, remaining) + '…';
    joined += segment;
  }
  return joined;
}

const rejectedFixedValue = (issue) => issue.code === 'invalid_value';
const issuePathKey = (issue) => JSON.stringify(issue.path.map(String));
const wrongRootType = (issues) => issues.length === 1 && issues[0].code === 'invalid_type' && issues[0].path.length === 0;

/**
 * Pick what to report for a union no form accepted: the issues of the closest
 * form, relative to the union. A field the forms disagree on (`kind`) first
 * rules out the forms that reject its value; with none left, the answer is the
 * allowed values.
 */
function closestFormIssues(forms) {
  const typed = forms.filter((form) => !wrongRootType(form));
  if (!typed.length) {
    const messages = [...new Set(forms.map(([issue]) => issue.message))];
    const expected = [...new Set(forms.map(([issue]) => issue.expected))];
    const received = messages[0].match(/, received .*$/)?.[0] ?? '';
    // `expected` carries the whole list, so an enclosing union keeps every type.
    const list = expected.join(' or ');
    return [{ ...forms[0][0], expected: list, message: messages.length === 1 ? messages[0] : `Invalid input: expected ${list}${received}` }];
  }

  // A field some form does not have at all cannot tell the forms apart.
  const unknownKeys = new Set(typed.flatMap((form) => form
    .filter((issue) => issue.code === 'unrecognized_keys')
    .flatMap((issue) => issue.keys.map((key) => issuePathKey({ path: [...issue.path, key] })))));
  const rejections = new Map();
  typed.forEach((form, index) => {
    for (const issue of form.filter(rejectedFixedValue)) {
      const key = issuePathKey(issue);
      if (unknownKeys.has(key)) continue;
      if (!rejections.has(key)) rejections.set(key, new Map());
      rejections.get(key).set(index, issue);
    }
  });
  // A field some form accepts goes first, so a field every form rejects (`mode`
  // beside `kind`) is judged among the forms still fitting. Then the widest
  // disagreement; on a tie, the narrower value set is the likelier tag.
  const narrowest = (byForm) => Math.min(...[...byForm.values()].map((issue) => issue.values.length));
  const rank = (byForm) => (byForm.size < typed.length ? byForm.size : 0);
  const tags = [...rejections.values()].sort((a, b) => rank(b) - rank(a) || narrowest(a) - narrowest(b));

  let fitting = typed.map((_, index) => index);
  for (const byForm of tags) {
    const next = fitting.filter((index) => !byForm.has(index));
    if (next.length) {
      fitting = next;
      continue;
    }
    const issues = fitting.map((index) => byForm.get(index));
    const values = [...new Set(issues.flatMap((issue) => issue.values))];
    // Forms that all refuse the field for the same values do not differ on it.
    if (issues.every((issue) => issue.values.length === values.length)) continue;
    const allowed = values.map((value) => JSON.stringify(value) ?? String(value)).join('|');
    return [{ ...issues[0], values, message: `Invalid option: expected one of ${allowed}` }];
  }
  return fitting.map((index) => typed[index]).reduce((best, form) => (form.length < best.length ? form : best));
}

/**
 * Replace each bare "no form matched" union issue with the closest form's
 * issues, under the union's own path. A message the schema authored stays.
 */
const expandUnionIssues = (issues) => issues.flatMap((issue) => {
  if (issue.code !== 'invalid_union' || !issue.errors?.length || issue.message !== 'Invalid input') return [issue];
  const forms = issue.errors.map(expandUnionIssues);
  return closestFormIssues(forms).map((inner) => ({ ...inner, path: [...issue.path, ...inner.path] }));
});

/** `path: message`, or the message alone when the issue is about the whole value. */
const describeIssue = (path, message) => (path ? `${path}: ${message}` : message);

export function validationErrorContext(error) {
  const details = [];
  let bytes = 2; // JSON array delimiters.
  let shortened = false;
  const issues = expandUnionIssues(error.issues);
  for (const { path, message } of issues.slice(0, MAX_VALIDATION_DETAILS)) {
    const detail = {
      path: boundedValidationPath(path),
      message: message.length > MAX_VALIDATION_FIELD_CHARS
        ? message.slice(0, MAX_VALIDATION_FIELD_CHARS) + '…'
        : message,
    };
    const size = Buffer.byteLength(JSON.stringify(detail)) + 1;
    if (bytes + size > MAX_VALIDATION_DETAIL_BYTES) break;
    details.push(detail);
    bytes += size;
    shortened ||= detail.path.length > MAX_VALIDATION_FIELD_CHARS || detail.message !== message;
  }

  // Unvisited values might be valid, so the collected count is a lower bound.
  const issueCount = issues.length;
  const truncated = Boolean(error.truncated || shortened || details.length < issueCount);
  return {
    details,
    ...(issueCount > 3 || truncated ? { issueCount, truncated } : {}),
    ...(error.truncated && { issueCountIsLowerBound: true }),
  };
}

/**
 * Throw the standard validation error for a failed safeParse() result.
 */
export function failValidation(parsed) {
  const context = validationErrorContext(parsed.error);
  const message = context.truncated
    ? 'Validation failed'
    : 'Validation failed: ' + context.details.map((i) => describeIssue(i.path, i.message)).join(', ');
  throw new ServerError(message, {
    status: 400,
    code: 'VALIDATION_ERROR',
    ...(context.truncated && { context }),
  });
}

/**
 * Build a service-error → ServerError mapper for route handlers.
 *
 * Domain services throw coded plain Errors (`Object.assign(new Error(msg),
 * { code })`); routes catch them and rethrow as `ServerError`s so the
 * centralized middleware renders the standard `{ error, code, timestamp,
 * context? }` envelope. This factory replaces the ~identical `mapServiceError`
 * copies that had accreted across the pipeline / builder / media routers.
 *
 * @param {Record<string, number>} statusMap  service error `code` → HTTP status.
 * @param {(err: any) => object|undefined} [buildContext]  optional per-error
 *   context builder (e.g. a merge-cascade or delete-guard diagnostic payload);
 *   an empty/undefined result is omitted from the response envelope.
 * @returns {(err: any) => any} mapper — recognized codes become a `ServerError`;
 *   anything else passes through untouched (its own `status`, else a 500).
 */
export function createServiceErrorMapper(statusMap, buildContext) {
  return (err) => {
    const status = statusMap[err?.code];
    if (!status) return err;
    const context = buildContext ? buildContext(err) : undefined;
    return new ServerError(err.message, {
      status,
      code: err.code,
      ...(context && Object.keys(context).length > 0 ? { context } : {}),
    });
  };
}

// Log-line budget for `error.context.details`. Five entries is enough to name
// the offending fields on a typical 400; the char cap keeps a `pg_dump` stderr
// blob (dbAdmin.js puts raw stderr in this field) from swallowing the log.
const LOG_DETAIL_MAX_ENTRIES = 5;
const LOG_DETAIL_MAX_CHARS = 300;

const clampLogText = (value) => {
  const flat = scrubErrorText(String(value)).replace(/\s+/g, ' ').trim();
  return flat.length > LOG_DETAIL_MAX_CHARS ? `${flat.slice(0, LOG_DETAIL_MAX_CHARS)}…` : flat;
};

// Render a single `details` value for the log line by type. Primitives print as
// themselves; arrays/objects become compact single-line JSON. A cycle guard keeps
// a cyclic `details` value to a bounded placeholder instead of throwing inside
// the handler. An empty array prints as `[]` rather than nothing — previously it
// was truthy but summarized to an empty string (see #12586).
const renderDetailValue = (v) => {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v !== 'object') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return '[unserializable]';
  }
};

const describeObjectEntries = (obj) =>
  Object.entries(obj).map(([k, v]) => `${k}=${renderDetailValue(v)}`).join('; ');

const describeDetailEntry = (entry) => {
  if (!entry || typeof entry !== 'object') return String(entry);
  // `validate`/`validateRequest` pre-join the Zod path, but a caller passing raw
  // issues through would leave an array — render it as dot notation, not CSV.
  const path = Array.isArray(entry.path) ? entry.path.join('.') : entry.path;
  const { message } = entry;
  // Nullish, not truthy: a `message` of `0`/`false` is still a message.
  if (path != null && message != null) return describeIssue(path, message);
  if (path != null || message != null) return String(message ?? path);
  // Not a Zod-shaped issue — name its own fields rather than logging a bare '?'.
  return describeObjectEntries(entry) || '?';
};

/**
 * Render `error.context.details` as ONE readable log line.
 *
 * `validateRequest` sets `details` to the full mapped Zod issue array and
 * `dbAdmin` sets it to raw command stderr, so serializing it as JSON emitted a
 * multi-KB escaped blob per sub-500 — against the single-line logging
 * convention and unreadable in PM2 logs. The field/message pairs are the useful
 * part of a 400, so summarize rather than drop: the first few entries, then a
 * `(+N more)` count. The `(+N more)` suffix is appended AFTER the char clamp so
 * a long first entry can't hide how much was elided.
 *
 * The HTTP response still carries its structured details.
 */
const summarizeDetails = (details) => {
  if (Array.isArray(details)) {
    const shown = clampLogText(details.slice(0, LOG_DETAIL_MAX_ENTRIES).map(describeDetailEntry).join('; '));
    const elided = details.length - LOG_DETAIL_MAX_ENTRIES;
    return elided > 0 ? `${shown} (+${elided} more)` : shown;
  }
  if (details && typeof details === 'object') return clampLogText(describeObjectEntries(details));
  return clampLogText(details);
};

const DEGRADED_AVAILABILITY_CODES = new Set([
  'PIPER_VOICE_UNAVAILABLE',
  'SIDECAR_UNAVAILABLE',
  'DATABASE_STATUS_UNAVAILABLE',
  'PROVIDER_GRAPH_UNAVAILABLE',
  'PROVIDER_UNAVAILABLE',
]);

/**
 * stderr means "investigate" (root AGENTS.md). Client errors and expected
 * degraded-availability 503s are answered requests. Other 5xx and critical
 * errors reach stderr.
 */
const isServerFault = (error) => error.severity === 'critical'
  || (error.status >= 500 && !(error.status === 503 && DEGRADED_AVAILABILITY_CODES.has(error.code)));

function logDatabaseUnavailable(error, route) {
  const reason = error.originalMessage ? ` ← ${scrubErrorText(error.originalMessage)}` : '';
  console.error(`🗄️ Database unavailable [${route}]: ${scrubErrorText(error.message)}${reason}`);
}

function logServerRestartRequired(error) {
  // Node puts the importing module's file URL above the source excerpt. A
  // relative requested specifier alone could name files in several directories.
  const module = scrubErrorText(error.originalStack)?.match(/^(file:\/\/[^\r\n]+?):\d+(?::\d+)?\r?\n/)?.[1]
    ?? errorMessage(error);
  if (reportedModuleLinkFailures.has(module)) return;
  reportedModuleLinkFailures.add(module);
  const detail = errorMessage(error).replace(/[\r\n]+/g, ' ');
  console.error(`❌ server restart: ${SERVER_RESTART_MESSAGE} ${detail}`);
}

// Nobody is left to answer and nothing is wrong: one stdout line, no event.
const logCanceledRequest = (req) => console.log(`🛑 Request canceled [${req.method} ${routePath(req)}]: the client disconnected`);

/**
 * Handle rejected route promises with logging, Socket.IO events and the shared
 * HTTP error envelope; delegate failures after streaming starts to middleware.
 */
export function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch((err) => {
      if (isClientDisconnect(err, res)) return logCanceledRequest(req);

      const io = req.app.get('io');
      const error = normalizeError(err);

      // A handler that throws after it started streaming (SSE routes) has no
      // envelope left to write. Hand the NORMALIZED error to the error chain —
      // `errorMiddleware` logs/emits it exactly once and then delegates to
      // Express's finalhandler, which destroys the socket. Passing the raw
      // value would let a falsy throw (`throw null`) read as success and leave
      // the request hanging.
      if (res.headersSent) return next(error);

      // Log the error (skip stack traces for upstream platform issues)
      const route = `${req.method} ${routePath(req)}`;
      const suffix = causeSuffix(error);
      if (error.code === 'PLATFORM_UNAVAILABLE') {
        // An upstream outage, not a defect here — the response already says so.
        console.log(`🌩️ Platform unavailable [${route}]: ${scrubErrorText(error.message)}${suffix}`);
      } else if (error.code === 'DATABASE_UNAVAILABLE' || error.code === 'DATABASE_STATUS_UNAVAILABLE') {
        logDatabaseUnavailable(error, route);
      } else if (error.code === 'PROVIDER_GRAPH_UNAVAILABLE') {
        console.log(`🔌 Provider graph unavailable [${route}]: ${scrubErrorText(error.message)}${suffix}`);
      } else if (error.code === SERVER_RESTART_REQUIRED) {
        logServerRestartRequired(error);
      } else if (error.code === 'DB_EXTENSION_UNAVAILABLE') {
        // A broken local Postgres install: one line naming the fix, not a
        // stack trace per request (peers poll these routes every minute).
        console.error(`🗄️ Database extension unavailable [${route}]: ${scrubErrorText(error.message)}`);
      } else if (error.severity === 'warning') {
        // Expected high-volume 404s (e.g. speculative media-job archive
        // lookups) — already classified as benign; don't pollute server logs.
      } else if (isServerFault(error)) {
        // Use the original Error's stack (from before normalization) when available
        // so diagnostics point to the actual throwing function, not normalizeError.
        const stack = errorStack(error);
        console.error(`❌ Route error [${route}]: ${errorMessage(error)}${suffix}`, stack ? stack : '');
      } else {
        // An empty `[]`/`{}` is truthy but summarizes to nothing — gate on the
        // summary so the line can't end in a dangling colon.
        const summary = error.context?.details ? summarizeDetails(error.context.details) : '';
        const logMsg = `🚫 Route refused [${route}] ${error.status}: ${errorMessage(error)}${suffix}`;
        console.log(summary ? `${logMsg}: ${summary}` : logMsg);
      }

      return sendErrorResponse(res, error, { io, silent: isSilentRequest(req) });
    });
  };
}

/**
 * Build the standard PortOS error body: `{ error, code, timestamp }` plus a
 * `context` when the sanitized context has anything left in it. Every error
 * response the API emits goes through here so no route can invent its own
 * envelope shape.
 */
export function buildErrorEnvelope(error, safeContext) {
  return {
    error: scrubErrorText(error.responseMessage || error.message),
    code: error.code,
    timestamp: error.timestamp,
    ...(safeContext && Object.keys(safeContext).length > 0 && { context: safeContext })
  };
}

/**
 * Send an error as the standard envelope, sanitizing context once and (when an
 * `io` is supplied) emitting the matching socket event so the two channels
 * can't drift on what's stripped.
 *
 * Use this from anywhere that must answer a request OUTSIDE `asyncHandler`'s
 * catch — `res.sendFile` callbacks, middleware that short-circuits, PTY/timer
 * callbacks — where `throw` has nothing to bubble to. It never throws and
 * no-ops the write once headers are sent.
 *
 * @returns {ServerError} the normalized error, for callers that want to log it.
 */
export function sendErrorResponse(res, err, { io, silent = false } = {}) {
  const error = normalizeError(err);
  const safeContext = sanitizeContext(error.context);
  if (io) {
    emitErrorEvent(io, error, safeContext, { silent });
  }
  if (!res.headersSent) {
    if (res.getHeader?.('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(error.status).json(buildErrorEnvelope(error, safeContext));
  }
  return error;
}

/**
 * Walk an Error's `cause` chain (Node's native fetch wraps the actual reason
 * in `err.cause` — without unwrapping, server logs show only "fetch failed").
 * Returns context fields ready to merge: { causeChain: "Foo: msg → Bar: msg",
 * cause: [{ name, message, ...SYSTEM_ERROR_KEYS }] }, or an empty object when
 * there is no cause — callers can spread the result unconditionally.
 */
function describeCauseChain(err) {
  const cause = [];
  const labels = [];
  let current = err?.cause;
  const seen = new Set();
  while (current && !seen.has(current) && cause.length < 5) {
    seen.add(current);
    const name = current?.constructor?.name || current?.name || 'Unknown';
    const message = current?.message ?? String(current);
    labels.push(`${name}: ${message}`);
    const entry = { name, message };
    for (const key of SYSTEM_ERROR_KEYS) {
      if (current[key] !== undefined) entry[key] = current[key];
    }
    cause.push(entry);
    current = current.cause;
  }
  return cause.length ? { causeChain: labels.join(' → '), cause } : {};
}

/**
 * Normalize different error types to ServerError
 */
export function normalizeError(err) {
  if (err instanceof ServerError) {
    if (FILESYSTEM_ERROR_CODES.has(err.code)) {
      const originalMessage = err.message;
      err.message = FILESYSTEM_ERROR_MESSAGE;
      err.originalMessage = originalMessage;
    }
    return err;
  }

  // Backstop: a raw schema `.parse()` that escaped a route is a client error,
  // not a server crash. Routes should still use validateRequest().
  if (err?.name === 'ZodError' && Array.isArray(err.issues)) {
    return new ServerError('Validation failed', {
      status: 400,
      code: 'VALIDATION_ERROR',
      context: validationErrorContext(err)
    });
  }

  if (err instanceof Error) {
    if (err instanceof SyntaxError && /^The requested module '.+' does not provide an export named '.+'$/.test(err.message)) {
      const normalized = new ServerError(SERVER_RESTART_MESSAGE, { status: 503, code: SERVER_RESTART_REQUIRED });
      normalized.originalMessage = err.message;
      normalized.originalStack = err.stack;
      return normalized;
    }

    if (typeof err.severity === 'string' && typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)) {
      const [status, code, message] = err.code.startsWith('22')
        ? DATABASE_DATA_ERROR
        : DATABASE_CONSTRAINT_ERRORS[err.code] ?? DATABASE_INTERNAL_ERROR;
      const normalized = new ServerError(message, { status, code });
      normalized.originalMessage = err.message;
      normalized.originalStack = err.stack;
      return normalized;
    }

    // An escaped `AbortSignal.timeout()` rejection is an outbound call that ran
    // out of time, not a server crash. Its message names no service and its
    // numeric legacy DOMException `code` (23) is not one a client can act on.
    const timedOut = err.name === 'TimeoutError' && !err.status;
    // A stalled git remote or a refused connection is the other side's fault too.
    // Git keeps its own `GIT_TIMEOUT` code and message; native fetch says only
    // `fetch failed`, with the reason in the cause chain logged below. Our own
    // `http(s).request` clients mark the raw socket error `upstreamUnreachable`.
    const gitTimedOut = err.code === 'GIT_TIMEOUT' && !err.status;
    const unreachable = !err.status && (err.upstreamUnreachable === true
      || (err instanceof TypeError && err.message === 'fetch failed'));
    const status = err.status || (timedOut || gitTimedOut ? 504 : unreachable ? 502 : 500);
    const code = timedOut ? getErrorCode(504)
      : unreachable ? 'UPSTREAM_UNREACHABLE' : err.code || getErrorCode(status);
    // Connection diagnostics can include the database endpoint. Keep them local.
    const databaseUnavailable = code === 'DATABASE_UNAVAILABLE';
    const context = databaseUnavailable ? {} : { originalError: err.constructor.name, ...describeCauseChain(err) };
    const message = timedOut ? UPSTREAM_TIMEOUT_MESSAGE
      : unreachable ? UPSTREAM_UNREACHABLE_MESSAGE
      : FILESYSTEM_ERROR_CODES.has(err.code) ? FILESYSTEM_ERROR_MESSAGE : err.message;
    const normalized = new ServerError(
      message,
      { status, code, context, responseMessage: err.responseMessage },
    );
    if (databaseUnavailable) {
      const cause = err.cause;
      const reasons = cause instanceof AggregateError ? cause.errors : [cause];
      const detail = [...new Set(reasons.map(reason => reason?.code || reason?.message).filter(Boolean))].join(', ');
      normalized.originalMessage = detail.replace(/\s+/g, ' ').trim();
    } else if (normalized.message !== err.message) {
      normalized.originalMessage = err.message;
    }
    // Preserve the original Error's stack for local server logging; the normalized
    // ServerError's stack starts from the normalizeError call. Callers log this
    // field when available instead of the normalized stack so diagnostics point
    // to the actual throwing function, not the error handler.
    normalized.originalStack = err.stack;
    return normalized;
  }

  // Handle string or other error types
  return new ServerError(String(err), {
    status: 500,
    code: 'INTERNAL_ERROR'
  });
}

// Compared against the lowercased key with `_`/`-`/spaces removed, so `api_key`
// and `Set-Cookie` match. `session` is matched whole only: `sessionId` is a
// routine diagnostic id in terminal/agent contexts, while bare `session` and
// `session*token|secret|cookie` keys carry the credential itself.
const SENSITIVE_CONTEXT_KEY_PARTS = ['apikey', 'token', 'secret', 'password', 'passphrase', 'credential', 'authorization', 'bearer', 'cookie', 'privatekey', 'totp', 'envvars', 'secretenvvars'];
const isSensitiveContextKey = (key) => {
  const normalized = key.toLowerCase().replace(/[\s_-]/g, '');
  return normalized === 'session' || SENSITIVE_CONTEXT_KEY_PARTS.some((part) => normalized.includes(part));
};

/**
 * Strip sensitive fields from error context before broadcasting to clients.
 * Full context is still available in server-side console logs. Exported so
 * socket-side listeners can defensively sanitize when they receive an error
 * that was emitted directly (bypassing `emitErrorEvent`).
 */
export function sanitizeContext(context) {
  if (!context || typeof context !== 'object') return context;
  const visited = new WeakSet();

  function sanitize(value) {
    if (typeof value === 'string') return scrubErrorText(value);
    if (value === null || typeof value !== 'object') return value;
    if (visited.has(value)) return undefined;
    visited.add(value);
    if (Array.isArray(value)) return value.map(sanitize).filter(v => v !== undefined);
    const result = {};
    for (const [key, val] of Object.entries(value)) {
      if (isSensitiveContextKey(key)) continue;
      const sanitized = sanitize(val);
      if (sanitized !== undefined) result[key] = sanitized;
    }
    return result;
  }

  return sanitize(context);
}

const MAX_SOCKET_ERROR_CONTEXT_BYTES = 8 * 1024;
const MAX_SOCKET_ERROR_MESSAGE_CHARS = 1_024;

export function socketErrorFields(error, safeContext) {
  let context;
  if (safeContext && typeof safeContext === 'object') {
    const { details: _details, ...summary } = safeContext;
    try {
      context = Buffer.byteLength(JSON.stringify(summary)) <= MAX_SOCKET_ERROR_CONTEXT_BYTES
        ? summary
        : { truncated: true };
    } catch {
      context = { truncated: true };
    }
  }
  return {
    message: scrubErrorText(boundedErrorMessage(error, 'Request failed', MAX_SOCKET_ERROR_MESSAGE_CHARS)),
    code: typeof error.code === 'string' ? error.code.slice(0, 128) : error.code,
    context,
  };
}

/**
 * Emit error event to internal listeners and via Socket.IO to alert UI.
 * `precomputedSafeContext` lets callers sanitize once and share with the HTTP
 * response so the two channels can't drift on what's stripped.
 *
 * `errorEvents` listeners receive `(error, safeContext)` (plus `{ silent: true }`
 * as a 3rd argument when `silent` is set) — server-side subscribers (e.g.
 * autoFixer) always receive internal error events with sanitized context,
 * while Socket.IO broadcasts (`error:occurred` here and `error:notified` in
 * `domainBridges.js`) are suppressed for silent non-critical requests.
 */
export function emitErrorEvent(io, error, precomputedSafeContext, { silent = false } = {}) {
  const safeContext = precomputedSafeContext !== undefined
    ? precomputedSafeContext
    : sanitizeContext(error.context);

  if (silent) {
    errorEvents.emit('error', error, safeContext, { silent: true });
  } else {
    errorEvents.emit('error', error, safeContext);
  }

  if (silent && error.severity !== 'critical') return;

  const fields = socketErrorFields(error, safeContext);
  // Display the error to operators.
  emitToOperatorsOn(io, 'error:occurred', {
    ...fields,
    status: error.status,
    severity: error.severity,
    timestamp: error.timestamp,
    canAutoFix: error.canAutoFix
  });

  // If critical, also emit to system/health channel
  if (error.severity === 'critical') {
    emitToOperatorsOn(io, 'system:critical-error', {
      ...fields,
      timestamp: error.timestamp
    });
  }
}

/**
 * Middleware to handle errors with Socket.IO event emission
 * Use as the last middleware before the app listens
 */
export function errorMiddleware(err, req, res, next) {
  if (isClientDisconnect(err, res)) return logCanceledRequest(req);

  const io = req.app.get('io');
  const error = normalizeError(err);

  // Log the error
  const route = `${req.method} ${routePath(req)}`;
  if (error.code === 'DATABASE_UNAVAILABLE' || error.code === 'DATABASE_STATUS_UNAVAILABLE') {
    logDatabaseUnavailable(error, route);
  } else if (error.code === 'PROVIDER_GRAPH_UNAVAILABLE') {
    console.log(`🔌 Provider graph unavailable [${route}]: ${scrubErrorText(error.message)}${causeSuffix(error)}`);
  } else if (error.code === SERVER_RESTART_REQUIRED) {
    logServerRestartRequired(error);
  } else if (isServerFault(error)) {
    console.error(`❌ Server error [${route}]: ${errorMessage(error)}${causeSuffix(error)}`);
    const stack = errorStack(error);
    if (stack) console.error(stack);
  } else if (error.code === 'REQUEST_BODY_IDLE') {
    console.log(`🚫 Request body idle [${req.method} ${req.route?.path ?? 'body middleware'}] after ${err.received} bytes`);
  } else {
    console.log(`🚫 Server refused [${route}] ${error.status}: ${errorMessage(error)}${causeSuffix(error)}`);
  }

  // Emit the socket event and send the shared envelope — synchronous handlers
  // that throw a ServerError land here, not in asyncHandler, so both paths must
  // produce the same body. `sendErrorResponse` still emits to the UI when the
  // body can no longer be written.
  // Mid-response failure (SSE / streaming route) — nothing can be written, so
  // after emitting we hand back to Express's finalhandler, which destroys the
  // socket. Without this the request hangs open until a timeout. Read the flag
  // BEFORE sending: a successful write flips it to true.
  const alreadyStreaming = res.headersSent;
  sendErrorResponse(res, error, { io, silent: isSilentRequest(req) });
  if (alreadyStreaming) next(error);
}

/**
 * Handle unhandled promise rejections with Socket.IO broadcasting
 * Should be called with the io instance
 */
export function setupProcessErrorHandlers(io) {
  process.on('unhandledRejection', (reason, promise) => {
    const error = normalizeError(reason);
    error.severity = 'critical';

    console.error(`❌ Unhandled Promise Rejection: ${errorMessage(error)}${causeSuffix(error)}`);
    if (reason instanceof Error) {
      console.error(scrubErrorText(reason.stack));
    }

    if (io) {
      emitErrorEvent(io, error);
    }
  });

  process.on('uncaughtException', (error) => {
    const serverError = normalizeError(error);
    serverError.severity = 'critical';
    serverError.canAutoFix = true; // Could be auto-fixable

    console.error(`💥 Uncaught Exception: ${errorMessage(serverError)}`);
    // Guard the raw-throw deref — a non-Error throw value (e.g. `throw null`)
    // has no `.stack`, and the safety net itself must never throw while handling
    // a failure (it would mask the original and skip the clean exit/flush below).
    if (error instanceof Error) {
      console.error(scrubErrorText(error.stack));
    }

    if (io) {
      emitErrorEvent(io, serverError);
    }

    // Process is in undefined state after uncaught exception — must exit.
    // Use a short delay to allow the socket event to flush before exiting.
    setTimeout(() => process.exit(1), 100);
  });
}
