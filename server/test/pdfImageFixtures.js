/**
 * Test-only image catalog that drives every PDF image-embed path: each PNG color type and depth, palette and key transparency, Adam7, and JPEG variants.
 *
 * The PNGs come from `encodePng`, so their bytes are deterministic. The JPEGs
 * are fixed files (sharp output, frozen in fixtures/pdf-images/) because a
 * JPEG is embedded as-is and its exact bytes are what the parity snapshots hash.
 */

import { readFileSync } from 'node:fs';
import { encodePng, fixtureSample, FIXTURE_PALETTE } from './pngFixture.js';

const rgbSamples = (max) => (x, y) => [0, 1, 2].map((c) => fixtureSample(x, y, c, max));

// Frozen sharp output in fixtures/pdf-images/: 8x6 baseline RGB, 6x8
// progressive grayscale and 4x4 Adobe CMYK JPEGs.
const jpeg = (name) => readFileSync(new URL(`./fixtures/pdf-images/${name}`, import.meta.url));

/** filename → bytes. Insertion order is the page order the export tests use. */
export const PDF_IMAGE_FIXTURES = Object.freeze({
  'rgb8.png': encodePng({ width: 4, height: 3, colorType: 2, bitDepth: 8, samples: rgbSamples(255), filter: (y) => y % 5 }),
  'rgba8-alpha.png': encodePng({
    width: 3, height: 2, colorType: 6, bitDepth: 8, filter: (y) => (y ? 4 : 1),
    samples: (x, y) => [...rgbSamples(255)(x, y), [0, 64, 255][x] ?? 255],
  }),
  'rgba8-opaque.png': encodePng({
    width: 2, height: 2, colorType: 6, bitDepth: 8, samples: (x, y) => [...rgbSamples(255)(x, y), 255],
  }),
  'gray16.png': encodePng({ width: 2, height: 2, colorType: 0, bitDepth: 16, samples: (x, y) => [fixtureSample(x, y, 0, 65535)], filter: () => 2 }),
  'gray1.png': encodePng({ width: 9, height: 3, colorType: 0, bitDepth: 1, samples: (x, y) => [(x + y) % 2], filter: () => 1 }),
  'gray-alpha8.png': encodePng({
    width: 3, height: 3, colorType: 4, bitDepth: 8, filter: (y) => [0, 2, 4][y],
    samples: (x, y) => [fixtureSample(x, y, 0, 255), x === y ? 0 : 200],
  }),
  'palette4-trns.png': encodePng({
    width: 5, height: 5, colorType: 3, bitDepth: 4, palette: FIXTURE_PALETTE, transparency: [0, 128, 255],
    samples: (x, y) => [(x + 2 * y) % FIXTURE_PALETTE.length],
  }),
  'rgb8-key.png': encodePng({
    width: 2, height: 2, colorType: 2, bitDepth: 8, transparency: [0, 10, 0, 20, 0, 30],
    samples: (x, y) => ((x + y) % 2 ? [10, 20, 30] : [200, 100, 50]),
  }),
  'rgb16-interlaced.png': encodePng({
    width: 9, height: 9, colorType: 2, bitDepth: 16, interlace: true,
    samples: rgbSamples(65535), filter: (y) => [0, 1, 2, 4][y % 4],
  }),
  'rgb.jpg': jpeg('rgb.jpg'),
  'gray-progressive.jpg': jpeg('gray-progressive.jpg'),
  'cmyk.jpg': jpeg('cmyk.jpg'),
  'palette8.png': encodePng({
    width: 2, height: 2, colorType: 3, bitDepth: 8, palette: FIXTURE_PALETTE, samples: (x, y) => [x + 2 * y],
  }),
});
