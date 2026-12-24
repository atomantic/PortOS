/**
 * Which existing track a newly imported one is probably another take of: same
 * title once a number suffix is dropped, or the same sung words. Pure.
 */

// Importer fallbacks: two songs with no title of their own are not one idea.
const PLACEHOLDER_TITLES = new Set(['suno song', 'youtube import']);
// "Song 2", "Song (2)", "Song #3", "Song - v4", "Song take 2"; a number needs a
// separator, and "Part 2" is left alone because it names a different song.
const NUMBER_SUFFIX_RE = /(?:\s*[([]\s*\d{1,3}\s*[)\]]|(?<!\b(?:part|pt\.?|no\.?|vol\.?))[\s_]+(?:[-–—]\s*)?(?:v|take\s*|#)?\d{1,3})$/i;

export function ideaTitle(title) {
  const name = String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const base = name.replace(NUMBER_SUFFIX_RE, '').replace(/[\s\-–—_]+$/, '');
  return base || name;
}

// Section tags alone ("[Instrumental]") are not words two songs can share.
function sungWords(lyrics) {
  return String(lyrics || '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function findTakeCandidate(tracks, imported) {
  const title = ideaTitle(imported?.title);
  const words = sungWords(imported?.lyrics);
  const others = (tracks || []).filter((track) => track.id !== imported?.id && !track.deleted);
  const match = (!PLACEHOLDER_TITLES.has(title) && others.find((track) => ideaTitle(track.title) === title))
    || (words && others.find((track) => sungWords(track.lyrics) === words));
  return match ? { id: match.id, title: match.title } : null;
}
