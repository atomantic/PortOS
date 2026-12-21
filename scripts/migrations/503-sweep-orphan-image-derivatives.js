/**
 * Sweep regenerable preview files that outlived what they were built from (#25013). Deletes only:
 *  - old development-file previews (`dev-<24 hex>.jpg|webp`) from video-thumbnails / image-thumbnails (they now live in
 *    data/dev-artifact-previews),
 *  - gallery thumbnails and covers whose `<stem>.{png,jpg,jpeg,webp}` original is gone,
 *  - video poster previews whose `<stem>.{jpg,png}` poster is gone.
 * Sprite previews (`sprite-<hash>.webp`) are keyed by a hash and are left alone. Moves nothing and writes no seed.
 */
import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const OWNED_OUTPUT_PATHS = ['video-thumbnails', 'image-thumbnails', 'image-covers', 'video-poster-thumbnails'];

const DEV_PREVIEW_RE = /^dev-[0-9a-f]{24}\.(?:jpg|webp)$/;

const listNames = (dir) => readdir(dir).catch((error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
  throw error;
});

const stemOf = (name) => name.slice(0, name.lastIndexOf('.'));

async function removeAll(dir, names) {
  for (const name of names) await unlink(join(dir, name)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  return names.length;
}

export default {
  async up({ rootDir }) {
    const data = join(rootDir, 'data');
    const dirs = Object.fromEntries(['images', 'image-thumbnails', 'image-covers', 'video-thumbnails', 'video-poster-thumbnails']
      .map((name) => [name, join(data, name)]));
    let removed = 0;

    const videoNames = await listNames(dirs['video-thumbnails']);
    removed += await removeAll(dirs['video-thumbnails'], videoNames.filter((name) => DEV_PREVIEW_RE.test(name)));

    const imageStems = new Set((await listNames(dirs.images))
      .filter((name) => /\.(?:png|jpe?g|webp)$/i.test(name)).map(stemOf));
    for (const dirName of ['image-thumbnails', 'image-covers']) {
      const names = (await listNames(dirs[dirName])).filter((name) => /\.webp$/i.test(name));
      const orphans = names.filter((name) => DEV_PREVIEW_RE.test(name)
        || (!name.startsWith('sprite-') && !imageStems.has(stemOf(name))));
      removed += await removeAll(dirs[dirName], orphans);
    }

    const posterStems = new Set(videoNames.filter((name) => /\.(?:jpg|png)$/i.test(name) && !DEV_PREVIEW_RE.test(name)).map(stemOf));
    const posterPreviews = (await listNames(dirs['video-poster-thumbnails'])).filter((name) => /\.webp$/i.test(name));
    removed += await removeAll(dirs['video-poster-thumbnails'], posterPreviews.filter((name) => !posterStems.has(stemOf(name))));

    return { updated: removed };
  },
};
