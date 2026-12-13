import { describe, it, expect } from 'vitest';
import { decodeKeysetCursor, encodeKeysetCursor, isIsoTimestamp, isPgTimestampText, CURSOR_MAX_PART_LENGTH } from './keysetCursor.js';

const raw = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const refused = { status: 400, code: 'INVALID_CURSOR' };
const NUL = String.fromCharCode(0);

describe('keyset cursor codec', () => {
  it('round-trips parts, keeping Postgres microseconds', () => {
    const parts = ['2026-07-04 15:00:00.123456+00', 'acct', 'thread/1'];
    const token = encodeKeysetCursor(parts);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeKeysetCursor(token, { arity: 3, validators: [isPgTimestampText] })).toEqual(parts);
  });

  it.each([
    ['not base64url JSON', 'not-a-cursor'],
    ['non-string token', 42],
    ['empty token', ''],
    ['a JSON object', raw({ a: 1, b: 'x' })],
    ['wrong arity', raw(['a'])],
    ['a non-string part', raw(['a', 7])],
    ['an empty part', raw(['a', ''])],
    ['an over-long part', raw(['a', 'x'.repeat(CURSOR_MAX_PART_LENGTH + 1)])],
    ['a NUL part', raw(['a', `b${NUL}c`])],
    ['an over-long token', 'A'.repeat(5000)],
  ])('refuses %s with the coded 400', (_label, token) => {
    expect(() => decodeKeysetCursor(token, { arity: 2 })).toThrow(expect.objectContaining(refused));
  });

  it('refuses a part its validator rejects', () => {
    const token = encodeKeysetCursor(['2026-07-04 15:00:00+00', 'bad id']);
    const validators = [isPgTimestampText, (id) => !id.includes(' ')];
    expect(() => decodeKeysetCursor(token, { arity: 2, validators })).toThrow(expect.objectContaining(refused));
  });
});

describe('isPgTimestampText', () => {
  it.each(['2026-07-04 15:00:00+00', '2026-07-04 15:00:00.123456+00', '2026-07-04 15:00:00.5-05:30', '2024-02-29 00:00:00+00'])('accepts %s', (value) => {
    expect(isPgTimestampText(value)).toBe(true);
  });

  it.each([
    '1', '2026-07-04', '2026-07-04T15:00:00Z', '2026-07-04 15:00:00', '2026-07-04 15:00:00.1234567+00',
    '2026-13-04 15:00:00+00', '2026-02-30 15:00:00+00', '2025-02-29 15:00:00+00', '2026-07-04 24:00:00+00',
    '2026-07-04 15:60:00+00', '2026-07-04 15:00:00+99', '0000-01-01 00:00:00+00', 5, null,
  ])('refuses %s', (value) => {
    expect(isPgTimestampText(value)).toBe(false);
  });
});

describe('isIsoTimestamp', () => {
  it.each(['2026-07-04T15:00:00.123Z', '2026-07-04T15:00:00Z', '2026-07-04T15:00:00.123456+02:00'])('accepts %s', (value) => {
    expect(isIsoTimestamp(value)).toBe(true);
  });

  it.each(['1', '2026-07-04 15:00:00+00', '2026-02-30T15:00:00Z', '2026-07-04T25:00:00Z', 'yesterday', undefined])('refuses %s', (value) => {
    expect(isIsoTimestamp(value)).toBe(false);
  });
});
