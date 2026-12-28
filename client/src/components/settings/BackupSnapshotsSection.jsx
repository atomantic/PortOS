import { useId, useState } from 'react';
import { Archive, Download, Trash2 } from '../icons';
import { formatBytes } from '../../lib/formatters';
import { pluralize } from '../../lib/textUtils';
import { useBackupSnapshotDownload } from '../../hooks/useBackupSnapshotDownload';
import BrailleSpinner from '../BrailleSpinner';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import CollapsibleSection from '../ui/CollapsibleSection';
import FullDiskAccessSteps from '../ui/FullDiskAccessSteps';
import Modal from '../ui/Modal';
import BackupRehearsalReport from './BackupRehearsalReport';
import { getBackupSnapshotStatus } from '../backupSnapshotStatus';
import { useBackupRehearsal } from './useBackupRehearsal';

export default function BackupSnapshotsSection({
  snapshots, snapshotState, snapshotAccessTarget, saving, dirty, open, onOpenChange, refreshSnapshots,
  restoreAction, handleRestoreFiles, handleRestoreDb, closeRestore, confirmRestoreDb,
  deleteTarget, handleDeleteSnapshot, closeDelete, confirmDeleteSnapshot,
  deletingIds, finishDeleteAnimation,
}) {
  const snapshotsPanelId = useId();
  const [allSnapshots, setAllSnapshots] = useState(false);
  const rehearsal = useBackupRehearsal();
  const restoring = restoreAction?.phase === 'restore';
  const restoreTarget = restoring || restoreAction?.phase === 'confirm' ? restoreAction : null;
  const actionsBlocked = !!(restoreAction || deleteTarget || rehearsal.target);
  const { downloadingId, download: handleDownloadSnapshot } = useBackupSnapshotDownload();
  const snapshotSummary = snapshotState === 'error'
    ? 'Unavailable — open to retry'
    : snapshotState === 'loading' ? 'Loading…'
    : snapshotState !== 'loaded' ? 'Open to load'
    : snapshots.length > 0
    ? `${snapshots.length} ${snapshots.length === 1 ? 'snapshot' : 'snapshots'}`
    : 'No snapshots yet';

  return (
    <>
      <div className="border-t border-port-border pt-5">
        {restoreAction?.phase === 'preview' && (
          <BrailleSpinner text={`Preparing database restore preview for ${restoreAction.snapshotId}…`} className="block px-1 text-sm" />
        )}
        {rehearsal.target && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-port-border px-3 py-2">
            <BrailleSpinner text={`${rehearsal.progress} · ${rehearsal.target.id}`} className="text-sm" />
            <button type="button" onClick={rehearsal.cancel} disabled={rehearsal.cancelDisabled}
              className="min-h-10 rounded-lg border border-port-border px-3 text-sm hover:bg-port-border disabled:opacity-50">
              Cancel rehearsal
            </button>
          </div>
        )}
        {rehearsal.error && <p role="alert" className="mb-2 text-sm text-port-error">{rehearsal.error}</p>}
        <CollapsibleSection
          label="Snapshot history"
          icon={Archive}
          summary={snapshotSummary}
          id={snapshotsPanelId}
          open={open}
          onOpenChange={onOpenChange}
          size="bar"
          className="space-y-3"
          bodyClassName="space-y-2 pt-2"
        >
          {snapshotAccessTarget && !saving ? (
            <div className="space-y-3 text-sm">
              <p role="alert" className="text-port-warning">macOS denied access to the backup folder.</p>
              <FullDiskAccessSteps recheckFolderAccess target={snapshotAccessTarget} onRecheck={refreshSnapshots} rechecking={snapshotState === 'loading'} />
            </div>
          ) : saving || snapshotState === 'idle' || snapshotState === 'loading' ? (
            <BrailleSpinner text="Loading snapshot history" />
          ) : snapshotState === 'error' ? (
            <div className="text-sm text-port-warning">
              Snapshot history is unavailable.{' '}
              <button type="button" onClick={refreshSnapshots} className="px-3 py-2 border border-port-border rounded-lg hover:bg-port-border">Retry</button>
            </div>
          ) : snapshots.length === 0 ? (
            <p className="text-sm text-port-text-muted">No snapshots have been recorded on this machine yet.</p>
          ) : (
            <>
              <ul className="space-y-1.5">
                {(allSnapshots ? snapshots : snapshots.slice(0, 10)).map((snap) => {
                  const identity = snap.selectionKey;
                  const report = rehearsal.reportFor(snap);
                  const { label, restoreBlockedReason } = getBackupSnapshotStatus(snap);
                  const snapshotLabel = snap.sourceLabel ? `${snap.id} (${snap.sourceLabel})` : snap.id;
                  const statusClassName = snap.deletionPending || snap.interrupted
                    ? 'text-port-warning'
                    : snap.failed ? 'text-port-error' : 'text-port-text-muted';
                  return (
                    <li key={identity}>
                      <CollapsibleListItem
                        removing={deletingIds.has(identity)}
                        spacing="0.375rem"
                        onExited={() => finishDeleteAnimation(identity)}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs bg-port-bg border border-port-border rounded-lg px-2.5 py-1.5">
                          <span className="min-w-0">
                            <span className="block text-port-text/85 truncate">{snap.id}</span>
                            <span className="block text-port-text-muted truncate">Source: {snap.sourceLabel}</span>
                            <span className={`block ${statusClassName}`}>{label}</span>
                          </span>
                          <span className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleDownloadSnapshot(snap)}
                              disabled={downloadingId !== null || snap.incomplete || snap.interrupted}
                              aria-label={`Download snapshot ${snap.id}`}
                              className="px-2 py-2 min-h-[40px] bg-port-border hover:bg-port-border/70 text-port-text rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              {downloadingId === identity ? <BrailleSpinner /> : <Download size={14} />}
                              Download
                            </button>
                            <button
                              type="button"
                              onClick={() => rehearsal.start(snap)}
                              aria-label={`Rehearse restore for snapshot ${snapshotLabel}`}
                              disabled={actionsBlocked || saving || dirty || snap.failed || snap.incomplete || snap.interrupted}
                              title={dirty ? 'Save backup settings before rehearsing a restore' : undefined}
                              className="px-2 py-2 min-h-[40px] bg-port-border hover:bg-port-border/70 text-port-text rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              Rehearse restore
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRestoreFiles(snap)}
                              aria-label={`Restore files from snapshot ${snapshotLabel}`}
                              disabled={actionsBlocked || Boolean(restoreBlockedReason) || deletingIds.has(identity)}
                              title={restoreBlockedReason}
                              className="px-2 py-2 min-h-[40px] bg-port-border hover:bg-port-border/70 text-port-text rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              Restore files
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRestoreDb(snap)}
                              aria-label={`Restore DB from snapshot ${snapshotLabel}`}
                              disabled={actionsBlocked || Boolean(restoreBlockedReason)}
                              title={restoreBlockedReason}
                              className="px-2 py-2 min-h-[40px] bg-port-border hover:bg-port-border/70 text-port-text rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              Restore DB
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteSnapshot(snap)}
                              disabled={actionsBlocked || snap.incomplete}
                              title={snap.deletionPending ? 'Retry snapshot deletion' : 'Permanently delete this snapshot'}
                              aria-label={`Delete snapshot ${snap.id}`}
                              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] bg-port-border hover:bg-port-error/80 text-port-text rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              <Trash2 size={14} />
                            </button>
                          </span>
                        </div>
                        {report && <BackupRehearsalReport report={report} />}
                      </CollapsibleListItem>
                    </li>
                  );
                })}
              </ul>
              {snapshots.length > 10 && (
                <button
                  type="button"
                  onClick={() => setAllSnapshots(previous => !previous)}
                  aria-expanded={allSnapshots}
                  className="text-xs text-port-accent hover:text-port-accent/80 transition-colors min-h-[32px]"
                >
                  {allSnapshots ? 'Show newest 10 snapshots' : `Show all ${snapshots.length} snapshots`}
                </button>
              )}
            </>
          )}
        </CollapsibleSection>
      </div>

      <Modal
        open={!!restoreTarget}
        onClose={closeRestore}
        closeOnBackdrop={!restoring}
        closeOnEsc={!restoring}
        size="sm"
        usePortal
        ariaLabel="Restore database"
      >
        <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-4">
          <h3 className="text-port-text text-sm font-medium">Restore database?</h3>
          <p className="text-sm text-port-text-muted">
            This replays <code>portos-db.sql</code> from snapshot <code className="text-port-text/85">{restoreTarget?.request.snapshotId}</code>
            {' '}on <span className="text-port-text/85">{restoreTarget?.sourceLabel}</span>
            {restoreTarget?.preview && <> ({formatBytes(restoreTarget.preview.sizeBytes || 0)} · {pluralize(restoreTarget.preview.tableCount, 'table')})</>}
            {' '}as a full replacement of the live PostgreSQL database. All current application tables and rows are replaced, including tables added after this snapshot. Newer tables are recreated empty and current migrations run afterward.
          </p>
          {restoring && <BrailleSpinner text="Restoring database…" />}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={closeRestore} disabled={restoring} className="px-3 py-2 text-sm text-port-text-muted hover:text-port-text transition-colors disabled:opacity-50">Cancel</button>
            <button type="button" onClick={confirmRestoreDb} disabled={restoring || saving} className="px-3 py-2 text-sm bg-port-warning hover:bg-port-warning/80 text-port-on-warning font-medium rounded-lg transition-colors disabled:opacity-50">Restore</button>
          </div>
        </div>
      </Modal>

      <Modal
        open={!!deleteTarget}
        onClose={closeDelete}
        size="sm"
        usePortal
        ariaLabel="Delete snapshot"
      >
        <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-4">
          <h3 className="text-port-text text-sm font-medium">Delete snapshot?</h3>
          <p className="text-sm text-port-text-muted">
            This permanently deletes snapshot <code className="text-port-text/85">{deleteTarget?.snapshotId}</code>
            {' '}on <span className="text-port-text/85">{deleteTarget?.sourceLabel}</span>, including its files and database dump. This cannot be undone.
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={closeDelete} className="px-3 py-2 text-sm text-port-text-muted hover:text-port-text transition-colors">Cancel</button>
            <button type="button" onClick={confirmDeleteSnapshot} disabled={!!restoreAction || saving} className="px-3 py-2 text-sm bg-port-error hover:bg-port-error/80 text-port-on-error font-medium rounded-lg transition-colors disabled:opacity-50">Delete</button>
          </div>
        </div>
      </Modal>
    </>
  );
}
