import { describe, expect, it } from 'vitest';
import { walkPlainTree } from './plainTree.js';

const walk = (value, options = {}) => walkPlainTree(value, {
  maxNodes: 1000, tooLarge: () => new Error('too large'), unsafeKey: () => new Error('unsafe key'), ...options,
});
const nested = depth => (depth ? { child: nested(depth - 1) } : 1);

describe('walkPlainTree', () => {
  it('stops below 64 levels', () => {
    expect(walk(nested(64))).toBe(65);
    expect(() => walk(nested(65))).toThrow('too large');
  });

  it('applies the item limit to the returned count plus a start count', () => {
    expect(walk([1, 2, 3], { maxNodes: 10, visited: 6 })).toBe(10);
    expect(() => walk([1, 2, 3], { maxNodes: 10, visited: 7 })).toThrow('too large');
  });

  it.each(['__proto__', 'constructor', 'prototype'])('refuses the key %s at any depth', key => {
    expect(() => walk(JSON.parse(`{"list":[{"${key}":1}]}`))).toThrow('unsafe key');
  });
});
