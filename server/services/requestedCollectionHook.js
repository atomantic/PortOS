/**
 * Requested-collection hook: an Image Gen / Video Gen request that carries
 * `collectionName` has its finished render filed into the collection of that
 * name, created on first use. The name rides on the job params so queued,
 * hosted and peer-lane renders all file on completion, not just the one that
 * happened to be dispatched synchronously (`fileIntoRequestedCollection` covers
 * the synchronous image lanes that never emit a queue completion).
 *
 * Best-effort bookkeeping: a failure is logged, never thrown, so a collection
 * problem can't fail a render the user already paid for. Filing is idempotent.
 * Calls for the same name serialize on the lower-cased name so two renders that
 * finish together can't both create the "same" collection (the name-first
 * provisioner does not serialize by name itself).
 */

import { mediaJobEvents } from './mediaJobQueue/index.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { createKeyCachedQueue } from '../lib/createKeyCachedQueue.js';
import { trimToClause } from '../lib/textUtils.js';
import { findOrCreateAvatarCollection, findOrCreateCollectionByName, findOrCreateResearchCollection, addItem, ERR_DUPLICATE } from './mediaCollections.js';
import { emitToOperators } from './socketIo.js';

const serialize = createKeyCachedQueue();
const inFlight = new Set();
let completedHandler = null;

const requestedTarget = (job) => {
  if (job?.kind !== 'image' && job?.kind !== 'video') return null;
  const research = job.params?.mindResearch === true;
  const name = research ? 'Research' : job.params?.collectionName;
  if (typeof name !== 'string' || !name.trim()) return null;
  const ref = job.kind === 'image' ? job.result?.filename
    : (job.result?.generationId || (!research || job.result?.filename ? job.id : null));
  if (typeof ref !== 'string' || !ref) return null;
  return { name: name.trim(), item: { kind: job.kind, ref }, research };
};

/** File one asset into the named collection, creating it if needed. Idempotent. */
export const fileIntoRequestedCollection = (name, item) => serialize.admitted(name.trim().toLowerCase(), withBackupAssetPublication, async () => {
  // Image renders explicitly filed as Avatars use the shared fixed bucket, not
  // an unrelated same-named collection, including when the UI is closed.
  const isAvatar = item.kind === 'image' && name.trim().toLowerCase() === 'avatars';
  const collection = await (isAvatar ? findOrCreateAvatarCollection() : findOrCreateCollectionByName({ name }));
  await addCollectionItemOnce(collection.id, item);
  if (isAvatar) emitToOperators('voice:avatar:library:changed');
  return collection.id;
});

async function addCollectionItemOnce(collectionId, item) {
  await addItem(collectionId, item).catch((err) => {
    if (err?.code !== ERR_DUPLICATE) throw err;
  });
}

const SKETCH_TITLE_MAX = 90;

/** File one finished Mind draft in Research and put it in the Ideas feed, where the user looks at it and rates it. */
async function fileMindResearchRender(item, { prompt, creativeSketch }) {
  await findOrCreateResearchCollection()
    .then(({ id }) => addCollectionItemOnce(id, item))
    .catch((err) => console.error(`❌ Research collection filing failed: ${err?.message || err}`));
  // A creative-play sketch is in the feed since the Mind thought of it; its own hook gives it this media.
  if (creativeSketch) return;
  const { insertFinishedSketches } = await import('./creativeSketches/store.js');
  await insertFinishedSketches([{
    kind: item.kind === 'video' ? 'clip' : 'image', source: 'mind', mediaKey: `${item.kind}:${item.ref}`,
    title: trimToClause(prompt, SKETCH_TITLE_MAX) || 'An idea from the Mind', request: { premise: prompt ?? '' },
  }]);
}

export function initRequestedCollectionHook() {
  if (completedHandler) return;
  completedHandler = (job) => {
    const target = requestedTarget(job);
    if (!target) return;
    const handled = (target.research
      ? serialize.admitted('research', withBackupAssetPublication, () => fileMindResearchRender(target.item, job.params))
      : fileIntoRequestedCollection(target.name, target.item))
      .catch((err) => console.error(`❌ requested-collection hook failed for "${target.name}": ${err?.message || err}`));
    inFlight.add(handled);
    handled.finally(() => inFlight.delete(handled));
  };
  mediaJobEvents.on('completed', completedHandler);
  console.log('🗂️ Requested collection hook initialized');
}

export const __testing = {
  reset() {
    if (completedHandler) mediaJobEvents.off('completed', completedHandler);
    completedHandler = null;
    serialize.clear();
  },
  async drain() {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  },
};
