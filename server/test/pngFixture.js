/**
 * Test-only PNG encoder that builds fixtures of any color type, bit depth, scanline filter and Adam7 interlace from per-pixel samples.
 *
 * Decoder tests need PNG variants that no image pipeline here emits (sub-byte
 * gray, 16-bit, palettes with tRNS, every filter type, interlacing). Generating
 * them from a `samples(x, y)` function keeps each fixture deterministic and
 * lets a test derive the expected pixels from the same function, independent
 * of the decoder under test.
 */

import { crc32, deflateSync } from 'node:zlib';

export const PNG_CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

// [x0, y0, dx, dy] for each Adam7 pass.
export const ADAM7_PASSES = Object.freeze([
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
]);

export function pngChunk(type, data = Buffer.alloc(0)) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function packRow(samples, bitDepth) {
  if (bitDepth === 8) return Buffer.from(samples);
  if (bitDepth === 16) {
    const out = Buffer.alloc(samples.length * 2);
    samples.forEach((s, i) => out.writeUInt16BE(s, i * 2));
    return out;
  }
  const out = Buffer.alloc(Math.ceil((samples.length * bitDepth) / 8));
  samples.forEach((s, i) => {
    const bit = i * bitDepth;
    out[bit >> 3] |= s << (8 - bitDepth - (bit & 7));
  });
  return out;
}

const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
};

function filterRow(type, row, prev, bpp) {
  const out = Buffer.alloc(row.length + 1);
  out[0] = type;
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev[i];
    const upLeft = i >= bpp ? prev[i - bpp] : 0;
    const predictor = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][type];
    out[i + 1] = (row[i] - predictor) & 0xff;
  }
  return out;
}

/**
 * Encode a PNG. `samples(x, y)` returns that pixel's channel samples at the
 * native bit depth (palette indexes for color type 3). `filter(rowIndex)`
 * picks each scanline's filter type within its pass. `extraChunks` (already
 * framed with `pngChunk`) are inserted before the image data; `idatParts`
 * splits the zlib stream across that many IDAT chunks.
 */
export function encodePng({
  width, height, colorType, bitDepth, samples, palette = null, transparency = null,
  interlace = false, filter = () => 0, extraChunks = [], idatParts = 1,
}) {
  const channels = PNG_CHANNELS[colorType];
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const passes = interlace ? ADAM7_PASSES : [[0, 0, 1, 1]];
  const scanlines = [];
  for (const [x0, y0, dx, dy] of passes) {
    const passWidth = Math.ceil((width - x0) / dx);
    const passHeight = Math.ceil((height - y0) / dy);
    if (passWidth <= 0 || passHeight <= 0) continue;
    let prev = Buffer.alloc(Math.ceil((passWidth * channels * bitDepth) / 8));
    for (let j = 0; j < passHeight; j++) {
      const rowSamples = [];
      for (let i = 0; i < passWidth; i++) rowSamples.push(...samples(x0 + i * dx, y0 + j * dy));
      const row = packRow(rowSamples, bitDepth);
      scanlines.push(filterRow(filter(j), row, prev, bpp));
      prev = row;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([bitDepth, colorType, 0, 0, interlace ? 1 : 0], 8);
  const zdata = deflateSync(Buffer.concat(scanlines));
  const partSize = Math.ceil(zdata.length / idatParts);
  const idat = [];
  for (let start = 0; start < zdata.length; start += partSize) {
    idat.push(pngChunk('IDAT', zdata.subarray(start, start + partSize)));
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    ...(palette ? [pngChunk('PLTE', Buffer.from(palette.flat()))] : []),
    ...(transparency ? [pngChunk('tRNS', Buffer.from(transparency))] : []),
    ...extraChunks,
    ...idat,
    pngChunk('IEND'),
  ]);
}

// A small, fixed 8-color palette for indexed fixtures.
export const FIXTURE_PALETTE = Object.freeze([
  [0, 0, 0], [255, 255, 255], [200, 30, 40], [30, 160, 70],
  [20, 60, 200], [240, 200, 20], [120, 40, 160], [90, 90, 90],
]);

// Deterministic, position-dependent sample spread over [0, max], so 16-bit
// fixtures exercise their high byte and adjacent pixels differ.
export const fixtureSample = (x, y, channel, max) =>
  (Math.imul((x * 73856093) ^ (y * 19349663) ^ ((channel + 1) * 83492791), 2654435761) >>> 0) % (max + 1);
