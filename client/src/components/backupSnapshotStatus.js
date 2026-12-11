// Derives the status label and restore availability for a backup snapshot.

import { pluralize } from '../lib/textUtils';

export function getBackupSnapshotStatus(snapshot) {
  const label = snapshot.deletionPending ? 'Deletion pending'
    : snapshot.interrupted ? 'Interrupted'
    : snapshot.incomplete ? 'Still being written…'
    : snapshot.failed ? 'Backup failed — download available for salvage'
    : pluralize(snapshot.fileCount, 'file');
  const restoreBlockedReason = snapshot.deletionPending ? 'A snapshot pending deletion cannot be restored'
    : snapshot.interrupted ? 'An interrupted backup snapshot cannot be restored'
    : snapshot.incomplete ? 'A snapshot still being written cannot be restored'
    : snapshot.failed ? 'Failed backup snapshots can only be downloaded for salvage'
    : undefined;
  return { label, restoreBlockedReason };
}
