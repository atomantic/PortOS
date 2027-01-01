import { useEffect, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { useSseProgress } from '../../hooks/useSseProgress';
import { backupRehearsalUrl, cancelBackupRehearsal } from '../../services/apiSystem';

const STAGES = {
  preflight: 'Checking snapshot and rehearsal targets',
  manifest: 'Checking the PostgreSQL dump and manifest',
  assetSample: 'Verifying asset checksums',
  rsyncDryRun: 'Checking file transfer with rsync',
  databaseImage: 'Downloading the PostgreSQL image',
  dbReplay: 'Replaying into isolated PostgreSQL',
  schemaSmoke: 'Checking restored schema and row counts',
  cleanup: 'Cleaning up rehearsal storage',
};

export function useBackupRehearsal() {
  const [target, setTarget] = useState(null);
  const [reports, setReports] = useState({});
  const [error, setError] = useState(null);
  const [cancelingRun, setCancelingRun] = useState(null);
  const mounted = useMounted();
  const url = target ? backupRehearsalUrl(target.id, target.source) : null;
  const { latest, latestUrl } = useSseProgress(url, { method: 'POST', maxFrames: 0 });
  const frame = target && latestUrl === url ? latest : null;

  useEffect(() => {
    if (frame?.type === 'complete') {
      setReports(previous => ({ ...previous, [target.selectionKey]: frame.report }));
      setTarget(null);
    } else if (frame?.type === 'error') {
      const message = frame.kind === 'connection_lost' ? 'The rehearsal connection closed. Reopen snapshot history to check for a saved report.' : frame.message;
      setError(message || 'Restore rehearsal failed.');
      setTarget(null);
    }
  }, [frame, target]);

  const start = snapshot => {
    setError(null);
    setCancelingRun(null);
    setTarget(snapshot);
  };
  const cancel = async () => {
    if (!frame?.runId) return;
    setError(null);
    setCancelingRun(frame.runId);
    try {
      await cancelBackupRehearsal(target.id, frame.runId, { silent: true });
    } catch (err) {
      if (mounted.current && err.status !== 404) {
        setCancelingRun(previous => previous === frame.runId ? null : previous);
        setError('Could not cancel the rehearsal. Try again.');
      }
    }
  };
  const canceling = !!cancelingRun && cancelingRun === frame?.runId;
  return {
    target, error, start, cancel, cancelDisabled: canceling || !frame?.runId || frame.stage === 'cleanup',
    progress: canceling && frame?.stage !== 'cleanup' ? 'Canceling restore rehearsal' : STAGES[frame?.stage] ?? 'Starting restore rehearsal',
    reportFor: snapshot => {
      const local = reports[snapshot.selectionKey];
      if (!local) return snapshot.rehearsal;
      return (snapshot.rehearsal?.completedAt ?? '') > local.completedAt ? snapshot.rehearsal : local;
    },
  };
}
