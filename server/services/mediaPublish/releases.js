// Bind a Film or Timeline publishing kit to the exact rendered video chosen by the director.
/**
 * Storage: `db-primary` — media_releases is local to this install and included in normal database backups.
 * Publishing choices, draft copy and posted URLs never federate. Files stay in their original media libraries.
 * No row is created for a preview. An edit to the timeline never changes which master a draft names.
 */
import { MUSIC_VIDEO_PUBLISH_TARGETS } from '../../lib/musicVideo/musicVideoValidation.js';
import { includedPublishTargets, hasPublishReceipt } from '../../lib/musicVideo/musicVideoPublishExports.js';
import { getPublishPlatformsSnapshot } from '../musicVideo/publish/platforms.js';
import { withReleaseWrite } from './releaseWrite.js';
import { query, withTransaction } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { ServerError } from '../../lib/errorHandler.js';
import { latestTimelineRenders, lastRenderOf } from '../../lib/video/timelineRenders.js';
import { currentFilmCut } from '../../lib/film/filmCutStatus.js';
import { filmSourceAspect } from '../../lib/film/filmFrame.js';
import { getHistoryItem, readHistorySnapshot } from '../videoGen/history.js';
import { resolveRenderVideoFile } from '../musicVideo/render/finalRenderFile.js';
import { getProject, listProjects } from '../videoTimeline/local.js';

const unavailable = () => new ServerError('This timeline render is unavailable. Open the cut and render a new MP4.', { status: 404, code: 'RELEASE_NOT_FOUND' });
const previewThumbnail = entry => typeof entry.thumbnail === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_. -]*\.(?:png|jpe?g|webp|avif)$/i.test(entry.thumbnail) ? entry.thumbnail : null;
const renderMediaOf = entry => ({
  width: entry.width,
  height: entry.height,
  durationSec: entry.durationSec || (entry.fps > 0 && entry.numFrames > 0 ? entry.numFrames / entry.fps : null),
});
const releaseId = item => `mp-${item.id}`;
const isPrepared = row => !!row && row.unprepared !== true;
const defaults = () => ({ publishKit: { skippedTargets: ['suno', 'sunoHook', 'distrokid'] } });
const sourceOf = (timeline, item) => ({
  kind: timeline.source?.kind === 'film' ? 'film' : 'timeline',
  timelineId: timeline.id,
  ...(timeline.source?.workId ? { workId: timeline.source.workId } : {}),
  // Always present for a film (null = the whole work), so an older row without the key reads as unknown.
  ...(timeline.source?.kind === 'film' ? { chapterId: timeline.source.chapterId ?? null } : {}),
  filename: item.filename, renderedAt: item.createdAt,
});
// A saved row speaks only for the exact cut and file it was written for.
const savedFor = (source, entry) => source?.timelineId === entry.timelineProjectId && source?.filename === entry.filename;
// A saved release stands on its own row once its timeline is deleted. The flag is derived on read, never stored.
const orphanedSource = source => ({ ...source, timelineMissing: true });

async function renderFor(id) {
  if (!/^mp-[a-zA-Z0-9_-]{1,128}$/.test(id)) throw unavailable();
  const { entry } = await resolveRenderVideoFile(id.slice(3)) || {};
  if (!entry?.timelineProjectId || releaseId(entry) !== id) throw unavailable();
  const timeline = await getProject(entry.timelineProjectId);
  return { timeline, entry };
}

// Source and duration come only from server-owned records. No filename or music-video project id from a request is trusted.
function present({ timeline, entry }, saved) {
  // Without a timeline, only a saved row can open the render.
  if (saved ? !savedFor(saved.source, entry) : !timeline) throw unavailable();
  const source = timeline ? sourceOf(timeline, entry) : orphanedSource(saved.source);
  const renderMedia = renderMediaOf(entry);
  // Read from the render's own dimensions, so later timeline edits never reframe an existing master.
  const aspectRatio = filmSourceAspect(entry.width, entry.height) === '4:3' ? '4:3'
    : entry.width && entry.width === entry.height ? '1:1' : entry.width < entry.height ? '9:16' : '16:9';
  return {
    ...(isPrepared(saved) ? saved : { ...defaults(), archivedAt: saved?.archivedAt }), id: releaseId(entry), name: saved?.name ?? timeline.name,
    source, renderHistoryId: entry.id, status: 'complete',
    audioAnalysis: { durationSec: renderMedia.durationSec }, treatment: { brief: { aspectRatio } },
    renderMedia,
  };
}

export async function readRelease(id) {
  const render = await renderFor(id);
  const { rows } = await query('SELECT data FROM media_releases WHERE id = $1', [id]);
  return present(render, rows[0]?.data);
}

export const editRelease = (id, change) => withReleaseWrite(id, () => saveRelease(id, change));

async function saveRelease(id, change) {
  const render = await renderFor(id);
  const result = await withTransaction(async client => {
    // Also serialize the first two saves when there is no row to lock yet.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`media-release:${id}`]);
    const { rows } = await client.query('SELECT data FROM media_releases WHERE id = $1 FOR UPDATE', [id]);
    const current = present(render, rows[0]?.data);
    const outcome = await change(current);
    if (outcome.skipPersist) return outcome;
    const { publishKit, festivalPacket, dcpExports, trackId, songTitle } = outcome.project;
    const { timelineMissing: _derived, ...source } = current.source;
    const data = { name: current.name, source, renderHistoryId: current.renderHistoryId,
      publishKit, festivalPacket, dcpExports, trackId, songTitle, archivedAt: current.archivedAt, updatedAt: new Date().toISOString() };
    await client.query(`INSERT INTO media_releases (id, data) VALUES ($1, $2::jsonb)
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`, [id, toPgJson(data)]);
    return { ...outcome, project: present(render, data) };
  });
  if (!result.skipPersist) {
    const { emitToOperators } = await import('../socketIo.js');
    emitToOperators('media-publish:changed', { id });
  }
  return result;
}

// An optional store release uses the library audio, never sound ripped from the movie.
export async function setReleaseSong(id, trackId) {
  const { getTrack } = await import('../tracks/index.js');
  const track = trackId ? await getTrack(trackId) : null;
  if (trackId && (!track?.audioFilename || !track.title?.trim())) {
    throw new ServerError('Choose a named track with audio.', { status: 422, code: 'NO_AUDIO' });
  }
  const { project } = await editRelease(id, current => ({
    project: { ...current, trackId, songTitle: track?.title ?? null },
  }));
  return project;
}

/** `[{ id, name }]` of the saved releases whose store song is this track. Releases live only in PostgreSQL. */
export async function listReleasesWithSong(trackId) {
  if (isFileBackend()) return [];
  const { rows } = await query(`SELECT id, data->>'name' AS name FROM media_releases WHERE data->>'trackId' = $1`, [trackId]);
  return rows;
}

// A merge moves the song to the kept track. setReleaseSong refuses a release whose
// master cannot be opened, and a kept track with nothing to play; that row is then
// written directly, so no release keeps a removed track or blocks the merge.
export async function repointReleaseSong(fromId, into) {
  for (const { id } of await listReleasesWithSong(fromId)) {
    await setReleaseSong(id, into.id).catch(async (error) => {
      if (!['RELEASE_NOT_FOUND', 'NO_AUDIO'].includes(error.code)) throw error;
      await withReleaseWrite(id, () => query('UPDATE media_releases SET data = data || $2::jsonb, updated_at = NOW() WHERE id = $1',
        [id, toPgJson({ trackId: into.id, songTitle: into.title })]));
      const { emitToOperators } = await import('../socketIo.js');
      emitToOperators('media-publish:changed', { id });
    });
  }
}

// Each Film target offers one current export, regardless of which timeline rendered most recently.
async function currentFilmTimelines(timelines, latest) {
  const groups = new Map();
  for (const timeline of timelines) {
    const { source, id, canvas } = timeline;
    if (source?.kind !== 'film' || !source.contentHash || source.independent) continue;
    const key = JSON.stringify([source.workId, source.chapterId ?? null]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...source, id, canvas, ...lastRenderOf(latest.get(id), timeline) });
  }
  const older = new Set();
  if (!groups.size) return older;
  const { getWork } = await import('../writersRoom/workManifest.js');
  const revisions = new Map();
  for (const group of groups.values()) {
    const { workId } = group[0];
    if (!revisions.has(workId)) {
      const work = await getWork(workId).catch(error => {
        if (error.status !== 404) throw error;
        return null;
      });
      revisions.set(workId, work?.drafts.find(draft => draft.id === work.activeDraftVersionId));
    }
    const current = currentFilmCut(group, revisions.get(workId));
    for (const item of group) if (item !== current) older.add(item.id);
  }
  return older;
}

/** Current renders are ready to start. Keep saved releases reachable after another render, under their own names. */
// Metadata edits retain the exact render binding and never prepare a publishing kit.
// A title-only or archived marker keeps even an earlier render reachable.
async function editReleaseMetadata(id, expected, { allowCreate, change }) {
  if (!/^mp-[a-zA-Z0-9_-]{1,128}$/.test(id)) throw unavailable();
  return withReleaseWrite(id, async () => {
    const result = await withTransaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`media-release:${id}`]);
      const { rows } = await client.query('SELECT data FROM media_releases WHERE id = $1 FOR UPDATE', [id]);
      let current = rows[0]?.data;
      if (current && expected && (current.source.timelineId !== expected.timelineId || current.source.filename !== expected.filename)) throw unavailable();
      if (!current) {
        if (!allowCreate || !expected) throw unavailable();
        const entry = await getHistoryItem(id.slice(3));
        if (!entry?.timelineProjectId || releaseId(entry) !== id || !savedFor(expected, entry)) throw unavailable();
        const timeline = await getProject(entry.timelineProjectId);
        if (!timeline) throw unavailable();
        current = { name: timeline.name, source: sourceOf(timeline, entry), renderHistoryId: entry.id, unprepared: true };
      }
      const data = change(current);
      if (data === current) return { data, changed: false };
      await client.query(`INSERT INTO media_releases (id, data) VALUES ($1, $2::jsonb)
        ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`, [id, toPgJson(data)]);
      return { data, changed: true };
    });
    if (result.changed) {
      const { emitToOperators } = await import('../socketIo.js');
      emitToOperators('media-publish:changed', { id });
    }
    return result.data;
  });
}

// Archive is a reversible list preference, including saved releases with missing masters.
export async function setReleaseArchived(id, archived, expected) {
  const data = await editReleaseMetadata(id, expected, {
    allowCreate: archived,
    change: current => ({ ...current, archivedAt: archived ? current.archivedAt || new Date().toISOString() : null }),
  });
  return { id, archivedAt: data.archivedAt };
}

export async function setReleaseName(id, name, expected) {
  const data = await editReleaseMetadata(id, expected, {
    allowCreate: true,
    change: current => current.name === name ? current : { ...current, name },
  });
  return { id, name: data.name };
}

function releaseProgress(row, platforms) {
  const kit = isPrepared(row) ? { posts: row.posts, skippedTargets: row.skippedTargets } : defaults().publishKit;
  const included = includedPublishTargets(platforms, kit);
  const posted = MUSIC_VIDEO_PUBLISH_TARGETS.filter(target => hasPublishReceipt(kit.posts?.[target]))
    .map(target => ({ target, url: kit.posts[target].url || null }));
  const done = included?.filter(target => posted.some(post => post.target === target)).length ?? null;
  const status = included === null ? 'unknown' : included.length === 0 ? 'no-targets'
    : done === included.length ? 'complete' : isPrepared(row) ? 'in-progress' : 'not-started';
  return { status, included, posted, done };
}

// Resolve against the current history too: a reused ID must not validate a
// stale snapshot's file. Project and filename are part of the release binding.
async function availablePreview(entry) {
  const current = (await resolveRenderVideoFile(entry.id))?.entry;
  if (!current || current.id !== entry.id || current.timelineProjectId !== entry.timelineProjectId || current.filename !== entry.filename) {
    return { unavailable: true, thumbnail: null, renderMedia: null };
  }
  return { unavailable: false, thumbnail: previewThumbnail(current), renderMedia: renderMediaOf(current) };
}

export async function listReleases({ archived = false, view, search = '' } = {}) {
  const [timelines, history, { rows }, platforms] = await Promise.all([
    listProjects(), readHistorySnapshot(), query(`SELECT id, data->>'name' AS name, data->'source' AS source, data->>'archivedAt' AS "archivedAt", data->'unprepared' AS unprepared,
      data#>'{publishKit,posts}' AS posts, data#>'{publishKit,skippedTargets}' AS "skippedTargets" FROM media_releases`),
    getPublishPlatformsSnapshot(),
  ]);
  const saved = new Map(rows.map(row => [row.id, row]));
  const cuts = new Map(timelines.map(t => [t.id, t]));
  const latest = latestTimelineRenders(history);
  const earlier = await currentFilmTimelines(timelines, latest);
  const releases = [];
  const seen = new Set();
  const add = (release, row) => {
    seen.add(release.id);
    const isArchived = Boolean(row?.archivedAt);
    if (isArchived !== (view ? view === 'archived' : archived)) return;
    const progress = releaseProgress(row, platforms);
    if (view === 'completed' && (!release.started || progress.status !== 'complete') ||
        view === 'active' && (!release.started || progress.status === 'complete') ||
        view === 'unprepared' && release.started) return;
    releases.push({ ...release, ...(release.unavailable ? { thumbnail: null, renderMedia: null } : {}), archivedAt: row?.archivedAt || null, progress });
  };
  for (const entry of history) {
    const timeline = cuts.get(entry.timelineProjectId);
    if (!entry.timelineProjectId || !entry.id || !entry.filename) continue;
    const id = releaseId(entry);
    if (seen.has(id)) continue;
    const row = saved.get(id);
    if (!timeline) {
      if (row && savedFor(row.source, entry)) add({ id, name: row.name, source: orphanedSource(row.source), older: true, started: isPrepared(row), ...await availablePreview(entry) }, row);
      continue;
    }
    const older = earlier.has(timeline.id) || latest.get(timeline.id)?.id !== entry.id || !!lastRenderOf(entry, timeline).lastRender.olderCut;
    if (row && !savedFor(row.source, entry)) continue;
    if (older && !row) continue;
    const preview = await availablePreview(entry);
    if (!row && timeline.source?.managed && preview.unavailable) continue;
    add({ id, name: row?.name ?? timeline.name, source: sourceOf(timeline, entry), older, started: isPrepared(row), ...preview }, row);
  }
  // Keep saved releases reachable under their stored source, even if history was retired
  // or its current entry no longer matches the immutable release binding.
  for (const row of rows) {
    if (!seen.has(row.id) && row.source) add({ id: row.id, name: row.name, source: row.source,
      older: true, started: isPrepared(row), unavailable: true }, row);
  }
  const matching = search ? releases.filter(release => release.name?.toLowerCase().includes(search.toLowerCase())) : releases;
  return matching.sort((a, b) => String(b.source.renderedAt).localeCompare(String(a.source.renderedAt)));
}
