/**
 * Test-only image catalog that drives every PDF image-embed path: each PNG color type and depth, palette and key transparency, Adam7, and JPEG variants.
 *
 * The PNGs come from `encodePng`, so their bytes are deterministic. The JPEGs
 * are fixed byte strings (sharp output, frozen here) because a JPEG is
 * embedded as-is and its exact bytes are what the parity snapshots hash.
 */

import { encodePng, fixtureSample, FIXTURE_PALETTE } from './pngFixture.js';

const rgbSamples = (max) => (x, y) => [0, 1, 2].map((c) => fixtureSample(x, y, c, max));

// Frozen sharp output: 8x6 baseline RGB, 6x8 progressive grayscale, 4x4 Adobe CMYK.
const RGB_JPEG = '/9j/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAGAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAaEAEBAQADAQAAAAAAAAAAAAABAgADBBFh/8QAFQEBAQAAAAAAAAAAAAAAAAAAAgT/xAAbEQEAAgIDAAAAAAAAAAAAAAABAgMAEUFxsf/aAAwDAQACEQMRAD8AnaVyHVlqgJGwmE+Hg+GZmtqortgSmbXGVm3jpTzP/9k=';
const GRAY_PROGRESSIVE_JPEG = '/9j/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//wgALCAAIAAYBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAv/aAAgBAQAAAAEf/8QAFhABAQEAAAAAAAAAAAAAAAAAAgED/9oACAEBAAEFAk7mf//EABoQAQABBQAAAAAAAAAAAAAAAAESABEhMWH/2gAIAQEABj8CIRUxZ12v/8QAGRABAAIDAAAAAAAAAAAAAAAAAQAhETGB/9oACAEBAAE/IVKhMNrcA4T/2gAIAQEAAAAQ/wD/xAAYEAEBAAMAAAAAAAAAAAAAAAABEQAhMf/aAAgBAQABPxCCG9AKHkitAiSaM//Z';
const CMYK_JPEG = '/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwANCQoLCggNCwoLDg4NDxMgFRMSEhMnHB4XIC4pMTAuKS0sMzpKPjM2RjcsLUBXQUZMTlJTUjI+WmFaUGBKUVJP/8AAFAgABAAEBEMRAE0RAFkRAEsRAP/EABYAAQEBAAAAAAAAAAAAAAAAAAYDBP/EACQQAAICAQMDBQEAAAAAAAAAAAECAwQFAAYSERMhIzFBYXFR/9oADgRDAE0AWQBLAAA/AEtfaWMt1IGsGeQonbTm4bioJAA6jwPrWfc26Zdubht4rH4nFNXhKFTLAzMSyKx6nkPk6pRkyO4qEOTt5rJV5JefpVJ+zGgDsAAAPP6ST96d3MhNBZeJFQhenuD/AD91/9k=';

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
  'rgb.jpg': Buffer.from(RGB_JPEG, 'base64'),
  'gray-progressive.jpg': Buffer.from(GRAY_PROGRESSIVE_JPEG, 'base64'),
  'cmyk.jpg': Buffer.from(CMYK_JPEG, 'base64'),
  'palette8.png': encodePng({
    width: 2, height: 2, colorType: 3, bitDepth: 8, palette: FIXTURE_PALETTE, samples: (x, y) => [x + 2 * y],
  }),
});
