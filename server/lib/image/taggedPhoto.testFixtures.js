/** A small photo with camera, GPS and rotation tags, and the check that a handoff copy lost them. */
import sharp from 'sharp';
import { expect } from 'vitest';

export const SECRET = 'SyntheticCamera';
// Stored 40x20 with orientation 6, so it displays 20x40: red on top, blue below.
const WIDTH = 40;
const HEIGHT = 20;

export async function taggedPhoto(format) {
  const raw = Buffer.alloc(WIDTH * HEIGHT * 3);
  for (let i = 0; i < WIDTH * HEIGHT; i += 1) raw[i * 3 + ((i % WIDTH) < WIDTH / 2 ? 0 : 2)] = 255;
  return sharp(raw, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } })
    .withExif({ IFD0: { Make: SECRET }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '1/1 2/1 3/1' } })
    .withMetadata({ orientation: 6 })
    .toFormat(format)
    .toBuffer();
}

export async function expectCleanAndUpright(bytes, format) {
  expect(bytes.includes(SECRET)).toBe(false);
  const meta = await sharp(bytes).metadata();
  expect(meta).toMatchObject({ format, width: HEIGHT, height: WIDTH });
  expect(meta.exif).toBeUndefined();
  expect(meta.orientation).toBeUndefined();
  const pixels = await sharp(bytes).removeAlpha().raw().toBuffer();
  expect(pixels[0]).toBeGreaterThan(200);
  expect(pixels[pixels.length - 1]).toBeGreaterThan(200);
}
