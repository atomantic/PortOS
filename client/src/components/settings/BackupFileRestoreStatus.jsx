/** The file restore that waits for PortOS to restart, or how the last one ended, with what the user can do about it. */
import { useEffect, useRef, useState } from 'react';
import { dismissFileRestore } from '../../services/apiSystem.js';
import { pluralize } from '../../lib/textUtils';
import { AlertTriangle, CheckCircle, RotateCcw } from '../icons';
import Banner from '../ui/Banner';
import toast from '../ui/Toast';

function RestoreNotes({ result }) {
  const kept = [
    ...(result.restoredLegacyStores ?? []).map(store => store.parkedAs),
    result.restoredLegacyLedger?.parkedAs,
  ].filter(Boolean);
  return (
    <>
      {result.verification === 'unverified' && <p>This older snapshot has no integrity manifest, so PortOS could not verify its files.</p>}
      {kept.length > 0 && <p>Data in an older format was converted. The replaced data was kept as <code>{kept.join(', ')}</code>.</p>}
      <p>Reload other open PortOS pages to see the restored data.</p>
    </>
  );
}

export default function BackupFileRestoreStatus({ fileRestore, onChange, size = 'md', className }) {
  const [removing, setRemoving] = useState(false);
  const { waiting, result } = fileRestore ?? {};
  // The restore can replace what every view of this page has read, so the page starts again before it shows the result.
  const awaitedId = useRef(waiting?.id ?? null);
  const bannerRef = useRef(null);
  useEffect(() => {
    if (waiting && waiting.id !== awaitedId.current) {
      awaitedId.current = waiting.id;
      // The user confirmed the restore in the snapshot list, which can be a screen away from here.
      bannerRef.current?.scrollIntoView?.({ block: 'center' });
    } else if (!waiting && result && result.id === awaitedId.current) window.location.reload();
  }, [waiting, result]);
  const shown = waiting ?? result;
  if (!shown) return null;

  const remove = async () => {
    setRemoving(true);
    try {
      await dismissFileRestore(shown.id, { silent: true });
      onChange({ waiting: null, result: waiting ? result : null });
    } catch (error) {
      toast.error(`Could not ${waiting ? 'cancel the restore' : 'dismiss the message'}: ${error.message}`);
    } finally {
      setRemoving(false);
    }
  };
  const removeButton = (
    <button type="button" onClick={remove} disabled={removing} className="block min-h-[40px] underline disabled:opacity-50">
      {waiting ? 'Cancel restore' : 'Dismiss'}
    </button>
  );
  const snapshot = <>snapshot <code>{shown.snapshotId}</code>{shown.subdirFilter && <> (folder <code>{shown.subdirFilter}</code>)</>}</>;

  if (waiting?.restarting) {
    return (
      <Banner ref={bannerRef} tone="info" icon={RotateCcw} size={size} className={className} title="Restoring files. PortOS is restarting">
        PortOS copies the files of {snapshot} before it opens again. That takes about as long as the preview did, and longer when many files changed. This page reloads and shows the result when PortOS is back.
      </Banner>
    );
  }
  if (waiting) {
    return (
      <Banner ref={bannerRef} tone="warning" icon={RotateCcw} size={size} className={className} title="Restart PortOS to restore the files">
        <p>The restore of {snapshot} waits, because PortOS could not restart itself. It replaces the changes that you make to these files until then.</p>
        {removeButton}
      </Banner>
    );
  }
  if (result.outcome === 'completed') {
    return (
      <Banner tone="success" icon={CheckCircle} size={size} className={className} title="Files restored">
        <p>PortOS restored {snapshot}{result.changedFiles != null && `: ${pluralize(result.changedFiles, 'file')} changed`}.</p>
        <RestoreNotes result={result} />
        {removeButton}
      </Banner>
    );
  }
  return (
    <Banner tone="error" icon={AlertTriangle} size={size} className={className} title={result.partial ? 'The file restore stopped before it ended' : 'The file restore failed'}>
      {result.error && <p>{result.error}</p>}
      <p>{result.partial ? 'Some files may already be replaced. Restore the snapshot again to replace the rest.' : 'No file was changed. Fix the cause, then restore the snapshot again.'}</p>
      {removeButton}
    </Banner>
  );
}
