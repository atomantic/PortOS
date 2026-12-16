/** Run a single cancellable archive sync, resuming from media already stored on disk. */
import { ServerError } from '../../lib/errorHandler.js';
import { trackDetachedWrite } from '../../lib/fileWriteQueue.js';
import { exportFootageManifest, mergeFootageCatalog, readFootage } from './catalog.js';
import { browsePublicFootage, fetchPublicFootageIndex, storeSourceAsset } from './pullSource.js';

let running;
let state = null;
const DISCOVERY_BATCH_LIMIT = 100;
export const getFootageSync = () => state;
const conflict = () => new ServerError('An archive sync is already running.', { status: 409, code: 'FOOTAGE_SYNC_ACTIVE' });

export function assertFootageSyncIdle() {
  if (running) throw conflict();
}

export function cancelFootageSync() {
  running?.abort();
  return state;
}

async function discover(signal, update) {
  const index = await fetchPublicFootageIndex(signal);
  const shots = await mergeFootageCatalog(index.shots, index.reportedCount);
  const known = new Set(shots.filter(shot => shot.sourceIndexed).map(shot => shot.id));
  const initialCount = known.size;
  let pending = [];
  async function checkpoint() {
    if (!pending.length) return;
    await mergeFootageCatalog(pending, index.reportedCount);
    pending = [];
  }
  update({ total: index.reportedCount, done: known.size });
  try {
    for (let batch = 0; batch < DISCOVERY_BATCH_LIMIT && known.size < index.reportedCount; batch++) {
      signal.throwIfAborted();
      const results = await browsePublicFootage(index.reportedCount, signal);
      for (const entry of results) {
        if (known.has(entry.id)) continue;
        known.add(entry.id);
        pending.push(entry);
      }
      if (batch % 5 === 4) await checkpoint();
      update({ done: known.size, saved: known.size - initialCount });
      if (!results.length) break;
    }
  } finally {
    await checkpoint();
  }
}

export function startFootageSync({ kind, id }, publish) {
  assertFootageSyncIdle();
  const controller = new AbortController();
  const { signal } = controller;
  running = controller;
  function update(patch) {
    state = { ...state, ...patch };
    publish?.(state);
  }
  const phase = ['catalog', 'discover', 'posters'].includes(kind) ? kind : 'videos';
  state = { kind, id, status: 'running', phase, total: 0, done: 0, saved: 0, missing: 0, rights: 0 };
  const initial = state;
  trackDetachedWrite(Promise.resolve().then(async () => {
    update({});
    let shots;
    if (kind === 'catalog') {
      const index = await fetchPublicFootageIndex(signal);
      signal.throwIfAborted();
      shots = await mergeFootageCatalog(index.shots, index.reportedCount);
    } else {
      shots = kind === 'video' ? [await readFootage(id)] : (await exportFootageManifest()).shots;
    }
    const posters = kind === 'catalog' || kind === 'posters';
    if (kind === 'discover') {
      await discover(signal, update);
      running = null;
      update({ status: signal.aborted ? 'stopped' : 'complete' });
      return;
    }
    update({ phase: posters ? 'posters' : 'videos', total: shots.length });
    for (const { id: shotId } of shots) {
      signal.throwIfAborted();
      let outcome;
      try {
        outcome = await storeSourceAsset(shotId, posters ? 'poster' : 'video', signal);
        if (kind === 'video' && (outcome === 'saved' || outcome === 'existing')) {
          // A thumbnail outage must not turn a completed single download into failure.
          await storeSourceAsset(shotId, 'poster', signal).catch(() => null);
        }
      } catch (error) {
        if (error.status !== 404 || kind === 'video') throw error;
        outcome = 'missing';
      }
      update({ done: state.done + 1, saved: state.saved + Number(outcome === 'saved'),
        missing: state.missing + Number(outcome === 'missing'), rights: state.rights + Number(outcome === 'rights') });
    }
    running = null;
    update({ status: signal.aborted ? 'stopped' : 'complete' });
  }).catch(error => {
    running = null;
    update(signal.aborted ? { status: 'stopped' } : {
      status: 'failed',
      error: error instanceof ServerError ? error.message : 'Could not finish archive sync. Already stored files were kept.',
    });
  }));
  return initial;
}
