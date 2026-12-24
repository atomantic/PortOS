// Which finished render of each Video Timeline project is the newest, and whether it shows the cut as it is now.

import { sha256Text } from '../fileCore.js';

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

/** What the editor says about a finished render. */
export const lastRenderOf = (entry) => (entry ? { lastRender: { historyId: entry.id, at: entry.createdAt } } : {});

/** Identity of everything a render shows and plays. The project's name and its tracks' names are not part of it. */
export const timelineCutHash = ({ segments, overlays, audio, finishing = null, canvas = null }) => sha256Text(JSON.stringify([
  segments, overlays, audio.clipVolume, audio.tracks.map(({ label: _label, ...track }) => track), finishing, canvas,
]));

/** Whether the cut changed since `entry` was rendered; a render from before the hash was recorded cannot say. */
export const renderShowsOlderCut = (entry, project) => !!entry.timelineCutHash && entry.timelineCutHash !== timelineCutHash(project);
