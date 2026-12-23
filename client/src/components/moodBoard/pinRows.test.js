import { describe, expect, it } from 'vitest';
import { NARROWEST_PIN, PIN_GAP, pinSizes } from './pinRows';

// Lays the pins out the way the flex-wrap wall does.
function rowsOf(sizes, width) {
  const rows = [];
  let used = Infinity;
  for (const size of sizes) {
    if (used + PIN_GAP + size.width > width) { rows.push([]); used = -PIN_GAP; }
    rows.at(-1).push(size);
    used += PIN_GAP + size.width;
  }
  return rows;
}

const mixed = (count) => Array.from({ length: count }, (_, index) => [16 / 9, 9 / 16, 1, 2 / 3, 4 / 3, 0.4, 2.4, 3][(index * 3) % 8]);

describe('pinSizes', () => {
  it.each([[358, 844], [736, 900], [1136, 900], [2000, 1200]])('fills full rows of whole pictures at %i px', (width, screenHeight) => {
    for (const count of [1, 2, 3, 16, 100, 211]) {
      const shapes = mixed(count);
      const sizes = pinSizes(shapes, width, screenHeight);
      expect(sizes).toHaveLength(count);
      sizes.forEach((size, index) => expect(Math.abs(size.width / size.height - shapes[index])).toBeLessThan(0.02));
      const rows = rowsOf(sizes, width);
      let first = 0;
      for (const [index, row] of rows.entries()) {
        const used = row.reduce((sum, size) => sum + size.width, PIN_GAP * (row.length - 1));
        expect(new Set(row.map((size) => size.height)).size).toBe(1);
        expect(used).toBeLessThanOrEqual(width);
        for (const size of row) expect(size.width).toBeGreaterThan(NARROWEST_PIN - 1);
        first += row.length;
        if (index === rows.length - 1 || used > width - 2) continue;
        // Only a pin that would squeeze this row to slivers leaves it short.
        const joined = shapes.slice(first - row.length, first + 1);
        const height = (width - PIN_GAP * row.length) / joined.reduce((sum, shape) => sum + shape, 0);
        expect(height * Math.min(...joined)).toBeLessThan(NARROWEST_PIN);
      }
    }
  });

  it('puts the odd pins of a small board first, so its last row reaches the edge', () => {
    const counts = (shapes, width, height) => rowsOf(pinSizes(shapes, width, height), width).map((row) => row.length);
    expect(counts([1.78, 1.33, 1.33], 1136, 900)).toEqual([1, 2]);
    expect(counts([2 / 3, 2 / 3, 2 / 3], 358, 844)).toEqual([1, 2]);
    // A first row that would be taller than the screen, or far larger than the rest, is no better.
    expect(counts([1, 1, 1], 1136, 900)).toEqual([2, 1]);
    expect(counts(Array(7).fill(1.78), 1136, 900)).toEqual([3, 3, 1]);
  });

  it('gives few pins large pictures and has no sizes before the wall is measured', () => {
    const area = (count) => { const [size] = pinSizes(Array(count).fill(1.5), 1136, 900); return size.width * size.height; };
    expect(area(1)).toBeGreaterThan(area(4));
    expect(area(4)).toBeGreaterThan(area(40));
    expect(pinSizes([1.5], 0, 900)).toEqual([]);
  });
});
