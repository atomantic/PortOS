/**
 * Sharing routes — cross-network share buckets via cloud-synced folders.
 *
 *   GET    /api/sharing/buckets               → list registered buckets
 *   POST   /api/sharing/buckets               → register a new bucket
 *   PUT    /api/sharing/buckets/:id           → patch bucket (name/mode/overrides)
 *   DELETE /api/sharing/buckets/:id           → unregister + detach watcher
 *   POST   /api/sharing/buckets/:id/watch/retry → retry the registered bucket watcher
 *   POST   /api/sharing/buckets/:id/export    → export series/universe/media
 *   GET    /api/sharing/buckets/:id/locations → name shared files that still say where they were taken
 *   POST   /api/sharing/buckets/:id/locations/replace → put clean copies in their place
 *   GET    /api/sharing/buckets/:id/inbox     → list pending imports
 *   POST   /api/sharing/buckets/:id/inbox/:manifestId/promote → adopt into local state
 *   POST   /api/sharing/buckets/:id/inbox/:manifestId/dismiss → drop from inbox
 *   GET    /api/sharing/buckets/:id/activity  → recent manifests (in/out)
 */

import { Router } from '../lib/http/index.js';
import { emptyQuerySchema, sharingSubscriptionsQuerySchema } from '../lib/queryValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import {
  listBuckets, getBucket, createBucket, updateBucket, readBucketJson,
} from '../services/sharing/buckets.js';
import { SHARING_SCHEMA_VERSION } from '../services/sharing/version.js';
import { attachWatcher, getBucketWatch, retryWatcher, unregisterWatchedBucket } from '../services/sharing/watcher.js';
import { fullDiskAccessDetails } from '../lib/fullDiskAccess.js';
import { checkBucketLocations, replaceBucketLocations } from '../services/sharing/bucketLocations.js';
import { exportByKind } from '../services/sharing/exporter.js';
import {
  listInbox, promoteInboxItem, dismissInboxItem, processBacklog,
} from '../services/sharing/importer.js';
import { drainInbox } from '../services/sharing/inboxDrain.js';
import {
  listSubscriptions, subscribe, unsubscribe,
} from '../services/sharing/subscriptions.js';
import { listManifestFilenames, readManifest, sortManifestFilenamesByMtime } from '../services/sharing/manifest.js';
import { bucketCreateSchema, bucketUpdateSchema, emptyBodySchema, sharingExportSchema, subscriptionCreateSchema } from '../lib/sharingValidation.js';

const router = Router();

/**
 * Map sharing-service error codes onto HTTP statuses so the rest of PortOS's
 * REST conventions hold (404 for not-found, 400 for client validation, 409
 * for transient conflict like "still syncing"). Bare `Error`s thrown by the
 * services carry a string `code` but no `status`, so `normalizeError`
 * defaults them to 500 unless we re-throw them through `ServerError` with
 * the right status here.
 *
 * Pattern mirrors `server/routes/mediaCollections.js` and
 * `server/routes/pipeline/shared.js`: the mapper returns the (possibly-rewrapped)
 * error and the call site re-throws it, so control flow reads like a normal
 * `.catch(mapAndRethrow)`.
 */
const SHARING_ERROR_STATUS = {
  SHARING_BUCKET_NOT_FOUND: 404,
  SHARING_INBOX_NOT_FOUND: 404,
  SHARING_SUBSCRIPTION_NOT_FOUND: 404,
  SHARING_BUCKET_VALIDATION: 400,
  SHARING_BUCKET_PATH_UNUSABLE: 400,
  SHARING_SUBSCRIPTION_VALIDATION: 400,
  SHARING_RECORDS_PENDING: 409,
  SHARING_ASSETS_PENDING: 409,
  SHARING_UNIVERSE_PENDING: 409,
  SHARING_SERIES_PENDING: 409,
  SHARING_REVIEWS_PENDING: 409,
  SHARING_OUTLINES_PENDING: 409,
  SHARING_LEGACY_CANON_UNIVERSE_PENDING: 409,
  SHARING_UNIVERSE_TOMBSTONED: 409,
  SHARING_RECORD_IMPORT_FAILED: 409,
  SHARING_COLLECTION_MERGE_FAILED: 409,
  SHARING_LEGACY_CANON_FAILED: 409,
  SHARING_REVIEW_MERGE_FAILED: 409,
  SHARING_OUTLINE_MERGE_FAILED: 409,
  SHARING_MANIFEST_NOT_FOUND: 404,
  SHARING_BUCKET_UNREADABLE: 503,
};

const mapSharingError = (err) => {
  const status = SHARING_ERROR_STATUS[err?.code];
  if (status) return new ServerError(err.message, { status, code: err.code });
  return err;
};

const rethrowSharingError = (err) => { throw mapSharingError(err); };

/** Hydrate a bucket with its on-disk bucket.json so the UI sees the bucket's
 *  protocol version (which may differ from the local SHARING_SCHEMA_VERSION
 *  when bumps roll out across peers).
 */
async function hydrateBucket(bucket) {
  const bucketJson = await readBucketJson(bucket).catch(() => null);
  const remoteSchema = bucketJson?.sharingSchemaVersion ?? bucketJson?.schemaVersion ?? null;
  return {
    ...bucket,
    bucketJson,
    bucketSchemaVersion: remoteSchema,
    localSchemaVersion: SHARING_SCHEMA_VERSION,
    schemaCompatible: remoteSchema === null || remoteSchema <= SHARING_SCHEMA_VERSION,
    watch: getBucketWatch(bucket.id),
  };
}

router.get('/buckets', asyncHandler(async (req, res) => {
  const buckets = await listBuckets();
  const hydrated = await Promise.all(buckets.map(hydrateBucket));
  res.json({ buckets: hydrated, localSchemaVersion: SHARING_SCHEMA_VERSION });
}));

router.get('/buckets/:id', asyncHandler(async (req, res) => {
  const bucket = await getBucket(req.params.id).catch(rethrowSharingError);
  const hydrated = await hydrateBucket(bucket);
  const { fullDiskAccess } = hydrated.watch.code === 'MACOS_ACCESS_DENIED' ? await fullDiskAccessDetails() : {};
  res.json({ bucket: hydrated, localSchemaVersion: SHARING_SCHEMA_VERSION, fullDiskAccess });
}));

router.post('/buckets', asyncHandler(async (req, res) => {
  const input = validateRequest(bucketCreateSchema, req.body || {});
  const bucket = await createBucket(input).catch(rethrowSharingError);
  await attachWatcher(bucket.id);
  await processBacklog(bucket.id);
  res.status(201).json({ bucket: await hydrateBucket(bucket) });
}));

router.put('/buckets/:id', asyncHandler(async (req, res) => {
  const patch = validateRequest(bucketUpdateSchema, req.body || {});
  // Only an inbox -> auto-merge switch strands queued rows (the importer marks
  // inbox-mode manifests processed), so only that transition drains the inbox.
  const switchingToAutoMerge = patch.mode === 'auto-merge'
    && (await getBucket(req.params.id).catch(rethrowSharingError))?.mode === 'inbox';
  const bucket = await updateBucket(req.params.id, patch).catch(rethrowSharingError);
  if (switchingToAutoMerge) await drainInbox(bucket.id);
  res.json({ bucket: await hydrateBucket(bucket) });
}));

router.delete('/buckets/:id', asyncHandler(async (req, res) => {
  const result = await unregisterWatchedBucket(req.params.id).catch(rethrowSharingError);
  res.json(result);
}));

router.post('/buckets/:id/watch/retry', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(emptyBodySchema, req.body ?? {});
  const watch = await retryWatcher(req.params.id).catch((err) => {
    if (err?.code === 'SHARING_BUCKET_NOT_FOUND') {
      throw new ServerError('Share bucket not found', { status: 404, code: err.code });
    }
    throw err;
  });
  res.json({ watch });
}));

router.post('/buckets/:id/export', asyncHandler(async (req, res) => {
  const body = validateRequest(sharingExportSchema, req.body || {});
  const result = await exportByKind({ ...body, bucketId: req.params.id }).catch(rethrowSharingError);
  res.json(result);
}));

router.get('/buckets/:id/locations', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await checkBucketLocations(req.params.id).catch(rethrowSharingError));
}));

router.post('/buckets/:id/locations/replace', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(emptyBodySchema, req.body ?? {});
  res.json(await replaceBucketLocations(req.params.id).catch(rethrowSharingError));
}));

router.get('/buckets/:id/inbox', asyncHandler(async (req, res) => {
  const bucket = await getBucket(req.params.id).catch(rethrowSharingError);
  const items = await listInbox(bucket.id).catch(rethrowSharingError);
  res.json({ items });
}));

router.post('/buckets/:id/inbox/:manifestId/promote', asyncHandler(async (req, res) => {
  const bucket = await getBucket(req.params.id).catch(rethrowSharingError);
  const result = await promoteInboxItem(bucket.id, req.params.manifestId).catch(rethrowSharingError);
  res.json(result);
}));

router.post('/buckets/:id/inbox/:manifestId/dismiss', asyncHandler(async (req, res) => {
  const bucket = await getBucket(req.params.id).catch(rethrowSharingError);
  const result = await dismissInboxItem(bucket.id, req.params.manifestId).catch(rethrowSharingError);
  res.json(result);
}));

/**
 * Subscriptions — persistent (bucket, record) tuples for series + universe.
 * Subscribing kicks off the initial export; updates auto-re-export on
 * record change (debounced ~3s); unsubscribing removes the bucket-side file.
 */
router.get('/subscriptions', asyncHandler(async (req, res) => {
  const { bucketId, recordKind, recordId } = validateRequest(sharingSubscriptionsQuerySchema, req.query);
  const filter = {};
  if (bucketId) filter.bucketId = bucketId;
  if (recordKind) filter.recordKind = recordKind;
  if (recordId) filter.recordId = recordId;
  const subscriptions = await listSubscriptions(filter);
  res.json({ subscriptions });
}));

router.post('/subscriptions', asyncHandler(async (req, res) => {
  const input = validateRequest(subscriptionCreateSchema, req.body || {});
  const sub = await subscribe(input).catch(rethrowSharingError);
  res.status(201).json({ subscription: sub });
}));

router.delete('/subscriptions/:id', asyncHandler(async (req, res) => {
  const result = await unsubscribe(req.params.id).catch(rethrowSharingError);
  res.json(result);
}));

/** Recent manifests (max 50, newest first) — both incoming and outgoing land here. */
router.get('/buckets/:id/activity', asyncHandler(async (req, res) => {
  const bucket = await getBucket(req.params.id).catch(rethrowSharingError);
  const filenames0 = await listManifestFilenames(bucket.path, { strict: true }).catch((err) => {
    throw new ServerError('Bucket manifests folder is unreadable', { status: 503, code: 'SHARING_BUCKET_UNREADABLE' });
  });
  const sorted = await sortManifestFilenamesByMtime(bucket.path, filenames0).catch(() => {
    throw new ServerError('Bucket manifests folder is unreadable', { status: 503, code: 'SHARING_BUCKET_UNREADABLE' });
  });
  const filenames = sorted.slice(0, 50);
  const reads = await Promise.all(filenames.map(async (f) => {
    const m = await readManifest(bucket.path, f);
    return m ? { filename: f, ...m } : null;
  }));
  res.json({ manifests: reads.filter(Boolean) });
}));

export default router;
