// Native alternatives link exact server-owned timeline renders to an existing
// release without touching the original master, file, or destination receipts.
import { existsSync } from 'node:fs';
import { safeUnder } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { nativeOrientation, releaseNativeRenders } from '../../lib/musicVideo/releaseVariants.js';
import { query } from '../../lib/db.js';
import { resolveRenderVideoFile } from '../musicVideo/render/finalRenderFile.js';
import { readHistorySnapshot } from '../videoGen/history.js';
import { createProject, getProject, listProjects } from '../videoTimeline/local.js';
import { timelineCutHash } from '../../lib/video/timelineRenders.js';

const invalid = message => new ServerError(message, { status: 422, code: 'RELEASE_VARIANT_INVALID' });

export function nativeBinding(timeline, entry) {
  return {
    renderHistoryId: entry.id, kind: 'native',
    source: {
      kind: timeline.source?.kind === 'film' ? 'film' : 'timeline',
      timelineId: timeline.id, filename: entry.filename, renderedAt: entry.createdAt,
      ...(timeline.source?.kind === 'film' ? { workId: timeline.source.workId, chapterId: timeline.source.chapterId ?? null } : {}),
    },
    width: entry.width, height: entry.height,
    durationSec: entry.durationSec || (entry.fps > 0 && entry.numFrames > 0 ? entry.numFrames / entry.fps : null),
  };
}

export function sameReleaseFamily(project, timeline) {
  if (project.source.kind !== 'film') return timeline.source?.kind !== 'film';
  return timeline.source?.kind === 'film' && timeline.source.workId === project.source.workId
    && (timeline.source.chapterId ?? null) === (project.source.chapterId ?? null);
}

export async function resolveNativeBinding(project, id) {
  const resolved = await resolveRenderVideoFile(id);
  if (!resolved?.entry?.timelineProjectId || resolved.entry.id !== id || resolved.entry.pendingDelete) throw invalid('That render is unavailable.');
  const timeline = await getProject(resolved.entry.timelineProjectId);
  if (!timeline || !sameReleaseFamily(project, timeline)) throw invalid('Choose a finished timeline render for this release.');
  const binding = nativeBinding(timeline, resolved.entry);
  if (!nativeOrientation(binding) || !(binding.durationSec > 0)) throw invalid('Choose a video with known dimensions and duration.');
  if (binding.source.filename === project.source.filename) throw invalid('This is already the release master.');
  return binding;
}

// Existing releases keep their own workflows. Candidates can be explicitly
// linked only while unprepared; never absorb or change an existing saved row.
export async function nativeCandidates(project) {
  const [history, timelines, { rows }] = await Promise.all([
    readHistorySnapshot(), listProjects(), query("SELECT id, data->'nativeRenders' AS variants FROM media_releases"),
  ]);
  const owned = new Set(rows.flatMap(row => [row.id.slice(3), ...(row.variants || []).map(render => render.renderHistoryId)]));
  const cuts = new Map(timelines.map(timeline => [timeline.id, timeline]));
  const existing = new Set(releaseNativeRenders(project).map(render => render.renderHistoryId));
  return history.flatMap(entry => {
    const timeline = cuts.get(entry.timelineProjectId);
    if (!timeline || !sameReleaseFamily(project, timeline) || !entry.id || !entry.filename || entry.pendingDelete || owned.has(entry.id) || existing.has(entry.id)) return [];
    const path = safeUnder(PATHS.videos, entry.filename);
    if (!path || !existsSync(path)) return [];
    const render = nativeBinding(timeline, entry);
    if (!nativeOrientation(render) || !(render.durationSec > 0)) return [];
    return [{ ...render, name: timeline.name }];
  });
}

// Seed an independent edit from the source cut only when it still matches
// the saved master. The editor must review/reframe the media; no render starts.
export async function createNativeEdit(project, orientation) {
  const resolved = await resolveRenderVideoFile(project.renderHistoryId);
  const source = await getProject(project.source.timelineId);
  if (!source || !resolved?.entry?.timelineCutHash || resolved.entry.timelineCutHash !== timelineCutHash(source)) {
    throw invalid('The original edit changed since this master was rendered. Open its timeline and create a separate edit there.');
  }
  const canvas = orientation === 'vertical' ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
  const name = `${project.name.slice(0, 100)} · ${orientation === 'vertical' ? 'Portrait' : 'Landscape'} edit`;
  return createProject(name, {
    segments: source.segments, overlays: source.overlays, audio: source.audio, finishing: source.finishing, canvas,
    ...(source.source?.kind === 'film' && { source: { ...source.source, managed: false, independent: true } }),
  });
}
