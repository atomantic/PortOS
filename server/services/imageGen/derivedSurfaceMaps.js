/**
 * Write surface maps computed on this machine from pixels already at hand: a
 * mask from the source's own outline and screen-space normals from a depth map.
 *
 * Both keep the full original frame. Above 4 megapixels the frame is sampled
 * down, never cropped. No model runs and nothing is downloaded.
 */

import sharp from 'sharp';
import { MAX_LOCAL_MAP_PIXELS, relativeDepthNormals } from '../../lib/image/relativeDepthNormals.js';
import { sourceOutlineMask } from '../../lib/image/surfaceMapRegistration.js';

// The image as displayed (EXIF applied), within the pixel budget.
async function openFrame(path, kernel) {
  const { width, height, autoOrient } = await sharp(path).metadata();
  const frame = { width: autoOrient?.width || width, height: autoOrient?.height || height };
  const image = sharp(path).autoOrient();
  const scale = Math.sqrt(MAX_LOCAL_MAP_PIXELS / (frame.width * frame.height));
  return scale >= 1 ? image
    : image.resize(Math.max(1, Math.floor(frame.width * scale)), Math.max(1, Math.floor(frame.height * scale)), { fit: 'fill', kernel });
}

/** Write a black and white mask of the source's reliable outline, or answer `{ ok: false, reason }` when it has none. */
export async function writeSourceOutlineMask({ imagePath, outPath }) {
  const image = await openFrame(imagePath, 'nearest');
  const { data, info } = await image.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { mask, reason } = sourceOutlineMask(data, info.width, info.height);
  if (!mask) return { ok: false, reason };
  await sharp(mask, { raw: { width: info.width, height: info.height, channels: 1 } }).png().toFile(outPath);
  return { ok: true };
}

/** Write advisory screen-space normals for a relative depth map. */
export async function writeDepthNormals({ depthPath, outPath }) {
  const image = await openFrame(depthPath, 'cubic');
  const { data, info } = await image.removeAlpha().toColourspace('grey16').raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true });
  const samples = new Uint16Array(data.buffer, data.byteOffset, data.length / 2);
  await sharp(relativeDepthNormals(samples, info.width, info.height), { raw: { width: info.width, height: info.height, channels: 3 } }).png().toFile(outPath);
}
