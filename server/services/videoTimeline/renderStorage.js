// Preview and retire locally owned timeline exports while preserving source media and published masters.
import { lstat } from 'node:fs/promises';
import { basename } from 'node:path';
import { sha256Text } from '../../lib/fileCore.js';
import { PATHS } from '../../lib/fileUtils.js';
import { safeUnder } from '../../lib/ffmpeg.js';
import { ServerError } from '../../lib/errorHandler.js';
import { readHistorySnapshot } from '../videoGen/history.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { listExportReviews } from '../exportReview/exportReviewStore.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { assertMediaKeysDeletable, readUsage } from '../mediaUsage.js';
import { listCollections, bulkUpdateCollectionItems } from '../mediaCollections.js';
import { latestTimelineRenders } from '../../lib/video/timelineRenders.js';

const conflict = () => new ServerError('The project or its exports changed. Review storage again.', { status: 409, code: 'CONFLICT' });
const collectionId = project => project.source?.workId ? `film-${project.source.workId}` : `timeline-${project.id}`;
const keys = entry => [
  `video:${entry.id}`, `video:${entry.filename}`, `image:${entry.id}.jpg`,
  ...Array.from({ length: 9 }, (_, index) => `image:${entry.id}-f${index + 1}.jpg`),
];
const sameFile = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();
const shared = (history, entry) => history.some(other => other !== entry && (other.id === entry.id
  || sameFile(other.filename, entry.filename) || sameFile(other.thumbnail, entry.thumbnail)
  || other.upscaledFrom === entry.id || other.stitchedFrom?.includes?.(entry.id)));

// Keep older exports discoverable even after the user deliberately removed just the timeline.
export async function earlierExports(projects) {
  const history = await readHistorySnapshot();
  const latest = latestTimelineRenders(history);
  const owners = new Map(projects.map(project => [project.id, project]));
  const reviews = new Set((await listExportReviews()).map(review => review.historyId));
  const { index } = await readUsage();
  const rows = [];
  for (const entry of history) {
    if (!entry.timelineProjectId || !entry.filename || !entry.id) continue;
    const project = owners.get(entry.timelineProjectId);
    if (project && latest.get(project.id)?.id === entry.id) continue;
    const path = safeUnder(PATHS.videos, entry.filename);
    const info = path && await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    const references = index[`video:${entry.id}`] ?? [];
    const reasons = new Set(references.map(ref => ref.label));
    if (reviews.has(entry.id)) reasons.add('Export review');
    if (project?.keptRenders?.includes(entry.id)) reasons.add('Kept master');
    rows.push({ id: entry.id, name: project?.name || entry.prompt || entry.filename, at: entry.createdAt,
      missingTimeline: !project, bytes: info?.isFile() ? info.size : null, reasons: [...reasons] });
  }
  return rows;
}

export async function renderInventory(project, replacementId = null) {
  const history = await readHistorySnapshot();
  const exports = history.filter(row => row.timelineProjectId === project.id && row.id !== replacementId);
  const rows = [];
  if (exports.length) {
    const { listJobs } = await import('../mediaJobQueue/state.js');
    const [localId, collections, reviews] = await Promise.all([getInstanceId(), listCollections(), listExportReviews()]);
    const usage = await readUsage();
    const incomplete = isFileBackend() || usage.unreadFilmTitles.length || usage.unreadableTitles.length;
    const active = JSON.stringify([...listJobs({ status: 'running' }), ...listJobs({ status: 'queued' })]);
    for (const entry of exports) {
      const { id, filename, thumbnail } = entry;
      const path = filename && basename(filename) === filename && safeUnder(PATHS.videos, filename);
      const info = path && await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      let reason = null;
      if (!info?.isFile() || entry.modelId !== 'timeline' || entry.upscaledFrom || entry.pendingDelete
        || !localId || localId === UNKNOWN_INSTANCE_ID || entry.originInstanceId !== localId || entry.suppliedByInstanceId
        || !filename.startsWith(`timeline-${project.id.slice(0, 8)}-`) || !filename.endsWith('.mp4')
        || (thumbnail && thumbnail !== `${id}.jpg`)) reason = 'Unverified file or owner';
      else if (incomplete) reason = 'Incomplete reference check';
      else if (project.keptRenders?.includes(id)) reason = 'Kept master';
      else if (reviews.some(review => review.historyId === id)) reason = 'Export review';
      else if (active.includes(id) || active.includes(filename)) reason = 'Active job';
      else if (shared(history, entry)) reason = 'Shared media';
      else if (collections.some(c => c.id !== collectionId(project) && (c.coverKey === `video:${id}`
        || c.items?.some(item => item.kind === 'video' && item.ref === id)))) reason = 'Saved in another collection';
      else {
        await assertMediaKeysDeletable(keys(entry)).catch(error => {
          if (error.code !== 'MEDIA_IN_USE') throw error;
          reason = error.context?.usages?.some(u => u.source === 'media-release') ? 'Saved release' : 'In use or unavailable';
        });
      }
      rows.push({ id, filename, identity: sha256Text(JSON.stringify(entry)), bytes: info?.size ?? 0, modified: info?.mtimeMs, reason });
    }
  }
  return { rows, preview: sha256Text(JSON.stringify([project.id, project.updatedAt, rows])) };
}

// Called under the project writer. If a delete fails the edit remains, so a fresh preview can retry it.
export async function retireRenders(project, { preview, replacementId }) {
  const { rows, preview: current } = await renderInventory(project, replacementId);
  if (!replacementId && (!preview || current !== preview)) throw conflict();
  const { deleteHistoryItem } = await import('../videoGen/historyOps.js');
  const { withReleaseWrite } = await import('../mediaPublish/releaseWrite.js');
  for (const row of rows) {
    if (row.reason) continue;
    await withReleaseWrite(`mp-${row.id}`, async () => {
      await assertMediaKeysDeletable(keys(row));
      const result = await deleteHistoryItem(row.id, { onlyIf: (entry, history) => {
        if (entry.timelineProjectId !== project.id || entry.filename !== row.filename || entry.pendingDelete) return false;
        if (shared(history, entry) || sha256Text(JSON.stringify(entry)) !== row.identity) return false;
        return !replacementId || latestTimelineRenders(history).get(project.id)?.id === replacementId;
      } });
      if (!result.ok) throw conflict();
    });
    await bulkUpdateCollectionItems(collectionId(project), { remove: [`video:${row.id}`] }).catch(error => {
      if (error.status !== 404) throw error;
    });
  }
}
