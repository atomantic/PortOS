/**
 * Snapshot-based peer category sync (checksum short-circuit, manifest slot
 * narrowing, hosted media inventory reconciliation, and schema-gap tracking).
 */

import { logFailureWithStack } from '../../lib/failureLogging.js';
import { isManifestEnvelope, diffManifestSlots, HELD_RECEIPT_PAIR, MAX_HELD_QUERY_LENGTH, MAX_MANIFEST_SLOTS } from '../../lib/syncManifest.js';
import { RECEIPT_MANIFEST_BYTES, RECEIPT_SEGMENT_BYTES, RECEIPT_SEGMENT_VERSION } from '../../lib/usageReceiptSegments.js';
import { parseTsMs } from '../../lib/lwwTimestamp.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import * as dataSync from '../dataSync.js';
import {
  fetchPeer,
  fetchHostedInventory,
  fetchImageLibraryInventory,
  syncImageFromPeer,
  isPlainObjectShallow,
  recordPeerSchemaGap,
  schemaGapMayHaveCleared,
  clearPeerSchemaGap,
} from './peerSyncHttp.js';

const LIBRARY_REFETCH_MS = 15 * 60 * 1000;
const lastLibraryFetchMs = new Map();

// `?slots=` for the narrowed snapshot fetch — empty (whole payload) whenever no
// manifest resolved. Joined with `&` when `?forPeer=` already opened the query.
function slotsQsOf(manifest, forPeerQs) {
  if (!manifest) return '';
  const slots = `${forPeerQs ? '&' : '?'}slots=${manifest.slots.map(encodeURIComponent).join(',')}`
    + (manifest.segmented ? `&receiptSegments=${RECEIPT_SEGMENT_VERSION}` : '');
  if (!manifest.held) return slots;
  // Leave oversized legacy slot queries unchanged; optional hints share one query budget.
  const budget = MAX_HELD_QUERY_LENGTH - forPeerQs.length - slots.length - '&held='.length;
  let held = '';
  for (const id of manifest.slots) {
    const pair = `${id}:${manifest.held[id]}`;
    if (!HELD_RECEIPT_PAIR.test(pair)) continue;
    if (held.length + pair.length + 1 > budget) break;
    held += (held ? ',' : '') + pair;
  }
  return held ? `${slots}&held=${held}` : slots;
}

/**
 * Ask a peer for a manifest-serving category's per-slot version map and diff it
 * against ours so the snapshot fetch carries only slots that moved.
 * Returns `null` (fall back to full snapshot) on unsupported/older/malformed peers.
 */
async function resolveStaleSlots(peer, category, forPeerQs, includeHeld) {
  const local = await dataSync.getManifest(category, { includeHeld }).catch(() => null);
  if (!local) return null;
  const remote = await fetchPeer(peer, `/api/sync/${category}/manifest${forPeerQs}`);
  if (!isManifestEnvelope(remote)) return null;
  const stale = new Set(diffManifestSlots(remote.data.instances, local.data?.instances));
  const segmented = category === 'usage' && isPlainObjectShallow(remote.receiptProjections);
  if (segmented) {
    for (const slot of Object.keys(remote.receiptProjections)) {
      const stamp = parseTsMs(remote.data.instances[slot]);
      if (!local.receiptProjections?.[slot] && stamp !== null && stamp === parseTsMs(local.data?.instances?.[slot])) stale.add(slot);
    }
  }
  return {
    // Do not cache checksum on a truncated diff so remaining slots pull next cycle.
    checksum: stale.size > MAX_MANIFEST_SLOTS ? null : remote.checksum,
    segmented,
    held: includeHeld ? local.held : null,
    slots: [...stale].sort().slice(0, MAX_MANIFEST_SLOTS),
    // Tombstones ride the manifest so retirements propagate even when no slot moved.
    tombstones: Array.isArray(remote.data.tombstones) ? remote.data.tombstones : [],
    // Legacy cutover barrier forwarded so applyUsageRemote skips fenced payloads.
    cutover: isPlainObjectShallow(remote.data.cutover) ? remote.data.cutover : null,
    portosMeta: remote.portosMeta,
  };
}

/**
 * Sync a snapshot-based data category from a peer.
 * Fetches checksum first to avoid full data transfer when unchanged.
 */
export async function syncDataCategoryFromPeer(peer, peerId, category, cachedChecksums, ourInstanceId) {
  // Pass our instanceId as `forPeer` so the source peer excludes records it
  // already pushes to us per-record while leaving un-subscribed records and
  // torn-down-sub tombstones on the snapshot.
  const forPeerQs = isNonBlankStr(ourInstanceId) ? `?forPeer=${encodeURIComponent(ourInstanceId)}` : '';
  const checksumRes = await fetchPeer(peer, `/api/sync/${category}/checksum${forPeerQs}`);
  if (!checksumRes?.checksum) return { totalApplied: 0, checksum: null };

  const lastChecksum = cachedChecksums?.[category] ?? null;
  // Retry a saved schema gap only when something that could clear it moved.
  const gap = peer?.schemaGaps?.[category];
  if (gap && !schemaGapMayHaveCleared(gap, peer, checksumRes.checksum)) {
    return { totalApplied: 0, checksum: null, blockedBySchema: gap };
  }
  // Every peer's byte inventory feeds the holders list; a host-mode peer's also
  // maintains where this machine streams from.
  if (category === 'videoHistory' || category === 'mediaCollections') {
    const hostMode = peer.mediaSyncMode === 'host';
    const kinds = category === 'mediaCollections' ? ['video', 'image'] : ['video'];
    const { hasUnattributedMedia } = await import('../mediaOriginReconcile.js');
    for (const kind of kinds) {
      const unattributed = kind === 'image' && await hasUnattributedMedia(kind, { peerId: peer.instanceId }).catch(() => false);
      const inventory = await fetchHostedInventory(peer, category, kind, { probeOlderPeers: hostMode }).catch(() => null);
      const inventoryResult = inventory
        ? await dataSync.applyRemote(category, inventory, { peerId, portosMeta: inventory.portosMeta, inventory: true, inventoryKind: kind })
        : null;
      if (unattributed) {
        const lastFetch = lastLibraryFetchMs.get(peer.instanceId) ?? 0;
        if (inventoryResult?.changed || Date.now() - lastFetch >= LIBRARY_REFETCH_MS) {
          const library = await fetchImageLibraryInventory(peer).catch(() => null);
          if (library?.filenames?.length > 0) {
            await dataSync.applyRemote(category, library, { peerId, portosMeta: library.portosMeta, inventory: true, inventoryKind: kind, inventoryScope: 'library' });
            lastLibraryFetchMs.set(peer.instanceId, Date.now());
          }
        }
      }
    }
  }
  if (!gap && lastChecksum && lastChecksum === checksumRes.checksum) {
    return { totalApplied: 0, checksum: checksumRes.checksum };
  }

  // A rejected omission clears this peer's cursor to null. Its next successful
  // pull must carry full stale slots even if another writer restores the old fingerprint.
  const includeHeld = category === 'usage' && cachedChecksums?.usage !== null;
  const manifest = await resolveStaleSlots(peer, category, forPeerQs, includeHeld);
  // If no slot moved yet the checksum did (retirement tombstones or our own
  // digest), synthesize the empty payload rather than spending a round trip.
  const snapshot = manifest?.slots.length === 0
    ? { data: { instances: {}, tombstones: manifest.tombstones, ...(manifest.cutover && { cutover: manifest.cutover }) }, portosMeta: manifest.portosMeta, checksum: manifest.checksum }
    : await fetchPeer(peer, `/api/sync/${category}/snapshot${forPeerQs}${slotsQsOf(manifest, forPeerQs)}`);
  if (!snapshot?.data) return { totalApplied: 0, checksum: null };

  const result = await dataSync.applyRemote(category, snapshot.data, {
    portosMeta: snapshot.portosMeta,
    peerId,
    ...(manifest?.segmented && { fetchReceiptPart: (slot, fingerprint, segment) => {
      if (!manifest.slots.includes(slot)) return null;
      const query = new URLSearchParams({ slot, fingerprint });
      if (segment !== undefined) query.set('segment', segment);
      return fetchPeer(peer, `/api/sync/usage/receipt-part?${query}`, {
        maxBytes: segment === undefined ? RECEIPT_MANIFEST_BYTES : RECEIPT_SEGMENT_BYTES,
      });
    } }),
  });
  if (result.blockedBySchema) {
    await recordPeerSchemaGap(peerId, category, { ...result.blockedBySchema, checksum: checksumRes.checksum })
      .catch((err) => logFailureWithStack('⚠️ syncOrchestrator: persist schema gap failed', err));
    return { totalApplied: 0, checksum: null, blockedBySchema: result.blockedBySchema };
  }

  // After character sync, fetch avatar image if we don't have it locally
  if (category === 'character' && snapshot.data?.avatarPath) {
    await syncImageFromPeer(peer, snapshot.data.avatarPath);
  }

  await clearPeerSchemaGap(peerId, category)
    .catch((err) => logFailureWithStack('⚠️ syncOrchestrator: clear schema gap failed', err));

  if (result.retryFullSnapshot) return { totalApplied: result.count, checksum: null, retryFullSnapshot: true };
  // Cache the manifest's checksum on the per-slot path (null when truncated).
  return { totalApplied: result.applied ? result.count : 0, checksum: manifest ? manifest.checksum : snapshot.checksum };
}
