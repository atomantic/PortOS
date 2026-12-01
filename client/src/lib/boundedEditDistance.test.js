// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isWithinEditDistance } from './boundedEditDistance.js';

describe('bounded Damerau-Levenshtein distance', () => {
  it.each([
    ['backup', 'backup', 0],
    ['backup', 'bakup', 1],
    ['backup', 'bacckup', 1],
    ['backup', 'beckup', 1],
    ['backup', 'bakcup', 1],
    ['obsidian', 'obsidain', 1],
    ['calender', 'blender', 2],
    ['ca', 'abc', 2],
    ['', 'ab', 2],
  ])('finds the distance between %j and %j', (left, right, distance) => {
    expect(isWithinEditDistance(left, right, distance)).toBe(true);
    expect(isWithinEditDistance(right, left, distance)).toBe(true);
    if (distance > 0) expect(isWithinEditDistance(left, right, distance - 1)).toBe(false);
  });

  it('rejects distant words of similar length', () => {
    expect(isWithinEditDistance('sidebar', 'storyboard', 2)).toBe(false);
    expect(isWithinEditDistance('layouting', 'wallpaper', 2)).toBe(false);
  });
});
