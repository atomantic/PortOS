/** Leaf EventEmitter and entity-type list for Brain storage broadcasts. */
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

export const brainEvents = new EventEmitter();
