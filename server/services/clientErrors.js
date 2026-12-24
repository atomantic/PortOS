/**
 * Client Error Aggregator
 *
 * Receives error reports from the browser (window.onerror / unhandledrejection
 * via POST /api/client-errors), redacts obvious secrets, de-duplicates by
 * message+stack hash, throttles to a slow trickle, and surfaces unique
 * groups in the server error log.
 *
 * Single-user / single-process — in-memory rate-limit and dedup state is fine.
 */

import { createHash } from 'node:crypto';
import { redactOutput } from '../lib/commandSecurity.js';
import { stripQueryString } from '../lib/errorHandler.js';
import { isExtensionError, originatingFrame } from '../lib/extensionErrors.js';

const MAX_MESSAGE_CHARS = 500;
const MAX_STACK_CHARS = 4000;
const MAX_URL_CHARS = 500;

// Throttle: backstop against a buggy or error-looping client that bypasses
// its own throttle. At steady state the client is the primary limiter; this
// keeps a misbehaving build from flooding the server log.
// Not a DoS shield — this is a single-user app behind Tailscale.
const MIN_ACCEPT_INTERVAL_MS = 1000;
const DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;

// Tokens that should never appear in reported fields. Pattern-based so we do
// not bind to any one provider's secret shape — anything with an obvious
// auth-ish silhouette (key=value, key: value, `bearer <token>`, or a known
// provider prefix) is stripped. JSON `"KEY":"value"` shapes are caught by
// the shared `redactOutput` helper below.
const SECRET_LIKE_PATTERNS = [
  /(api[_-]?key|access[_-]?token|secret|password|authorization)\s*[=:]\s*['"]?[\w.\-/+=]{8,}/gi,
  /\bbearer\s+[\w.\-/+=]{12,}/gi,
  /\bsk-[A-Za-z0-9\-_]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

const REDACTED = '[REDACTED]';

// The one-second throttle bounds this to at most one day's accepted groups.
const recentHashes = new Map(); // hash -> firstSeenAt
let lastAcceptedAt = 0;

function redactSecrets(str) {
  if (typeof str !== 'string' || !str) return str;
  let out = redactOutput(str);
  for (const re of SECRET_LIKE_PATTERNS) out = out.replace(re, REDACTED);
  return out;
}

function truncate(str, max) {
  if (typeof str !== 'string') return undefined;
  const trimmed = str.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

// Drop URL credentials, queries and fragments before writing diagnostic text.
function redactDiagnosticText(text) {
  return redactSecrets(text)?.replace(/https?:\/\/[^\s)]+/gi, (value) => {
    const url = URL.parse(value);
    return url?.pathname || '[invalid URL]';
  });
}

function sanitize(payload) {
  return {
    message: truncate(redactDiagnosticText(payload.message), MAX_MESSAGE_CHARS) || 'Unknown client error',
    stack: truncate(redactDiagnosticText(payload.stack), MAX_STACK_CHARS),
    source: truncate(stripQueryString(payload.source), MAX_URL_CHARS),
  };
}

function singleLine(text) {
  return text.replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '');
}

function hashError({ message, stack, source }) {
  // Stack frames carry line/column noise that diverges across builds; key
  // on the first 3 lines so a true regression dedups across HMR cycles.
  const stackKey = (stack || '').split('\n').slice(0, 3).join('\n');
  return createHash('sha256').update(`${message}${stackKey}${source || ''}`).digest('hex').slice(0, 16);
}

function pruneRecent(now) {
  for (const [hash, firstSeenAt] of recentHashes) {
    if (now - firstSeenAt < DEDUP_WINDOW_MS) break;
    recentHashes.delete(hash);
  }
}

/** Record a client error report once per group in the server error log. */
export function recordClientError(rawPayload) {
  const now = Date.now();

  // Before the throttle: an extension error taking the 1/sec slot would drop a
  // real PortOS error arriving behind it. On the raw payload: MAX_STACK_CHARS
  // truncation can cut the originating frame off a stack with a long first
  // line, hiding the proof of provenance.
  // Re-checked here even though current clients filter at the source — a
  // long-lived tab keeps running an old bundle.
  if (isExtensionError(rawPayload)) {
    return { accepted: false, reason: 'extension' };
  }

  // Throttle gate runs before sanitize so a flooded endpoint doesn't burn the
  // regex passes on a payload we're about to drop. The 24h dedup window does
  // the heavy lifting for repeated identical errors; this is the safety net.
  if (now - lastAcceptedAt < MIN_ACCEPT_INTERVAL_MS) {
    return { accepted: false, reason: 'rate-limited' };
  }

  const payload = sanitize(rawPayload);
  const hash = hashError(payload);

  pruneRecent(now);
  if (recentHashes.has(hash)) {
    return { accepted: false, reason: 'duplicate' };
  }

  const route = URL.parse(rawPayload.url ?? '', 'https://example.invalid')?.pathname;
  const safeRoute = truncate(redactSecrets(route), MAX_URL_CHARS) || '/';
  const frame = truncate(redactDiagnosticText(originatingFrame(rawPayload.stack || '')), MAX_STACK_CHARS) || '(no stack frame)';
  const kind = rawPayload.type === 'unhandledrejection' ? 'Unhandled browser rejection' : 'Browser error';

  lastAcceptedAt = now;
  recentHashes.set(hash, now);
  console.warn(`⚠️ client error: ${kind} [${hash}] ${singleLine(safeRoute)}: ${singleLine(payload.message)} · ${singleLine(frame)}`);
  return { accepted: true };
}

/**
 * Reset all in-memory state. Test-only — never called from production paths.
 */
export function _resetForTests() {
  recentHashes.clear();
  lastAcceptedAt = 0;
}
