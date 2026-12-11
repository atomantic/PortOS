/**
 * One-at-a-time backup snapshot download with toast feedback.
 *
 * Use when: Dashboard and Settings backup snapshot lists.
 */

import { useCallback, useState } from 'react';
import { downloadBackupSnapshot } from '../services/apiSystem.js';
import toast from '../components/ui/Toast';

export function useBackupSnapshotDownload() {
  const [downloadingId, setDownloadingId] = useState(null);
  const download = useCallback((snapshot) => {
    setDownloadingId(snapshot.selectionKey || `${snapshot.source || 'current'}/${snapshot.id}`);
    const request = snapshot.source
      ? downloadBackupSnapshot(snapshot.id, snapshot.source)
      : downloadBackupSnapshot(snapshot.id);
    request
      .then(() => toast.success('Snapshot downloaded'))
      // Dismissing the browser's save dialog is a choice, not a failure.
      .catch(err => { if (err?.name !== 'AbortError') toast.error(`Download failed: ${err.message}`); })
      .finally(() => setDownloadingId(null));
  }, []);
  return { downloadingId, download };
}
