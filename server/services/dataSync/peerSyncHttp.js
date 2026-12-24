/**
 * Shared peer HTTP helpers, media inventory/avatar sync, and schema-gap
 * persistence for the peer sync orchestrator.
 */

import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { peerBaseUrl } from '../../lib/peer/peerUrl.js';
import { peerFetch, readPeerBody, PEER_BODY_IDLE_TIMEOUT, PEER_BODY_DEFAULT_MAX_BYTES } from '../../lib/peer/peerHttpClient.js';
import { withAbortTimeout } from '../../lib/abortTimeout.js';
import { PORTOS_SCHEMA_VERSIONS } from '../../lib/schemaVersions.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { setPeerSchemaGap } from '../instances.js';
import * as dataSync from '../dataSync.js';
import { diffAssetManifestAgainstLocal, pullMissingAssetsFromPeer } from '../sharing/peerSyncAssets.js';

const FETCH_TIMEOUT_MS = 15000;

export const isPlainObjectShallow = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Safely parse a value to BigInt for feed-position comparison.
 * Returns 0n for invalid/empty/negative inputs.
 */
export function safeBigInt(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : 0n;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? BigInt(Math.trunc(value)) : 0n;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return 0n;
}

// Every outbound hop goes through `peerFetch` so it carries `X-PortOS-Instance-Id`
// (and the peer's stored Basic credential) and uses the peer HTTPS agent.
// Headers retain their 15s budget; body reads get a separate 60s idle deadline
// and streaming byte cap so stalls reach the failure path instead of hanging.
function handlePeerBodyError(error) {
  if (error.code === PEER_BODY_IDLE_TIMEOUT) throw error;
  return null;
}

export async function fetchPeer(peer, path, { maxBytes = PEER_BODY_DEFAULT_MAX_BYTES } = {}) {
  const url = `${peerBaseUrl(peer)}${path}`;
  // maxBytes caps the HTTPS shim; readPeerBody caps a native-fetch stream.
  const res = await withAbortTimeout(FETCH_TIMEOUT_MS, (signal) => peerFetch(url, { signal, maxBytes }, peer))
    .catch(() => null);
  if (!res?.ok) return null;
  return readPeerBody(res, 'json', { maxBytes }).catch(handlePeerBodyError);
}

// Older peers lack the inventory route. For a host-mode peer, a successful HEAD
// with no remote-media marker proves its static mount served local bytes, rather
// than proxying a third peer. Failure is inconclusive and never removes an existing host.
export async function fetchHostedInventory(peer, category, kind, { probeOlderPeers = true } = {}) {
  const path = `/api/sync/${category}/${kind}-inventory`;
  const response = await withAbortTimeout(FETCH_TIMEOUT_MS, (signal) => peerFetch(`${peerBaseUrl(peer)}${path}`, { signal }, peer)).catch(() => null);
  if (!response) return null;
  if (response.status !== 404) {
    if (!response.ok) return null;
    return readPeerBody(response, 'json', { maxBytes: PEER_BODY_DEFAULT_MAX_BYTES }).catch(() => null);
  }
  // An older peer reports no inventory; only host-mode reconciliation needs the per-file probe.
  if (!probeOlderPeers) return null;
  const { checked } = await dataSync.getHostedMediaInventory(category, kind);
  // Whole literals so the peer-surface guard (server/test/guards/modules/apiAccessPolicy.test.js) can see both routes.
  const mediaRoot = kind === 'image' ? '/data/images/' : '/data/videos/';
  const found = await mapWithConcurrency(checked, 4, async (filename) => {
    const res = await withAbortTimeout(FETCH_TIMEOUT_MS, (signal) => peerFetch(
      `${peerBaseUrl(peer)}${mediaRoot}${encodeURIComponent(filename)}`, { method: 'HEAD', signal }, peer,
    )).catch(() => null);
    return res?.ok && res.headers?.get('x-portos-media-location') !== 'remote' ? filename : null;
  });
  const filenames = found.filter(Boolean);
  return { version: 1, filenames, checked: filenames };
}

// File times of every gallery image the peer holds; an older peer 404s and reports nothing.
export async function fetchImageLibraryInventory(peer) {
  const response = await withAbortTimeout(FETCH_TIMEOUT_MS, (signal) => peerFetch(`${peerBaseUrl(peer)}/api/sync/mediaCollections/image-library-inventory`, { signal }, peer)).catch(() => null);
  if (!response?.ok) return null;
  return readPeerBody(response, 'json', { maxBytes: PEER_BODY_DEFAULT_MAX_BYTES }).catch(() => null);
}

/**
 * Fetch an image from a peer if we don't have it locally.
 * avatarPath is like "/data/images/uuid.png"
 */
export async function syncImageFromPeer(peer, avatarPath) {
  // Validate avatarPath is a safe relative image path under /data/images/
  if (!avatarPath || avatarPath.includes('..') || !avatarPath.startsWith('/data/images/')) return;
  const filename = avatarPath.split('/').pop();
  if (!filename || !/\.(png|jpg|jpeg|gif|webp|avif)$/i.test(filename)) return;
  const localPath = join(PATHS.images, filename);

  // Skip if we already have it
  const exists = await access(localPath).then(() => true).catch(() => false);
  if (exists) return;

  // The receiver diff skips deleted and released images. The shared asset pull
  // owns sidecar + supplier recording, extension/manifest/hash guards, and dedup.
  const missing = await diffAssetManifestAgainstLocal([{ kind: 'image', filename }], { includeMismatched: false });
  if (missing.length > 0) await pullMissingAssetsFromPeer(peer.instanceId, missing);
}

/**
 * Persist a per-(peer, category) schema-version gap on the peer record.
 * Writes go through `setPeerSchemaGap`, which serializes per-category merges
 * so parallel category syncs cannot clobber each other's gaps.
 */
export async function recordPeerSchemaGap(peerId, category, gap) {
  await setPeerSchemaGap(peerId, category, {
    detectedAt: new Date().toISOString(),
    ahead: Array.isArray(gap.ahead) ? gap.ahead : [],
    behind: Array.isArray(gap.behind) ? gap.behind : [],
    senderPortosVersion: typeof gap.senderPortosVersion === 'string' ? gap.senderPortosVersion : null,
    // Inputs that could clear the block; see schemaGapMayHaveCleared.
    checksum: typeof gap.checksum === 'string' ? gap.checksum : null,
    localSchemaVersions: { ...PORTOS_SCHEMA_VERSIONS },
  });
}

/**
 * True when a recorded snapshot-category gap is worth re-fetching: the refused
 * payload's checksum, the peer's probed version, or our own schema versions
 * differ from what the gap was recorded against.
 */
export function schemaGapMayHaveCleared(gap, peer, checksum) {
  if (typeof gap.checksum !== 'string' || !isPlainObjectShallow(gap.localSchemaVersions)) return true;
  if (gap.checksum !== checksum) return true;
  if ((peer?.version ?? null) !== (gap.senderPortosVersion ?? null)) return true;
  return JSON.stringify(gap.localSchemaVersions) !== JSON.stringify(PORTOS_SCHEMA_VERSIONS);
}

export async function clearPeerSchemaGap(peerId, category) {
  await setPeerSchemaGap(peerId, category, null);
}
