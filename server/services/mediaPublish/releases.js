// Bind a Film or Timeline publishing kit to the exact rendered video chosen by the director.
/**
 * Storage: `db-primary` — media_releases is local to this install and included in normal database backups.
 * Publishing choices, draft copy and posted URLs never federate. Files stay in their original media libraries.
 * No row is created for a preview. An edit to the timeline never changes which master a draft names.
 */
import { query, withTransaction } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { ServerError } from '../../lib/errorHandler.js';
import { latestTimelineRenders, lastRenderOf } from '../../lib/video/timelineRenders.js';
import { filmSourceAspect } from '../../lib/film/filmFrame.js';
import { readHistorySnapshot } from '../videoGen/history.js';
import { resolveRenderVideoFile } from '../musicVideo/render/finalRenderFile.js';
import { getProject, listProjects } from '../videoTimeline/local.js';

const unavailable = () => new ServerError('This timeline render is unavailable. Open the cut and render a new MP4.', { status: 404, code: 'RELEASE_NOT_FOUND' });
const releaseId = item => `mp-${item.id}`;
const defaults = () => ({ publishKit: { skippedTargets: ['suno', 'sunoHook', 'distrokid'] } });
const sourceOf = (timeline, item) => ({
  kind: timeline.source?.kind === 'film' ? 'film' : 'timeline',
  timelineId: timeline.id,
  ...(timeline.source?.workId ? { workId: timeline.source.workId } : {}),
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
  const durationSec = entry.durationSec || (entry.fps > 0 && entry.numFrames > 0 ? entry.numFrames / entry.fps : null);
  // Read from the render's own dimensions, so later timeline edits never reframe an existing master.
  const aspectRatio = filmSourceAspect(entry.width, entry.height) === '4:3' ? '4:3'
    : entry.width && entry.width === entry.height ? '1:1' : entry.width < entry.height ? '9:16' : '16:9';
  return {
    ...(saved ?? defaults()), id: releaseId(entry), name: saved?.name ?? timeline.name,
    source, renderHistoryId: entry.id, status: 'complete',
    audioAnalysis: { durationSec }, treatment: { brief: { aspectRatio } },
  };
}

export async function readRelease(id) {
  const render = await renderFor(id);
  const { rows } = await query('SELECT data FROM media_releases WHERE id = $1', [id]);
  return present(render, rows[0]?.data);
}

export async function editRelease(id, change) {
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
      publishKit, festivalPacket, dcpExports, trackId, songTitle, updatedAt: new Date().toISOString() };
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

/** Current renders are ready to start. Keep saved releases reachable after another render, under their own names. */
export async function listReleases() {
  const [timelines, history, { rows }] = await Promise.all([
    listProjects(), readHistorySnapshot(), query('SELECT id, data->>\'name\' AS name, data->\'source\' AS source FROM media_releases'),
  ]);
  const saved = new Map(rows.map(row => [row.id, row]));
  const cuts = new Map(timelines.map(t => [t.id, t]));
  const latest = latestTimelineRenders(history);
  const releases = [];
  for (const entry of history) {
    const timeline = cuts.get(entry.timelineProjectId);
    if (!entry.timelineProjectId || !entry.id || !entry.filename) continue;
    const id = releaseId(entry);
    const row = saved.get(id);
    if (!timeline) {
      if (row && savedFor(row.source, entry)) releases.push({ id, name: row.name, source: orphanedSource(row.source), older: true, started: true });
      continue;
    }
    const older = latest.get(timeline.id)?.id !== entry.id || !!lastRenderOf(entry, timeline).lastRender.olderCut;
    if (older && !row) continue;
    releases.push({ id, name: row?.name ?? timeline.name, source: sourceOf(timeline, entry), older, started: !!row });
  }
  return releases.sort((a, b) => String(b.source.renderedAt).localeCompare(String(a.source.renderedAt)));
}
