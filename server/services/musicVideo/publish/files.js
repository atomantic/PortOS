/**
 * Publish payload files: resolve each `{ dir, name }` reference a payload builder names to an existing absolute path, refusing a missing release file.
 *
 * Also keeps the place a clip was filmed out of what a platform receives.
 */
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { existsSync } from 'fs';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { safeUnder, withoutLocationTag } from '../../../lib/ffmpeg.js';

export const missingReleaseFile = (name) => new ServerError(`A release file is missing on disk (${name}) — rebuild the publishing kit`, {
  status: 422, code: 'PUBLISH_ASSET_MISSING',
});

const DIRS = { videos: () => PATHS.videos, videoThumbnails: () => PATHS.videoThumbnails, images: () => PATHS.images };

/** Resolve every `{ dir, name }` file ref in a payload to an existing absolute `path`. */
export function resolvePublishFiles(value) {
  if (Array.isArray(value)) return value.map(resolvePublishFiles);
  if (!value || typeof value !== 'object') return value;
  if (typeof value.dir === 'string' && typeof value.name === 'string') {
    const path = DIRS[value.dir] ? safeUnder(DIRS[value.dir](), value.name) : null;
    if (!path || !existsSync(path)) throw missingReleaseFile(value.name);
    return { ...value, path };
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolvePublishFiles(v)]));
}

/**
 * Swap each video or song in a resolved payload for a copy without its filming location, when the file carries one.
 * The copies live in `mediaDir`, outside the library: the browser reads them for as long as the upload runs, so the
 * draft's tab owns the directory and removes it on close.
 */
export async function withoutFilmingLocations(payload) {
  const mediaDir = join(tmpdir(), `portos-publish-${randomUUID()}`);
  let copies = 0;
  const clean = async (file, kind) => (
    { ...file, path: await withoutLocationTag(file.path, join(mediaDir, String(copies++), basename(file.path)), { kind }) }
  );
  const isVideo = (file) => Boolean(file?.path) && (file.kind === 'video' || file.dir === 'videos');
  try {
    const next = { ...payload };
    if (payload.video?.path) next.video = await clean(payload.video, 'video');
    if (payload.audio?.path) next.audio = await clean(payload.audio, 'audio');
    if (payload.posts) {
      next.posts = [];
      for (const post of payload.posts) {
        const files = [];
        for (const file of post.mediaFiles || []) files.push(isVideo(file) ? await clean(file, 'video') : file);
        next.posts.push({
          ...post,
          ...(isVideo(post.media) ? { media: await clean(post.media, 'video') } : {}),
          ...(post.mediaFiles ? { mediaFiles: files } : {}),
        });
      }
    }
    return { payload: next, mediaDir };
  } catch (err) {
    await rm(mediaDir, { recursive: true, force: true });
    throw err;
  }
}
