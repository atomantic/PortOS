/**
 * Data Sync Routes
 *
 * Endpoints for snapshot-based data sync between PortOS peer instances.
 * Each category returns its full data + checksum for merge-based sync.
 *
 * Authorization (#5663). This is the OLDER of the two pull transports; the
 * per-record `/api/peer-sync/*` routes got receiver-side peer-pull
 * authorization in #3659 and these did not, so the whole of every category —
 * including the user's identity record — was served to anything that could
 * reach the port. Both reads now run the SAME `authorizePeerPull` gate, keyed
 * on the caller's `X-PortOS-Instance-Id` (which `syncOrchestrator.fetchPeer`
 * sends via `peerFetch`).
 *
 * Two tiers, deliberately:
 *  - Ordinary categories keep #3659's warn-first ramp — an un-upgraded peer is
 *    still served and logs one `⚠️`, because the distribution model requires
 *    peers that upgrade on their own schedule to keep syncing.
 *  - `PII_CATEGORIES` are refused outright (`alwaysEnforce`) whatever
 *    `federation.strictPullAuthorization` says. Root `AGENTS.md` forbids PII on
 *    the federation layer at all, and the privacy ADR's stated reason for
 *    refusing to federate these records was precisely that "the pull path
 *    carries no peer identity": docs/decisions/2026-08-08-privacy-records-machine-local.md.
 *
 * Consent is per-category, not just per-peer: the gate resolves the caller's
 * `syncCategories` map (`peerAllowsCategoryPull`) rather than only asking
 * whether the peer may receive anything at all. A peer the user enabled for
 * `universe` must not be able to ask for `digitalTwin` — that is the same
 * shape of hole #3659 closed for records. Resolving through
 * `resolveEffectiveCategories` also keeps a default-ON category (`usage`)
 * flowing for a peer whose other sync the user switched off.
 *
 * Scope: what a category CONTAINS is unchanged, and a user federating their own
 * two machines keeps working as long as the SOURCE machine has that category
 * ticked for the peer asking — which is exactly what its sharing config means.
 */

import { Router } from '../lib/http/index.js';
import {
  syncCategoryParamSchema,
  syncChecksumQuerySchema,
  syncSnapshotQuerySchema,
  tombstoneSweepBodySchema,
} from '../lib/dataSyncValidation.js';
import * as dataSync from '../services/dataSync.js';
import { getUsageReceiptPart } from '../services/peer/peerUsage.js';
import { receiptPartQuerySchema } from '../lib/usageReceiptSegments.js';
import { sweepTombstones, getSweepStatus } from '../services/sharing/tombstoneGc.js';
import { authorizePeerPull } from '../services/sharing/peerPullAuthorization.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';

const router = Router();

// Categories whose payload is the user's own person rather than their creative
// work — `digitalTwin` carries identity, chronotype, longevity markers, taste
// profile, autobiography stories and social accounts; `goals` carries birthDate,
// lifeExpectancy, timeHorizons and personal goals. These skip the warn-first
// ramp entirely (see the header note).
const PII_CATEGORIES = new Set(['digitalTwin', 'meatspace', 'character', 'goals']);

// The one gate both reads share, so the checksum can never become the weaker
// door: a checksum is a fingerprint of the same payload.
const authorizeSyncPull = (req, category) => authorizePeerPull(req, {
  syncCategory: category,
  route: `sync ${category}`,
  alwaysEnforce: PII_CATEGORIES.has(category),
});

// Tombstone GC routes go before `/:category/*` so the literal "tombstones"
// segment wins Express's first-match lookup.

// The global host-control gate protects this operator diagnostic (#23413).
// `heldByPausedPeers` names who is holding deletes. The Data Manager (and the
// gc-tombstones CLI) tell the operator to resume or remove that peer — pausing
// does not release the hold, and neither does this route.
router.get('/tombstones/status', asyncHandler(async (req, res) => {
  const status = await getSweepStatus();
  res.json(status);
}));

router.post('/tombstones/sweep', asyncHandler(async (req, res) => {
  const options = validateRequest(tombstoneSweepBodySchema, req.body ?? {});
  const result = await sweepTombstones(options);
  res.json(result);
}));

router.get('/:category/video-inventory', asyncHandler(async (req, res) => {
  const category = validateRequest(syncCategoryParamSchema, req.params.category);
  if (category !== 'videoHistory' && category !== 'mediaCollections') throw new ServerError('Category has no video inventory', { status: 404 });
  await authorizeSyncPull(req, category);
  res.json(await dataSync.getHostedMediaInventory(category));
}));

router.get('/mediaCollections/image-inventory', asyncHandler(async (req, res) => {
  await authorizeSyncPull(req, 'mediaCollections');
  res.json(await dataSync.getHostedMediaInventory('mediaCollections', 'image'));
}));

// Every gallery image held here, collection-referenced or not: file times only, so paired
// peers can settle the origin of a pre-upgrade copy no record attributes (#14137).
router.get('/mediaCollections/image-library-inventory', asyncHandler(async (req, res) => {
  await authorizeSyncPull(req, 'mediaCollections');
  res.json(await dataSync.getImageLibraryInventory());
}));

// GET /api/sync/:category/manifest — the category's per-slot version map.
// 404 for a category that doesn't serve one; a puller treats that (and the
// 404 an older peer returns for the whole route) as "no manifest" and falls
// back to the whole snapshot.
router.get('/:category/manifest', asyncHandler(async (req, res) => {
  const category = validateRequest(syncCategoryParamSchema, req.params.category);
  // Same gate as the other two reads — a manifest is a fingerprint of the same
  // payload, so it must never become the weaker door.
  await authorizeSyncPull(req, category);
  const manifest = await dataSync.getManifest(category);
  if (!manifest) throw new ServerError('Category has no sync manifest', { status: 404 });
  res.json(manifest);
}));

// GET /api/sync/:category/checksum — return checksum only (lightweight)
router.get('/:category/checksum', asyncHandler(async (req, res) => {
  const category = validateRequest(syncCategoryParamSchema, req.params.category);
  const { forPeer } = validateRequest(syncChecksumQuerySchema, req.query);
  await authorizeSyncPull(req, category);
  const result = await dataSync.getChecksum(category, { forPeerId: forPeer });
  if (!result) throw new ServerError('Category not found', { status: 404 });
  res.json(result);
}));

// Receipt manifests and segments have the same sharing scope as a Usage snapshot.
router.get('/usage/receipt-part', asyncHandler(async (req, res) => {
  const options = validateRequest(receiptPartQuerySchema, req.query);
  await authorizeSyncPull(req, 'usage');
  const part = await getUsageReceiptPart(options);
  if (!part) throw new ServerError('Usage receipt projection is unavailable', { status: 404 });
  res.json(part);
}));

// GET /api/sync/:category/snapshot — return category data + checksum
router.get('/:category/snapshot', asyncHandler(async (req, res) => {
  const category = validateRequest(syncCategoryParamSchema, req.params.category);
  const { forPeer, slots, held, receiptSegments } = validateRequest(syncSnapshotQuerySchema, req.query);
  await authorizeSyncPull(req, category);
  const snapshot = await dataSync.getSnapshot(category, { forPeerId: forPeer, slots, held, ...(receiptSegments && { receiptSegments: true }) });
  if (!snapshot) throw new ServerError('Category not found', { status: 404 });
  res.json(snapshot);
}));

export default router;
