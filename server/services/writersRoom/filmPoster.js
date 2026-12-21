/** The cover a library row shows: the director's chosen poster while its file exists, else the summary's own (the first still). */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';

/** Summaries with `film.poster` replaced by `posterFile` when that gallery file is still on disk. */
export function applyFilmPosters(items) {
  return Promise.all(items.map(async (item) => {
    if (!item.posterFile || !item.film) return item;
    const present = await stat(join(PATHS.images, item.posterFile)).then((info) => info.isFile(), () => false);
    return present ? { ...item, film: { ...item.film, poster: item.posterFile } } : item;
  }));
}
