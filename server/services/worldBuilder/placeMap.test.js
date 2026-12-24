/** The place map's scale: its lines and its picture, on a synthetic top view. */
import { describe, expect, it } from 'vitest';
import { drawPlaceMap, mapStep } from './placeMap.js';

describe('placeMap', () => {
  it('spaces its lines by 1, 2 or 5 times a power of ten, at most 14 of them', () => {
    expect([0.3, 1.4, 4, 12, 60, 71, 900].map(mapStep)).toEqual([0.05, 0.1, 0.5, 1, 5, 10, 100]);
  });

  it('cuts the picture to the place and puts zero and each line where they are in the scene', async () => {
    const { default: sharp } = await import('sharp');
    // 100 px for 50 m: a place of 40 by 20 m, blue but for a red square of 4 m at X = 10, Y = 5.
    const red = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#ff0000' } }).png().toBuffer();
    const picture = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#0000ff' } })
      .composite([{ input: red, left: 50 + 20 - 4, top: 50 - 10 - 4 }]).png().toBuffer();
    const map = await drawPlaceMap({
      picture, review: { imageSize: 100, sizeMeters: { x: 40, y: 20, z: 3 }, views: [{ id: 'top', orthoScale: 50 }] }, size: { x: 40, y: 20 }, step: 5,
    });
    const { data, info } = await sharp(map).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 1400 + 76, height: 700 + 76 });
    const at = (x, y) => {
      const i = (Math.round(20 + (0.5 - y / 20) * 700) * info.width + Math.round(56 + (x / 40 + 0.5) * 1400)) * 3;
      return [...data.subarray(i, i + 3)];
    };
    // Beside the line of 10 m and beside the one of 5 m, inside the square; then the plain place.
    for (const [x, y] of [[10.8, 5.8], [9.2, 4.2]]) expect(at(x, y)[0], `${x}, ${y}`).toBeGreaterThan(200);
    expect(at(2.5, 2.5)).toEqual([0, 0, 255]);
    // The two axes are dark, a line of the grid is lighter than the place.
    for (const [x, y] of [[0, 2.5], [2.5, 0]]) expect(Math.max(...at(x, y)), `${x}, ${y}`).toBeLessThan(80);
  });
});
