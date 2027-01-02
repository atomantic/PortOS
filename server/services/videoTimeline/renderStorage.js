// Preview and retire locally owned timeline exports while preserving source media and published masters.
import { lstat } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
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
import { latestTimelineRenders, timelineCutHash } from '../../lib/video/timelineRenders.js';
import { summarizeReview } from '../../lib/video/exportReviewItems.js';
import { filmFileIdentity, sameFilmFile, verifiedFilmExport } from './filmRenderVerification.js';

const conflict = () => new ServerError('The project or its exports changed. Review storage again.', { status: 409, code: 'CONFLICT' });
const collectionId = project => project.source?.workId ? `film-${project.source.workId}` : `timeline-${project.id}`;
const keys = entry => [
  `video:${entry.id}`, `video:${entry.filename}`, `image:${entry.id}.jpg`,
  ...Array.from({ length: 9 }, (_, index) => `image:${entry.id}-f${index + 1}.jpg`),
];
// A 4:3 original and a 16:9 release can both be intentional horizontal
// masters. Group by measured reduced aspect ratio, never the mutable canvas.
function nativeFormatOf({ width, height }) {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) return null;
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}:${height / a}`;
}
const fullManagedFilm = project => project.source?.kind === 'film' && project.source.managed === true
  && !project.source.independent && project.source.chapterId === null && !!project.source.workId;
const ownedNativeFilm = (project, proof) => !!proof && project.source?.kind === 'film' && project.source.chapterId === null
  && project.source.workId === proof.project.source.workId && project.source.nativeReleaseId === proof.releaseId;
const filmRetentionFor = (project, replacementId, earlierOnly, proof) => (fullManagedFilm(project) && (earlierOnly || !!replacementId))
  || ownedNativeFilm(project, proof);
const retentionHistory = (history, project, proof) => history.filter(row => row.timelineProjectId === project.id || row.id === proof?.entry.id);
const keepLatestByFormat = history => {
  const latest = new Map();
  for (const entry of history) {
    const format = nativeFormatOf(entry);
    if (!format) continue;
    const previous = latest.get(format);
    if (!previous || String(entry.createdAt) > String(previous.createdAt)) latest.set(format, entry);
  }
  return latest;
};
async function pendingReleaseWork(ids) {
  if (!ids.length) return false;
  const [{ hasActiveFilmReleaseRequest }, { hasOpenReleaseDrafts }, { getActivePublishKitBuild }, { activeDcp }] = await Promise.all([
    import('../mediaPublish/filmCanonical.js'), import('../musicVideo/publish/index.js'),
    import('../musicVideo/publishKit.js'), import('../musicVideo/dcp.js'),
  ]);
  return ids.some(id => hasActiveFilmReleaseRequest(id) || hasOpenReleaseDrafts(id) || getActivePublishKitBuild(id) || activeDcp(id));
}
const releaseRefs = (usage, id) => [...new Set((usage.index[`video:${id}`] || []).filter(ref => ref.source === 'media-release').map(ref => ref.id))];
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

export async function renderInventory(project, replacementId = null, { earlierOnly = false, proof = null, onlyId = null } = {}) {
  const history = await readHistorySnapshot();
  const filmRetention = filmRetentionFor(project, replacementId, earlierOnly, proof);
  if (earlierOnly && !filmRetention) throw new ServerError('Only managed full-film renders can be retired here.', { status: 409, code: 'CONFLICT' });
  const owned = history.filter(row => row.timelineProjectId === project.id);
  const latest = filmRetention ? keepLatestByFormat(retentionHistory(history, project, proof)) : null;
  const exports = owned.filter(row => row.id !== replacementId && (!onlyId || row.id === onlyId));
  const rows = [];
  if (exports.length) {
    const { listJobs } = await import('../mediaJobQueue/state.js');
    const [localId, collections, reviews] = await Promise.all([getInstanceId(), listCollections(), listExportReviews()]);
    const usage = await readUsage();
    const incomplete = isFileBackend() || usage.unreadFilmTitles.length || usage.unreadableTitles.length;
    const { isExportReviewActive } = await import('../exportReview/exportReviewActivity.js');
    const replacements = new Map();
    if (filmRetention) for (const [format, candidate] of latest) {
      // inputStamp is recorded only for verified managed exports. A preview
      // never makes an unverified/absent replacement eligible.
      if (replacementId && candidate.id !== replacementId) continue;
      const path = candidate.filename && basename(candidate.filename) === candidate.filename && safeUnder(PATHS.videos, candidate.filename);
      const info = path && await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      const replacementOwner = proof?.entry.id === candidate.id ? proof.project : project;
      const verified = proof?.entry.id === candidate.id ? sha256Text(JSON.stringify(proof.entry)) === sha256Text(JSON.stringify(candidate)) : !!candidate.inputStamp;
      if (info?.isFile() && info.size > 0 && verified && candidate.timelineCutHash === timelineCutHash(replacementOwner)
        && candidate.originInstanceId === localId && localId && localId !== UNKNOWN_INSTANCE_ID && !candidate.suppliedByInstanceId
        && candidate.modelId === 'timeline' && !candidate.pendingDelete && !candidate.upscaledFrom
        && candidate.filename.startsWith(`timeline-${replacementOwner.id.slice(0, 8)}-`) && candidate.filename.endsWith('.mp4')) {
        const file = await verifiedFilmExport(candidate);
        if (sameFilmFile(filmFileIdentity(info), file)) replacements.set(format, {
          id: candidate.id, filename: candidate.filename, identity: sha256Text(JSON.stringify(candidate)), file,
        });
      }
    }
    const active = JSON.stringify([...listJobs({ status: 'running' }), ...listJobs({ status: 'queued' })]);
    for (const entry of exports) {
      const { id, filename, thumbnail } = entry;
      const path = filename && basename(filename) === filename && safeUnder(PATHS.videos, filename);
      const info = path && await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      let reason = null;
      // An explicit slot replacement may change aspect ratio. It authorizes
      // only the exact previous binding, never another unbound native format.
      const priorSlot = proof && proof.previousRenderId === id && proof.entry.id !== id
        && nativeFormatOf(entry) && nativeFormatOf(entry) !== nativeFormatOf(proof.entry);
      const replacement = replacements.get(priorSlot ? nativeFormatOf(proof.entry) : nativeFormatOf(entry));
      if (typeof id !== 'string' || !id || !info?.isFile() || entry.modelId !== 'timeline' || entry.upscaledFrom || entry.pendingDelete
        || !localId || localId === UNKNOWN_INSTANCE_ID || entry.originInstanceId !== localId || entry.suppliedByInstanceId
        || !filename.startsWith(`timeline-${project.id.slice(0, 8)}-`) || !filename.endsWith('.mp4')
        || (thumbnail && thumbnail !== `${id}.jpg`)) reason = 'Unverified file or owner';
      else if (incomplete) reason = 'Incomplete reference check';
      else if (project.keptRenders?.includes(id)) reason = 'Kept master';
      else if (proof && ownedNativeFilm(project, proof) && project.id !== proof.project.id && !proof.priorNativeIds.has(id)) reason = 'Independent native edit';
      else if (filmRetention && !priorSlot && latest.get(nativeFormatOf(entry))?.id === id) reason = 'Latest render for this format';
      else if (filmRetention && !replacement) reason = 'No verified replacement for this format';
      else if (isExportReviewActive(id) || reviews.some(review => review.historyId === id && (
        !filmRetention || !Array.isArray(review.items) || summarizeReview(review).unresolved.length > 0))) reason = filmRetention ? 'Active or unfinished export review' : 'Export review';
      else if (active.includes(id) || active.includes(filename) || (filmRetention && releaseRefs(usage, id).some(ref => active.includes(ref)))) reason = 'Active job';
      else if (filmRetention && await pendingReleaseWork([`mp-${id}`, ...releaseRefs(usage, id)])) reason = 'Active publishing work';
      else if (shared(history, entry)) reason = 'Shared media';
      else if (filmRetention && keys(entry).some(key => usage.candidates?.[key]?.length)) reason = 'Saved source or take';
      else if (collections.some(c => c.id !== collectionId(project) && (c.coverKey === `video:${id}`
        || c.items?.some(item => item.kind === 'video' && item.ref === id)))) reason = 'Saved in another collection';
      else {
        await assertMediaKeysDeletable(keys(entry), { ignoreHistoricalFilmRenders: filmRetention }).catch(error => {
          if (error.code !== 'MEDIA_IN_USE') throw error;
          reason = error.context?.usages?.some(u => u.source === 'media-release') ? 'Saved release' : 'In use or unavailable';
        });
      }
      rows.push({ id, filename, identity: sha256Text(JSON.stringify(entry)), bytes: info?.size ?? 0, modified: info?.mtimeMs, reason, ...(filmRetention && { file: filmFileIdentity(info), replacement: replacement ?? null, ...(priorSlot && { priorSlot: true }) }) });
    }
  }
  return { rows, preview: sha256Text(JSON.stringify([project.id, project.updatedAt, rows])) };
}

// Called under the project writer. If a delete fails the edit remains, so a fresh preview can retry it.
export async function retireRenders(project, { preview, replacementId, earlierOnly = false, proof = null }) {
  const filmRetention = filmRetentionFor(project, replacementId, earlierOnly, proof);
  const { rows, preview: current } = await renderInventory(project, replacementId, { earlierOnly, proof });
  if (!replacementId && (!preview || current !== preview)) throw conflict();
  const { deleteHistoryItem } = await import('../videoGen/historyOps.js');
  const { withReleaseWrite } = await import('../mediaPublish/releaseWrite.js');
  const { withExportReviewRetirement } = await import('../exportReview/exportReviewActivity.js');
  for (const row of rows) {
    if (row.reason) continue;
    // Include every referencing release's stable id, not only mp-<original
    // render>. Adoption can keep a different id for the same Film.
    const references = filmRetention ? releaseRefs(await readUsage(), row.id) : [];
    const locks = [...new Set([`mp-${row.id}`, ...references, ...(proof ? [proof.releaseId] : [])])].sort();
    const locked = (index, action) => index < locks.length ? withReleaseWrite(locks[index], () => locked(index + 1, action)) : action();
    await locked(0, () => withExportReviewRetirement(row.id, async () => {
      if (filmRetention && await pendingReleaseWork(locks)) throw conflict();
      if (filmRetention) {
        if (proof && !await proof.revalidate()) throw conflict();
        const fresh = await renderInventory(project, replacementId, { earlierOnly, proof, onlyId: row.id });
        const found = fresh.rows.find(candidate => candidate.id === row.id);
        if (!found || found.reason || found.identity !== row.identity || !sameFilmFile(found.file, row.file)
          || found.priorSlot !== row.priorSlot || JSON.stringify(found.replacement) !== JSON.stringify(row.replacement)) throw conflict();
        if (releaseRefs(await readUsage(), row.id).some(id => !locks.includes(id))) throw conflict();
      }
      await assertMediaKeysDeletable(keys(row), { ignoreHistoricalFilmRenders: filmRetention });
      const result = await deleteHistoryItem(row.id, { forgetInMusicVideos: !filmRetention, onlyIf: (entry, history) => {
        if (entry.timelineProjectId !== project.id || entry.filename !== row.filename || entry.pendingDelete) return false;
        if (shared(history, entry) || sha256Text(JSON.stringify(entry)) !== row.identity) return false;
        if (filmRetention) {
          const candidate = row.priorSlot && proof?.previousRenderId === entry.id
            ? keepLatestByFormat(retentionHistory(history, project, proof)).get(nativeFormatOf(proof.entry))
            : keepLatestByFormat(retentionHistory(history, project, proof)).get(nativeFormatOf(entry));
          if (candidate?.id !== row.replacement?.id || candidate.id === entry.id || sha256Text(JSON.stringify(candidate)) !== row.replacement.identity) return false;
          // Inside the history writer, also fence both actual files. A manually
          // removed/replaced MP4 cannot be evidence for retiring another.
          const unchanged = (file, expected) => {
            const path = safeUnder(PATHS.videos, file);
            const info = path && lstatSync(path, { throwIfNoEntry: false });
            return sameFilmFile(filmFileIdentity(info), expected);
          };
          return unchanged(row.filename, row.file) && unchanged(candidate.filename, row.replacement.file);
        }
        return !replacementId || latestTimelineRenders(history).get(project.id)?.id === replacementId;
      } });
      if (!result.ok) throw conflict();
    }));
    await bulkUpdateCollectionItems(collectionId(project), { remove: [`video:${row.id}`] }).catch(error => {
      if (error.status !== 404) throw error;
    });
  }
}
