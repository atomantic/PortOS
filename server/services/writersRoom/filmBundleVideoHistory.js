/** Publish deterministic, nonexecuting playback rows without replacing history. */
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';
import { HISTORY_UNCHANGED, mutateVideoHistory } from '../videoGen/history.js';

export async function publishFilmBundleVideoHistory(rows, published, stableId, timestamp) {
  const mapped = new Map();
  if (!rows?.length) return mapped;
  const candidates = rows.map(source => {
    const id = stableId('video', source.id);
    const video = published.get(`videos\u0000${source.filename}`);
    const thumbnail = source.thumbnail ? published.get(`videoThumbnails\u0000${source.thumbnail}`) : null;
    if (!video || (source.thumbnail && !thumbnail)) throw new ServerError('Film collection video media is missing', { status: 422, code: 'FILM_BUNDLE_UNSUPPORTED' });
    mapped.set(source.id, id);
    return { id, filename: video.filename, thumbnail: thumbnail?.filename ?? null, createdAt: timestamp,
      modelId: 'film-bundle', prompt: typeof source.prompt === 'string' ? source.prompt.slice(0, 20000) : '',
      ...(Number.isFinite(source.durationSec) && source.durationSec >= 0 && source.durationSec <= 86400 ? { durationSec: source.durationSec } : {}) };
  });
  await mutateVideoHistory(history => {
    let changed = false;
    for (const candidate of candidates) {
      const matches = history.filter(row => row?.id === candidate.id);
      if (matches.length > 1 || (matches.length && !isDeepStrictEqual(matches[0], candidate))) {
        throw new ServerError('Film collection video identity conflicts with existing history', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
      }
      if (!matches.length) { history.push(candidate); changed = true; }
    }
    return changed ? history : HISTORY_UNCHANGED;
  }, { stampOrigin: false });
  return mapped;
}
