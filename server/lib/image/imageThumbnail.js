/**
 * Lazy, single-flight WebP previews for flat gallery image files and video poster JPEGs, refreshed when the source changes.
 */

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createConcurrencyGate } from '../concurrencyGate.js';
import { atomicWrite, PATHS } from '../fileUtils.js';

const pending = new Map();
// Cap simultaneous sharp decodes/encodes so a cold gallery scroll doesn't flood
// libvips threads and RAM at once.
// Every derivative builder (gallery, sprites, development files) runs under this one gate.
const transcodeGate = createConcurrencyGate(4);

/** Run any CPU-heavy derivative job (sharp or ffmpeg) under the shared 4-job gate. */
export const runInTranscodeGate = (job) => transcodeGate.run(job);

/**
 * Resize `source` into a WebP at `target`, under the shared concurrency gate. `size` is
 * `{ edge, fit, quality }`; the result is never enlarged and honours EXIF rotation.
 */
export async function buildWebpDerivative(source, target, size) {
  await transcodeGate.run(async () => {
    const { default: sharp } = await import('sharp');
    const bytes = await sharp(source).rotate()
      .resize({ width: size.edge, height: size.edge, fit: size.fit, withoutEnlargement: true })
      .webp({ quality: size.quality }).toBuffer();
    await atomicWrite(target, bytes);
  });
}

const optionalStat = async (path) => lstat(path).catch((error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

// `outside` keeps the short side at 512 px for tiles; `inside` bounds a cover's longest side.
export const THUMBNAIL_SIZE = { edge: 512, fit: 'outside', quality: 78 };
const COVER_SIZE = { edge: 1920, fit: 'inside', quality: 82 };

const WEBP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.webp$/i;

/**
 * Single-flight build of `<name>.webp` in `targetDir` from the first existing file in
 * `sourceDir` named `<stem><ext>` for `exts`. Rebuilds when the source is newer than the
 * derivative. Returns false when no source exists or the name is not a flat WebP name.
 */
async function ensureWebpThumbnail(filename, { sourceDir, exts, targetDir, size = THUMBNAIL_SIZE }) {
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
      await buildWebpDerivative(source, target, size);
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

// Uploaded and imported gallery originals can be PNG, JPEG or WebP; all decode through sharp.
const GALLERY_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp'];

/** Lazily build a small WebP for a gallery image. Returns false if its source is absent. */
export const ensureImageThumbnail = (filename) =>
  ensureWebpThumbnail(filename, { sourceDir: PATHS.images, exts: GALLERY_IMAGE_EXTS, targetDir: PATHS.imageThumbnails });

/** Lazily build a small WebP for a video-thumbnails frame (`<stem>.jpg` poster or `<stem>.png` publish-kit frame / contact sheet). Returns false if absent. */
export const ensureVideoPosterThumbnail = (filename) =>
  ensureWebpThumbnail(filename, { sourceDir: PATHS.videoThumbnails, exts: ['.jpg', '.png'], targetDir: PATHS.videoPosterThumbnails });

/** Lazily build a display-size WebP cover (longest side 1920 px, never enlarged) for a gallery image. Returns false if its source is absent. */
export const ensureImageCover = (filename) =>
  ensureWebpThumbnail(filename, { sourceDir: PATHS.images, exts: GALLERY_IMAGE_EXTS, targetDir: PATHS.imageCovers, size: COVER_SIZE });
