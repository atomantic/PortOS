import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { decodePng } from './pngDecode.js';
import { encodePng, fixtureSample, pngChunk, FIXTURE_PALETTE, PNG_CHANNELS } from '../test/pngFixture.js';

const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

// Reference conversion straight from the samples: no filters, no interlace.
function expectedRgba({ width, height, colorType, bitDepth, samples, palette, transparency }) {
  const to8 = (v) => (bitDepth === 16 ? v >> 8 : (v * 255) / (2 ** bitDepth - 1));
  const word = (k) => (transparency ? (transparency[2 * k] << 8) | transparency[2 * k + 1] : -1);
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = samples(x, y);
      let px;
      if (colorType === 0) px = [to8(s[0]), to8(s[0]), to8(s[0]), s[0] === word(0) ? 0 : 255];
      else if (colorType === 2) px = [...s.map(to8), s.every((v, c) => v === word(c)) ? 0 : 255];
      else if (colorType === 3) px = [...(palette[s[0]] ?? [0, 0, 0]), transparency?.[s[0]] ?? 255];
      else if (colorType === 4) px = [to8(s[0]), to8(s[0]), to8(s[0]), to8(s[1])];
      else px = s.map(to8);
      out.set(px, (y * width + x) * 4);
    }
  }
  return out;
}

function fixture(colorType, bitDepth, { interlace = false, filters = [0], width = 11, height = 9, keyed = false } = {}) {
  const palette = colorType === 3 ? FIXTURE_PALETTE.slice(0, Math.min(FIXTURE_PALETTE.length, 2 ** bitDepth)) : null;
  const max = palette ? palette.length - 1 : 2 ** bitDepth - 1;
  const samples = (x, y) => Array.from({ length: PNG_CHANNELS[colorType] }, (_, c) => fixtureSample(x, y, c, max));
  let transparency = null;
  if (keyed && colorType === 3) transparency = [0, 90, 200].slice(0, palette.length);
  else if (keyed) transparency = samples(0, 0).flatMap((v) => [v >> 8, v & 0xff]); // pixel (0, 0) is the key
  const spec = { width, height, colorType, bitDepth, samples, palette, transparency, interlace, filter: (row) => filters[row % filters.length] };
  return { spec, png: encodePng(spec) };
}

describe('decodePng — every color type, bit depth, filter and interlace', () => {
  const cases = [];
  for (const [colorType, depths] of Object.entries(DEPTHS)) {
    for (const bitDepth of depths) {
      for (const interlace of [false, true]) {
        for (const keyed of colorType === '4' || colorType === '6' ? [false] : [false, true]) {
          cases.push([Number(colorType), bitDepth, interlace, keyed]);
        }
      }
    }
  }
  it.each(cases)('color type %i, %i-bit, interlaced %s, keyed %s', async (colorType, bitDepth, interlace, keyed) => {
    for (const filters of [[0], [1], [2], [3], [4], [0, 1, 2, 3, 4]]) {
      const { spec, png } = fixture(colorType, bitDepth, { interlace, filters, keyed });
      const { width, height, rgba } = await decodePng(png);
      expect([width, height]).toEqual([spec.width, spec.height]);
      expect(Buffer.from(rgba).equals(Buffer.from(expectedRgba(spec))), `filters ${filters}`).toBe(true);
    }
  });

  it('agrees with libspng (via sharp) on interlaced images using the Average filter', async () => {
    // The decoder the exports used before got this case wrong (#20675).
    for (const [colorType, bitDepth] of [[2, 8], [6, 16], [0, 4], [3, 2]]) {
      const { png } = fixture(colorType, bitDepth, { interlace: true, filters: [3, 1, 3, 4], width: 13, height: 10, keyed: colorType !== 6 });
      const reference = await sharp(png).toColourspace('srgb').ensureAlpha().raw({ depth: 'uchar' }).toBuffer();
      expect(Buffer.from((await decodePng(png)).rgba).equals(reference)).toBe(true);
    }
  });

  it('decodes images smaller than an Adam7 block, where some passes are empty', async () => {
    for (const [width, height] of [[1, 1], [2, 1], [1, 5], [3, 2]]) {
      const { spec, png } = fixture(2, 8, { interlace: true, width, height, filters: [4] });
      expect(Buffer.from((await decodePng(png)).rgba).equals(Buffer.from(expectedRgba(spec)))).toBe(true);
    }
  });
});

describe('decodePng — chunk handling', () => {
  const base = { width: 4, height: 3, colorType: 2, bitDepth: 8, samples: (x, y) => [x * 60, y * 80, 7] };

  it('joins image data split over several IDAT chunks and skips ancillary chunks', async () => {
    const png = encodePng({ ...base, idatParts: 3, extraChunks: [pngChunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f])), pngChunk('tEXt', Buffer.from('Comment\0hi'))] });
    expect(Buffer.from((await decodePng(png)).rgba).equals(Buffer.from(expectedRgba(base)))).toBe(true);
  });

  it('decodes the default image of an animated PNG', async () => {
    const actl = pngChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]));
    const png = encodePng({ ...base, extraChunks: [actl] });
    expect(Buffer.from((await decodePng(png)).rgba).equals(Buffer.from(expectedRgba(base)))).toBe(true);
  });

  it('reads a palette index past the palette end as opaque black and pads short tRNS with opaque', async () => {
    const spec = { width: 3, height: 1, colorType: 3, bitDepth: 8, palette: [[9, 8, 7], [1, 2, 3]], transparency: [5], samples: (x) => [x] };
    expect([...(await decodePng(encodePng(spec))).rgba]).toEqual([9, 8, 7, 5, 1, 2, 3, 255, 0, 0, 0, 255]);
  });

  it('accepts a Uint8Array view as well as a Buffer', async () => {
    const png = encodePng(base);
    const view = new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
    expect((await decodePng(view)).width).toBe(4);
  });
});

describe('decodePng — refusals', () => {
  const png = () => encodePng({ width: 2, height: 2, colorType: 2, bitDepth: 8, samples: () => [1, 2, 3] });
  const header = (fields) => {
    const data = Buffer.alloc(13);
    data.writeUInt32BE(fields.width ?? 2, 0);
    data.writeUInt32BE(fields.height ?? 2, 4);
    data.set([fields.bitDepth ?? 8, fields.colorType ?? 2, fields.compression ?? 0, 0, fields.interlace ?? 0], 8);
    return pngChunk('IHDR', data);
  };
  const withHeader = (fields) => {
    const good = png();
    return Buffer.concat([good.subarray(0, 8), header(fields), good.subarray(33)]);
  };

  it.each([
    ['a non-PNG signature', Buffer.from('GIF89a not a png'), /bad signature/],
    ['a zero dimension', withHeader({ width: 0 }), /zero width or height/],
    ['an invalid depth for the color type', withHeader({ colorType: 2, bitDepth: 4 }), /bit depth 4 is not valid for color type 2/],
    ['an unknown compression method', withHeader({ compression: 1 }), /unknown compression/],
    ['dimensions past the pixel budget', withHeader({ width: 65536, height: 65536 }), /too large to decode/],
    ['a chunk before IHDR', Buffer.concat([png().subarray(0, 8), pngChunk('tEXt', Buffer.from('a\0b')), png().subarray(8)]), /IHDR is not the first chunk/],
    ['a truncated chunk', png().subarray(0, 45), /IDAT chunk runs past the end of the file/],
    ['no image data', Buffer.concat([png().subarray(0, 33), pngChunk('IEND')]), /no image data/],
    ['an indexed image without a palette', withHeader({ colorType: 3, bitDepth: 8 }), /without a palette/],
    ['an Apple CgBI file', Buffer.concat([png().subarray(0, 8), header({}), pngChunk('CgBI', Buffer.alloc(4)), png().subarray(33)]), /CgBI/],
  ])('refuses %s', async (_label, bytes, message) => {
    await expect(decodePng(bytes)).rejects.toThrow(message);
  });

  it('refuses image data that is shorter or longer than the header declares', async () => {
    const short = encodePng({ width: 2, height: 2, colorType: 2, bitDepth: 8, samples: () => [1, 2, 3] });
    await expect(decodePng(withHeaderOf(short, { height: 3 }))).rejects.toThrow(/shorter than its header declares/);
    await expect(decodePng(withHeaderOf(short, { height: 1 }))).rejects.toThrow(/Corrupt PNG image data/);
  });

  it('refuses an unknown scanline filter type', async () => {
    const bad = encodePng({ width: 2, height: 1, colorType: 0, bitDepth: 8, samples: () => [1], filter: () => 5 });
    await expect(decodePng(bad)).rejects.toThrow(/unknown scanline filter 5/);
  });
});

function withHeaderOf(bytes, { height }) {
  const out = Buffer.from(bytes);
  out.writeUInt32BE(height, 20);
  return out;
}
