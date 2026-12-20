/**
 * `?size=thumb` previews for development-artifact files (Music Video dev artifacts and Film development files).
 * Images become a 512px WebP in the image-thumbnail directory; MP4s become one poster JPEG made once with
 * `generateThumbnail`. Derivatives are keyed on the source path, size and mtime, so each artifact version has its own.
 */

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createConcurrencyGate } from './concurrencyGate.js';
import { atomicWrite, PATHS, pathExists } from './fileUtils.js';
import { generateThumbnail } from './ffmpeg.js';

const pending = new Map();
// Same cap as the gallery thumbnails: a cold grid of tiles must not flood libvips or spawn a burst of ffmpegs.
const gate = createConcurrencyGate(4);

const keyFor = (path, info) => createHash('sha1').update(`${path}|${info.size}|${info.mtimeMs}`).digest('hex').slice(0, 24);

async function buildImage(path, key) {
  const target = join(PATHS.imageThumbnails, `dev-${key}.webp`);
  if (await pathExists(target)) return { path: target, mimeType: 'image/webp' };
  await gate.run(async () => {
    const { default: sharp } = await import('sharp');
    const bytes = await sharp(path).rotate()
      .resize({ width: 512, height: 512, fit: 'outside', withoutEnlargement: true })
      .webp({ quality: 78 }).toBuffer();
    await atomicWrite(target, bytes);
  });
  return { path: target, mimeType: 'image/webp' };
}

async function buildPoster(path, key) {
  const jobId = `dev-${key}`;
  const target = join(PATHS.videoThumbnails, `${jobId}.jpg`);
  if (await pathExists(target)) return { path: target, mimeType: 'image/jpeg' };
  const made = await gate.run(() => generateThumbnail(path, jobId));
  return made ? { path: join(PATHS.videoThumbnails, made), mimeType: 'image/jpeg' } : null;
}

/**
 * Small preview of an artifact file as `{ path, mimeType }`, or null when none can be made (other kinds,
 * no ffmpeg, an undecodable image); callers then serve the original.
 */
export async function resolveDevArtifactThumbnail(path, mimeType) {
  const isImage = typeof mimeType === 'string' && mimeType.startsWith('image/');
  if (!isImage && mimeType !== 'video/mp4') return null;
  const info = await stat(path);
  const key = keyFor(path, info);
  const id = `${mimeType === 'video/mp4' ? 'v' : 'i'}:${key}`;
  if (!pending.has(id)) {
    const work = (isImage ? buildImage(path, key) : buildPoster(path, key))
      .catch((error) => {
        console.log(`⚠️ Artifact thumbnail skipped, serving the original: ${error.message}`);
        return null;
      })
      .finally(() => pending.delete(id));
    pending.set(id, work);
  }
  return pending.get(id);
}
