/** A Film's chosen poster is a gallery still named like a `[[TAKE <file>]]` image: a plain filename, never a path. */
const POSTER_FILE = /^[\w-][\w.-]*\.(png|webp|jpe?g)$/i;

export const isFilmPosterFile = (value) => typeof value === 'string' && value.length <= 255 && POSTER_FILE.test(value);
