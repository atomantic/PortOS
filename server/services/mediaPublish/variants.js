// Native alternatives link exact server-owned timeline renders to one release.
import { ServerError } from '../../lib/errorHandler.js';
import { nativeOrientation, releaseNativeRenders } from '../../lib/musicVideo/releaseVariants.js';
import { coversWholeFilm } from '../../lib/film/filmCutStatus.js';
import { filmTimelineRevisionKey } from '../../lib/film/filmNativeRenderProof.js';
import { resolveRenderVideoFile } from '../musicVideo/render/finalRenderFile.js';
import { getProject, listProjects } from '../videoTimeline/local.js';
import { timelineCutHash } from '../../lib/video/timelineRenders.js';

const invalid = message => new ServerError(message, { status: 422, code: 'RELEASE_VARIANT_INVALID' });

export function nativeBinding(timeline, entry) {
  return {
    name: timeline.name, renderHistoryId: entry.id, kind: 'native',
    source: { kind: 'film', timelineId: timeline.id, workId: timeline.source.workId, chapterId: null,
      draftId: timeline.source.draftId, contentHash: timeline.source.contentHash, soundtrackRevision: timeline.source.soundtrackRevision,
      finishingRevision: timeline.source.finishingRevision, filename: entry.filename, renderedAt: entry.createdAt, timelineCutHash: entry.timelineCutHash },
    width: entry.width, height: entry.height,
    durationSec: entry.durationSec || (entry.fps > 0 && entry.numFrames > 0 ? entry.numFrames / entry.fps : null),
  };
}

export async function resolveNativeBinding(project, id, expected = null) {
  const candidate = project.filmVersion?.currentRenders?.find(render => render.renderHistoryId === id);
  if (!candidate) throw invalid('Choose a current full-film render, then review its framing.');
  if (candidate.kind === 'designed-portrait') {
    const { resolveDesignedPortraitBinding } = await import('./portraitDesign.js');
    const binding = await resolveDesignedPortraitBinding(project, id);
    const exact = { timelineId: binding.source.timelineId, filename: binding.source.filename, renderedAt: binding.source.renderedAt, timelineCutHash: binding.source.timelineCutHash, width: binding.width, height: binding.height };
    if (Object.keys(exact).some(key => exact[key] !== candidate[key] || (expected && exact[key] !== expected[key]))) throw invalid('The selected portrait changed since preview. Reload and review it again.');
    return binding;
  }
  const resolved = await resolveRenderVideoFile(id);
  if (!resolved?.entry?.timelineProjectId || resolved.entry.id !== id || resolved.entry.pendingDelete) throw invalid('That render is unavailable.');
  const timeline = await getProject(resolved.entry.timelineProjectId);
  if (!timeline || timeline.source?.workId !== project.source.workId || !coversWholeFilm(timeline.source)
    ||!resolved.entry.timelineCutHash || resolved.entry.timelineCutHash !== timelineCutHash(timeline)
    || filmTimelineRevisionKey(timeline.source) !== project.filmVersion.revisionKey) throw invalid('The current Film edit changed. Render again.');
  const binding = nativeBinding(timeline, resolved.entry);
  const exact = { timelineId: binding.source.timelineId, filename: binding.source.filename, renderedAt: binding.source.renderedAt, timelineCutHash: binding.source.timelineCutHash, width: binding.width, height: binding.height };
  if (Object.keys(exact).some(key => exact[key] !== candidate[key] || (expected && exact[key] !== expected[key]))) throw invalid('The selected render changed since preview. Reload and review it again.');

  if (!nativeOrientation(binding) || !(binding.durationSec > 0)) throw invalid('Choose a video with known dimensions and duration.');
  return binding;
}

export async function nativeCandidates(project) {
  const existing = new Set(releaseNativeRenders(project).map(render => render.renderHistoryId));
  const candidates = [];
  for (const item of project.filmVersion?.currentRenders || []) {
    if (existing.has(item.renderHistoryId) || nativeOrientation(item) === nativeOrientation(project.renderMedia)) continue;
    candidates.push(await resolveNativeBinding(project, item.renderHistoryId));
  }
  return candidates;
}

export async function nativeDrafts(project) {
  const revision = project.filmVersion?.revisionKey;
  if (!revision) return [];
  return (await listProjects()).filter(timeline => timeline.source?.nativeReleaseId === project.id
    && filmTimelineRevisionKey(timeline.source) === revision)
    .flatMap(timeline => { const orientation = nativeOrientation(timeline.canvas); return orientation ? [{ timelineId: timeline.id, orientation }] : []; });
}

// Prepare the canonical saved Film itself, not an obsolete rendered cut. No
// render starts; the director reviews the format-specific framing first.
export async function createNativeEdit(project, orientation) {
  const existing = (await nativeDrafts(project)).find(draft => draft.orientation === orientation);
  if (existing) return existing;
  const { getWork } = await import('../writersRoom/workManifest.js');
  const work = await getWork(project.source.workId);
  const active = work.drafts.find(draft => draft.id === work.activeDraftVersionId);
  if (!active?.contentHash) throw invalid('Save a full Film draft first.');
  const { createFilmChapterCut } = await import('../writersRoom/filmChapterCut.js');
  const canvas = orientation === 'vertical' ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
  const edit = await createFilmChapterCut(project.source.workId, { target: 'film', draftId: active.id, contentHash: active.contentHash,
    soundtrackRevision: active.soundtrack?.revision ?? null, finishingRevision: active.finishing?.revision ?? null },
  { independent: true, nativeReleaseId: project.id, canvas });
  return { timelineId: edit.id, orientation };
}
