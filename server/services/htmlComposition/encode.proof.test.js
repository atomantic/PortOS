import { describe, expect, it } from 'vitest';
import { proofTimes } from './encode.js';

describe('proofTimes', () => {
  const fps = 24;
  const frameIndices = times => times.map(t => Math.round(t * fps));
  const cutIndices = ({ times, boundaryTiles }) => frameIndices(boundaryTiles.map(i => times[i]));

  it('keeps the legacy grid and its millisecond rounding when no frame rate is supplied', () => {
    expect(proofTimes(3, 1).times).toEqual([0, 1, 2]);
    const { times } = proofTimes(100, 1);
    expect(times).toHaveLength(60);
    expect(times.slice(0, 4)).toEqual([0, 1.667, 3.333, 5]);
    expect(times.at(-1)).toBe(98.333);
  });

  it('merges sorted, frame-aligned grid and cut samples with the snapped poster', () => {
    const proof = proofTimes(20, 1, { boundaries: [5, 10], fps, posterSec: 2.51 });
    expect(cutIndices(proof)).toEqual([119, 123, 129, 239, 243, 249]);
    expect(proof.times).toContain(60 / fps);
    expect(proof.posterTime).toBe(60 / fps);
    expect(frameIndices(proof.times)).toEqual([
      0, 24, 48, 60, 72, 96, 119, 120, 123, 129, 144, 168, 192, 216, 239, 240, 243, 249,
      264, 288, 312, 336, 360, 384, 408, 432, 456,
    ]);
  });

  it('deduplicates a cut shared by the grid, nearby cuts and the poster', () => {
    const proof = proofTimes(20, 1, { boundaries: [5.05, 5.051], fps, posterSec: 5.01 });
    expect(cutIndices(proof)).toEqual([120, 124, 130]);
    expect(proof.times.filter(time => time === 5)).toHaveLength(1);
  });

  it('thins the grid before dropping any cut and keeps its endpoints when there is room', () => {
    const proof = proofTimes(120, 1, { boundaries: [5, 10], fps });
    expect(proof.times).toHaveLength(60);
    expect(cutIndices(proof)).toEqual([119, 123, 129, 239, 243, 249]);
    expect(proof.times[0]).toBe(0);
    expect(proof.times.at(-1)).toBe(118);
  });

  it('spreads a full sheet across the cuts and still returns the poster revisit time', () => {
    const boundaries = Array.from({ length: 30 }, (_, i) => i + 1);
    const options = { boundaries, fps, posterSec: 0.5 };
    const proof = proofTimes(35, 1, options);
    const allCuts = boundaries.flatMap(b => [b * fps - 1, b * fps + 3, b * fps + 9]);
    expect(proof.times).toHaveLength(60);
    expect(cutIndices(proof)).toEqual(Array.from({ length: 60 }, (_, i) => allCuts[Math.round(i * 89 / 59)]));
    expect(proof.posterTime).toBe(0.5);
    expect(proof.times).not.toContain(proof.posterTime);
  });

  it('clamps samples and the poster to the rendered frame range', () => {
    const proof = proofTimes(20, 1, { boundaries: [0.005, 19.99], fps, posterSec: 19.995 });
    expect(cutIndices(proof)).toEqual([0, 3, 9, 478, 479]);
    expect(proof.posterTime).toBe(479 / fps);
  });
});
