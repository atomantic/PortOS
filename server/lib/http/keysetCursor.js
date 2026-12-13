/**
 * Opaque keyset page cursors: `encodeKeysetCursor` / `decodeKeysetCursor` (one coded 400, `INVALID_CURSOR`, for any forged token) plus the `isPgTimestampText` / `isIsoTimestamp` validators.
 *
 * The helper builds no SQL; each caller keeps its own `(a, b) < ($1, $2)` comparison. A timestamp
 * travels as the text Postgres emits (`created_at::text`) so microseconds survive: routing it through a
 * JavaScript Date would truncate to milliseconds and let rows sharing a millisecond page wrongly. A
 * lenient `Date.parse` accepts strings (`"1"`) that a `::timestamptz` cast rejects as a 500, so
 * timestamp parts are validated by exact shape plus calendar validity instead.
 */

import { ServerError } from './serverError.js';

export const CURSOR_MAX_TOKEN_LENGTH = 2048;
export const CURSOR_MAX_PART_LENGTH = 512;

const PG_TIMESTAMP_TEXT = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?([+-])(\d{2})(?::(\d{2}))?$/;
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

// Shape matched the pattern; reject what Postgres would refuse (month 13, Feb 30, hour 24, offset +99).
function validCalendar([year, month, day, hour, minute, second]) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year === 0) return false; // Date.UTC maps years 0-99 to 1900-1999, so the round trip below would not catch it
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && hour < 24 && minute < 60 && second < 60;
}

const validOffset = (hours, minutes) => hours === undefined || (Number(hours) <= 15 && Number(minutes || 0) <= 59);

/** True only for the text `timestamptz::text` emits (`2026-07-04 15:00:00.123456+00`) with a real calendar date. */
export function isPgTimestampText(value) {
  if (typeof value !== 'string') return false;
  const match = PG_TIMESTAMP_TEXT.exec(value);
  return Boolean(match) && validCalendar(match.slice(1, 7).map(Number)) && validOffset(match[8], match[9]);
}

/** True only for an ISO 8601 timestamp with `T` separator and a `Z` or numeric offset (`Date#toISOString` output) with a real calendar date. */
export function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = ISO_TIMESTAMP.exec(value);
  return Boolean(match) && validCalendar(match.slice(1, 7).map(Number)) && validOffset(match[8], match[9]);
}

/** Encode an array of strings as an opaque base64url token. */
export const encodeKeysetCursor = (parts) => Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');

const invalidCursor = () => new ServerError('Invalid cursor', { status: 400, code: 'INVALID_CURSOR' });
const hasNul = (part) => [...part].some((char) => char.charCodeAt(0) === 0);

/**
 * Decode a token from `encodeKeysetCursor` into its array of strings. Throws the coded 400 for anything else: not
 * base64url JSON, wrong arity, a non-string, empty, over-long or NUL-containing part, or a part its validator refuses.
 * `validators[i]` is an optional `(part) => boolean` for part `i`.
 */
export function decodeKeysetCursor(token, { arity, validators = [] }) {
  if (typeof token !== 'string' || token.length === 0 || token.length > CURSOR_MAX_TOKEN_LENGTH) throw invalidCursor();
  let parts;
  try {
    parts = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  const wellFormed = Array.isArray(parts) && parts.length === arity
    && parts.every((part) => typeof part === 'string' && part.length > 0 && part.length <= CURSOR_MAX_PART_LENGTH && !hasNul(part));
  if (!wellFormed || !parts.every((part, index) => !validators[index] || validators[index](part))) throw invalidCursor();
  return parts;
}
