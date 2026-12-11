/** Turn one validated upload into a deterministic, offline ASCII composition. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { ServerError } from '../../lib/errorHandler.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import { isSafeFilename } from '../../lib/pathSafety.js';
import { PATHS } from '../../lib/paths.js';
import { MAX_BASE64_UPLOAD_BYTES } from '../../lib/uploadLimits.js';
import { queueCodeAnimationComposition } from './export.js';

const EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
const MAX_PIXELS = 32_000_000;
const FRAME = { width: 1280, height: 720, fps: 24, durationSec: 4 };
const CELL_SIZE = 16;
const BACKGROUND = '#080a10';

const invalidImage = () => new ServerError('Choose a readable, still PNG, JPEG, GIF or WebP image up to 32 megapixels', {
  status: 400, code: 'INVALID_ASCII_IMAGE',
});

async function sampleUpload(filename) {
  if (!isSafeFilename(filename, EXTENSIONS)) throw invalidImage();
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(join(PATHS.uploads, filename), flags).catch(error => {
    if (error.code === 'ENOENT') throw new ServerError('The image upload is missing. Upload it again.', { status: 404, code: 'UPLOAD_NOT_FOUND' });
    if (error.code === 'ELOOP' || error.code === 'EISDIR') throw invalidImage();
    throw error;
  });
  let bytes;
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size) throw invalidImage();
    if (info.size > MAX_BASE64_UPLOAD_BYTES) {
      throw new ServerError('The image exceeds the upload size limit', { status: 413, code: 'ASCII_IMAGE_TOO_LARGE' });
    }
    bytes = Buffer.alloc(info.size);
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) throw invalidImage();
  } finally {
    await file.close();
  }

  const signature = detectImageFormat(bytes);
  if (!signature) throw invalidImage();
  try {
    const image = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'warning' });
    const { format, pages = 1 } = await image.metadata();
    if (format !== signature.format || pages !== 1) throw invalidImage();
    return await image.rotate().flatten({ background: BACKGROUND }).toColourspace('srgb')
      .resize(FRAME.width / CELL_SIZE, FRAME.height / CELL_SIZE, { fit: 'inside' })
      .raw().toBuffer({ resolveWithObject: true });
  } catch {
    throw invalidImage();
  }
}

// This function is serialized as trusted browser code. Only the bounded,
// decoded RGB sample and numeric settings are embedded alongside it.
function mountAsciiComposition({ frame, cellSize, background, columns, rows, rgb, seed }) {
  const { width, height, durationSec } = frame;
  const context = document.querySelector('canvas').getContext('2d', { alpha: false });
  const pixels = Uint8Array.from(atob(rgb), character => character.charCodeAt(0));
  const luminance = Array.from({ length: columns * rows }, (_, index) => {
    const offset = index * 3;
    return (pixels[offset] * 0.2126 + pixels[offset + 1] * 0.7152 + pixels[offset + 2] * 0.0722) / 255;
  });
  const valueAt = (x, y) => luminance[Math.min(rows - 1, Math.max(0, y)) * columns + Math.min(columns - 1, Math.max(0, x))];

  // The luminance gradient points across a stroke. Turn it by 90 degrees so
  // each glyph travels along the stroke. The dominant angle guides flat cells.
  let xx = 0;
  let xy = 0;
  let yy = 0;
  const gradients = luminance.map((_, index) => {
    const x = index % columns;
    const y = Math.floor(index / columns);
    const dx = valueAt(x + 1, y) - valueAt(x - 1, y);
    const dy = valueAt(x, y + 1) - valueAt(x, y - 1);
    xx += dx * dx;
    xy += dx * dy;
    yy += dy * dy;
    return [dx, dy];
  });
  const angle = xx + yy > 0.001 ? 0.5 * Math.atan2(2 * xy, xx - yy) : -Math.PI / 2;
  const flowX = -Math.sin(angle);
  const flowY = Math.cos(angle);
  const ramp = '.:-=+*#%@';
  const left = (width - columns * cellSize) / 2;
  const top = (height - rows * cellSize) / 2;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const glyphs = gradients.map(([dx, dy], index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const magnitude = Math.hypot(dx, dy);
    let vx = flowX;
    let vy = flowY;
    if (magnitude > 0.035) {
      const sign = -dy * flowX + dx * flowY < 0 ? -1 : 1;
      vx = -dy * sign / magnitude;
      vy = dx * sign / magnitude;
    }
    const offset = index * 3;
    return {
      x: left + (column + 0.5) * cellSize + (random() - 0.5) * 2,
      y: top + (row + 0.5) * cellSize + (random() - 0.5) * 2,
      vx, vy,
      color: 'rgb(' + pixels[offset] + ',' + pixels[offset + 1] + ',' + pixels[offset + 2] + ')',
      symbol: ramp[Math.min(ramp.length - 1, Math.floor(luminance[index] * ramp.length + random()))],
      phase: (column * flowX + row * flowY) * 0.26 + random() * 0.4,
    };
  });
  context.font = 'bold 17px monospace';
  context.textAlign = 'center';
  context.textBaseline = 'middle';

  function seek(time) {
    // Exact repetition at the seam, even when seeks arrive out of order.
    const phase = (time % durationSec) / durationSec * (2 * Math.PI);
    context.fillStyle = background;
    context.fillRect(0, 0, width, height);
    for (const glyph of glyphs) {
      const drift = Math.sin(phase - glyph.phase) * cellSize * 0.32;
      context.fillStyle = glyph.color;
      context.fillText(glyph.symbol, glyph.x + drift * glyph.vx, glyph.y + drift * glyph.vy);
    }
  }
  globalThis.portosComposition = { ...frame, seek };
  seek(0);
}

export function startAsciiImageLoop({ filename }) {
  return maintenance.run('export-preparation', 'ascii-image-loop', async () => {
    const { data, info } = await sampleUpload(filename);
    const options = {
      frame: FRAME, cellSize: CELL_SIZE, background: BACKGROUND,
      columns: info.width, rows: info.height,
      rgb: data.toString('base64'),
      seed: createHash('sha256').update(data).digest().readUInt32LE(0),
    };
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>ASCII image loop</title><style>body{margin:0;background:${BACKGROUND}}canvas{display:block}</style>
</head><body><canvas width="${FRAME.width}" height="${FRAME.height}"></canvas>
<script>(${mountAsciiComposition.toString()})(${JSON.stringify(options)});</script></body></html>`;
    return queueCodeAnimationComposition({ group: 'ascii-image-loop', html });
  });
}
