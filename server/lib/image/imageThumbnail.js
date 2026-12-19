/**
 * Lazy, single-flight WebP previews for flat gallery PNG files and video poster JPEGs, refreshed when the source changes.
 */

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createConcurrencyGate } from '../concurrencyGate.js';
import { atomicWrite, PATHS } from '../fileUtils.js';

const pending = new Map();
// Cap simultaneous sharp decodes/encodes so a cold gallery scroll doesn't flood
// libvips threads and RAM at once.
const transcodeGate = createConcurrencyGate(4);

const optionalStat = async (path) => lstat(path).catch((error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

const WEBP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.webp$/i;

/**
 * Single-flight build of `<name>.webp` in `targetDir` from the first existing file in
 * `sourceDir` named `<stem><ext>` for `exts`. Rebuilds when the source is newer than the
 * derivative. Returns false when no source exists or the name is not a flat WebP name.
 */
async function ensureWebpThumbnail(filename, { sourceDir, exts, targetDir }) {
  if (typeof filename !== 'string' || !WEBP_NAME_RE.test(filename)) return false;
  const key = `${targetDir}/${filename}`;
  if (pending.has(key)) return pending.get(key);

  const work = (async () => {
    const stem = filename.replace(/\.webp$/i, '');
    let source = null;
    let sourceStat = null;
    for (const ext of exts) {
      const candidate = join(sourceDir, `${stem}${ext}`);
      const found = await optionalStat(candidate);
      if (found?.isFile()) { source = candidate; sourceStat = found; break; }
    }
    if (!source) return false;
    const target = join(targetDir, filename);
    const targetStat = await optionalStat(target);
    if (!targetStat?.isFile() || targetStat.mtimeMs < sourceStat.mtimeMs) {
      await transcodeGate.run(async () => {
        const { default: sharp } = await import('sharp');
        const bytes = await sharp(source).rotate()
          .resize({ width: 512, height: 512, fit: 'outside', withoutEnlargement: true })
          .webp({ quality: 78 }).toBuffer();
        await atomicWrite(target, bytes);
      });
    }
    return true;
  })();
  pending.set(key, work);
  try {
    return await work;
  } finally {
    pending.delete(key);
  }
}

/** Lazily build a small WebP for a gallery PNG. Returns false if its source is absent. */
export const ensureImageThumbnail = (filename) =>
  ensureWebpThumbnail(filename, { sourceDir: PATHS.images, exts: ['.png'], targetDir: PATHS.imageThumbnails });

/** Lazily build a small WebP for a video poster (`video-thumbnails/<stem>.jpg`). Returns false if absent. */
export const ensureVideoPosterThumbnail = (filename) =>
  ensureWebpThumbnail(filename, { sourceDir: PATHS.videoThumbnails, exts: ['.jpg'], targetDir: PATHS.videoPosterThumbnails });
