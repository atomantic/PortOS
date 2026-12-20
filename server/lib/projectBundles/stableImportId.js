/** Deterministic UUID-shaped ids so re-importing one archive on one install lands on the same records. */
import { createHash } from 'node:crypto';

/** Returns `(kind, source = '') => id`, a UUIDv5-style id derived from the namespace, install, archive hash, kind and source. */
export function stableImportId(namespace, instance, archiveHash) {
  return (kind, source = '') => {
    const digest = createHash('sha256').update(JSON.stringify([namespace, instance, archiveHash, kind, source])).digest().subarray(0, 16);
    digest[6] = (digest[6] & 0x0f) | 0x50;
    digest[8] = (digest[8] & 0x3f) | 0x80;
    const hex = digest.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
}
