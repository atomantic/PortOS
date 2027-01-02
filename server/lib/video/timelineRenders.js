// Which finished render of each Video Timeline project is the newest, and whether it shows the cut as it is now.

import { sha256Text } from '../fileCore.js';
import { renderedEntry } from './videoTimelineAttachments.js';
import { isTimelineCrop, timelineCanvasDiffers, validTimelineCanvas } from './videoTimelineConstraints.js';

/** The newest Media History entry of each timeline project, by project id. */
export function latestTimelineRenders(history) {
  const latest = new Map();
  for (const entry of Array.isArray(history) ? history : []) {
    if (!entry?.timelineProjectId || !entry.id) continue;
    const seen = latest.get(entry.timelineProjectId);
    if (!seen || String(entry.createdAt) > String(seen.createdAt)) latest.set(entry.timelineProjectId, entry);
  }
  return latest;
}

/**
 * Identity of everything a render shows and plays. The project's name, its tracks' names, placement ids and attachments are
 * not part of it, so a render from before those existed still counts as this cut.
 */
export const timelineCutHash = ({ segments, overlays, audio, finishing = null, canvas = null }) => sha256Text(JSON.stringify([
  segments.map(renderedEntry), overlays.map(renderedEntry), audio.clipVolume,
  audio.tracks.map(({ label: _label, ...track }) => renderedEntry(track)), finishing, canvas,
]));

function renderShowsOlderCut(entry, project) {
  if (timelineCanvasDiffers(entry, project.canvas)) return true;
  if (entry.timelineCutHash) return entry.timelineCutHash !== timelineCutHash(project);
  // Renders that predate cut hashes always fitted the whole take, even at the same canvas size.
  return project.segments?.some(segment => isTimelineCrop(segment.crop));
}

/** Film and Video Timeline both download the file selected by the history row. */
export function lastRenderOf(entry, project) {
  if (!entry) return {};
  return { lastRender: {
    historyId: entry.id, at: entry.createdAt, filename: entry.filename,
    ...(validTimelineCanvas(entry) ? { canvas: { width: entry.width, height: entry.height } } : {}),
    ...(project && renderShowsOlderCut(entry, project) ? { olderCut: true } : {}),
    ...(entry.notes?.length ? { notes: entry.notes } : {}),
  } };
}
