/** Leaf EventEmitter, entity-type list and storage-layout version of the Brain stores. */
import { EventEmitter } from 'node:events';

// The entity stores that participate in peer sync (records with IDs).
// Canonical list — sync, tombstone GC, origin backfill, and the per-type
// collectionStore construction all derive from it so adding a type can't
// silently drop out of one of those paths. (Boot-time migrations keep their own
// frozen copy by necessity — migrations run before the service layer is wired
// up — see scripts/migrations/080-*.js and 200-*.js.)
export const BRAIN_ENTITY_TYPES = Object.freeze([
  'people', 'projects', 'ideas', 'admin', 'memories', 'links', 'buckets',
  'journals', 'inbox', 'songs', 'threads',
]);

// The type-level storage-layout version. Bumped by a migration that changes the
// on-disk layout; distinct from any per-record field-shape version (brain
// records carry none). Migration 200 stamps this on every brain type index.
export const BRAIN_STORE_SCHEMA_VERSION = 1;

export const brainEvents = new EventEmitter();
