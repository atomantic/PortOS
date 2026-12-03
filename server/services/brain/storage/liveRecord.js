/**
 * Shared liveness predicates for Brain records. A leaf module (no imports) so
 * the record store, the reads that count or summarise records, and the
 * on-this-day lookbacks all agree on what "live" means without pulling the
 * store's file I/O into each caller.
 */

/** Tombstones are sync anchors, never user-visible records. */
export const isTombstone = (rec) => !!(rec && rec._deleted);

/**
 * Live = present, not a tombstone, and not archived. Archived records are
 * hidden from every user-facing Brain read, so counts and AI inputs must skip
 * them too. A missing, corrupt or unparseable record is not live either.
 */
export const isLiveBrainRecord = (record) => !!record && !isTombstone(record) && !record.archived;
