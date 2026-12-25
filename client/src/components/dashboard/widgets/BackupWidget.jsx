// Manages backup status, snapshots, and restore actions from the dashboard.

import { useState, memo } from 'react';
import { Link } from '../../../lib/router/index.js';
import {HardDrive,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  RotateCcw,
  Download,
  AlertTriangle,
  CheckCircle,
  XCircle,
  Clock} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import { SkeletonLines, SkeletonRegion } from '../../ui/Skeleton';
import { getBackupSnapshots, getBackupStatus } from '../../../services/apiSystem.js';
import { useBackupRun } from '../../../hooks/useBackupRun';
import { useBackupSnapshotDownload } from '../../../hooks/useBackupSnapshotDownload';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { useTimeTick } from '../../../hooks/useTimeTick';
import { equalByKeys, equalListByKeys } from '../../../lib/compareHelpers';
import { formatCount, formatDurationMs, formatLastSuccessfulRun, timeAgo, timeUntil } from '../../../lib/formatters';
import { pluralize } from '../../../lib/textUtils';
import { getBackupSnapshotStatus } from '../../backupSnapshotStatus';
import BackupFileRestoreModal from '../../settings/BackupFileRestoreModal';
import BackupFileRestoreStatus from '../../settings/BackupFileRestoreStatus';

const RESOURCE_EVENTS = ['backup:changed'];

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function computeHealth(status) {
  if (status.status === 'error') return 'critical';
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

const HEALTH_BACKGROUNDS = {
  healthy: 'bg-port-success/10',
  warning: 'bg-port-warning/10',
  critical: 'bg-port-error/10'
};

const UNKNOWN_STYLE = { dot: 'bg-gray-500', text: 'text-gray-400' };

const snapshotIdentity = (snapshot) =>
  snapshot.selectionKey || `${snapshot.source || 'current'}/${snapshot.id}`;
const fileRestoreKey = ({ fileRestore }) =>
  [fileRestore?.waiting?.id, fileRestore?.waiting?.restarting, fileRestore?.result?.id].join();
const snapshotSourceLabel = (snapshot) =>
  snapshot.sourceLabel || snapshot.source || 'Current machine';

// ---------------------------------------------------------------------------
// SnapshotList
// ---------------------------------------------------------------------------

function SnapshotList({ restoring, onRestoringChange, onRestoreStaged }) {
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
  const { downloadingId, download: handleDownload } = useBackupSnapshotDownload();

  if (loading) {
    return (
      <SkeletonRegion label="Loading backup snapshots" className="mt-3">
        <SkeletonLines tone="border" widths={['w-3/4', 'w-1/2']} heightClass="h-3.5" />
      </SkeletonRegion>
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
      {snapshots.map(snap => {
        const { label, restoreBlockedReason } = getBackupSnapshotStatus(snap);
        return (
          <div key={snapshotIdentity(snap)}>
            <div className="flex items-center justify-between gap-2 py-1.5 px-2 rounded bg-port-bg/50 hover:bg-port-bg/80 transition-colors">
              <div className="min-w-0 flex-1">
                <div className="text-xs text-gray-300 font-mono truncate">{snap.id}</div>
                <div className="text-xs text-gray-500 truncate">Source: {snapshotSourceLabel(snap)}</div>
                <div className="text-xs text-gray-600">{label}</div>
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
                  onClick={() => setSelectedId(snapshotIdentity(snap))}
                  disabled={Boolean(restoreBlockedReason) || restoring}
                  title={restoreBlockedReason}
                  className="flex items-center gap-1 px-2 py-1 text-xs text-port-accent hover:text-port-accent/80 transition-colors disabled:opacity-50 disabled:cursor-not-allowed min-h-[32px]"
                >
                  <RotateCcw size={12} />
                  Restore
                </button>
              </div>
            </div>
            {selectedId === snapshotIdentity(snap) && !restoreBlockedReason && (
              <BackupFileRestoreModal
                snapshot={snap}
                onClose={() => setSelectedId(null)}
                onStaged={onRestoreStaged}
                onRestoringChange={onRestoringChange}
                showDatabaseSettingsLink
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// BackupWidget
// ---------------------------------------------------------------------------

const BackupWidget = memo(function BackupWidget() {
  // Let errors throw — `useSocketResource` preserves the last-good status on
  // transient failures so a blip doesn't drop the widget to its loading state.
  const { data: status, loading, error, refetch, updateData: updateStatus } = useSocketResource(
    () => getBackupStatus({ silent: true }),
    {
      events: RESOURCE_EVENTS,
      // Backup state only flips when a new run starts/finishes — comparing the
      // monotonic timestamps + status + error + destPath captures every
      // visible change at the widget's resolution. Avoids redundant re-renders
      // that would re-compute relative-time labels for no visual benefit.
      compare: (prev, next) => prev != null && equalByKeys(prev, next, [
        'status', 'lastRun', 'lastSuccessfulRun', 'nextRun', 'error', 'filesChanged', 'filesCopied', 'filesLinked', 'cutMs', 'deltaFiles', 'preCutRecopied', 'destPath',
      ]) && fileRestoreKey(prev) === fileRestoreKey(next),
    },
  );
  const [handleBackupNow, triggering] = useBackupRun(result => {
    updateStatus(previous => ({
      ...previous,
      status: result.status,
      lastRun: result.lastRun,
      // Only a fully successful run is a new complete snapshot.
      lastSuccessfulRun: result.status === 'ok' ? result.lastRun : previous.lastSuccessfulRun,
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
  const setFileRestore = fileRestore => updateStatus(previous => ({ ...previous, fileRestore }));
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // Tick every minute so the dedup-skipped widget still recomputes
  // `relativeTime(lastRun/nextRun)` labels and the `computeHealth` 25h/49h
  // thresholds when wall-clock time crosses a boundary even though the resource
  // payload is unchanged.
  useTimeTick(60000);

  // An unread or unreadable status is not a health verdict: only a loaded
  // status reaches `computeHealth`.
  const health = status ? computeHealth(status) : null;
  const { dot, text, icon: HealthIcon } = HEALTH_STYLES[health] ?? UNKNOWN_STYLE;

  const isRunning = status?.status === 'running';
  const isNever = status?.status === 'never';
  // `lastRun` also records failed attempts, including while a retry runs.
  const lastRunIncomplete = status?.status === 'error' || status?.status === 'degraded'
    || (isRunning && status.lastSuccessfulRun !== undefined && status.lastSuccessfulRun !== status.lastRun);
  // The status carries `destPath` only for the operator, so an absent field says
  // nothing; a present but empty one means the server will refuse a run.
  const noDestination = status?.destPath === null || status?.destPath === '';

  const header = (
    <div className="flex items-center justify-between gap-2 mb-4">
      <div className="flex min-w-0 items-center gap-3">
        <div className={`p-2 rounded-lg ${HEALTH_BACKGROUNDS[health] ?? 'bg-port-border/50'}`}>
          <HardDrive className={`w-5 h-5 ${text}`} />
        </div>
        <div className="min-w-0">
          <h2 className="text-base @sm:text-lg font-semibold leading-tight text-white">Backup</h2>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
            {health && (
              <>
                <span className={`w-2 h-2 rounded-full inline-block ${dot}`} />
                <span className={text}>
                  {health.charAt(0).toUpperCase() + health.slice(1)}
                </span>
              </>
            )}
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
        to="/settings/backup"
        className="flex shrink-0 items-center gap-1 text-sm text-port-accent hover:text-port-accent/80 transition-colors min-h-[40px] px-2"
      >
        <span className="@max-xs:sr-only">Settings</span>
        <ChevronRight size={16} />
      </Link>
    </div>
  );

  if (!status) {
    return (
      <div className="@container min-w-0 bg-port-card border border-port-border rounded-xl p-4">
        {header}
        {loading ? (
          <SkeletonRegion label="Loading backup status" className="py-1">
            <SkeletonLines tone="border" widths={['w-2/3', 'w-1/2']} heightClass="h-3.5" />
          </SkeletonRegion>
        ) : (
          <div role="alert" className="text-xs text-port-warning">
            <p>Backup status unavailable.</p>
            <button type="button" onClick={refetch} className="mt-1 min-h-[40px] text-port-accent">
              Retry
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="@container min-w-0 bg-port-card border border-port-border rounded-xl p-4">
      {header}

      {error && (
        <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-2 p-3 rounded-lg bg-port-warning/10 border border-port-warning/20">
          <p className="text-xs text-port-warning">Backup status refresh failed. Showing the last known status.</p>
          <button type="button" onClick={refetch} className="min-h-[40px] px-2 text-xs text-port-accent">
            Retry
          </button>
        </div>
      )}

      <BackupFileRestoreStatus fileRestore={status.fileRestore} onChange={setFileRestore} size="sm" className="mb-4" />

      {/* Status info */}
      {!isNever ? (
        <div className="grid grid-cols-1 @xs:grid-cols-2 gap-3 mb-4">
          <div className="bg-port-bg/50 rounded-lg p-3">
            <div className="flex items-center gap-2 mb-1">
              <Clock size={14} className="text-gray-400" />
              <span className="text-xs text-gray-500">{lastRunIncomplete ? 'Last attempt' : 'Last backup'}</span>
            </div>
            <div className="text-sm font-semibold text-white truncate">
              {status?.lastRun ? timeAgo(status.lastRun) : '—'}
            </div>
            {lastRunIncomplete && (
              <div className="text-xs text-port-text-muted">
                Last successful run: <span className="text-port-text">{formatLastSuccessfulRun(status.lastSuccessfulRun)}</span>
              </div>
            )}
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

      {noDestination && (
        <div role="status" className="mb-4 p-3 rounded-lg bg-port-warning/10 border border-port-warning/20 text-xs text-port-warning">
          No backup destination is set.{' '}
          <Link to="/settings/backup" className="text-port-accent underline">Choose a destination</Link>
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
          disabled={triggering || isRunning || noDestination}
          className="port-btn port-btn-primary flex gap-2 min-h-[40px]"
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
          type="button"
          aria-expanded={Boolean(snapshotsOpen)}
          onClick={() => setSnapshotsOpen(prev => !prev)}
          disabled={restoring}
          className="flex items-center gap-1.5 px-3 py-2 bg-port-border/50 hover:bg-port-border text-gray-300 rounded-lg text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed min-h-[40px]"
        >
          <ChevronDown aria-hidden="true"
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
            restoring={restoring}
            onRestoringChange={setRestoring}
            onRestoreStaged={setFileRestore}
          />
        </div>
      )}
    </div>
  );
});

export default BackupWidget;
