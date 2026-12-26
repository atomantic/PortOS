/**
 *   GET    /api/media/collections                  → row[]              (rows without `items`; `?view=full`
 *                                                                       returns Collection[]; `?limit`/`?offset`
 *                                                                       switch it to `{ items, total, limit, offset }`;
 *                                                                       `?member=<kind>:<ref>` adds `hasMember`)
 *   POST   /api/media/collections                  → Collection         (body: { name, description? })
 *   POST   /api/media/collections/join             → Collection & { removedCollectionIds, keptCollectionIds }
 *                                                  (body: { name, collectionIds, keepOriginals? }; merges into the
 *                                                  selected collection already named `name`, else a new one, and
 *                                                  retires the other non-owner-managed sources)
 *   GET    /api/media/collections/:id              → Collection
 *                                                  Each item carries `location` ('local' | 'remote' | 'missing')
 *                                                  and, when remote, `hostPeerId`/`hostPeerName` (peer-hosted media)
 *   POST   /api/media/collections/:id/localize     → { requested, started }  (body: { keys?: ["<kind>:<ref>"] };
 *                                                                       copies peer-hosted items onto this machine)
 *   PATCH  /api/media/collections/:id              → Collection         (body: { name?, description?, coverKey?, source? })
 *   DELETE /api/media/collections/:id              → { id }
 *   POST   /api/media/collections/:id/items        → Collection         (body: { kind, ref })
 *   POST   /api/media/collections/:id/items/bulk   → { collection, added, removed }
 *                                                                       (body: { add?: [{kind,ref}], remove?: ["<kind>:<ref>"] })
 *   DELETE /api/media/collections/:id/items/:key   → Collection         (key = "<kind>:<ref>")
 */

import { createSchema, patchSchema, itemSchema, localizeSchema, listQuerySchema, collectionPromptAnalysisSchema } from '../lib/mediaCollectionsValidation.js';
import { Router } from '../lib/http/index.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { cancelOperationSchema } from '../lib/sharedSchemas.js';
import { emptyQuerySchema, isPaginationRequested, paginateArray } from '../lib/queryValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { mediaCollectionBulkItemsSchema, mediaCollectionJoinSchema, mediaCollectionPrimarySchema } from '../lib/mediaValidation.js';
import * as svc from '../services/mediaCollections.js';
import { resolveMediaLocations, unmarkHostedBatch, findHostPeer } from '../services/peer/peerHostedMedia.js';
import { pullMissingAssetsFromPeer } from '../services/sharing/peerSyncAssets.js';

const router = Router();

const joinSchema = mediaCollectionJoinSchema(svc.NAME_MAX_LENGTH);

// Row for pickers and indexes that need names and counts, not the (potentially thousands of) items.
// Records out of the store's bulk-read cache are frozen, immutable objects that are
// replaced on every write, delete, restore and peer merge, so memoizing the item
// tally by record identity stays coherent with no separate invalidation.
const baseSummaries = new WeakMap();
const baseSummary = (collection) => {
  const cached = baseSummaries.get(collection);
  if (cached) return cached;
  const { items = [], ...rest } = collection;
  const counts = { image: 0, video: 0 };
  for (const item of items) counts[item.kind] += 1;
  const summary = {
    id: rest.id,
    name: rest.name,
    description: rest.description,
    coverKey: rest.coverKey,
    universeId: rest.universeId,
    seriesId: rest.seriesId,
    source: rest.source,
    itemCount: items.length,
    counts,
    createdAt: rest.createdAt,
    updatedAt: rest.updatedAt,
  };
  baseSummaries.set(collection, summary);
  return summary;
};

const summarize = (collection, member) => ({
  ...baseSummary(collection),
  ...(member ? { hasMember: (collection.items ?? []).some((item) => svc.itemKey(item) === member) } : {}),
});

// Returns rows without `items`; `?view=full` returns the collections. When a
// client passes `limit`/`offset`, the response becomes the bounded
// `{ items, total, limit, offset }` envelope every paginated PortOS list shares.
router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(listQuerySchema, req.query);
  const all = await svc.listCollections();
  const project = query.view === 'full' ? (c) => c : (c) => summarize(c, query.member);
  if (!isPaginationRequested(query)) return res.json(all.map(project));
  // Project only the requested page; `total` still counts every collection.
  const page = paginateArray(all, query, { defaultLimit: 50, maxLimit: 500 });
  res.json({ ...page, items: page.items.map(project) });
}));

router.post('/', asyncHandler(async (req, res) => {
  const body = validateRequest(createSchema, req.body ?? {});
  const collection = await svc.createCollection(body);
  res.status(201).json(collection);
}));

router.post('/join', asyncHandler(async (req, res) => {
  const body = validateRequest(joinSchema, req.body ?? {});
  const collection = await svc.joinCollections(body);
  res.status(201).json(collection);
}));

router.post('/auto-organize', asyncHandler(async (_req, res) => {
  const { autoOrganizeMediaCollections } = await import('../services/mediaCollectionAutoOrganize.js');
  res.json(await autoOrganizeMediaCollections());
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const c = await svc.getCollection(req.params.id);
  const locations = await resolveMediaLocations(c.items);
  res.json({ ...c, items: c.items.map((item, i) => ({ ...item, ...locations[i] })) });
}));

// Like mood-board analysis, runs server-side so closing the page does not cancel it.
router.get('/:id/prompt-analysis', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  await svc.getCollection(req.params.id);
  const { getCollectionPromptAnalysis } = await import('../services/mediaCollections/promptAnalysis.js');
  res.json(getCollectionPromptAnalysis(req.params.id));
}));

router.post('/:id/prompt-analysis', asyncHandler(async (req, res) => {
  const selection = validateRequest(collectionPromptAnalysisSchema, req.body ?? {});
  await svc.getCollection(req.params.id);
  const { startCollectionPromptAnalysis } = await import('../services/mediaCollections/promptAnalysis.js');
  res.status(202).json(startCollectionPromptAnalysis(req.params.id, selection));
}));

router.post('/:id/prompt-analysis/cancel', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  await svc.getCollection(req.params.id);
  const { cancelCollectionPromptAnalysis } = await import('../services/mediaCollections/promptAnalysis.js');
  res.json(cancelCollectionPromptAnalysis(req.params.id));
}));

// Copy peer-hosted items onto this machine. Pulls run in the background (a video
// can be large); each landed file emits `peerSync:asset-arrived`, which the
// collection page listens for, so there is nothing to poll.
router.post('/:id/localize', asyncHandler(async (req, res) => {
  const { keys } = validateRequest(localizeSchema, req.body ?? {});
  const c = await svc.getCollection(req.params.id);
  const wanted = keys ? new Set(keys) : null;
  const items = c.items.filter((item) => !wanted || wanted.has(svc.itemKey(item)));
  const locations = await resolveMediaLocations(items, { includeFilename: true });
  const byPeer = new Map();
  items.forEach((item, i) => {
    if (locations[i].location !== 'remote') return;
    const { filename } = locations[i];
    const list = byPeer.get(locations[i].hostPeerId) ?? [];
    list.push({ kind: item.kind, filename });
    byPeer.set(locations[i].hostPeerId, list);
  });
  const started = [...byPeer.values()].reduce((n, list) => n + list.length, 0);
  Promise.allSettled([...byPeer.entries()].map(async ([peerId, list]) => {
    if (!await findHostPeer(peerId)) return []; // disabled or removed peer: nothing to pull from
    await pullMissingAssetsFromPeer(peerId, list, { includeMismatched: false });
    return list;
  })).then((results) => {
    const assets = results.flatMap((result) => {
      if (result.status === 'fulfilled') return result.value;
      console.error(`❌ localize collection media failed: ${result.reason.message}`);
      return [];
    });
    return unmarkHostedBatch(assets);
  }).catch((err) => console.error(`❌ localize collection media failed: ${err.message}`));
  res.status(202).json({ requested: items.length, started });
}));

router.get('/:id/primary', asyncHandler(async (req, res) => {
  const { getCollectionPrimaryStatus } = await import('../services/mediaCollectionPrimary.js');
  res.set('Cache-Control', 'no-store').json(await getCollectionPrimaryStatus(req.params.id));
}));

router.post('/:id/primary', asyncHandler(async (req, res) => {
  const { instanceId } = validateRequest(mediaCollectionPrimarySchema, req.body ?? {});
  const { startCollectionPrimary } = await import('../services/mediaCollectionPrimary.js');
  res.status(202).json(await startCollectionPrimary(req.params.id, instanceId));
}));

router.post('/:id/primary/cancel', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { runId } = validateRequest(cancelOperationSchema, req.body ?? {});
  const { cancelCollectionPrimary } = await import('../services/mediaCollectionPrimary.js');
  res.status(202).json(assertCancelResult(cancelCollectionPrimary(req.params.id, runId), { notFoundMessage: 'Active consolidation run not found' }));
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const body = validateRequest(patchSchema, req.body ?? {});
  const c = await svc.updateCollection(req.params.id, body);
  res.json(c);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const r = await svc.deleteCollection(req.params.id);
  res.json(r);
}));

router.post('/:id/items', asyncHandler(async (req, res) => {
  const body = validateRequest(itemSchema, req.body ?? {});
  const c = await svc.addItem(req.params.id, body);
  res.json(c);
}));

// Bulk add+remove in a single read-modify-write. Returns
// `{ collection, added, removed }` so callers can show "Added 3, removed 12"
// confirmations without re-deriving the diff client-side.
router.post('/:id/items/bulk', asyncHandler(async (req, res) => {
  const body = validateRequest(mediaCollectionBulkItemsSchema, req.body ?? {});
  const result = await svc.bulkUpdateCollectionItems(req.params.id, body);
  res.json(result);
}));

router.delete('/:id/items/:key', asyncHandler(async (req, res) => {
  // The :key route param is "<kind>:<ref>" — Express decodes it for us, but
  // we still validate the shape so a hand-rolled curl can't sneak past the
  // service-layer check.
  const key = req.params.key || '';
  const idx = key.indexOf(':');
  if (idx <= 0) throw new ServerError('Invalid item key', { status: 400, code: 'VALIDATION_ERROR' });
  const kind = key.slice(0, idx);
  const ref = key.slice(idx + 1);
  validateRequest(itemSchema, { kind, ref });
  const c = await svc.removeItem(req.params.id, key);
  res.json(c);
}));

export default router;
