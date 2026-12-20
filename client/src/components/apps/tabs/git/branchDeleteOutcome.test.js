import { describe, it, expect } from 'vitest';
import { branchDeleteOutcome } from './branchDeleteOutcome.js';

describe('branchDeleteOutcome', () => {
  it.each([
    [{ local: 'deleted' }, 'success'],
    [{ local: 'deleted', remote: 'deleted' }, 'success'],
    [{ local: 'not found', remote: 'deleted' }, 'success'],
    [{}, 'success'],
    [{ local: 'failed: branch not fully merged' }, 'error'],
    [{ local: 'failed: refused', remote: 'retained: local branch deletion refused' }, 'error'],
    [{ remote: 'failed: remote branch state unavailable' }, 'error'],
    [{ local: 'deleted', remote: 'failed: remote head changed' }, 'partial'],
    [{ local: 'deleted', remote: 'retained: something' }, 'partial'],
  ])('classifies %j as %s', (results, expected) => {
    expect(branchDeleteOutcome(results)).toBe(expected);
  });
});
