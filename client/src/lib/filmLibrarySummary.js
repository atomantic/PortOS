/** Reads the Film progress summary a library row carries; null when it has none, so callers never show zeros. */
import { plural } from './formatters';

const count = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);

// Left to right: most finished first.
export const FILM_COVERAGE_SEGMENTS = [
  { id: 'clip-approved', label: 'Clip approved' }, { id: 'still-approved', label: 'Still approved' },
  { id: 'clip', label: 'Clip' }, { id: 'still', label: 'Still' }, { id: 'none', label: 'No picture' },
];

export function filmLibrarySummary(film) {
  const shots = count(film?.shots);
  if (!shots || !Number.isFinite(film.runtimeSec)) return null;
  const byStatus = Object.fromEntries(FILM_COVERAGE_SEGMENTS.map(({ id }) => [id, count(film.byStatus?.[id])]));
  const approved = byStatus['clip-approved'] + byStatus['still-approved'];
  const withPicture = Math.min(shots, shots - byStatus.none);
  const poster = typeof film.poster === 'string' && film.poster ? `/data/images/${encodeURIComponent(film.poster)}` : null;
  // A film whose shots are all clips has no still: its cover is the first clip's poster frame.
  const clipPoster = typeof film.clip === 'string' && film.clip ? `/data/video-thumbnails/${encodeURIComponent(film.clip)}.jpg` : null;
  return {
    shots, runtimeSec: film.runtimeSec, byStatus, withPicture, approved, poster, picture: poster ?? clipPoster,
    text: `${plural(shots, 'shot')} · ${withPicture} with picture · ${approved} approved`,
    detail: `${withPicture} of ${plural(shots, 'shot')} ${withPicture === 1 ? 'has' : 'have'} a picture`,
  };
}
