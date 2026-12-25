/**
 * Pure iMessage timestamp and typedstream `attributedBody` decoders.
 *
 * Kept dependency-free so both `server/services/imessageSync.js` (and its unit
 * tests) and `server/lib/sqliteWorkerThread.js` share the exact same logic
 * without pulling service modules into the worker thread.
 */

// Milliseconds between the Unix epoch (1970-01-01) and the Apple/Cocoa epoch
// (2001-01-01 UTC). `message.date` is measured from the Apple epoch.
const APPLE_EPOCH_OFFSET_MS = 978307200000;

/**
 * Convert an Apple `message.date` value to a JS Date, or `null` when unusable.
 *
 * Modern macOS (10.13+) stores nanoseconds since the Apple epoch; legacy stores
 * whole seconds. A post-2001 nanosecond value is ~1e17+, a seconds value is
 * ~1e8–1e9, so a `1e12` threshold cleanly separates the two. (Sub-millisecond
 * precision is irrelevant here and Number is plenty accurate at second scale.)
 */
export function appleDateToDate(value) {
  if (value == null) return null;
  const n = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isFinite(n) || n === 0) return null;
  const seconds = Math.abs(n) >= 1e12 ? n / 1e9 : n;
  const ms = APPLE_EPOCH_OFFSET_MS + seconds * 1000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Best-effort plain-text extraction from an archived `attributedBody` typedstream
 * (the `streamtyped` NSAttributedString blob Messages stores when `text` is NULL).
 * Returns the message string, or `null` when the blob can't be parsed — the caller
 * counts a decode failure and skips the row rather than erroring the whole sync.
 *
 * Heuristic (matches the well-known imessage-exporter approach): locate the
 * `NSString` class marker, then the length-prefixed UTF-8 payload after the `+`
 * (0x2b) start-of-value marker. Lengths use typedstream's varint-ish prefix:
 * a byte < 0x80 is the length; 0x81 = uint16-LE follows; 0x82 = uint32-LE follows.
 */
export function decodeAttributedBody(buffer, { trim = true } = {}) {
  if (!buffer || !buffer.length) return null;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const marker = buf.indexOf('NSString', 0, 'latin1');
  if (marker === -1) return null;
  let i = buf.indexOf(0x2b, marker); // '+' — start-of-value marker
  if (i === -1) return null;
  i += 1;
  if (i >= buf.length) return null;
  let len = buf[i];
  i += 1;
  if (len === 0x81) {
    if (i + 1 >= buf.length) return null;
    len = buf[i] | (buf[i + 1] << 8);
    i += 2;
  } else if (len === 0x82) {
    if (i + 3 >= buf.length) return null;
    len = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] * 0x1000000);
    i += 4;
  } else if (len > 0x80) {
    return null; // an encoding we don't handle — best-effort skip
  }
  if (len <= 0 || i + len > buf.length) return null;
  const body = buf.toString('utf8', i, i + len);
  return (trim ? body.trim() : body) || null;
}

/**
 * Resolve a normalized message record's body text: the plain `text` column when
 * present, else a best-effort decode of `attributedBody`. Returns
 * `{ text, decodeFailed }` — `decodeFailed` is true only when `text` was NULL AND
 * the attributedBody blob existed but could not be parsed (so the caller can tally
 * skips without treating an empty-body message as a failure).
 */
export function resolveMessageText(row, options) {
  if (row?.text != null && String(row.text).length > 0) {
    return { text: String(row.text), decodeFailed: false };
  }
  if (row?.attributedBody && row.attributedBody.length) {
    const decoded = decodeAttributedBody(row.attributedBody, options);
    if (decoded != null) return { text: decoded, decodeFailed: false };
    return { text: '', decodeFailed: true };
  }
  return { text: '', decodeFailed: false };
}
