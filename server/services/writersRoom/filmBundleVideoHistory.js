/** Publish deterministic, nonexecuting playback rows without replacing history. */
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { generateThumbnail, probeVideoDuration, probeVideoGeometry } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { readHistorySnapshot } from '../videoGen/history.js';
import { addImportedVideoRows, importedVideoFields } from '../videoGen/historyImport.js';

// Film reads a take's history id from its filename (`filmTakeAssetId` in the client).
const stemOf = filename => filename.replace(/\.[^.]+$/, '');

async function describeTake(filename) {
  const path = join(PATHS.videos, filename);
  const [geometry, thumbnail] = await Promise.all([
    probeVideoGeometry(path).catch(() => null),
    generateThumbnail(path, stemOf(filename)).catch(() => null),
  ]);
  // Streams without a usable frame rate still have a length the cut can read.
  const durationSec = geometry ? null : await probeVideoDuration(path).catch(() => null);
  return { thumbnail, fields: geometry ?? (durationSec ? { durationSec } : {}) };
}

/**
 * `rows` are the bundle's collection videos; `takeFilenames` are the published names of videos a TAKE note plays,
 * which Film can only cut and edit through a history row. One file never gets a second row.
 * Returns source collection id to local history id.
 */
export async function publishFilmBundleVideoHistory(rows, published, stableId, timestamp, takeFilenames = []) {
  const mapped = new Map();
  const takes = new Set(takeFilenames);
  if (!rows?.length && !takes.size) return mapped;
  const candidates = (rows ?? []).map(source => {
    const video = published.get(`videos\u0000${source.filename}`);
    const thumbnail = source.thumbnail ? published.get(`videoThumbnails\u0000${source.thumbnail}`) : null;
    if (!video || (source.thumbnail && !thumbnail)) throw new ServerError('Film collection video media is missing', { status: 422, code: 'FILM_BUNDLE_UNSUPPORTED' });
    return { sourceId: source.id, row: {
      id: takes.has(video.filename) ? stemOf(video.filename) : stableId('video', source.id),
      filename: video.filename, thumbnail: thumbnail?.filename ?? null, createdAt: timestamp,
      modelId: 'film-bundle', ...importedVideoFields(source),
    } };
  });
  const listed = new Set(candidates.map(({ row }) => row.filename));
  for (const filename of takes) {
    if (!listed.has(filename)) candidates.push({ row: { id: stemOf(filename), filename, thumbnail: null, createdAt: timestamp, modelId: 'film-bundle', prompt: '' } });
  }
  // Probe before joining the history write queue, and only files that will get a new row.
  const existing = new Set((await readHistorySnapshot()).map(row => row?.filename));
  await mapWithConcurrency(candidates.filter(({ row }) => takes.has(row.filename) && !existing.has(row.filename)), 4, async ({ row }) => {
    const { thumbnail, fields } = await describeTake(row.filename);
    Object.assign(row, fields, { thumbnail: row.thumbnail ?? thumbnail });
  });
  // A collection video's own row must be unchanged; a take may reuse whichever row holds its file.
  const kept = await addImportedVideoRows(candidates.map(({ row }) => row), {
    conflict: () => new ServerError('Film video identity conflicts with existing history', { status: 409, code: 'FILM_BUNDLE_CONFLICT' }),
    oneRowPerFile: true,
    reusesFile: row => takes.has(row.filename),
  });
  candidates.forEach(({ sourceId }, index) => { if (sourceId !== undefined) mapped.set(sourceId, kept[index].id); });
  return mapped;
}
