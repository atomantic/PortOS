import { describe, it, expect } from 'vitest';
import { round3 } from './roundNumber.js';

describe('round3', () => {
  it('rounds to three decimals with Math.round semantics', () => {
    expect(round3(1.23456)).toBe(1.235);
    expect(round3(2)).toBe(2);
    expect(round3(0.0004)).toBe(0);
    expect(round3(-1.2346)).toBe(-1.235);
  });

  it('passes non-finite and non-numeric input through as the inline expression did', () => {
    expect(round3(Number.NaN)).toBeNaN();
    expect(round3(undefined)).toBeNaN();
    expect(round3(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(Object.is(round3(-0), -0)).toBe(true);
  });
});
