// The active saved Film draft and its matching rendered timeline are the
// source of truth for new delivery decisions. An old release never retargets.
import { filmReleaseRevisionKey, filmTimelineRevisionKey, nativeFilmRenderMatches } from '../../lib/film/filmNativeRenderProof.js';
import { currentFilmCut, filmCutIsStale, filmFinishingFingerprint, isWholeFilmSource } from '../../lib/film/filmCutStatus.js';
import { lastRenderOf, latestTimelineRenders, rendersTimelineCut } from '../../lib/video/timelineRenders.js';
import { resolveRenderVideoFile } from '../musicVideo/render/finalRenderFile.js';
import { listProjects } from '../videoTimeline/local.js';
import { readHistorySnapshot } from '../videoGen/history.js';

export async function filmReleaseVersion(source, renderHistoryId, ownerId, context = null) {
  if (source?.kind !== 'film' || !source.workId) return null;
  let active;
  if (context?.activeDraftsByWorkId) {
    active = context.activeDraftsByWorkId.get(source.workId);
  } else {
    const { getWork } = await import('../writersRoom/workManifest.js');
    const work = await getWork(source.workId).catch(error => {
      if (error.status !== 404) throw error;
      return null;
    });
    active = work?.drafts?.find(draft => draft.id === work.activeDraftVersionId);
  }
  if (!active?.contentHash) return { state: 'unknown' };
  const [timelines, history] = await Promise.all([
    context?.timelines ? Promise.resolve(context.timelines) : listProjects(),
    context?.history ? Promise.resolve(context.history) : context?.latest ? Promise.resolve(null) : readHistorySnapshot(),
  ]);
  const latest = context?.latest ?? latestTimelineRenders(history);
  const resolveFile = context?.resolveRenderVideoFile ?? resolveRenderVideoFile;
  const cuts = timelines.filter(timeline => isWholeFilmSource(timeline.source) && timeline.source.workId === source.workId
    && timeline.source.contentHash);
  if (!cuts.length) return { state: 'unknown', activeDraftId: active.id };
  const group = cuts.map(timeline => ({ ...timeline.source, id: timeline.id, canvas: timeline.canvas, ...lastRenderOf(latest.get(timeline.id), timeline) }));
  const current = currentFilmCut(group, active);
  // `filmCutIsStale` compares only what a cut recorded; a release also needs the cut to have recorded its sound and finishing.
  const showsActive = current?.draftId === active.id && !filmCutIsStale(current, active)
    && current.soundtrackRevision === (active.soundtrack?.revision ?? null) && current.finishingRevision !== undefined;
  const base = {
    activeDraftId: active.id,
    // The cut's own key: finishing that was changed and put back has a new id, and a portrait designed from the MP4 stays valid.
    revisionKey: (showsActive && filmTimelineRevisionKey(current)) || filmReleaseRevisionKey(active),
    finishingFingerprint: filmFinishingFingerprint(active.finishing),
  };
  const candidates = [];
  if (showsActive && current.lastRender && !current.lastRender.olderCut) {
    const entry = (await resolveFile(current.lastRender.historyId))?.entry;
    if (entry && !entry.pendingDelete && entry.timelineProjectId === current.id && entry.filename === current.lastRender.filename
      && rendersTimelineCut(entry, timelines.find(timeline => timeline.id === current.id))) candidates.push(entry);
  }
  for (const timeline of cuts.filter(cut => cut.source.nativeReleaseId && (!ownerId || cut.source.nativeReleaseId === ownerId))) {
    const expected = latest.get(timeline.id);
    if (!expected) continue;
    const entry = (await resolveFile(expected.id))?.entry;
    if (entry && nativeFilmRenderMatches({ timeline, entry, expectedContentHash: timeline.source.nativeContentHash,
      activeDraft: active, expectedWorkId: source.workId })) candidates.push(entry);
  }
  const currentRenders = candidates.map(entry => ({ renderHistoryId: entry.id, releaseId: `mp-${entry.id}`, timelineId: entry.timelineProjectId,
    filename: entry.filename, renderedAt: entry.createdAt, timelineCutHash: entry.timelineCutHash, width: entry.width, height: entry.height }));
  const bound = candidates.find(entry => entry.id === renderHistoryId && entry.timelineProjectId === source.timelineId && entry.filename === source.filename
    && (!source.timelineCutHash || source.timelineCutHash === entry.timelineCutHash));
  if (!candidates.length) return { ...base, state: 'unrendered', currentRenders };
  if (bound && ownerId) {
    const { designedPortraitCandidates } = await import('./portraitDesign.js');
    currentRenders.push(...await designedPortraitCandidates({ ownerId, source, anchorId: renderHistoryId, revisionKey: base.revisionKey, history }));
  }

  // A verified alternate does not displace an already-current anchor.
  const preferred = bound ?? candidates[0];
  return { ...base, state: bound ? 'current' : 'earlier', currentRenders,
    latestReleaseId: `mp-${preferred.id}`, latestRenderedAt: preferred.createdAt, latestFilename: preferred.filename, latestTimelineId: preferred.timelineProjectId };
}
