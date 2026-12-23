// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { tokenizeQuery, matchHaystack } from './mediaSearch';

describe('tokenizeQuery', () => {
  it('lowercases and splits on whitespace, dropping empties', () => {
    expect(tokenizeQuery('  Neon   Sunset ')).toEqual(['neon', 'sunset']);
    expect(tokenizeQuery('')).toEqual([]);
    expect(tokenizeQuery(null)).toEqual([]);
  });
});

describe('matchHaystack', () => {
  it('requires every token (AND semantics)', () => {
    const h = 'a neon sunset over the bay flux2';
    expect(matchHaystack(h, ['neon', 'flux2'])).toBe(true);
    expect(matchHaystack(h, ['neon', 'missing'])).toBe(false);
    expect(matchHaystack(h, [])).toBe(true);
  });
});
