/**
 * Lazy, single-flight WebP tile previews for sprite assets (#24846).
 *
 * The catalog renders ~190 px tiles from ~1 MiB full-resolution PNGs. The derivative is bounded to
 * 512 px (inside, never enlarged, alpha kept) and rebuilt whenever the source's mtime passes the derivative's.
 * It is regenerable, so it lives with the other gallery previews (`data/image-thumbnails/sprite-<key>.webp`).
 */

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createConcurrencyGate } from '../../lib/concurrencyGate.js';
import { atomicWrite, PATHS } from '../../lib/fileUtils.js';
import { resolveSpriteAssetPath } from './paths.js';

const pending = new Map();
// Same cap as the gallery thumbnails: a cold catalog must not flood libvips threads and RAM.
const transcodeGate = createConcurrencyGate(4);

// Only still formats: a GIF would flatten to its first frame, so it keeps its original in the tile.
const THUMBNAILABLE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);

const optionalStat = (path) => stat(path).catch((error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
});

const keyFor = (recordId, relPath) => createHash('sha1').update(`${recordId}|${relPath}`).digest('hex').slice(0, 24);

/**
 * Absolute path of the WebP derivative for `<recordId>/<relPath>`, built on demand, or null when the
 * source is absent, not a thumbnailable still, or undecodable (callers then keep the original).
 * Throws a 400 ServerError for an invalid record id or a path escaping the record directory.
 */
export async function ensureSpriteThumbnail(recordId, relPath) {
  const source = resolveSpriteAssetPath(recordId, relPath);
  if (!THUMBNAILABLE_EXT.has(extname(source).toLowerCase())) return null;
  const key = keyFor(recordId, relPath);
  if (pending.has(key)) return pending.get(key);

  const work = (async () => {
    const sourceStat = await optionalStat(source);
    if (!sourceStat?.isFile()) return null;
    const target = join(PATHS.imageThumbnails, `sprite-${key}.webp`);
    const targetStat = await optionalStat(target);
    if (!targetStat?.isFile() || targetStat.mtimeMs < sourceStat.mtimeMs) {
      await transcodeGate.run(async () => {
        const { default: sharp } = await import('sharp');
        const bytes = await sharp(source).rotate()
          .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 80 }).toBuffer();
        await atomicWrite(target, bytes);
      });
    }
    return target;
  })().catch((error) => {
    console.log(`⚠️ Sprite thumbnail skipped, serving the original: ${error.message}`);
    return null;
  }).finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}
