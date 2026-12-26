/** Background, serial analysis of missing gallery prompts for a saved collection. */
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { hasMediaPrompt } from '../../lib/mediaPromptPresence.js';
import { getCollection, itemKey } from './collectionStore.js';
import { collectionVideoRefToFilename } from '../collectionVideoFiles.js';
import { assertGalleryFilename, readImageSidecar, updateImagePrompt } from '../imageGen/localGallery.js';
import { getHistoryItem, loadHistory } from '../videoGen/history.js';
import { updateHistoryItemPrompt } from '../videoGen/historyOps.js';
import { pruneFinishedJobs, retainFinishedJob } from '../moodBoard/jobRetention.js';

const jobs = new Map();
const inTurn = createFileWriteQueue();
const providerErrors = new Set([
  'SPLASH_VISION_DISABLED', 'SPLASH_MODEL_MISMATCH', 'NOT_VISION_CAPABLE',
  'PROVIDER_NOT_FOUND', 'PROVIDER_DISABLED', 'MODEL_REQUIRED',
]);

function publish(job) {
  import('../socketIo.js').then(({ emitToOperators }) => emitToOperators('media-collection:analysis', { id: job.collectionId }))
    .catch(err => console.error(`❌ Collection analysis event failed: ${err.message}`));
}

function update(job, patch) {
  Object.assign(job, patch);
  if (job.status !== 'running') retainFinishedJob(jobs, job, job.collectionId);
  publish(job);
}

async function plan(collection) {
  const items = collection.items || [];
  const { resolveMediaLocations } = await import('../peer/peerHostedMedia.js');
  const locations = await resolveMediaLocations(items);
  const history = items.some(item => item.kind === 'video') ? await loadHistory() : [];
  const videos = new Map(history.map(row => [row.id, row]));
  const byFilename = new Map(history.map(row => [row.filename, row]));
  const pending = [];
  let unavailable = 0;
  let existing = 0;
  for (const [index, item] of items.entries()) {
    let record;
    try {
      if (item.kind === 'image') {
        assertGalleryFilename(item.ref);
        record = (await readImageSidecar(item.ref, { strict: true })).metadata;
      } else if (item.kind === 'video') {
        record = videos.get(item.ref) || byFilename.get(collectionVideoRefToFilename(item.ref));
      } else continue;
    } catch {
      unavailable += 1;
      continue;
    }
    if (hasMediaPrompt(record?.prompt)) { existing += 1; continue; }
    if (!record || locations[index]?.location !== 'local' || record.pendingDelete) { unavailable += 1; continue; }
    pending.push({ item, ...(item.kind === 'video' ? { videoId: record.id, filename: record.filename } : { filename: item.ref }) });
  }
  return { pending, existing, unavailable };
}

async function analyze(job, selection) {
  if (job.cancelRequested) {
    update(job, { status: 'cancelled', phase: null, finishedAt: new Date().toISOString() });
    return;
  }
  update(job, { phase: 'preparing' });
  const { pending, existing, unavailable } = await plan(await getCollection(job.collectionId));
  update(job, { phase: 'analyzing', total: pending.length, existing, unavailable });
  const { promptFromMedia } = await import('../mediaPromptFromMedia.js');
  for (const entry of pending) {
    if (job.cancelRequested) break;
    const { item, videoId, filename } = entry;
    let saved = false;
    let skipped = false;
    // If the entire collection is gone, stop instead of reading every item.
    const collection = await getCollection(job.collectionId);
    try {
      // The member may have been removed while the job waited. Read its
      // current metadata again, and compare within the existing write queue
      // after inference so a concurrent manual prompt edit always wins.
      if (!collection.items.some(member => itemKey(member) === itemKey(item))) {
        skipped = true;
      } else {
        const record = item.kind === 'image' ? (await readImageSidecar(filename, { strict: true })).metadata : await getHistoryItem(videoId);
        if (!record || record.pendingDelete || hasMediaPrompt(record.prompt) ||
          (item.kind === 'video' && record.filename !== filename)) {
          skipped = true;
        } else {
          const result = await promptFromMedia({
            ...selection, sourceKind: item.kind, ...(videoId ? { videoId } : { filename }), targets: [item.kind],
          });
          const prompt = item.kind === 'image' ? result.imagePrompt : result.videoPrompt;
          if (!hasMediaPrompt(prompt)) throw new Error('Model returned no prompt');
          // Do not write an item that was removed or whose prompt was filled
          // while the model ran. The metadata writer checks again atomically.
          const latest = await getCollection(job.collectionId);
          if (!latest.items.some(member => itemKey(member) === itemKey(item))) skipped = true;
          else {
            const written = item.kind === 'image'
              ? await updateImagePrompt(filename, prompt, { onlyIfMissing: true })
              : await updateHistoryItemPrompt(videoId, prompt, { onlyIfMissing: true, expectedFilename: filename });
            saved = Boolean(written);
            skipped = !saved;
          }
        }
      }
    } catch (error) {
      if (providerErrors.has(error?.code)) throw error;
      console.warn(`⚠️ Collection prompt analysis failed for ${item.kind}: ${error?.code || 'analysis or save failed'}`);
    }
    update(job, {
      done: job.done + 1, saved: job.saved + Number(saved),
      skipped: job.skipped + Number(skipped), failures: job.failures + Number(!saved && !skipped),
    });
  }
  update(job, { status: job.cancelRequested ? 'cancelled' : 'done', phase: null, finishedAt: new Date().toISOString() });
}

export function getCollectionPromptAnalysis(collectionId) {
  pruneFinishedJobs(jobs);
  const job = jobs.get(collectionId);
  return job ? { ...job } : null;
}

export function startCollectionPromptAnalysis(collectionId, { providerId, model, effort }) {
  pruneFinishedJobs(jobs);
  const existing = jobs.get(collectionId);
  if (existing?.status === 'running') return { ...existing };
  const job = {
    collectionId, providerId, model: model || null, status: 'running', phase: 'queued',
    cancelRequested: false, total: 0, done: 0, existing: 0, unavailable: 0, saved: 0, skipped: 0, failures: 0, error: null,
    startedAt: new Date().toISOString(), finishedAt: null,
  };
  jobs.set(collectionId, job);
  publish(job);
  // Collections may overlap. Use one worker for all collections; the freshest
  // prompt is re-read inside the turn so a shared item does not get analyzed twice.
  void inTurn(() => analyze(job, { providerId, model, effort })).catch(err => {
    console.error(`❌ Collection prompt analysis stopped: ${err?.code || 'analysis failed'}`);
    update(job, { status: 'failed', phase: null, error: providerErrors.has(err?.code) ? err.message : 'Collection analysis stopped. Check the collection and retry.', finishedAt: new Date().toISOString() });
  });
  return { ...job };
}

/** Stop after the current item (an in-flight inference may finish and be saved). */
export function cancelCollectionPromptAnalysis(collectionId) {
  const job = jobs.get(collectionId);
  if (job?.status !== 'running') return job ? { ...job } : null;
  update(job, { cancelRequested: true });
  return { ...job };
}
