/**
 * Small `?size=thumb` previews of development-artifact files: a 512px WebP for images, one poster JPEG for MP4s.
 *
 * Version files are immutable at `.../dev/<artifactId>/v<N>.<ext>`, so a preview is keyed by artifact id and
 * version (`data/dev-artifact-previews/<artifactId>.v<N>.webp|jpg`) and built once. After each build, previews of
 * that artifact whose version file no longer exists are removed. The folder is regenerable and excluded from backups.
 */

import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { PATHS, pathExists, unlinkGuarded } from '../fileUtils.js';
import { generateThumbnail } from '../ffmpeg.js';
import { buildWebpDerivative, runInTranscodeGate, THUMBNAIL_SIZE } from '../image/imageThumbnail.js';

const pending = new Map();

const VERSION_FILE_RE = /^v(\d+)\./;

async function buildImage(target, path) {
  if (!await pathExists(target)) await buildWebpDerivative(path, target, THUMBNAIL_SIZE);
  return { path: target, mimeType: 'image/webp' };
}

async function buildPoster(target, path, stem) {
  if (await pathExists(target)) return { path: target, mimeType: 'image/jpeg' };
  const made = await runInTranscodeGate(() => generateThumbnail(path, stem, { outDir: PATHS.devArtifactPreviews }));
  return made ? { path: join(PATHS.devArtifactPreviews, made), mimeType: 'image/jpeg' } : null;
}

/** Remove this artifact's previews whose version file is gone from its folder. */
async function pruneStalePreviews(artifactId, versionDir) {
  const live = new Set((await readdir(versionDir)).map((name) => VERSION_FILE_RE.exec(name)?.[1]).filter(Boolean));
  const prefix = `${artifactId}.v`;
  for (const name of await readdir(PATHS.devArtifactPreviews)) {
    if (!name.startsWith(prefix)) continue;
    const version = /^(\d+)\.(?:webp|jpg)$/.exec(name.slice(prefix.length))?.[1];
    if (version && !live.has(version)) await unlinkGuarded(join(PATHS.devArtifactPreviews, name));
  }
}

/**
 * Small preview of an artifact version file as `{ path, mimeType }`, or null when none can be made (other kinds,
 * no ffmpeg, an undecodable image, a path that is not a version file); callers then serve the original.
 */
export async function resolveDevArtifactThumbnail(path, mimeType) {
  const isImage = typeof mimeType === 'string' && mimeType.startsWith('image/');
  if (!isImage && mimeType !== 'video/mp4') return null;
  const version = VERSION_FILE_RE.exec(basename(path))?.[1];
  const versionDir = dirname(path);
  const artifactId = basename(versionDir);
  if (!version) return null;
  await stat(path);
  const stem = `${artifactId}.v${version}`;
  const target = join(PATHS.devArtifactPreviews, `${stem}.${isImage ? 'webp' : 'jpg'}`);
  if (!pending.has(target)) {
    const work = (async () => {
      const built = await (isImage ? buildImage(target, path) : buildPoster(target, path, stem));
      await pruneStalePreviews(artifactId, versionDir)
        .catch((error) => console.log(`⚠️ Artifact preview prune skipped: ${error.message}`));
      return built;
    })()
      .catch((error) => {
        console.log(`⚠️ Artifact thumbnail skipped, serving the original: ${error.message}`);
        return null;
      })
      .finally(() => pending.delete(target));
    pending.set(target, work);
  }
  return pending.get(target);
}
