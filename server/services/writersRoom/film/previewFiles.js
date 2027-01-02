/**
 * Where Film previews are kept: temporary files, named for what they show, that no backup takes (backup/excludes.js) and
 * that go away a day after the last request for them.
 */
import { readdir, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS, rmGuarded } from '../../../lib/fileUtils.js';

const FOLDER = 'film-previews';
const UNUSED_MS = 24 * 60 * 60_000;

export const filmPreviewDir = () => join(PATHS.videoThumbnails, FOLDER);
export const filmPreviewUrl = (name) => `/data/video-thumbnails/${FOLDER}/${name}`;

/** Whether all of `names` are there. Marks them as used. */
export async function reuseFilmPreview(names) {
  const now = new Date();
  const found = await Promise.all(names.map((name) => utimes(join(filmPreviewDir(), name), now, now).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  })));
  return found.every(Boolean);
}

/** Remove the previews nobody asked for in a day, and the working folder of a render that a restart stopped. */
export async function pruneFilmPreviews(now = Date.now()) {
  const names = await readdir(filmPreviewDir()).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names) {
    const path = join(filmPreviewDir(), name);
    const used = (await stat(path).catch(() => null))?.mtimeMs;
    if (used < now - UNUSED_MS) await rmGuarded(path, { recursive: true, force: true });
  }
}
