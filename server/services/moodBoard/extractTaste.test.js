import { describe, expect, it } from 'vitest';
import { quantizePalette, normalizeTaste } from './extractTaste.js';

describe('quantizePalette', () => {
  it('keeps the widest color band and reports its share', () => {
    const rgb = Buffer.alloc(12);
    rgb.set([255, 0, 0, 255, 0, 0, 0, 0, 255, 10, 10, 10]);
    const palette = quantizePalette(rgb, 2);
    expect(palette[0].hex).toBe('#ff0000');
    expect(palette[0].share).toBe(0.5);
    expect(palette).toHaveLength(2);
  });
});

describe('normalizeTaste', () => {
  it('keeps measured hex values and drops a rule with no number', () => {
    const taste = normalizeTaste({
      feels: 'dense dusk',
      rules: ['ground covers 60% of the frame', 'horizon sits in the lower 30%', 'grain stays under 8%', 'soft, no number here'],
      avoid: ['pure white'],
      signature: 'a low horizon',
      application: 'a still study of the same light',
      roles: ['ground', 'ink'],
    }, {
      palette: [{ hex: '#1a1a1c', share: 0.6 }, { hex: '#c8c4b8', share: 0.2 }],
      measured: true,
      sampledItemCount: 2,
      sourceItemIds: ['a', 'b'],
    }, { providerId: 'p', model: 'm' });
    expect(taste.palette.map((color) => color.hex)).toEqual(['#1a1a1c', '#c8c4b8']);
    expect(taste.palette[0].role).toBe('ground');
    expect(taste.rules).toEqual([
      'ground covers 60% of the frame',
      'horizon sits in the lower 30%',
      'grain stays under 8%',
    ]);
    expect(taste.measured).toBe(true);
  });
});
