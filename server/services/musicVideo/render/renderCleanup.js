/**
 * Retire regenerable renders without touching source takes or the cutting-room floor.
 *
 * Storage: `file-primary` (`data/videos/.music-video-render-cleanup.json`) —
 * machine-local, never federated. A v1 recovery journal of retired final-render
 * history records pending byte removal: written before the index/history change,
 * retried on the next cleanup or final render, backed up beside its videos.
 * Unknown/malformed versions fail closed; created only on retirement and removed
 * when empty, so no seed or migration.
 */
import { unlink, stat, lstat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { PATHS, atomicWrite, readJSONFile } from '../../../lib/fileUtils.js';
import { join, basename } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';
import { safeUnder } from '../../../lib/ffmpeg.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../../lib/backupSnapshotBoundary.js';
import { listProjects, withProjectMediaMutation } from '../projects/projects.js';
import { requireProject } from '../requireProject.js';
import { withRenderCleanupReservation } from './renderCleanupActivity.js';
export { assertRenderCleanupIdle } from './renderCleanupActivity.js';
import { musicVideoEvents } from '../events.js';
import { SEEKED_FINAL_MODEL_IDS } from '../seekedRenderers.js';
import { loadHistory, mutateVideoHistory, HISTORY_UNCHANGED } from '../../videoGen/history.js';

// Filesystem recovery metadata is local to these generated videos, never federated.
const JOURNAL = join(PATHS.videos, '.music-video-render-cleanup.json');
const cleanupWrites = createFileWriteQueue();
async function readPending() {
  const journal = await readJSONFile(JOURNAL, { version: 1, entries: [] }, { strict: true });
  if (journal?.version !== 1 || !Array.isArray(journal.entries)
    || journal.entries.some(entry => !entry || typeof entry.id !== 'string' || typeof entry.filename !== 'string')) {
    throw new ServerError('Render cleanup recovery metadata is unreadable', { status: 409, code: 'RENDER_CLEANUP_JOURNAL_INVALID' });
  }
  return journal.entries;
}
const savePending = pending => pending.length
  ? atomicWrite(JOURNAL, { version: 1, entries: pending }) : remove(JOURNAL);
const retirementEntries = (history, pending) => {
  const pendingIds = new Set(pending.map(entry => entry.id));
  // Never collapse conflicting journal rows or replace their recovery evidence.
  return [...pending, ...history.filter(entry => !pendingIds.has(entry.id))];
};
export const FINAL_MODELS = new Set(['music-video', ...SEEKED_FINAL_MODEL_IDS]);
// An upload adopted as the project final is tagged here; shot clips keep their own model ids.
const isFinalRender = (entry) => FINAL_MODELS.has(entry.modelId) || entry.source === 'upload';
const identityConflict = (entry, history, pending) => {
  // Also refuse filename aliases on the supported case-insensitive filesystems.
  const sharesIdentity = other => other.id === entry.id || other.filename?.toLowerCase() === entry.filename?.toLowerCase();
  const rows = history.filter(sharesIdentity);
  const journal = pending.filter(sharesIdentity);
  return rows.length > 1 || journal.length > 1 || [...rows, ...journal].some(other => !isDeepStrictEqual(entry, other));
};

async function upscaleFileReason(entry) {
  const path = safeUnder(PATHS.videos, entry.filename);
  if (!entry.id || !FINAL_MODELS.has(entry.modelId) || typeof entry.upscaledFrom !== 'string' || !path) return 'Upscale ownership or filename is uncertain';
  const info = await lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return 'Upscaled video file is missing';
  if (!info.isFile() || !info.size) return 'Upscaled video is not a nonempty regular file';
  return null;
}

// Records walked, and projects read, between event-loop turns.
const OWNER_BATCH = 10;
// Adds to `found` each of `ids` a record names, including legacy and nested places (takes, proof, kits, clone provenance).
const collectReferences = (value, ids, found) => {
  if (typeof value === 'string') {
    if (ids.has(value)) found.add(value);
    const path = /^https?:\/\//.test(value) && URL.canParse(value) ? new URL(value).pathname : value.split(/[?#]/, 1)[0];
    if (ids.has(path)) found.add(path);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) collectReferences(child, ids, found);
  }
};
async function walkInTurns(records, visit) {
  for (let start = 0; start < records.length; start += OWNER_BATCH) {
    records.slice(start, start + OWNER_BATCH).forEach(visit);
    await nextTurn();
  }
}
const size = async path => path ? stat(path).then(info => info.size, error => {
  if (error.code === 'ENOENT') return null;
  throw error;
}) : null;
const remove = async path => {
  if (!path) return;
  await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
};
async function unfileRetiredFinals(projectId, ids) {
  if (!ids.length) return;
  const { bulkUpdateCollectionItems, musicVideoCollectionId } = await import('../../mediaCollections.js');
  await bulkUpdateCollectionItems(musicVideoCollectionId(projectId), { remove: ids.map(id => `video:${id}`) }).catch(error => {
    if (error?.code === 'NOT_FOUND' || error?.status === 404) return;
    console.error(`❌ Music-video render cleanup could not unfile retired finals for ${projectId.slice(0, 8)}: ${error.message}`);
  });
}

const renderFiles = entry => [safeUnder(PATHS.videos, entry.filename),
  safeUnder(PATHS.videoThumbnails, entry.thumbnail),
  safeUnder(PATHS.videoThumbnails, entry.filename?.replace(/\.mp4$/, '-proof.png')),
  ...Array.from({ length: 9 }, (_, i) => safeUnder(PATHS.videoThumbnails, `${entry.id}-f${i + 1}.jpg`)),
].filter(Boolean);

async function finalFileInventory(entry) {
  const videoPath = safeUnder(PATHS.videos, entry.filename);
  const [videoBytes, ...otherBytes] = await Promise.all([
    size(videoPath), ...renderFiles(entry).filter(path => path !== videoPath).map(size),
  ]);
  return {
    bytes: otherBytes.reduce((sum, value) => sum + (value ?? 0), videoBytes ?? 0),
    videoStatus: !videoPath ? 'invalid' : videoBytes === null ? 'missing' : 'present',
  };
}

async function inspectFinalFiles(project, history, pending) {
  const current = history.find(entry => entry.id === project.renderHistoryId);
  const hasCurrent = current && await size(safeUnder(PATHS.videos, current.filename)) > 0;
  const pendingIds = new Set(pending.map(entry => entry.id));
  const files = new Map();
  for (const entry of retirementEntries(history, pending)) {
    if (entry.musicVideoProjectId !== project.id || files.has(entry.id)) continue;
    if (entry.upscaledFrom ? !pendingIds.has(entry.id) : !isFinalRender(entry) || entry.id === project.renderHistoryId) continue;
    files.set(entry.id, { entry, inventory: await finalFileInventory(entry),
      ...(entry.upscaledFrom && { upscaleReason: await upscaleFileReason(entry) }) });
  }
  return { current, hasCurrent, files };
}

// Every other kind of record that names a video, such as a post draft, a film take or a storyboard. Music videos are read here.
const isUsedElsewhere = async (entry) => {
  const { assertMediaDeletable } = await import('../../mediaUsage.js');
  return assertMediaDeletable(`video:${entry.id}`, { ignoreSources: ['music-video'] }).then(() => false, (error) => {
    if (error.code === 'MEDIA_IN_USE') return true;
    throw error;
  });
};

// The newest master final other than the current one (history is newest-first). Journaled retirements are
// already decided, and festival variants are not masters, so neither ever holds the slot.
function previousFinalId(project, history, pending, files) {
  const pendingIds = new Set(pending.map(entry => entry.id));
  return history.find(entry => entry.musicVideoProjectId === project.id && isFinalRender(entry)
    && !entry.upscaledFrom && !entry.festivalVariantId && entry.id !== project.renderHistoryId && !pendingIds.has(entry.id)
    && files.get(entry.id)?.inventory.videoStatus === 'present')?.id ?? null;
}

async function finalInventory(project, history, pending, observed, boardOwners = null, loomOwners = null, { includePrevious = true } = {}) {
  const projectId = project.id;
  const [{ listCollections, musicVideoCollectionId }, timeline, director, { listBoards }, { isPublishKitBuildActive }, { isDcpActive }, { listJobs }, looms] = await Promise.all([
    import('../../mediaCollections.js'), import('../../videoTimeline/local.js'), import('../../creativeDirector/local.js'),
    import('../../moodBoard/db.js'),
    import('../publishKit.js'), import('../dcp.js'), import('../../mediaJobQueue/index.js'),
    import('../../fableLoom/store.js'),
  ]);
  // One group per kind of owner record. Read only when a candidate reaches the reference check.
  const loadOwners = async () => {
    // Completed run receipts describe history, rather than a live media dependency.
    const projects = (await listProjects({ stored: true, batchSize: OWNER_BATCH })).map(({ productionRuns, autonomousRun, ...record }) => ({
      ...record, productionRuns: productionRuns?.filter(run => run.status !== 'completed'),
      autonomousRun: autonomousRun?.status === 'completed' ? null : autonomousRun,
    }));
    const { listCutEdits } = await import('../cuts/cutStore.js');
    // The project's own collection is filled by the render itself, so membership there is not a keep.
    // A deleted project's leftover auto collection is the same kind of filing, not a user keep.
    const ownCollectionId = musicVideoCollectionId(projectId);
    const liveMusicVideoCollections = new Set(projects.map(record => musicVideoCollectionId(record.id)));
    const collections = (await listCollections()).filter(collection => collection.id !== ownCollectionId
      && !(String(collection.id).startsWith('mvc-') && !liveMusicVideoCollections.has(collection.id)));
    return [projects, (await listCutEdits()).map(({ data }) => data), listJobs().filter(job => ['queued', 'running'].includes(job.status)),
      ...(await Promise.all([collections, timeline.listProjects(), director.listProjects(), boardOwners ?? listBoards(),
        loomOwners ?? looms.listRaw().then(records => records.filter(record => record?.deleted !== true))]))];
  };
  // Searches the history, journal and owner records once for every candidate together, and returns
  // the ids of the candidates they name. A candidate's own row does not count.
  const namedCandidates = async (candidates) => {
    const named = new Set();
    if (!candidates.length) return named;
    const wanted = new Set(candidates.flatMap(({ ids }) => [...ids]));
    const rowsNaming = new Map();
    await walkInTurns([...history, ...pending], row => {
      const found = new Set();
      collectReferences(row, wanted, found);
      for (const identity of found) {
        if (!rowsNaming.has(identity)) rowsNaming.set(identity, new Set());
        rowsNaming.get(identity).add(row.id);
      }
    });
    const namedByAnotherRow = ({ entry, ids }) => [...ids].some(identity => {
      const rows = rowsNaming.get(identity);
      return rows && (rows.size > 1 || !rows.has(entry.id));
    });
    const unnamed = candidates.filter(candidate => !namedByAnotherRow(candidate));
    const found = new Set();
    if (unnamed.length) {
      for (const group of await loadOwners()) await walkInTurns(group, owner => collectReferences(owner, wanted, found));
    }
    for (const candidate of candidates) {
      if (!unnamed.includes(candidate) || [...candidate.ids].some(identity => found.has(identity))) named.add(candidate.entry.id);
    }
    return named;
  };
  const kitActive = isPublishKitBuildActive(projectId) || isDcpActive(projectId);
  const current = history.find(entry => entry.id === project.renderHistoryId);
  const hasCurrent = observed.hasCurrent && isDeepStrictEqual(current, observed.current);
  const finals = [];
  const pendingIds = new Set(pending.map(entry => entry.id));
  const previousId = previousFinalId(project, history, pending, observed.files);
  // Finals no rule below decides; their references are searched for together afterwards.
  const candidates = [];
  for (const entry of retirementEntries(history, pending)) {
    // One status per identity; conflicting journal rows remain intact on disk.
    if (finals.some(other => other.id === entry.id)) continue;
    const file = observed.files.get(entry.id);
    if (!file || !isDeepStrictEqual(entry, file.entry)) continue;
    // Upscales are independent deliverables, even when they inherit their
    // source master's music-video tags. They are not obsolete final renders.
    if (entry.upscaledFrom) {
      if (pendingIds.has(entry.id) && entry.musicVideoProjectId === projectId) {
        const reason = identityConflict(entry, history, pending) ? 'Conflicting history or cleanup journal ID or filename' : file.upscaleReason;
        finals.push({ id: entry.id, pending: true, filename: entry.filename, createdAt: entry.createdAt, ...file.inventory, recoverable: !reason, reason: reason || 'Upscaled deliverable retained; ready to restore to video history' });
      }
      continue;
    }
    // Only the full-render pipeline owns this tag. Source clips use musicVideo.projectId.
    if (entry.musicVideoProjectId !== projectId || !isFinalRender(entry) || entry.id === project.renderHistoryId) continue;
    const ids = new Set([entry.id, `video:${entry.filename}`]);
    for (const path of renderFiles(entry)) {
      const name = basename(path);
      const base = path === safeUnder(PATHS.videos, entry.filename) ? '/data/videos' : '/data/video-thumbnails';
      for (const identity of [name, path, `${base}/${name}`, `${base}/${encodeURIComponent(name)}`]) ids.add(identity);
    }
    const fileInventory = file.inventory;
    const decided = identityConflict(entry, history, pending) ? 'Conflicting history or cleanup journal ID or filename'
      : fileInventory.videoStatus === 'invalid' ? 'Invalid render filename' : !hasCurrent ? 'No completed replacement'
        : kitActive ? 'In use by a publishing-kit or cinema-package build' : null;
    const final = { id: entry.id, pending: pendingIds.has(entry.id), filename: entry.filename, createdAt: entry.createdAt, ...fileInventory, reason: decided,
      ...(entry.id === previousId && { previous: true }) };
    finals.push(final);
    if (!decided) candidates.push({ entry, ids, final });
  }
  const named = await namedCandidates(candidates);
  for (const { entry, final } of candidates) {
    final.reason = named.has(entry.id) || await isUsedElsewhere(entry) ? 'Referenced by saved media or production records'
      : entry.id === previousId && !includePrevious ? 'Previous final kept so you can switch back to it' : null;
  }
  return finals;
}

// A project deleted mid-cleanup leaves nothing to retire: a handled degraded state, not a failure.
// Only requireProject's own 404 is absorbed; any other error still rejects.
const liveProject = projectId => requireProject(projectId).catch(error => {
  if (error?.status === 404 && error.code === 'NOT_FOUND') {
    console.log(`⏭️ Music-video superseded render cleanup skipped: project ${projectId} no longer exists`);
    return null;
  }
  throw error;
});

/** Called only after the replacement has been published. Failed writes keep old renders. Older finals, including the previous one, are retired unless `includePrevious` is false. */
export async function cleanupSupersededFinals(projectId, { replacementId = null, reserved = false, includePrevious = true } = {}) {
  // One writer owns the shared journal across history commits and file retirement.
  const retire = () => cleanupWrites(() => withBackupAssetPublication(async () => {
    const [project, snapshot, journal] = await Promise.all([liveProject(projectId), loadHistory(), readPending()]);
    if (!project || (replacementId && project.renderHistoryId !== replacementId)) return 0;
    const observed = await inspectFinalFiles(project, snapshot, journal);
    const { withBoardMediaReferences } = await import('../../moodBoard/db.js');
    const { withLoomMediaReferences } = await import('../../fableLoom/store.js');
    let pending = journal;
    let retiring = [];
    let recovering = [];
    let retainedFiles;
    let removed = 0;
    try {
      await withProjectMediaMutation(() => withBoardMediaReferences(boardOwners => withLoomMediaReferences(loomOwners =>
        mutateVideoHistory(async history => {
          const latest = await liveProject(projectId);
          if (!latest || !isDeepStrictEqual(project, latest)) return HISTORY_UNCHANGED;
          const entries = retirementEntries(history, pending);
          const finals = await finalInventory(project, history, pending, observed, boardOwners, loomOwners, { includePrevious });
          const recoverable = new Set(finals.filter(entry => entry.recoverable).map(entry => entry.id));
          recovering = pending.filter(entry => recoverable.has(entry.id));
          const restored = recovering.filter(entry => !history.some(other => other.id === entry.id));
          const eligible = new Set(finals.filter(entry => !entry.reason).map(entry => entry.id));
          retiring = entries.filter(entry => eligible.has(entry.id));
          if (!retiring.length) return restored.length ? [...restored, ...history] : HISTORY_UNCHANGED;
          retainedFiles = new Set(entries.filter(entry => !eligible.has(entry.id)).flatMap(renderFiles));
          for (const entry of retiring) {
            if (!safeUnder(PATHS.videos, entry.filename)) throw new ServerError('Invalid render filename', { status: 409, code: 'INVALID_VIDEO_PATH' });
            if (!pending.includes(entry)) pending.push(entry);
          }
          // Recovery evidence precedes every index/history/byte mutation. The
          // history stops advertising a render before any of its bytes disappear.
          await savePending(pending);
          const { unindexVideo } = await import('../../mediaAssetIndex/index.js');
          for (const entry of retiring) await unindexVideo(entry.id, { strict: true });
          return [...restored, ...history.filter(entry => !eligible.has(entry.id))];
        }))));
      // The resolved history publication retires the identity before removing
      // bytes. The journal still owns all removals until they settle.
      pending = pending.filter(entry => !recovering.includes(entry));
      if (!retiring.length && !recovering.length) return 0;
      try {
        for (const entry of retiring) {
          for (const path of renderFiles(entry)) if (!retainedFiles.has(path)) await remove(path);
          pending = pending.filter(other => other !== entry);
          removed += 1;
        }
        await unfileRetiredFinals(projectId, retiring.map(entry => entry.id));
      } finally {
        await savePending(pending);
      }
      return removed;
    } finally {
      if (retiring.length || recovering.length) musicVideoEvents.emit('render-cleanup', { projectId });
    }
  }));
  return reserved ? retire() : withRenderCleanupReservation(projectId, retire);
}

export async function getRenderCleanup(projectId, options) {
  const [project, history, pending] = await Promise.all([requireProject(projectId), loadHistory(), readPending()]);
  const observed = await inspectFinalFiles(project, history, pending);
  const finals = await finalInventory(project, history, pending, observed);
  const { getSegmentCleanup } = await import('./shotSegmentCleanup.js');
  return { finals, segments: await getSegmentCleanup(projectId, options) };
}

/** A leftover earlier final, or null: `{ id, createdAt }` for the "Use previous final" control. A cheap read, without the ownership scan. */
export async function getPreviousFinal(projectId) {
  const [project, history, pending] = await Promise.all([requireProject(projectId), loadHistory(), readPending()]);
  const { files } = await inspectFinalFiles(project, history, pending);
  const id = previousFinalId(project, history, pending, files);
  const entry = history.find(item => item.id === id);
  return entry ? { id, createdAt: entry.createdAt ?? null } : null;
}

export async function cleanupRenders(projectId, { unusedLooks = false, previousFinal = true } = {}, options) {
  return withRenderCleanupReservation(projectId, async () => {
    const { isProjectRenderActive } = await import('./renderActivityState.js');
    const { cleanupShotSegments } = await import('./shotSegmentCleanup.js');
    const { assertSegmentCleanupIdle } = await import('./shotSegmentActivity.js');
    if (isProjectRenderActive(projectId)) throw new ServerError('Wait for the final render to finish before cleanup.', { status: 409, code: 'RENDER_IN_PROGRESS' });
    assertSegmentCleanupIdle(projectId);
    await cleanupSupersededFinals(projectId, { reserved: true, includePrevious: previousFinal !== false });
    await cleanupShotSegments(projectId, { unusedLooks, reserved: true }, options);
    musicVideoEvents.emit('render-cleanup', { projectId });
    return getRenderCleanup(projectId, options);
  });
}
