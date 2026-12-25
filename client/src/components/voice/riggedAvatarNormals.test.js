import { describe, expect, it } from 'vitest';
import { relativeDepthNormals } from './riggedAvatarNormals';

const pixels = (f) => Uint8Array.from(Array.from({ length: 9 }, (_, i) => f(i % 3, Math.floor(i / 3))).flatMap(v => [v, v, v, 255]));
describe('local relative-depth normals', () => {
  it('points toward the camera for a uniform depth surface', () => {
    expect([...relativeDepthNormals(pixels(() => 127), 3, 3)]).toEqual(Array.from({ length: 9 }, () => [128, 128, 255, 255]).flat());
  });
  it('uses camera axes for gradients and retains a unit normal', () => {
    const r = relativeDepthNormals(pixels((x, y) => x * 63 + y * 40), 3, 3);
    expect(r[16]).toBeLessThan(128);
    expect(r[17]).toBeGreaterThan(128);
    expect(r[18]).toBeGreaterThan(128);
    expect(Math.hypot(...Array.from(r.slice(16, 19), v => v / 127.5 - 1))).toBeCloseTo(1, 2);
  });
  it('refuses invalid dimensions', () => {
    expect(() => relativeDepthNormals(new Uint8Array(4), 1, 1)).toThrow();
    expect(() => relativeDepthNormals(new Uint8Array(4), 10000, 10000)).toThrow();
  });
});
