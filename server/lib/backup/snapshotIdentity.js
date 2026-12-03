/** Identify snapshot reservations and their machine-local destination namespace. */
import { hostname } from 'node:os';

export const SNAPSHOT_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})?$/i;

// Snapshots live under snapshots/<hostname>/<snapshotId> so a single shared
// destination (e.g. iCloud) can host backups from multiple machines without
// their snapshot IDs colliding.
export const MACHINE_HOST = hostname().toLowerCase().replace(/[^\w.-]/g, '_') || 'unknown';
