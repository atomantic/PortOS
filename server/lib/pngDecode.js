/**
 * Decode any PNG (color types 0/2/3/4/6, bit depths 1–16, palette, tRNS, Adam7 interlace) into 8-bit RGBA pixels with node:zlib.
 *
 * Written for the PDF exports' image path (#20675), which splits the pixels
 * into an RGB image and an alpha soft mask. Sample conversion matches the
 * UPNG decoder those exports used through @cantoo/pdf-lib: 16-bit samples
 * keep their high byte, sub-byte gray scales to 0–255, a tRNS key (compared
 * at full sample precision) or palette alpha becomes the alpha channel, and
 * a palette index past the palette's end reads as black. Two deliberate
 * differences: scanline filters are reversed exactly as the PNG
 * specification defines on every Adam7 pass (UPNG misapplied an Average
 * filter at the top of later passes), and an animated PNG decodes to its
 * default image instead of failing.
 *
 * Ancillary chunks (gamma, ICC profiles, text) are ignored, and chunk CRCs
 * are not checked: zlib's Adler-32 already guards the image data. A bad
 * signature, a missing IHDR, palette or IDAT, an invalid header, a chunk
 * running past the file's end, short image data or an unknown filter type
 * throws, which the exports log and treat as an unembeddable page.
 */

import { inflate } from 'node:zlib';
import { promisify } from 'node:util';

const inflateAsync = promisify(inflate);

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const BIT_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
// [x0, y0, dx, dy] of the seven Adam7 passes; a plain image is one full pass.
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const SINGLE_PASS = [[0, 0, 1, 1]];
// RGBA output costs 4 bytes a pixel; refuse headers past 1 GiB of it.
const MAX_PIXELS = 2 ** 28;

const toBuffer = (bytes) => (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));

function readHeader(data) {
  if (data.length !== 13) throw new Error('Corrupt PNG: IHDR is not 13 bytes');
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const [bitDepth, colorType, compression, filterMethod, interlace] = data.subarray(8);
  if (!width || !height) throw new Error('Corrupt PNG: zero width or height');
  if (width * height > MAX_PIXELS) throw new Error(`PNG too large to decode (${width}x${height})`);
  if (!BIT_DEPTHS[colorType]?.includes(bitDepth)) {
    throw new Error(`Corrupt PNG: bit depth ${bitDepth} is not valid for color type ${colorType}`);
  }
  if (compression !== 0 || filterMethod !== 0 || interlace > 1) {
    throw new Error('Corrupt PNG: unknown compression, filter or interlace method');
  }
  return { width, height, bitDepth, colorType, interlaced: interlace === 1 };
}

function readChunks(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG (bad signature)');
  let header = null;
  let palette = null;
  let transparency = null;
  const idat = [];
  for (let pos = 8; pos + 8 <= buf.length;) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (type === 'IEND') break;
    if (pos + 12 + length > buf.length) throw new Error(`Corrupt PNG: ${type} chunk runs past the end of the file`);
    if (!header && type !== 'IHDR') throw new Error('Corrupt PNG: IHDR is not the first chunk');
    const data = buf.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') header ??= readHeader(data);
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') transparency = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'CgBI') throw new Error('Unsupported PNG: Apple CgBI encoding');
    pos += 12 + length;
  }
  if (!header) throw new Error('Corrupt PNG: no IHDR chunk');
  if (!idat.length) throw new Error('Corrupt PNG: no image data');
  if (header.colorType === 3 && !palette) throw new Error('Corrupt PNG: indexed image without a palette');
  return { ...header, palette, transparency, idat: Buffer.concat(idat) };
}

const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
};

// Reverse one scanline's filter in place; `prev` is the previous unfiltered
// line of the same pass (zeros above the first), `bpp` the byte distance to
// the corresponding byte of the pixel to the left (at least 1).
function unfilter(type, cur, prev, bpp) {
  const n = cur.length;
  if (type === 1) for (let i = bpp; i < n; i++) cur[i] += cur[i - bpp];
  else if (type === 2) for (let i = 0; i < n; i++) cur[i] += prev[i];
  else if (type === 3) for (let i = 0; i < n; i++) cur[i] += ((i >= bpp ? cur[i - bpp] : 0) + prev[i]) >> 1;
  else if (type === 4) {
    for (let i = 0; i < n; i++) cur[i] += paeth(i >= bpp ? cur[i - bpp] : 0, prev[i], i >= bpp ? prev[i - bpp] : 0);
  } else if (type !== 0) throw new Error(`Corrupt PNG: unknown scanline filter ${type}`);
}

// Sample `k` of a scanline at full precision.
function sampleReader(bitDepth) {
  if (bitDepth === 16) return (row, k) => (row[k * 2] << 8) | row[k * 2 + 1];
  if (bitDepth === 8) return (row, k) => row[k];
  const mask = (1 << bitDepth) - 1;
  return (row, k) => (row[(k * bitDepth) >> 3] >> (8 - bitDepth - ((k * bitDepth) & 7))) & mask;
}

// Writes pixel `i` of an unfiltered scanline into `out` as RGBA at `o`.
function pixelWriter({ colorType, bitDepth, palette, transparency }) {
  const sample = sampleReader(bitDepth);
  const to8 = bitDepth === 16 ? (v) => v >> 8 : bitDepth === 8 ? (v) => v : (v) => v * (255 / ((1 << bitDepth) - 1));
  const key = (k) => (transparency && transparency.length >= 2 * (k + 1) ? transparency.readUInt16BE(2 * k) : -1);
  if (colorType === 0) {
    const gray = key(0);
    return (row, i, out, o) => {
      const v = sample(row, i);
      out[o] = out[o + 1] = out[o + 2] = to8(v);
      out[o + 3] = v === gray ? 0 : 255;
    };
  }
  if (colorType === 2) {
    const [kr, kg, kb] = [key(0), key(1), key(2)];
    return (row, i, out, o) => {
      const r = sample(row, i * 3);
      const g = sample(row, i * 3 + 1);
      const b = sample(row, i * 3 + 2);
      out[o] = to8(r);
      out[o + 1] = to8(g);
      out[o + 2] = to8(b);
      out[o + 3] = r === kr && g === kg && b === kb ? 0 : 255;
    };
  }
  if (colorType === 3) {
    const alphas = transparency ?? [];
    return (row, i, out, o) => {
      const index = sample(row, i);
      const p = index * 3;
      out[o] = p + 2 < palette.length ? palette[p] : 0;
      out[o + 1] = p + 2 < palette.length ? palette[p + 1] : 0;
      out[o + 2] = p + 2 < palette.length ? palette[p + 2] : 0;
      out[o + 3] = index < alphas.length ? alphas[index] : 255;
    };
  }
  const channels = CHANNELS[colorType];
  return (row, i, out, o) => {
    const k = i * channels;
    if (channels === 2) {
      out[o] = out[o + 1] = out[o + 2] = to8(sample(row, k));
      out[o + 3] = to8(sample(row, k + 1));
    } else {
      for (let c = 0; c < 4; c++) out[o + c] = to8(sample(row, k + c));
    }
  };
}

/**
 * Decode `bytes` (a Buffer or Uint8Array holding a whole PNG file).
 * @returns {Promise<{ width: number, height: number, rgba: Uint8Array }>}
 *   `rgba` holds width × height pixels, row-major from the top-left.
 */
export async function decodePng(bytes) {
  const png = readChunks(toBuffer(bytes));
  const { width, height, bitDepth, colorType } = png;
  const bitsPerPixel = CHANNELS[colorType] * bitDepth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const passes = (png.interlaced ? ADAM7 : SINGLE_PASS)
    .map(([x0, y0, dx, dy]) => ({ x0, y0, dx, dy, cols: Math.ceil((width - x0) / dx), rows: Math.ceil((height - y0) / dy) }))
    .filter(({ cols, rows }) => cols > 0 && rows > 0);
  for (const pass of passes) pass.rowBytes = Math.ceil((pass.cols * bitsPerPixel) / 8);
  const expected = passes.reduce((sum, { rows, rowBytes }) => sum + rows * (1 + rowBytes), 0);
  // The bound doubles as the decompression-bomb guard: a stream that inflates
  // past what the header declares is refused before it is fully buffered.
  const raw = await inflateAsync(png.idat, { maxOutputLength: expected }).catch((err) => {
    throw new Error(`Corrupt PNG image data: ${err.message}`, { cause: err });
  });
  if (raw.length < expected) throw new Error('Corrupt PNG: image data is shorter than its header declares');

  const rgba = new Uint8Array(width * height * 4);
  const write = pixelWriter(png);
  let pos = 0;
  for (const { x0, y0, dx, dy, cols, rows, rowBytes } of passes) {
    let prev = new Uint8Array(rowBytes);
    let cur = new Uint8Array(rowBytes);
    for (let j = 0; j < rows; j++) {
      cur.set(raw.subarray(pos + 1, pos + 1 + rowBytes));
      unfilter(raw[pos], cur, prev, bpp);
      pos += 1 + rowBytes;
      const rowStart = (y0 + j * dy) * width;
      for (let i = 0; i < cols; i++) write(cur, i, rgba, (rowStart + x0 + i * dx) * 4);
      [prev, cur] = [cur, prev];
    }
  }
  return { width, height, rgba };
}
