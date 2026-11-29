/**
 * Publish payload files: resolve each `{ dir, name }` reference a payload builder names to an existing absolute path, refusing a missing release file.
 */
import { existsSync } from 'fs';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { safeUnder } from '../../../lib/ffmpeg.js';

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
