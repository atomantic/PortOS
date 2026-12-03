import { useState, memo, useCallback, useId, useRef } from 'react';
import { Link } from '../lib/router/index.js';
import {HardDrive,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  RotateCcw,
  Download,
  Eye,
  AlertTriangle,
  CheckCircle,
  XCircle,
  Clock} from './icons';
import BrailleSpinner from './BrailleSpinner';
import toast from './ui/Toast';
import { restoreBackup, getBackupSnapshots, downloadBackupSnapshot, getBackupStatus } from '../services/apiSystem.js';
import { useBackupRun } from '../hooks/useBackupRun';
import { useSocketResource } from '../hooks/useSocketResource';
import { useTimeTick } from '../hooks/useTimeTick';
import { equalByKeys, equalListByKeys } from '../lib/compareHelpers';
import { formatCount, formatDurationMs, timeAgo, timeUntil } from '../utils/formatters';
import { pluralize } from '../lib/textUtils';

const RESOURCE_EVENTS = ['backup:changed'];

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function computeHealth(status) {
  if (!status || status.status === 'error') return 'critical';
  // Degraded snapshots need operator attention before recovery.
  if (status.status === 'degraded') return 'warning';
  if (status.status === 'never') return 'warning';
  if (status.status === 'running') return 'healthy';
  if (!status.lastRun) return 'warning';
  const hoursSince = (Date.now() - new Date(status.lastRun).getTime()) / (1000 * 60 * 60);
  if (hoursSince < 25) return 'healthy';
  if (hoursSince < 49) return 'warning';
  return 'critical';
}

const HEALTH_STYLES = {
  healthy: {
    dot: 'bg-port-success',
    text: 'text-port-success',
    icon: CheckCircle
  },
  warning: {
    dot: 'bg-port-warning',
    text: 'text-port-warning',
    icon: AlertTriangle
  },
  critical: {
    dot: 'bg-port-error',
    text: 'text-port-error',
    icon: XCircle
  }
};

const snapshotIdentity = (snapshot) =>
  snapshot.selectionKey || `${snapshot.source || 'current'}/${snapshot.id}`;
const snapshotSourceLabel = (snapshot) =>
  snapshot.sourceLabel || snapshot.source || 'Current machine';
const legacyStoreNames = (stores, status) =>
  stores.filter(store => store.status === status).map(store => store.store).join(', ');
const restoreRequest = (snapshot, filter, adoptIdentity) => ({
  snapshotId: snapshot.id,
  ...(snapshot.source ? { source: snapshot.source } : {}),
  subdirFilter: filter.trim() || null,
  ...(adoptIdentity ? { adoptIdentity: true } : {}),
});

// ---------------------------------------------------------------------------
// RestorePanel
// ---------------------------------------------------------------------------

function RestorePanel({ snapshot, onClose, restoring, onRestoreStateChange }) {
  const filterId = useId();
  const adoptIdentityId = useId();
  const [filter, setFilter] = useState('');
  // Kept apart from the accepted preview so the adopt checkbox stays on screen
  // while toggling it invalidates that preview (#12596).
  const [identityMismatch, setIdentityMismatch] = useState(null);
  const [adoptIdentity, setAdoptIdentity] = useState(false);
  const [acceptedPreview, setAcceptedPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const previewGenerationRef = useRef(0);

  const currentRequest = restoreRequest(snapshot, filter, adoptIdentity);
  const previewMatchesCurrentRequest = acceptedPreview
    && acceptedPreview.request.snapshotId === currentRequest.snapshotId
    && acceptedPreview.request.source === currentRequest.source
    && acceptedPreview.request.subdirFilter === currentRequest.subdirFilter
    && acceptedPreview.request.adoptIdentity === currentRequest.adoptIdentity;

  const invalidatePreview = useCallback(() => {
    previewGenerationRef.current += 1;
    setAcceptedPreview(null);
    setPreviewing(false);
  }, []);

  const handleFilterChange = useCallback((event) => {
    invalidatePreview();
    setFilter(event.target.value);
    setIdentityMismatch(null);
    setAdoptIdentity(false);
  }, [invalidatePreview]);

  const handleAdoptIdentityChange = useCallback((event) => {
    invalidatePreview();
    setAdoptIdentity(event.target.checked);
  }, [invalidatePreview]);

  const handlePreview = useCallback(async () => {
    const generation = previewGenerationRef.current + 1;
    previewGenerationRef.current = generation;
    const request = restoreRequest(snapshot, filter, adoptIdentity);
    setPreviewing(true);
    setAcceptedPreview(null);
    const outcome = await restoreBackup({
      ...request,
      dryRun: true,
    }, { silent: true }).then(
      previewResult => ({ previewResult }),
      previewError => ({ previewError }),
    );

    if (previewGenerationRef.current !== generation) return;
    setPreviewing(false);
    if (outcome.previewError) {
      toast.error(`Preview failed: ${outcome.previewError.message}`);
      return;
    }
    if (outcome.previewResult) {
      const { identityPreserved, identityAdopted } = outcome.previewResult;
      const mismatch = identityPreserved ?? identityAdopted ?? null;
      setIdentityMismatch(mismatch);
      // Never send an adoption the operator can no longer see or uncheck.
      if (!mismatch) setAdoptIdentity(false);
      setAcceptedPreview({ request: mismatch ? request : restoreRequest(snapshot, filter, false), result: outcome.previewResult });
    }
  }, [snapshot, filter, adoptIdentity]);

  const handleRestore = useCallback(async () => {
    if (!previewMatchesCurrentRequest || restoring) return;

    onRestoreStateChange(snapshotIdentity(snapshot));
    const result = await restoreBackup({
      ...acceptedPreview.request,
      dryRun: false,
    }, { silent: true }).catch(err => {
      toast.error(`Restore failed: ${err.message}`);
      return null;
    });
    onRestoreStateChange(null);
    if (result) {
      // Execution re-verifies the snapshot; report its status after the preview closes.
      const suffix = result.verification?.status === 'unverified' ? ' (unverified legacy snapshot)' : '';
      const parked = (result.restoredLegacyStores ?? []).filter(store => store.parkedAs).map(store => store.parkedAs);
      const conversion = parked.length > 0 ? `. Converted older-format data; the replaced stores were kept as ${parked.join(', ')}` : '';
      const replayed = result.restoredLegacyMigrations?.status === 'applied'
        ? `. Ran the ${pluralize(result.restoredLegacyMigrations.names.length, 'data migration')} the snapshot predates through ${result.restoredLegacyMigrations.through}`
        : '';
      const ledger = result.restoredLegacyLedger?.status === 'adopted'
        ? `. Adopted the snapshot's migration record${result.restoredLegacyLedger.parkedAs ? ` (previous record kept as ${result.restoredLegacyLedger.parkedAs})` : ''}; restart PortOS to re-run the migrations it predates`
        : '';
      toast.success(`File restore complete — ${result.changedFiles?.length ?? 0} file(s) restored${suffix}${conversion}${replayed}${ledger}`);
      onClose();
    }
  }, [acceptedPreview, onClose, onRestoreStateChange, previewMatchesCurrentRequest, restoring, snapshot]);

  const preview = previewMatchesCurrentRequest ? acceptedPreview.result : null;
  const hasTypeConflicts = Boolean(preview?.typeConflicts?.length);
  const canRestore = hasTypeConflicts || Boolean(preview?.changedFiles?.length);

  return (
    <div className="mt-3 p-3 bg-port-bg rounded-lg border border-port-border space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-gray-300">
          Restore files from snapshot: {snapshot.id}
        </span>
        <button
          onClick={onClose}
          disabled={restoring}
          className="text-gray-500 hover:text-gray-300 transition-colors text-xs min-h-[32px] px-1 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Cancel
        </button>
      </div>

      <p className="text-xs text-gray-500">Source: {snapshotSourceLabel(snapshot)}</p>

      {/* Subdirectory filter */}
      <div>
        <label htmlFor={filterId} className="block text-xs text-gray-500 mb-1">
          File restore folder (optional)
        </label>
        <input
          id={filterId}
          type="text"
          value={filter}
          onChange={handleFilterChange}
          disabled={restoring}
          placeholder="e.g., brain"
          className="w-full bg-port-card border border-port-border rounded px-3 py-1.5 text-sm text-white placeholder-gray-600 focus:outline-hidden focus:border-port-accent"
        />
        <p className="mt-1 text-xs text-gray-600">
          Leave blank to restore all backed-up files in the data directory. Existing files may be overwritten; files absent from the snapshot are kept. PostgreSQL records are not restored here.
        </p>
        <Link to="/settings/backup" className="mt-1 inline-block text-xs text-port-accent hover:underline">
          Restore PostgreSQL records in Backup settings
        </Link>
      </div>

      {/* Preview button */}
      <button
        onClick={handlePreview}
        disabled={previewing || restoring}
        className="flex items-center gap-2 px-3 py-1.5 bg-port-border hover:bg-port-border/70 text-gray-300 rounded text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed min-h-[36px]"
      >
        {previewing ? (
          <BrailleSpinner />
        ) : (
          <Eye size={14} />
        )}
        Preview changes
      </button>

      {identityMismatch && (
        <div className="space-y-2 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs text-port-warning" role="alert">
          <p className="flex items-start gap-1.5">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              This snapshot belongs to another federation identity ({identityMismatch.snapshotInstanceId ?? 'unreadable'}) than this machine ({identityMismatch.liveInstanceId ?? 'unreadable'}). {adoptIdentity
                ? 'Its instances.json (identity, peers and pair secrets) will replace this machine\'s. If that machine is still running, both will claim the same tasks and sync records.'
                : 'This machine keeps its own instances.json, so it stays a separate peer; every other file restores normally.'}
            </span>
          </p>
          <label htmlFor={adoptIdentityId} className="flex items-start gap-2 text-gray-300">
            <input
              id={adoptIdentityId}
              type="checkbox"
              checked={adoptIdentity}
              onChange={handleAdoptIdentityChange}
              disabled={restoring}
              className="mt-0.5"
            />
            <span>Adopt the snapshot&apos;s identity — only if the machine that made it is retired</span>
          </label>
        </div>
      )}

      {/* Dry-run results */}
      {preview && (
        <div>
          {preview.verification?.status === 'verified' && (
            <p className="mb-2 flex items-center gap-1.5 text-xs text-port-success" role="status">
              <CheckCircle size={13} />
              Snapshot integrity verified ({preview.verification.checkedFiles} selected file(s)).
            </p>
          )}
          {preview.verification?.status === 'unverified' && (
            <p className="mb-2 flex items-start gap-1.5 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs text-port-warning" role="alert">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              Legacy snapshot: no integrity manifest is available. PortOS cannot verify these backup bytes before restore.
            </p>
          )}
          {preview.ledgerGap?.count > 0 && (
            <p className="mb-2 flex items-start gap-1.5 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs text-port-warning" role="alert">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">
                This snapshot predates {pluralize(preview.ledgerGap.count, 'data migration')} this install has applied ({preview.ledgerGap.names.join(', ')}). A folder restore keeps this install&apos;s migration record, so restored files may stay in their older format. A full restore (leave the folder blank) re-runs the missing migrations on the next start.
              </span>
            </p>
          )}
          {preview.restoredLegacyLedger && (
            <p className="mb-2 flex items-start gap-1.5 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs text-port-warning" role="alert">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">
                {preview.restoredLegacyLedger.status === 'unreadable'
                  ? <>This snapshot&apos;s migration record (<code>migrations/.applied.json</code>) is unreadable, so this install keeps its own record and no migration re-runs over the restored files; repair the snapshot copy or run the migrations by hand afterwards.</>
                  : <>This snapshot keeps its migration record in the older <code>migrations/.applied.json</code> location. Restoring installs it as this install&apos;s record (the current one is kept as <code>migrations.applied.json.pre-restore-&lt;time&gt;</code>) so the next start re-runs every migration the snapshot predates.</>}
              </span>
            </p>
          )}
          {preview.restoredLegacyStores?.length > 0 && (
            <p className="mb-2 flex items-start gap-1.5 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs text-port-warning" role="alert">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">
                {legacyStoreNames(preview.restoredLegacyStores, 'pending') && (
                  <>This snapshot keeps {legacyStoreNames(preview.restoredLegacyStores, 'pending')} in an older single-file format. Restoring converts it to the current format and moves this install&apos;s copy aside to <code>&lt;store&gt;.pre-restore-&lt;time&gt;</code> instead of merging the two. </>
                )}
                {legacyStoreNames(preview.restoredLegacyStores, 'unreadable') && (
                  <>The snapshot copy of {legacyStoreNames(preview.restoredLegacyStores, 'unreadable')} is unreadable, so it is restored as-is without conversion and its records stay hidden until the file is repaired.</>
                )}
              </span>
            </p>
          )}
          {preview.restoredLegacyMigrations && (
            <p className="mb-2 flex items-start gap-1.5 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs text-port-warning" role="alert">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">
                This snapshot predates {pluralize(preview.restoredLegacyMigrations.names.length, 'data migration')} up to <code>{preview.restoredLegacyMigrations.through}</code>. Restoring runs them right away, in order, so its records convert exactly as an upgrade would; later migrations run on the next start.
              </span>
            </p>
          )}
          {hasTypeConflicts && (
            <div className="mb-2 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs text-port-warning" role="alert">
              <p>Restore will replace these live entries. Any files inside a replaced directory will be removed.</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {preview.typeConflicts.map(({ path, liveType, snapshotType }) => (
                  <li key={path} className="break-words"><code>{path}</code> ({liveType} → {snapshotType})</li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-xs text-gray-500 mb-1">
            {preview.changedFiles?.length ?? 0} file(s) would change:
          </p>
          {preview.changedFiles?.length > 0 ? (
            <div className="max-h-36 overflow-y-auto space-y-0.5 rounded bg-port-bg/60 p-2">
              {preview.changedFiles.map((f, i) => (
                <div key={i} className="text-xs text-gray-400 font-mono truncate">{f}</div>
              ))}
            </div>
          ) : !hasTypeConflicts && (
            <p className="text-xs text-port-success">No backed-up files need copying in this scope. PostgreSQL data was not checked.</p>
          )}
        </div>
      )}

      {/* Restore button (only active after preview) */}
      {preview && (
        <button
          onClick={handleRestore}
          disabled={restoring || !canRestore}
          className="flex items-center gap-2 px-3 py-1.5 bg-port-error hover:bg-port-error/80 text-white rounded text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed min-h-[36px]"
        >
          {restoring ? (
            <BrailleSpinner />
          ) : (
            <RotateCcw size={14} />
          )}
          {hasTypeConflicts ? 'Restore and replace entries' : preview.changedFiles?.length
            ? `Restore ${preview.changedFiles.length} file(s)`
            : 'Nothing to restore'}
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// SnapshotList
// ---------------------------------------------------------------------------

function SnapshotList({ restoringSnapshotId, onRestoreStateChange }) {
  // Let errors throw — `useSocketResource` preserves the last-good data on
  // transient failures. A `.catch(() => null)` here would wipe the snapshot
  // list on every blip per the hook's documented gotcha.
  const { data: snapshots, loading, error, refetch } = useSocketResource(
    () => getBackupSnapshots({ silent: true }),
    {
      events: RESOURCE_EVENTS,
      // Snapshots only change when a new backup lands or the rotation prunes
      // the oldest — walk every rendered tuple (id + fileCount) so a stale
      // server-side fileCount recount or a middle-row mutation can't hide
      // behind the head/tail id check.
      compare: (prev, next) => prev != null && equalListByKeys(prev, next, [
        'selectionKey', 'id', 'source', 'fileCount', 'incomplete', 'failed', 'interrupted', 'deletionPending',
      ]),
    },
  );
  const [selectedId, setSelectedId] = useState(null);
  const [downloadingId, setDownloadingId] = useState(null);

  const handleDownload = useCallback((snapshot) => {
    const identity = snapshotIdentity(snapshot);
    setDownloadingId(identity);
    const download = snapshot.source
      ? downloadBackupSnapshot(snapshot.id, snapshot.source)
      : downloadBackupSnapshot(snapshot.id);
    download
      .then(() => toast.success('Snapshot downloaded'))
      // Dismissing the browser's save dialog is a choice, not a failure.
      .catch(err => { if (err?.name !== 'AbortError') toast.error(`Download failed: ${err.message}`); })
      .finally(() => setDownloadingId(null));
  }, []);

  if (loading) {
    return (
      <div className="mt-3 flex items-center gap-2 text-xs text-gray-500">
        <BrailleSpinner text="Loading snapshots..." />
      </div>
    );
  }

  const inventoryError = error && (
    <div role="alert" className="mt-3 text-xs text-port-warning">
      <p>Snapshot inventory unavailable.{snapshots !== null ? ' Previously loaded inventory is stale.' : ''}</p>
      <button onClick={() => refetch()} className="mt-1 min-h-[32px] text-port-accent">
        Retry snapshot inventory
      </button>
    </div>
  );

  if (!snapshots || snapshots.length === 0) {
    if (error) return inventoryError;
    return (
      <p className="mt-3 text-xs text-gray-500">No snapshots found.</p>
    );
  }

  return (
    <div className="mt-3 space-y-1">
      {inventoryError}
      {snapshots.map(snap => (
        <div key={snapshotIdentity(snap)}>
          <div className="flex items-center justify-between gap-2 py-1.5 px-2 rounded bg-port-bg/50 hover:bg-port-bg/80 transition-colors">
            <div className="min-w-0 flex-1">
              <div className="text-xs text-gray-300 font-mono truncate">{snap.id}</div>
              <div className="text-xs text-gray-500 truncate">Source: {snapshotSourceLabel(snap)}</div>
              <div className="text-xs text-gray-600">
                {snap.deletionPending
                  ? 'Deletion pending'
                  : snap.interrupted
                  ? 'Interrupted'
                  : snap.incomplete
                  ? 'Still being written…'
                  : snap.failed
                    ? 'Backup failed — download available for salvage'
                    : pluralize(snap.fileCount, 'file')}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                onClick={() => handleDownload(snap)}
                // Deliberately disabled across every row, not just this one:
                // each download spawns a tar over the whole snapshot on the
                // same external drive, so two at once only thrash the disk.
                disabled={downloadingId !== null || snap.incomplete || snap.interrupted}
                aria-label={`Download snapshot ${snap.id} from ${snapshotSourceLabel(snap)}`}
                className="flex items-center gap-1 px-2 py-1 text-xs text-port-accent hover:text-port-accent/80 transition-colors disabled:opacity-50 disabled:cursor-not-allowed min-h-[32px]"
              >
                {downloadingId === snapshotIdentity(snap) ? <BrailleSpinner /> : <Download size={12} />}
                Download
              </button>
              <button
                onClick={() => setSelectedId(selectedId === snapshotIdentity(snap) ? null : snapshotIdentity(snap))}
                disabled={snap.incomplete || snap.failed || snap.interrupted || restoringSnapshotId !== null}
                title={snap.deletionPending
                  ? 'A snapshot pending deletion cannot be restored'
                  : snap.interrupted ? 'An interrupted backup snapshot cannot be restored'
                  : snap.failed ? 'Failed backup snapshots can only be downloaded for salvage' : undefined}
                className="flex items-center gap-1 px-2 py-1 text-xs text-port-accent hover:text-port-accent/80 transition-colors disabled:opacity-50 disabled:cursor-not-allowed min-h-[32px]"
              >
                <RotateCcw size={12} />
                Restore
              </button>
            </div>
          </div>
          {selectedId === snapshotIdentity(snap) && !snap.incomplete && !snap.failed && !snap.interrupted && (
            <RestorePanel
              snapshot={snap}
              onClose={() => setSelectedId(null)}
              restoring={restoringSnapshotId === snapshotIdentity(snap)}
              onRestoreStateChange={onRestoreStateChange}
            />
          )}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// BackupWidget
// ---------------------------------------------------------------------------

const BackupWidget = memo(function BackupWidget() {
  // Let errors throw — `useSocketResource` preserves the last-good status on
  // transient failures so a blip doesn't drop the widget to its loading state.
  const { data: status, updateData: updateStatus } = useSocketResource(
    () => getBackupStatus({ silent: true }),
    {
      events: RESOURCE_EVENTS,
      // Backup state only flips when a new run starts/finishes — comparing the
      // monotonic timestamps + status + error + destPath captures every
      // visible change at the widget's resolution. Avoids redundant re-renders
      // that would re-compute relative-time labels for no visual benefit.
      compare: (prev, next) => prev != null && equalByKeys(prev, next, [
        'status', 'lastRun', 'nextRun', 'error', 'filesChanged', 'filesCopied', 'filesLinked', 'cutMs', 'deltaFiles', 'preCutRecopied', 'destPath',
      ]),
    },
  );
  const [handleBackupNow, triggering] = useBackupRun(result => {
    updateStatus(previous => ({
      ...previous,
      status: result.status,
      lastRun: result.lastRun,
      filesChanged: result.filesChanged,
      filesCopied: result.filesCopied,
      filesLinked: result.filesLinked,
      cutMs: result.cutMs,
      deltaFiles: result.deltaFiles,
      preCutRecopied: result.preCutRecopied,
      pgBackup: result.pgBackup,
      error: result.error ?? (result.pgBackup?.status === 'failed' ? `DB dump ${result.pgBackup.reason}` : null),
    }));
  });
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [restoringSnapshotId, setRestoringSnapshotId] = useState(null);
  // Tick every minute so the dedup-skipped widget still recomputes
  // `relativeTime(lastRun/nextRun)` labels and the `computeHealth` 25h/49h
  // thresholds when wall-clock time crosses a boundary even though the resource
  // payload is unchanged.
  useTimeTick(60000);

  const health = computeHealth(status);
  const { dot, text, icon: HealthIcon } = HEALTH_STYLES[health];

  const isRunning = status?.status === 'running';
  const isNever = status?.status === 'never';

  return (
    <div className="@container min-w-0 bg-port-card border border-port-border rounded-xl p-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 mb-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className={`p-2 rounded-lg ${health === 'healthy' ? 'bg-port-success/10' : health === 'warning' ? 'bg-port-warning/10' : 'bg-port-error/10'}`}>
            <HardDrive className={`w-5 h-5 ${text}`} />
          </div>
          <div className="min-w-0">
            <h2 className="text-base @sm:text-lg font-semibold leading-tight text-white">Backup</h2>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
              <span className={`w-2 h-2 rounded-full inline-block ${dot}`} />
              <span className={text}>
                {health.charAt(0).toUpperCase() + health.slice(1)}
              </span>
              {isRunning && (
                <span className="text-gray-500 flex items-center gap-1">
                  <BrailleSpinner />
                  Running...
                </span>
              )}
            </div>
          </div>
        </div>
        <Link
          to="/settings"
          className="flex shrink-0 items-center gap-1 text-sm text-port-accent hover:text-port-accent/80 transition-colors min-h-[40px] px-2"
        >
          <span className="@max-xs:sr-only">Settings</span>
          <ChevronRight size={16} />
        </Link>
      </div>

      {/* Status info */}
      {!isNever ? (
        <div className="grid grid-cols-1 @xs:grid-cols-2 gap-3 mb-4">
          <div className="bg-port-bg/50 rounded-lg p-3">
            <div className="flex items-center gap-2 mb-1">
              <Clock size={14} className="text-gray-400" />
              <span className="text-xs text-gray-500">Last backup</span>
            </div>
            <div className="text-sm font-semibold text-white truncate">
              {status?.lastRun ? timeAgo(status.lastRun) : '—'}
            </div>
            {status?.filesCopied != null && status?.filesLinked != null ? (
              <div className="text-xs text-gray-400">{formatCount(status.filesCopied)} copied · {formatCount(status.filesLinked)} linked</div>
            ) : status?.filesChanged != null && (
              <div className="text-xs text-gray-600">{pluralize(status.filesChanged, 'file')} changed</div>
            )}
            {status?.preCutRecopied > 0 && (
              <div className="text-xs text-gray-400">{formatCount(status.preCutRecopied)} recopied before pausing writes</div>
            )}
            {status?.cutMs != null && (
              <div className="text-xs text-gray-400">
                Writes paused for {status.cutMs < 1000 ? `${status.cutMs} ms` : formatDurationMs(status.cutMs)}
                {status.deltaFiles != null && ` · ${pluralize(status.deltaFiles, 'path')} reconciled`}
              </div>
            )}
          </div>
          <div className="bg-port-bg/50 rounded-lg p-3">
            <div className="flex items-center gap-2 mb-1">
              <HealthIcon size={14} className={text} />
              <span className="text-xs text-gray-500">Next backup</span>
            </div>
            <div className="text-sm font-semibold text-white truncate">
              {status?.nextRun ? timeUntil(status.nextRun) : '—'}
            </div>
            {status?.destPath && (
              <div className="text-xs text-gray-600 truncate" title={status.destPath}>
                {status.destPath}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="mb-4 p-3 rounded-lg bg-port-warning/10 border border-port-warning/20">
          <p className="text-sm text-port-warning font-medium">No backups yet</p>
          <p className="text-xs text-gray-500 mt-1">
            Configure a destination path in Settings, then trigger a manual backup to get started.
          </p>
        </div>
      )}

      {/* Error message */}
      {status?.status === 'degraded' && status.error && (
        <div role="status" className="mb-4 p-3 rounded-lg bg-port-warning/10 border border-port-warning/20 flex items-start gap-2">
          <AlertTriangle size={14} className="text-port-warning shrink-0 mt-0.5" />
          <p className="text-xs text-port-warning">{status.error}</p>
        </div>
      )}
      {status?.status === 'error' && status.error && (
        <div role="status" className="mb-4 p-3 rounded-lg bg-port-error/10 border border-port-error/20 flex items-start gap-2">
          <XCircle size={14} className="text-port-error shrink-0 mt-0.5" />
          <p className="text-xs text-port-error">{status.error}</p>
        </div>
      )}

      {/* Actions row */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Backup Now button */}
        <button
          onClick={handleBackupNow}
          disabled={triggering || isRunning}
          className="flex items-center gap-2 px-3 py-2 bg-port-accent hover:bg-port-accent/80 text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed min-h-[40px]"
        >
          {triggering ? (
            <BrailleSpinner />
          ) : (
            <RefreshCw size={14} />
          )}
          Backup Now
        </button>

        {/* Toggle snapshots */}
        <button
          onClick={() => setSnapshotsOpen(prev => !prev)}
          disabled={restoringSnapshotId !== null}
          className="flex items-center gap-1.5 px-3 py-2 bg-port-border/50 hover:bg-port-border text-gray-300 rounded-lg text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed min-h-[40px]"
        >
          <ChevronDown
            size={14}
            className={`transition-transform ${snapshotsOpen ? 'rotate-180' : ''}`}
          />
          Snapshots
        </button>
      </div>

      {/* Snapshots section */}
      {snapshotsOpen && (
        <div className="mt-4 pt-4 border-t border-port-border">
          <SnapshotList
            restoringSnapshotId={restoringSnapshotId}
            onRestoreStateChange={setRestoringSnapshotId}
          />
        </div>
      )}
    </div>
  );
});

export default BackupWidget;
