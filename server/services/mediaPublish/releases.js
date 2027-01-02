// Bind a Film or Timeline publishing kit to the exact rendered video chosen by the director.
/**
 * Storage: `db-primary` — media_releases is local to this install and included in normal database backups.
 * Publishing choices, draft copy and posted URLs never federate. Files stay in their original media libraries.
 * No row is created for a preview. An edit to the timeline never changes which master a draft names.
 */
import { MUSIC_VIDEO_PUBLISH_TARGETS } from '../../lib/musicVideo/musicVideoValidation.js';
import { defaultMediaReleaseSkippedTargets, includedPublishTargets, hasPublishReceipt } from '../../lib/musicVideo/musicVideoPublishExports.js';
import { getPublishPlatformsSnapshot } from '../musicVideo/publish/platforms.js';
import { withReleaseWrite } from './releaseWrite.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { query, withTransaction } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { ServerError } from '../../lib/errorHandler.js';
import { latestTimelineRenders, lastRenderOf, timelineCutHash } from '../../lib/video/timelineRenders.js';
import { coversWholeFilm, currentFilmCut, isWholeFilmSource } from '../../lib/film/filmCutStatus.js';
import { filmSourceAspect } from '../../lib/film/filmFrame.js';
import { getHistoryItem, readHistoryById, readHistorySnapshot } from '../videoGen/history.js';
import { resolveRenderVideoFile, resolveRenderVideoFiles } from '../musicVideo/render/finalRenderFile.js';
import { filmReleaseVersion } from './filmReleaseVersion.js';
import { assertCurrentFilmRelease, filmCanonicalOwner, filmReleaseError, filmReleaseRows, hasActiveFilmReleaseRequest, holdFilmReleaseRequest, isFilmRelease, resolveFilmOwner } from './filmCanonical.js';
import { createNativeEdit, nativeCandidates, nativeDrafts, resolveNativeBinding } from './variants.js';
import { nativeOrientation, releaseNativeRenders, nativeRenderForTarget, nativeTargetUsesVideo, nativeTargetAcceptsRender, NATIVE_VIDEO_TARGETS } from '../../lib/musicVideo/releaseVariants.js';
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
const defaults = platforms => ({ publishKit: { skippedTargets: defaultMediaReleaseSkippedTargets(platforms) } });
// A teaser releases like a plain timeline: no work and no chapter, so it never competes for the Film's release.
const sourceOf = (timeline, item) => {
  const film = timeline.source?.kind === 'film' && !timeline.source.shotIds ? timeline.source : null;
  return {
    kind: film ? 'film' : 'timeline',
    timelineId: timeline.id,
    ...(film?.workId ? { workId: film.workId } : {}),
    // Always present for a film (null = the whole work), so an older row without the key reads as unknown.
    ...(film ? { chapterId: film.chapterId ?? null,
      ...(item.timelineCutHash && item.timelineCutHash === timelineCutHash(timeline) ? {
        draftId: film.draftId, contentHash: film.contentHash,
        soundtrackRevision: film.soundtrackRevision, finishingRevision: film.finishingRevision,
        timelineCutHash: item.timelineCutHash,
      } : {}), } : {}),
    filename: item.filename, renderedAt: item.createdAt,
  };
};
// A saved row speaks only for the exact cut and file it was written for.
const savedFor = (source, entry) => source?.timelineId === entry.timelineProjectId && source?.filename === entry.filename
  && (!source.renderedAt || source.renderedAt === entry.createdAt) && (!source.timelineCutHash || source.timelineCutHash === entry.timelineCutHash);
// A saved release stands on its own row once its timeline is deleted. The flag is derived on read, never stored.
const orphanedSource = source => ({ ...source, timelineMissing: true });

async function renderFor(id, saved) {
  if (!/^mp-[a-zA-Z0-9_-]{1,128}$/.test(id)) throw unavailable();
  const { entry } = await resolveRenderVideoFile(saved?.renderHistoryId ?? id.slice(3)) || {};
  if (!entry?.timelineProjectId || entry.id !== (saved?.renderHistoryId ?? id.slice(3))) throw unavailable();
  const timeline = await getProject(entry.timelineProjectId);
  return { timeline, entry };
}

// Source and duration come only from server-owned records. No filename or music-video project id from a request is trusted.
function present(id, { timeline, entry }, saved, platforms) {
  // Without a timeline, only a saved row can open the render.
  if (saved ? !savedFor(saved.source, entry) : !timeline) throw unavailable();
  // Old rows are immutable provenance. Backfill only when the saved entry is
  // demonstrably the cut that the current timeline describes.
  const source = timeline
    ? saved?.source && (!entry.timelineCutHash || entry.timelineCutHash !== timelineCutHash(timeline))
      ? saved.source
      : { ...sourceOf(timeline, entry), ...saved?.source }
    : orphanedSource(saved.source);
  const renderMedia = renderMediaOf(entry);
  // Read from the render's own dimensions, so later timeline edits never reframe an existing master.
  const aspectRatio = filmSourceAspect(entry.width, entry.height) === '4:3' ? '4:3'
    : entry.width && entry.width === entry.height ? '1:1' : entry.width < entry.height ? '9:16' : '16:9';
  return {
    ...(isPrepared(saved) ? saved : { ...defaults(platforms), unprepared: true, archivedAt: saved?.archivedAt }), id, name: saved?.name ?? timeline.name,
    source, renderHistoryId: entry.id, status: 'complete',
    audioAnalysis: { durationSec: renderMedia.durationSec }, treatment: { brief: { aspectRatio } },
    renderMedia,
  };
}

async function versioned(project, client) {
  if (!isFilmRelease(project.source)) return project;
  const version = await filmReleaseVersion(project.source, project.renderHistoryId, project.id);
  const filmVersion = await resolveFilmOwner(project, version, client);
  const result = { ...project, filmVersion };
  return { ...result, nativeDrafts: await nativeDrafts(result) };
}

export async function readRelease(id) {
  const { rows } = await query('SELECT data FROM media_releases WHERE id = $1', [id]);
  const saved = rows[0]?.data;
  try {
    return versioned(present(id, await renderFor(id, saved), saved, isPrepared(saved) ? undefined : await getPublishPlatformsSnapshot()));
  } catch (error) {
    if (!isFilmRelease(saved?.source) || error.code !== 'RELEASE_NOT_FOUND') throw error;
    return versioned({ ...saved, id, sourceUnavailable: true, audioAnalysis: { durationSec: null }, renderMedia: null, treatment: { brief: {} } });
  }
}

// Read-only route recovery for a retired render URL. Exact archived render
// identity resolves only a previously recorded canonical Film; mutations never
// call this helper or acquire a different release ID implicitly.
export async function retiredFilmReleaseOwner(id) {
  if (!/^mp-[a-zA-Z0-9_-]{1,128}$/.test(id)) return null;
  const renderId = id.slice(3);
  const { rows } = await query(`SELECT id, data->'source' AS source FROM media_releases
    WHERE data->>'filmCanonical' = 'true' AND data#>>'{source,kind}' = 'film'
      AND (data->>'renderHistoryId' = $1 OR data->'versionHistory' @> $2::jsonb)`, [renderId, toPgJson([{ renderHistoryId: renderId }])]);
  return rows.length === 1 && rows[0].id !== id && isFilmRelease(rows[0].source) ? rows[0].id : null;
}

export const editRelease = (id, change, options) => withReleaseWrite(id, () => saveRelease(id, change, options));

async function saveRelease(id, change, { historicalReceipt = false } = {}) {
  const result = await withTransaction(async client => {
    // Also serialize the first two saves when there is no row to lock yet.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`media-release:${id}`]);
    const { rows } = await client.query('SELECT data FROM media_releases WHERE id = $1 FOR UPDATE', [id]);
    const saved = rows[0]?.data;
    const render = await renderFor(id, saved);
    const current = await versioned(present(id, render, saved, isPrepared(saved) ? undefined : await getPublishPlatformsSnapshot()), client);
    if (isFilmRelease(current.source)) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`film-release:${current.source.workId}`]);
      // Re-read ownership under the work lock so two first saves cannot create two active releases.
      current.filmVersion = await resolveFilmOwner(current, await filmReleaseVersion(current.source, current.renderHistoryId, id), client);
      if (!historicalReceipt) assertCurrentFilmRelease(current);
    }
    const outcome = await change(current);
    if (outcome.skipPersist) return outcome;
    const { publishKit, festivalPacket, dcpExports, trackId, songTitle, nativeRenders } = outcome.project;
    const { timelineMissing: _derived, ...source } = current.source;
    const data = { name: current.name, source, renderHistoryId: current.renderHistoryId,
      publishKit, festivalPacket, dcpExports, trackId, songTitle, nativeRenders, ...(isFilmRelease(current.source) ? { filmCanonical: historicalReceipt ? saved?.filmCanonical : true, versionHistory: current.versionHistory, partialFillAcknowledgements: current.partialFillAcknowledgements, inheritedReceiptFrom: current.inheritedReceiptFrom } : {}), archivedAt: current.archivedAt, updatedAt: new Date().toISOString() };
    await client.query(`INSERT INTO media_releases (id, data) VALUES ($1, $2::jsonb)
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`, [id, toPgJson(data)]);
    return { ...outcome, project: await versioned(present(id, render, data), client) };
  });
  if (!result.skipPersist) {
    const { emitToOperators } = await import('../socketIo.js');
    emitToOperators('media-publish:changed', { id });
  }
  return result;
}

export async function selectFilmRelease(id) {
  const project = await readRelease(id);
  if (!isFilmRelease(project.source) || !coversWholeFilm(project.source)) throw filmReleaseError('Choose a full Film release.');
  return withReleaseWrite(id, () => withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`film-release:${project.source.workId}`]);
    const rows = await filmReleaseRows(project.source.workId, client);
    if (rows.some(row => row.filmCanonical && row.id !== id)) throw filmReleaseError('This Film already has an active release.');
    const { rows: saved } = await client.query('SELECT data FROM media_releases WHERE id = $1 FOR UPDATE', [id]);
    if (!saved.length && (await filmReleaseVersion(project.source, project.renderHistoryId))?.state !== 'current') throw filmReleaseError('Choose a saved release or render the current Film first.');
    const current = saved[0]?.data ?? { name: project.name, source: project.source, renderHistoryId: project.renderHistoryId, unprepared: true };
    const data = { ...current, filmCanonical: true };
    await client.query(`INSERT INTO media_releases (id, data) VALUES ($1, $2::jsonb)
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`, [id, toPgJson(data)]);
    return { id };
  })).then(async result => {
    const { emitToOperators } = await import('../socketIo.js');
    emitToOperators('media-publish:changed', { id });
    return result;
  });
}

export async function adoptCurrentFilmRender(id, expectedRenderHistoryId, latestReleaseId, expected) {
  const project = await readRelease(id);
  if (!isFilmRelease(project.source) || project.filmVersion?.canonicalId !== id || project.filmVersion.conflict) throw filmReleaseError('Choose the single active Film release.');
  if (project.filmVersion.canPublish || project.renderHistoryId === latestReleaseId.slice(3) || project.renderHistoryId !== expectedRenderHistoryId || !project.filmVersion.currentRenders?.some(render => render.releaseId === latestReleaseId)) throw filmReleaseError('The source changed. Reload before updating the release.');
  const locks = [...new Set([id, latestReleaseId])].sort();
  const locked = action => withReleaseWrite(locks[0], () => locks.length === 2 ? withReleaseWrite(locks[1], action) : action());
  const result = await locked(() => withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`film-release:${project.source.workId}`]);
    const { rows } = await client.query('SELECT data FROM media_releases WHERE id = $1 FOR UPDATE', [id]);
    const old = rows[0]?.data;
    if (!old || old.renderHistoryId !== expectedRenderHistoryId) throw filmReleaseError('The release changed. Reload before updating it.');
    const version = await filmReleaseVersion(old.source, old.renderHistoryId, id);
    const ownership = await resolveFilmOwner({ ...old, id }, version, client);
    if (ownership.canonicalId !== id || ownership.conflict || ownership.canPublish || !version.currentRenders?.some(render => render.releaseId === latestReleaseId)) throw filmReleaseError('The current Film export changed. Reload and try again.');
    const { rows: destination } = await client.query('SELECT data FROM media_releases WHERE id = $1 FOR UPDATE', [latestReleaseId]);
    const retained = id === latestReleaseId ? null : destination[0]?.data;
    const [{ getActivePublishKitBuild }, { activeDcp }, { hasOpenReleaseDrafts }] = await Promise.all([
      import('../musicVideo/publishKit.js'), import('../musicVideo/dcp.js'), import('../musicVideo/publish/index.js'),
    ]);
    if (hasActiveFilmReleaseRequest(id) || getActivePublishKitBuild(id) || activeDcp(id) || hasOpenReleaseDrafts(id)
        || old.publishKit?.youtubeThumbnail?.pending || old.publishKit?.coverArt?.pending) throw filmReleaseError('Finish or discard the active publishing drafts and builds before updating this release.');
    const render = await renderFor(latestReleaseId);
    const source = sourceOf(render.timeline, render.entry);
    const candidate = version.currentRenders.find(item => item.releaseId === latestReleaseId);
    const evidence = { timelineId: source.timelineId, filename: source.filename, renderedAt: source.renderedAt, timelineCutHash: source.timelineCutHash, width: render.entry.width, height: render.entry.height };
    if (Object.keys(evidence).some(key => evidence[key] !== candidate?.[key] || evidence[key] !== expected?.[key])) throw filmReleaseError('The latest render changed since preview. Reload and review its exact file.');

    if (source.workId !== old.source.workId || !isWholeFilmSource(source)) throw filmReleaseError('The render does not match the full Film.');
    if (retained && (!savedFor(retained.source, render.entry) || retained.renderHistoryId !== render.entry.id)) throw filmReleaseError('The existing latest release points to another file.');
    if (retained && (hasOpenReleaseDrafts(latestReleaseId) || hasActiveFilmReleaseRequest(latestReleaseId) || getActivePublishKitBuild(latestReleaseId) || activeDcp(latestReleaseId))) throw filmReleaseError('Resolve pending work on the historical latest release before adopting it.');
    const { versionHistory = [], ...previous } = old;
    const oldEntry = await getHistoryItem(old.renderHistoryId);
    const oldKit = old.publishKit || {};
    const priorOptions = oldKit.postOptions || {};
    // These settings name an earlier frame, cut, post or scheduled action.
    // They remain in the saved history, never in the next live destination.
    const priorRenderFields = new Set(['cutId', 'storyImage', 'again', 'uploadAgain', 'xScheduleAt', 'xFollowup', 'xFollowupText', 'previewStartSec', 'url']);
    const previousSelections = Object.fromEntries([...new Set([...Object.keys(priorOptions), ...NATIVE_VIDEO_TARGETS])].flatMap(target => {
      const options = priorOptions[target] || {};
      const kept = Object.fromEntries(Object.entries(options).filter(([key]) => !priorRenderFields.has(key)));
      const implicit = oldEntry && nativeTargetUsesVideo(target, options) && nativeTargetAcceptsRender(target, renderMediaOf(oldEntry)) ? old.renderHistoryId : null;
      const selected = options.releaseRenderId || implicit;
      if (selected) {
        // This explicit adoption replaces the selected anchor only in the same
        // format; other assigned native renditions keep their exact identity.
        const compatibleReplacement = selected === old.renderHistoryId && oldEntry
          && nativeOrientation(oldEntry) === nativeOrientation(render.entry)
          && nativeTargetUsesVideo(target, options) && nativeTargetAcceptsRender(target, renderMediaOf(render.entry));
        kept.releaseRenderId = compatibleReplacement ? render.entry.id : selected;
      }
      return Object.keys(kept).length ? [[target, kept]] : [];
    }));
    const carriedKit = Object.fromEntries(['copy', 'draftedTags', 'draftOptions', 'notes', 'crossLinks', 'copyDraftedAt', 'copyEditedAt']
      .filter(key => oldKit[key] !== undefined).map(key => [key, oldKit[key]]));
    if (oldKit.links?.song) carriedKit.links = { song: oldKit.links.song };

    const nativeRenders = (old.nativeRenders || []).filter(binding => version.currentRenders?.some(candidate => candidate.renderHistoryId === binding.renderHistoryId
      && candidate.filename === binding.source.filename && candidate.timelineId === binding.source.timelineId && candidate.timelineCutHash === binding.source.timelineCutHash)
      && nativeOrientation(binding) !== nativeOrientation(render.entry));
    const unchangedIds = new Set([render.entry.id, ...nativeRenders.map(binding => binding.renderHistoryId)]);
    const unchangedPosts = Object.fromEntries(Object.entries(old.publishKit?.posts || {}).filter(([, receipt]) =>
      receipt.preparedRender && unchangedIds.has(receipt.preparedRender.renderHistoryId)
      && version.currentRenders.some(candidate => candidate.renderHistoryId === receipt.preparedRender.renderHistoryId && candidate.filename === receipt.preparedRender.source?.filename
        && candidate.timelineCutHash === receipt.preparedRender.source?.timelineCutHash)));
    const unchangedCopy = Object.fromEntries(Object.entries(old.publishKit?.copy || {}).filter(([target]) => unchangedPosts[target]));
    // Append the whole prior record, including exact rendered file, prepared text/artwork and posted links.
    // Keep reviewer-editable copy and destination preferences. Only exact unchanged receipts survive as delivered; never carry prior render files.
    // Each prepared record owns its destination choice, including an omitted
    // skip list (include all). The newer prepared release takes precedence;
    // an unprepared marker has no choice to override the earlier prepared one.
    const skippedTargets = isPrepared(retained) ? retained.publishKit?.skippedTargets ?? []
      : isPrepared(old) ? oldKit.skippedTargets ?? []
      : defaultMediaReleaseSkippedTargets(await getPublishPlatformsSnapshot());
    const data = { name: old.name, source, renderHistoryId: render.entry.id,
      trackId: old.trackId, songTitle: old.songTitle, archivedAt: old.archivedAt, filmCanonical: true,
      versionHistory: [...versionHistory, previous],
      nativeRenders,
      // An existing legacy row stays intact. Its receipts belong to the same
      // exact current render and must prevent accidental duplicate posts.
      ...(retained && { inheritedReceiptFrom: latestReleaseId }),
      publishKit: { ...carriedKit, skippedTargets,
        ...(Object.keys(unchangedPosts).length || retained?.publishKit?.posts ? { posts: { ...unchangedPosts, ...retained?.publishKit?.posts } } : {}),
        ...(Object.keys(unchangedCopy).length || retained?.publishKit?.copy ? { copy: { ...oldKit.copy, ...unchangedCopy, ...retained?.publishKit?.copy } } : {}),
        postOptions: { ...previousSelections, ...(retained?.publishKit?.postOptions || {}) } },
      updatedAt: new Date().toISOString() };
    await client.query(`INSERT INTO media_releases (id, data) VALUES ($1, $2::jsonb)
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`, [id, toPgJson(data)]);
    return { id };
  }));
  const { emitToOperators } = await import('../socketIo.js');
  emitToOperators('media-publish:changed', { id });
  return result;
}

export async function listReleaseNativeCandidates(id) {
  return nativeCandidates(await readRelease(id));
}

// This lane serializes draft creation/deduplication without keeping the
// release writer while Film's project writer creates the timeline. Cleanup
// takes the project writer first, and observes the reservation under the
// release writer instead of deadlocking on opposite lock order.
const nativeEditWrites = createRecordWriteQueue();
export function createReleaseNativeEdit(id, orientation, expectedRenderHistoryId) {
  return nativeEditWrites(id, async () => {
    const { project, release } = await withReleaseWrite(id, async () => {
      const project = await readRelease(id);
      if (!project.filmVersion || project.filmVersion.canonicalId !== id || project.filmVersion.conflict
        || project.renderHistoryId !== expectedRenderHistoryId) throw filmReleaseError('Open the active Film release and review its current version.');
      const { rows } = await query('SELECT data FROM media_releases WHERE id = $1', [id]);
      if (!rows.length) await saveRelease(id, current => ({ project: current }));
      return { project, release: holdFilmReleaseRequest(id) };
    });
    try {
      const draft = await createNativeEdit(project, orientation);
      return { project: await readRelease(id), draft };
    } finally { release(); }
  });
}

export async function attachReleaseNativeRender(id, renderHistoryId, expectedRenderHistoryId, expected) {
  const lockIds = [id, `mp-${renderHistoryId}`].sort();
  if (lockIds[0] === lockIds[1]) throw filmReleaseError('This is already the release anchor.');
  const result = await withReleaseWrite(lockIds[0], () => withReleaseWrite(lockIds[1], () => saveRelease(id, async current => {
    if (current.renderHistoryId !== expectedRenderHistoryId) throw filmReleaseError('The Film release changed. Reload first.');
    if (releaseNativeRenders(current).some(render => render.renderHistoryId === renderHistoryId)) return { project: current, skipPersist: true };
    const binding = await resolveNativeBinding(current, renderHistoryId, expected);
    const orientation = nativeOrientation(binding);
    if (nativeOrientation(current.renderMedia) === orientation) throw filmReleaseError('This format already has a current release anchor. Choose another format.');
    const previous = (current.nativeRenders || []).find(render => nativeOrientation(render) === orientation);
    const { hasOpenReleaseDrafts } = await import('../musicVideo/publish/index.js');
    if (previous && (hasOpenReleaseDrafts(id) || hasActiveFilmReleaseRequest(id))) throw filmReleaseError('Finish or discard the existing browser drafts before replacing this format.');
    const nativeRenders = [...(current.nativeRenders || []).filter(render => nativeOrientation(render) !== orientation), binding];
    // This exact earlier binding is known only inside the locked slot update.
    return { project: { ...current, nativeRenders }, previousRenderId: previous?.renderHistoryId };
  })));
  if (!result.skipPersist) {
    const { retireFilmReleaseRenderStorage } = await import('../videoTimeline/local.js');
    await retireFilmReleaseRenderStorage(id, renderHistoryId, result.previousRenderId).catch(error => {
      console.log(`⚠️ Earlier Film render cleanup deferred: ${error.code || 'RENDER_CLEANUP_FAILED'}`);
    });
  }
  return result.project;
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
      if (!['RELEASE_NOT_FOUND', 'NO_AUDIO', 'FILM_RELEASE_NOT_CURRENT'].includes(error.code)) throw error;
      await withReleaseWrite(id, () => query('UPDATE media_releases SET data = data || $2::jsonb, updated_at = NOW() WHERE id = $1',
        [id, toPgJson({ trackId: into.id, songTitle: into.title })]));
      const { emitToOperators } = await import('../socketIo.js');
      emitToOperators('media-publish:changed', { id });
    });
  }
}

// Each Film target offers one current export, regardless of which timeline rendered most recently.
function currentFilmTimelines(timelines, latest, activeDraftsByWorkId) {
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
  for (const group of groups.values()) {
    const { workId } = group[0];
    const current = currentFilmCut(group, activeDraftsByWorkId.get(workId));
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
        if (isFilmRelease(current.source)) {
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`film-release:${current.source.workId}`]);
          const version = await filmReleaseVersion(current.source, current.renderHistoryId);
          const owner = await resolveFilmOwner({ ...current, id }, version, client);
          if (owner.canonicalId && owner.canonicalId !== id || owner.conflict) throw filmReleaseError('This Film already has an active release.');
        }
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
export async function acknowledgePartialFilmFill(id, target, expectedRenderHistoryId) {
  const { partialReleaseFills, clearPartialReleaseFill } = await import('../musicVideo/publish/index.js');
  if (!partialReleaseFills(id).includes(target)) throw filmReleaseError('That partial upload is no longer pending.');
  const data = await editReleaseMetadata(id, null, { allowCreate: false, change: current => {
    if (!isFilmRelease(current.source) || current.renderHistoryId !== expectedRenderHistoryId) throw filmReleaseError('The Film release version changed. Reload first.');
    const acknowledgement = { target, renderHistoryId: expectedRenderHistoryId, acknowledgedAt: new Date().toISOString() };
    return { ...current, partialFillAcknowledgements: [...(current.partialFillAcknowledgements || []), acknowledgement] };
  } });
  clearPartialReleaseFill(id, target);
  return { id, renderHistoryId: data.renderHistoryId };
}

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

function releaseProgress(row, platforms, project) {
  const kit = isPrepared(row) ? { posts: row.posts, skippedTargets: row.skippedTargets } : defaults(platforms).publishKit;
  const included = includedPublishTargets(platforms, kit);
  const posted = MUSIC_VIDEO_PUBLISH_TARGETS.filter(target => {
    const receipt = kit.posts?.[target];
    if (!hasPublishReceipt(receipt)) return false;
    if (!project) return true;
    if (!project.filmVersion?.canPublish) return false;
    const options = row?.postOptions?.[target] || {};
    if (!nativeTargetUsesVideo(target, options)) return true;
    const selected = nativeRenderForTarget(project, target, options);
    return !!selected && (receipt.preparedRender?.renderHistoryId ?? project.renderHistoryId) === selected.renderHistoryId;
  })
    .map(target => ({ target, url: kit.posts[target].url || null }));
  const done = included?.filter(target => posted.some(post => post.target === target)).length ?? null;
  const status = included === null ? 'unknown' : included.length === 0 ? 'no-targets'
    : done === included.length ? 'complete' : isPrepared(row) ? 'in-progress' : 'not-started';
  return { status, included, posted, done };
}

// Resolve against the current history too: a reused ID must not validate a
// stale snapshot's file. Project and filename are part of the release binding.
async function availablePreview(entry, resolveFile = resolveRenderVideoFile) {
  const current = (await resolveFile(entry.id))?.entry;
  if (!current || current.id !== entry.id || current.timelineProjectId !== entry.timelineProjectId || current.filename !== entry.filename || current.timelineCutHash !== entry.timelineCutHash || current.createdAt !== entry.createdAt || current.width !== entry.width || current.height !== entry.height) {
    return { unavailable: true, thumbnail: null, renderMedia: null };
  }
  return { unavailable: false, thumbnail: previewThumbnail(current), renderMedia: renderMediaOf(current) };
}

export async function listReleases({ archived = false, view, search = '' } = {}) {
  const [timelines, history, { rows }, platforms] = await Promise.all([
    listProjects(), readHistorySnapshot(), query(`SELECT id, data->>'name' AS name, data->'source' AS source, data->>'archivedAt' AS "archivedAt", data->'unprepared' AS unprepared, data->'filmCanonical' AS "filmCanonical", data->>'renderHistoryId' AS "renderHistoryId",
      data#>'{publishKit,posts}' AS posts, data#>'{publishKit,skippedTargets}' AS "skippedTargets", data#>'{publishKit,postOptions}' AS "postOptions", data->'nativeRenders' AS "nativeRenders" FROM media_releases`),
    getPublishPlatformsSnapshot(),
  ]);
  const saved = new Map();
  const rowsByWorkId = new Map();
  for (const row of rows) {
    const key = row.renderHistoryId ? `mp-${row.renderHistoryId}` : row.id;
    if (!saved.has(key) || row.filmCanonical === true) saved.set(key, row);
    if (row.source?.workId) {
      const list = rowsByWorkId.get(row.source.workId);
      if (list) list.push(row);
      else rowsByWorkId.set(row.source.workId, [row]);
    }
  }
  const currentTimelineWorkIds = new Set();
  for (const timeline of timelines) {
    const { source } = timeline;
    if (source?.kind !== 'film' || !source.contentHash || source.independent) continue;
    if (source.workId) currentTimelineWorkIds.add(source.workId);
  }
  const activeDraftsByWorkId = currentTimelineWorkIds.size > 0
    ? await (await import('../writersRoom/workManifest.js')).getActiveDraftsByWorkIds(currentTimelineWorkIds)
    : new Map();
  const cuts = new Map(timelines.map(t => [t.id, t]));
  const latest = latestTimelineRenders(history);
  const earlier = currentFilmTimelines(timelines, latest, activeDraftsByWorkId);
  const neededRenderIds = new Set();
  for (const entry of history) {
    if (!entry.timelineProjectId || !entry.id || !entry.filename) continue;
    const timeline = cuts.get(entry.timelineProjectId);
    const row = saved.get(releaseId(entry));
    if (!timeline) {
      if (row && savedFor(row.source, entry)) neededRenderIds.add(entry.id);
      continue;
    }
    const older = earlier.has(timeline.id) || latest.get(timeline.id)?.id !== entry.id || !!lastRenderOf(entry, timeline).lastRender.olderCut;
    if (row && !savedFor(row.source, entry)) continue;
    if (older && !row) continue;
    neededRenderIds.add(entry.id);
  }
  let currentHistoryById = null;
  const resolvedRenderFiles = neededRenderIds.size > 0
    ? (currentHistoryById = await readHistoryById(), await resolveRenderVideoFiles(neededRenderIds, { historyById: currentHistoryById }))
    : new Map();
  const resolveRenderFile = async (renderHistoryId) => {
    if (!renderHistoryId) return null;
    if (resolvedRenderFiles.has(renderHistoryId)) return resolvedRenderFiles.get(renderHistoryId);
    currentHistoryById ??= await readHistoryById();
    const batch = await resolveRenderVideoFiles([renderHistoryId], { historyById: currentHistoryById });
    const value = batch.get(renderHistoryId) ?? null;
    resolvedRenderFiles.set(renderHistoryId, value);
    return value;
  };
  const releases = [];
  const seen = new Set();
  const add = (release, row) => {
    seen.add(release.id);
    const progress = releaseProgress(row, platforms);
    releases.push({ ...release, ...(release.unavailable ? { thumbnail: null, renderMedia: null } : {}), archivedAt: row?.archivedAt || null, progress });
  };
  for (const entry of history) {
    const timeline = cuts.get(entry.timelineProjectId);
    if (!entry.timelineProjectId || !entry.id || !entry.filename) continue;
    const row = saved.get(releaseId(entry));
    const id = row?.id ?? releaseId(entry);
    if (seen.has(id)) continue;
    if (!timeline) {
      if (row && savedFor(row.source, entry)) add({ id, name: row.name, source: orphanedSource(row.source), older: true, started: isPrepared(row), ...await availablePreview(entry, resolveRenderFile) }, row);
      continue;
    }
    const older = earlier.has(timeline.id) || latest.get(timeline.id)?.id !== entry.id || !!lastRenderOf(entry, timeline).lastRender.olderCut;
    if (row && !savedFor(row.source, entry)) continue;
    if (older && !row) continue;
    const preview = await availablePreview(entry, resolveRenderFile);
    if (!row && timeline.source?.managed && preview.unavailable) continue;
    add({ id, name: row?.name ?? timeline.name, source: row?.source ?? sourceOf(timeline, entry), older, started: isPrepared(row), ...preview }, row);
  }
  // Keep saved releases reachable under their stored source, even if history was retired
  // or its current entry no longer matches the immutable release binding.
  for (const row of rows) {
    if (!seen.has(row.id) && row.source) add({ id: row.id, name: row.name, source: row.source,
      older: true, started: isPrepared(row), unavailable: true }, row);
  }
  const groups = new Map();
  const standalone = [];
  for (const release of releases) {
    if (!isFilmRelease(release.source)) { standalone.push(release); continue; }
    const key = release.source.workId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(release);
  }
  const missingGroupWorkIds = [];
  for (const workId of groups.keys()) {
    if (!currentTimelineWorkIds.has(workId)) missingGroupWorkIds.push(workId);
  }
  if (missingGroupWorkIds.length > 0) {
    const extraDrafts = await (await import('../writersRoom/workManifest.js')).getActiveDraftsByWorkIds(missingGroupWorkIds);
    for (const [workId, draft] of extraDrafts) activeDraftsByWorkId.set(workId, draft);
  }
  const filmContext = { timelines, history, latest, activeDraftsByWorkId, resolveRenderVideoFile: resolveRenderFile };
  for (const [workId, group] of groups) {
    const full = group.filter(release => coversWholeFilm(release.source));
    const representative = full[0] ?? group[0];
    const records = rowsByWorkId.get(workId) ?? [];
    const marked = records.find(row => row.filmCanonical);
    const version = await filmReleaseVersion(marked?.source ?? representative.source, marked?.renderHistoryId ?? representative.id.slice(3), marked?.id, filmContext);

    const owner = filmCanonicalOwner(records, version?.latestReleaseId);
    const chosen = group.find(release => release.id === owner.id);
    if (!chosen) continue;
    const state = version.currentRenders?.some(render => render.releaseId === chosen.id || render.renderHistoryId === records.find(row => row.id === chosen.id)?.renderHistoryId) ? 'current' : version.state === 'unrendered' ? 'unrendered' : version.state === 'unknown' ? 'unknown' : 'earlier';
    const row = records.find(record => record.id === chosen.id);
    const filmVersion = { ...version, state, canonicalId: owner.id, conflict: owner.conflict, canPublish: state === 'current' && !owner.conflict };
    const progress = releaseProgress(row, platforms, { ...chosen, renderHistoryId: row?.renderHistoryId ?? chosen.id.slice(3), nativeRenders: row?.nativeRenders, filmVersion });
    const latestCandidate = state === 'earlier' && !owner.conflict
      ? version.currentRenders?.find(render => render.releaseId === version.latestReleaseId) : null;
    const latestEntry = latestCandidate && history.find(entry => entry.id === latestCandidate.renderHistoryId && entry.timelineProjectId === latestCandidate.timelineId
      && entry.filename === latestCandidate.filename && entry.timelineCutHash === latestCandidate.timelineCutHash
      && entry.createdAt === latestCandidate.renderedAt && entry.width === latestCandidate.width && entry.height === latestCandidate.height);
    const latestPreview = latestEntry ? { ...latestCandidate, ...await availablePreview(latestEntry, resolveRenderFile) } : null;
    standalone.push({ ...chosen, progress, filmVersion, ...(latestPreview && !latestPreview.unavailable && { latestPreview }),
      historical: group.filter(release => release.id !== chosen.id && records.some(row => row.id === release.id)).map(({ id, name, source, progress }) => ({ id, name, source, progress })) });
  }
  const filtered = standalone.filter(release => {
    if (Boolean(release.archivedAt) !== (view ? view === 'archived' : archived)) return false;
    const complete = release.progress.status === 'complete' && (!release.filmVersion || (release.filmVersion.state === 'current' && !release.filmVersion.conflict));
    if (view === 'completed') return release.started && complete;
    if (view === 'active') return release.started && !complete;
    if (view === 'unprepared') return !release.started;
    return true;
  });
  const matching = search ? filtered.filter(release => release.name?.toLowerCase().includes(search.toLowerCase())) : filtered;
  return matching.sort((a, b) => String(b.source.renderedAt).localeCompare(String(a.source.renderedAt)));
}
