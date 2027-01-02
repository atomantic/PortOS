// The active saved Film draft and its matching rendered timeline are the
// source of truth for new delivery decisions. An old release never retargets.
import { currentFilmCut, filmCutIsStale } from '../../lib/film/filmCutStatus.js';
import { lastRenderOf, latestTimelineRenders, timelineCutHash } from '../../lib/video/timelineRenders.js';
import { resolveRenderVideoFile } from '../musicVideo/render/finalRenderFile.js';
import { listProjects } from '../videoTimeline/local.js';
import { readHistorySnapshot } from '../videoGen/history.js';

export async function filmReleaseVersion(source, renderHistoryId) {
  if (source?.kind !== 'film' || !source.workId) return null;
  const { getWork } = await import('../writersRoom/workManifest.js');
  const work = await getWork(source.workId).catch(error => {
    if (error.status !== 404) throw error;
    return null;
  });
  const active = work?.drafts?.find(draft => draft.id === work.activeDraftVersionId);
  if (!active?.contentHash) return { state: 'unknown' };
  const [timelines, history] = await Promise.all([listProjects(), readHistorySnapshot()]);
  const latest = latestTimelineRenders(history);
  const cuts = timelines.filter(timeline => timeline.source?.kind === 'film' && timeline.source.workId === source.workId
    && timeline.source.chapterId == null && timeline.source.contentHash);
  if (!cuts.length) return { state: 'unknown', activeDraftId: active.id };
  const group = cuts.map(timeline => ({ ...timeline.source, id: timeline.id, canvas: timeline.canvas, ...lastRenderOf(latest.get(timeline.id), timeline) }));
  const current = currentFilmCut(group, active);
  const base = { activeDraftId: active.id };
  if (!current || current.draftId !== active.id || filmCutIsStale(current, active)
    || current.soundtrackRevision !== (active.soundtrack?.revision ?? null) || current.finishingRevision !== (active.finishing?.revision ?? null) || !current.lastRender || current.lastRender.olderCut) return { ...base, state: 'unrendered' };
  const entry = (await resolveRenderVideoFile(current.lastRender.historyId))?.entry;
  if (!entry || entry.timelineProjectId !== current.id || entry.filename !== current.lastRender.filename || !entry.timelineCutHash
    || entry.timelineCutHash !== timelineCutHash(timelines.find(timeline => timeline.id === current.id))) return { ...base, state: 'unrendered' };
  if (entry.id === renderHistoryId && (source.timelineId !== current.id || source.filename !== entry.filename)) return { ...base, state: 'unrendered' };
  return {
    ...base, state: entry.id === renderHistoryId && source.timelineId === current.id && source.filename === entry.filename ? 'current' : 'earlier',
    latestReleaseId: `mp-${entry.id}`, latestRenderedAt: entry.createdAt,
    latestFilename: entry.filename, latestTimelineId: current.id,
  };
}
