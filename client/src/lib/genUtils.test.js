import { describe, expect, it } from 'vitest';
import { MAX_SEED, batchCopySeed } from './genUtils';

describe('batchCopySeed', () => {
  it('steps a set seed by copy index', () => {
    expect([0, 1, 2, 3].map((copy) => batchCopySeed('1234', copy))).toEqual([1234, 1235, 1236, 1237]);
  });

  it('wraps past the seed maximum instead of emitting an invalid seed', () => {
    expect(batchCopySeed(String(MAX_SEED), 1)).toBe(0);
  });

  it('leaves blank or invalid seeds to the backend', () => {
    expect(batchCopySeed('', 2)).toBeUndefined();
    expect(batchCopySeed(undefined, 2)).toBeUndefined();
    expect(batchCopySeed('nope', 2)).toBeUndefined();
  });
});
