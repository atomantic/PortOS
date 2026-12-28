/**
 * Lazy, single-flight WebP previews for gallery images, video posters and frames.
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
  await runInTranscodeGate(() => writeWebp(source, target, size));
}

async function writeWebp(source, target, size) {
  const { default: sharp } = await import('sharp');
  const bytes = await sharp(source).rotate()
    .resize({ width: size.edge, height: size.edge, fit: size.fit, withoutEnlargement: true })
    .webp({ quality: size.quality }).toBuffer();
  await atomicWrite(target, bytes);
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
async function ensureWebpThumbnail(filename, {
  sourceDir, exts, targetDir, size = THUMBNAIL_SIZE, stem, build,
}) {
  if (typeof filename !== 'string' || !WEBP_NAME_RE.test(filename)) return false;
  const key = `${targetDir}/${filename}`;
  if (pending.has(key)) return pending.get(key);

  const work = (async () => {
    const sourceStem = stem ?? filename.slice(0, -5);
    let source = null;
    let sourceStat = null;
    for (const ext of exts) {
      const candidate = join(sourceDir, `${sourceStem}${ext}`);
      const found = await optionalStat(candidate);
      if (found?.isFile()) { source = candidate; sourceStat = found; break; }
    }
    if (!source) return false;
    const target = join(targetDir, filename);
    const targetStat = await optionalStat(target);
    if (!targetStat?.isFile() || targetStat.mtimeMs < sourceStat.mtimeMs) {
      if (build) return build(source, target);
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

async function buildVideoFrame(source, target, tenths) {
  return runInTranscodeGate(async () => {
    const { findFfmpeg } = await import('../ffmpeg/discovery.js');
    const bin = await findFfmpeg();
    if (!bin) return false;
    const { FFMPEG_FRAME_TIMEOUT_MS, runFfmpegProcess } = await import('../ffmpeg/process.js');
    const chunks = [];
    const result = await runFfmpegProcess({
      bin,
      args: ['-v', 'error', '-threads', '1', '-ss', String(tenths / 10), '-protocol_whitelist', 'file',
        '-f', 'mov', '-enable_drefs', '0', '-i', source, '-map', '0:v:0',
        '-frames:v', '1', '-c:v', 'png', '-threads', '1', '-f', 'image2pipe', 'pipe:1'],
      onStdout: (chunk) => chunks.push(chunk),
      stderrTailBytes: 0,
      timeoutMs: FFMPEG_FRAME_TIMEOUT_MS,
    });
    if (!result.ok || !chunks.length) return false;
    await writeWebp(Buffer.concat(chunks), target, THUMBNAIL_SIZE);
    return true;
  });
}

/** Lazily build a WebP from a video poster, publish-kit frame, or MP4 frame at a requested time. */
export function ensureVideoPosterThumbnail(filename) {
  if (typeof filename !== 'string' || !WEBP_NAME_RE.test(filename)) return false;
  const targetDir = PATHS.videoPosterThumbnails;
  const requested = /^(.+)\.at-(.*)\.webp$/i.exec(filename);
  if (!requested) {
    return ensureWebpThumbnail(filename, { sourceDir: PATHS.videoThumbnails, exts: ['.jpg', '.png'], targetDir });
  }
  const [, stem, tenths] = requested;
  if (!/^\d{1,6}$/.test(tenths)) return false;
  return ensureWebpThumbnail(filename, {
    sourceDir: PATHS.videos, exts: ['.mp4'], targetDir, stem,
    build: (source, target) => buildVideoFrame(source, target, Number(tenths)),
  });
}

/** Lazily build a display-size WebP cover (longest side 1920 px, never enlarged) for a gallery image. Returns false if its source is absent. */
export const ensureImageCover = (filename) =>
  ensureWebpThumbnail(filename, { sourceDir: PATHS.images, exts: GALLERY_IMAGE_EXTS, targetDir: PATHS.imageCovers, size: COVER_SIZE });
