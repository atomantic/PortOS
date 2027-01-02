/**
 * Carry the written work and artwork of an earlier Film or Timeline release into a newer render's release.
 *
 * Preparation only, on one click. Posts and their receipts, built files, and anything tied to the old
 * render's cut, frames or schedule stay behind, so the new release is reviewed and posted on its own.
 * Artwork is copied to new files: each release cleans up only the names its own row holds.
 */
import { randomUUID } from 'node:crypto';
import { copyFile, unlink } from 'node:fs/promises';
import { extname } from 'node:path';
import { KEPT_COVER_FIELDS, KEPT_KIT_FIELDS, THUMBNAIL_MADE_FIELDS } from '../../lib/musicVideo/publishKitFields.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { query } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { safeUnder } from '../../lib/ffmpeg.js';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { listProjects } from '../videoTimeline/local.js';
import { editRelease, readRelease } from './releases.js';

// The director's words. Destinations, draft ticks and timestamps alone are not work a carry would overwrite.
const TEXT_FIELDS = ['copy', 'draftedTags', 'links', 'notes', 'flyer', 'postOptions'];
// Answers bound to the old render's cut or frame, to an earlier post, or to a time it was to go out.
const OLD_RENDER_ANSWERS = ['cutId', 'storyImage', 'again', 'uploadAgain', 'xScheduleAt'];

const filled = value => (value && typeof value === 'object' ? Object.values(value).some(filled) : value !== undefined && value !== null && value !== '');
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));

const hasCover = cover => filled(pick(cover, KEPT_COVER_FIELDS)) || !!cover?.pending;
const hasThumbnail = thumb => !!(thumb?.filename || thumb?.title || thumb?.pending);
const hasWrittenWork = (kit = {}) => TEXT_FIELDS.some(key => filled(kit[key])) || hasCover(kit.coverArt) || hasThumbnail(kit.youtubeThumbnail);

// A film matches by work and chapter, whatever its shape; any release matches its own timeline.
async function earlierWithWork(release) {
  const { rows } = await query("SELECT id, data FROM media_releases WHERE data ? 'publishKit'");
  const versions = (release.versionHistory || []).map(data => ({ id: release.id, data }));
  const others = [...rows.filter(row => row.id !== release.id), ...versions].filter(row => row.data.source && (hasWrittenWork(row.data.publishKit) || row.data.trackId));
  if (!others.length) return null;
  const { source } = release;
  const timelines = source.kind === 'film' ? await listProjects() : [];
  // undefined = unknown (a row saved before chapters were stored, whose timeline is gone): it matches no film.
  const chapterOf = from => {
    if ('chapterId' in from) return from.chapterId;
    const timeline = timelines.find(item => item.id === from.timelineId);
    return timeline ? timeline.source?.chapterId ?? null : undefined;
  };
  const chapter = source.kind === 'film' && source.workId ? chapterOf(source) : undefined;
  const same = from => from.timelineId === source.timelineId
    || (chapter !== undefined && from.kind === 'film' && from.workId === source.workId && chapterOf(from) === chapter);
  return others.filter(row => same(row.data.source))
    .sort((a, b) => String(b.data.source.renderedAt).localeCompare(String(a.data.source.renderedAt)))[0] ?? null;
}

/** `{ id, name, renderedAt }` of the release this one can take its text from, or null when there is nothing to offer. */
export async function findEarlierRelease(release) {
  if (hasWrittenWork(release.publishKit)) return null;
  const earlier = await earlierWithWork(release);
  return earlier ? { id: earlier.id, name: earlier.data.name, renderedAt: earlier.data.source.renderedAt } : null;
}

// The artwork under a new name. A picture whose file is gone keeps its lettering but names no file.
async function copyArtwork(art, prefix, releaseId, copies) {
  const { filename, composedAt, ...rest } = art;
  const from = filename && safeUnder(PATHS.videoThumbnails, filename);
  if (!from) return rest;
  const name = `${prefix}-${releaseId.slice(3, 11)}-${randomUUID().slice(0, 8)}${extname(filename)}`;
  const to = safeUnder(PATHS.videoThumbnails, name);
  await ensureDir(PATHS.videoThumbnails);
  copies.push(to);
  const copied = await copyFile(from, to).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  return copied ? { ...rest, filename: name, ...(composedAt ? { composedAt } : {}) } : rest;
}

// A picked gallery image stays re-letterable. A kit frame belongs to the old render.
const artworkFields = (art, keys) => ({ ...pick(art, keys), ...(art?.source?.kind === 'image' ? { source: art.source } : {}) });

function carriedText(kit) {
  const carried = pick(kit, [...KEPT_KIT_FIELDS]);
  if (carried.postOptions) {
    carried.postOptions = Object.fromEntries(Object.entries(carried.postOptions).map(([target, answers]) =>
      [target, Object.fromEntries(Object.entries(answers || {}).filter(([key]) => !OLD_RENDER_ANSWERS.includes(key)))]));
  }
  if (carried.flyer?.image === 'thumbnail') {
    const { image: _kitFrame, ...flyer } = carried.flyer;
    carried.flyer = flyer;
  }
  return carried;
}

/** Fill a release that has no written work from the newest earlier release of the same source. */
export async function carryEarlierRelease(id) {
  const earlier = await earlierWithWork(await readRelease(id));
  if (!earlier) throw new ServerError('There is no earlier release of this source with text or artwork.', { status: 404, code: 'NO_EARLIER_RELEASE' });
  const { publishKit: from, trackId, songTitle } = earlier.data;
  const copies = [];
  // The copied files and the row that first names them commit under one backup lease (#9982).
  const { project } = await withBackupAssetPublication(() => editRelease(id, async current => {
    if (hasWrittenWork(current.publishKit)) {
      throw new ServerError('This release already has text or artwork, so nothing was copied over it.', { status: 409, code: 'RELEASE_HAS_TEXT' });
    }
    // The destinations are the earlier release's choice, including "none skipped".
    const { skippedTargets: _default, ...kit } = current.publishKit;
    // A release already built keeps the choices its own files were made with.
    const next = { ...kit, ...carriedText(from), ...(kit.buildOptions ? { buildOptions: kit.buildOptions } : {}) };
    const cover = artworkFields(from.coverArt, KEPT_COVER_FIELDS);
    if (filled(cover)) next.coverArt = { ...kit.coverArt, ...await copyArtwork(cover, 'cover', id, copies) };
    const thumbnail = artworkFields(from.youtubeThumbnail, THUMBNAIL_MADE_FIELDS);
    if (filled(thumbnail)) next.youtubeThumbnail = { ...kit.youtubeThumbnail, ...await copyArtwork(thumbnail, 'youtube-thumb', id, copies) };
    return { project: { ...current, publishKit: next, ...(current.trackId || !trackId ? {} : { trackId, songTitle }) } };
  })).catch(async error => {
    await Promise.all(copies.map(path => unlink(path).catch(() => {})));
    throw error;
  });
  console.log(`📋 Media release ${id.slice(3, 11)} took text and artwork from ${earlier.id.slice(3, 11)}`);
  return project;
}
