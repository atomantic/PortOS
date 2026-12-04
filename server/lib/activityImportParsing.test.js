import { describe, it, expect } from 'vitest';
import { parseHistoryJsonText, resolveInstantIso } from './activityImportParsing.js';

describe('parseHistoryJsonText', () => {
  it('parses a top-level array', () => {
    expect(parseHistoryJsonText(JSON.stringify([{ a: 1 }]))).toHaveLength(1);
  });
  it('unwraps an { items: [...] } shape', () => {
    expect(parseHistoryJsonText(JSON.stringify({ items: [{ a: 1 }] }))).toHaveLength(1);
  });
  it('returns [] for a non-array/object shape', () => {
    expect(parseHistoryJsonText('42')).toEqual([]);
    expect(parseHistoryJsonText('{"foo":1}')).toEqual([]);
  });
  it('throws on malformed JSON', () => {
    expect(() => parseHistoryJsonText('{not json')).toThrow();
  });
});

describe('resolveInstantIso', () => {
  it('passes ISO-8601 timestamps through', () => {
    expect(resolveInstantIso('2024-01-05T18:30:00Z')).toBe('2024-01-05T18:30:00.000Z');
  });
  it('parses an RFC-2822 date with explicit offset', () => {
    expect(resolveInstantIso('Mon, 15 Jan 2024 18:30:45 -0800')).toBe('2024-01-16T02:30:45.000Z');
  });
  it('returns null for empty/unparseable values', () => {
    expect(resolveInstantIso('')).toBeNull();
    expect(resolveInstantIso(null)).toBeNull();
    expect(resolveInstantIso('not a date')).toBeNull();
  });
});
