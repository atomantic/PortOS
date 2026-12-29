// Which finished render of each Video Timeline project is the newest, and whether it shows the cut as it is now.

import { sha256Text } from '../fileCore.js';
import { timelineCanvasDiffers, validTimelineCanvas } from './videoTimelineConstraints.js';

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

/** Identity of everything a render shows and plays. The project's name and its tracks' names are not part of it. */
export const timelineCutHash = ({ segments, overlays, audio, finishing = null, canvas = null }) => sha256Text(JSON.stringify([
  segments, overlays, audio.clipVolume, audio.tracks.map(({ label: _label, ...track }) => track), finishing, canvas,
]));

/** The picture size is evidence of a change even for a render that predates cut hashes. */
const renderShowsOlderCut = (entry, project) => timelineCanvasDiffers(entry, project.canvas)
  || (!!entry.timelineCutHash && entry.timelineCutHash !== timelineCutHash(project));

/** Film and Video Timeline both download the file selected by the history row. */
export function lastRenderOf(entry, project) {
  if (!entry) return {};
  return { lastRender: {
    historyId: entry.id, at: entry.createdAt, filename: entry.filename,
    ...(validTimelineCanvas(entry) ? { canvas: { width: entry.width, height: entry.height } } : {}),
    ...(project && renderShowsOlderCut(entry, project) ? { olderCut: true } : {}),
  } };
}
