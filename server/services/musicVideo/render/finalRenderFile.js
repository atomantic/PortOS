// Resolves a final render's video history id to its history entry and verified file path.
import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { safeUnder } from '../../../lib/ffmpeg.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { mapWithConcurrency } from '../../../lib/mapWithConcurrency.js';
import { getHistoryItem, readHistoryById, mutateVideoHistory, HISTORY_UNCHANGED } from '../../videoGen/history.js';

const RENDER_FILE_ACCESS_CONCURRENCY = 16;

async function fileIsAccessible(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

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

/**
 * Batch-resolves video history ids against one current history snapshot and
 * verifies file presence with bounded-concurrency async `fs.promises.access`.
 * Deduplicates checks by renderHistoryId.
 *
 * @param {Iterable<string|null|undefined>} renderHistoryIds
 * @param {{ historyById?: Map<string, object>, concurrency?: number }} [options]
 * @returns {Promise<Map<string, { entry: object, path: string } | null>>}
 */
export async function resolveRenderVideoFiles(renderHistoryIds, { historyById, concurrency = RENDER_FILE_ACCESS_CONCURRENCY } = {}) {
  const uniqueIds = [...new Set([...(renderHistoryIds || [])].filter(Boolean))];
  const resolved = new Map();
  if (uniqueIds.length === 0) return resolved;
  const byId = historyById ?? await readHistoryById();
  const results = await mapWithConcurrency(uniqueIds, concurrency, async (id) => {
    const entry = byId.get(id) ?? null;
    const path = entry?.filename ? safeUnder(PATHS.videos, entry.filename) : null;
    if (!path || !(await fileIsAccessible(path))) return null;
    return { entry, path };
  });
  for (let i = 0; i < uniqueIds.length; i++) {
    resolved.set(uniqueIds[i], results[i]);
  }
  return resolved;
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
