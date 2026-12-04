// Staleness check shared by the reader panel and comparative rank snapshots.

import { computeSourceContentHash } from './readerPanelDigest.js';

/**
 * True when a complete stored snapshot's `sourceContentHash` no longer matches
 * the series' current drafted content. Unhashed or unverifiable snapshots are
 * never reported stale.
 */
export async function isSourceHashStale(snapshot, seriesId) {
  if (!snapshot || snapshot.status !== 'complete' || !snapshot.sourceContentHash) return false;
  const hash = await computeSourceContentHash(seriesId).catch(() => null);
  if (hash === null) return false;
  return hash !== snapshot.sourceContentHash;
}
