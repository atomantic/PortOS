/**
 * Publish payload files: resolve each `{ dir, name }` reference a payload builder names to an existing absolute path, refusing a missing release file.
 *
 * Also keeps the place a clip was filmed out of what a platform receives.
 */
import { basename, join } from 'node:path';
import { existsSync } from 'node:fs';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { safeUnder } from '../../../lib/ffmpeg.js';
import { createSharedCopyDir, removeSharedCopyDir } from '../../../lib/sharing/sharedCopies.js';
import { sharedMediaKind, withoutLocation } from '../../../lib/sharing/withoutLocation.js';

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
 * Swap each picture, video or song in a resolved payload for a copy without the place it was taken, when the file can
 * name one. The copies live in `mediaDir`, outside the library: the browser reads them for as long as the upload runs,
 * so the draft's tab owns the directory and removes it on close.
 */
export async function withoutFilmingLocations(payload) {
  const mediaDir = await createSharedCopyDir();
  let copies = 0;
  const clean = async (value) => {
    if (Array.isArray(value)) {
      const items = [];
      for (const item of value) items.push(await clean(item));
      return items;
    }
    if (!value || typeof value !== 'object') return value;
    const kind = typeof value.path === 'string' ? sharedMediaKind(value.path) : null;
    if (kind) return { ...value, path: await withoutLocation(value.path, join(mediaDir, String(copies++), basename(value.path)), { kind }) };
    const next = {};
    for (const [key, item] of Object.entries(value)) next[key] = await clean(item);
    return next;
  };
  try {
    return { payload: await clean(payload), mediaDir };
  } catch (err) {
    await removeSharedCopyDir(mediaDir);
    throw err;
  }
}
