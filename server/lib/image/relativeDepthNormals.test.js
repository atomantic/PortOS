import { describe, expect, it } from 'vitest';
import { relativeDepthNormals } from './relativeDepthNormals.js';

const samples = (f) => Uint8Array.from({ length: 9 }, (_, i) => f(i % 3, Math.floor(i / 3)));
describe('local relative-depth normals', () => {
  it('points toward the camera for a uniform depth surface', () => {
    expect([...relativeDepthNormals(samples(() => 127), 3, 3, 255)]).toEqual(Array.from({ length: 9 }, () => [128, 128, 255]).flat());
  });
  it('uses camera axes for gradients and retains a unit normal', () => {
    const r = relativeDepthNormals(samples((x, y) => x * 63 + y * 40), 3, 3, 255);
    expect(r[12]).toBeLessThan(128);
    expect(r[13]).toBeGreaterThan(128);
    expect(r[14]).toBeGreaterThan(128);
    expect(Math.hypot(...Array.from(r.slice(12, 15), v => v / 127.5 - 1))).toBeCloseTo(1, 2);
  });
  it('refuses invalid dimensions', () => {
    expect(() => relativeDepthNormals(new Uint8Array(1), 1, 1)).toThrow();
    expect(() => relativeDepthNormals(new Uint8Array(4), 10000, 10000)).toThrow();
  });
});
