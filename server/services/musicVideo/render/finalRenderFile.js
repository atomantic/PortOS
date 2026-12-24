// Resolves a final render's video history id to its history entry and verified file path.
import { existsSync } from 'node:fs';
import { safeUnder } from '../../../lib/ffmpeg.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { getHistoryItem, mutateVideoHistory, HISTORY_UNCHANGED } from '../../videoGen/history.js';

/**
 * Resolves a video history id to its media history entry and verified file path under PATHS.videos.
 * Returns null if renderHistoryId is falsy, the entry is not found, or its file does not exist.
 *
 * @param {string|null|undefined} renderHistoryId
 * @returns {Promise<{ entry: object, path: string } | null>}
 */
export async function resolveRenderVideoFile(renderHistoryId) {
  if (!renderHistoryId) return null;
  const entry = await getHistoryItem(renderHistoryId);
  const path = entry?.filename ? safeUnder(PATHS.videos, entry.filename) : null;
  if (!path || !existsSync(path)) return null;
  return { entry, path };
}

/** Tag a video the project adopted as its final, and file it in the project's collection. */
export async function associateAdoptedFinal(projectId, renderHistoryId) {
  if (!projectId || !renderHistoryId) return;
  let owned = false;
  await mutateVideoHistory((history) => {
    const entry = history.find((item) => item.id === renderHistoryId);
    if (!entry) return HISTORY_UNCHANGED;
    // A final that already belongs to another project stays there, and is not filed here.
    if (entry.musicVideoProjectId && entry.musicVideoProjectId !== projectId) return HISTORY_UNCHANGED;
    owned = true;
    if (entry.musicVideoProjectId === projectId) return HISTORY_UNCHANGED;
    return history.map((item) => (item.id === renderHistoryId ? { ...item, musicVideoProjectId: projectId } : item));
  });
  if (!owned) return;
  const { getProject } = await import('../projects/projects.js');
  const project = await getProject(projectId);
  if (!project) return;
  const { fileOwnedMediaBestEffort, videoItem } = await import('../../mediaCollectionRules.js');
  await fileOwnedMediaBestEffort('musicVideo', project, [videoItem(renderHistoryId)]);
}
