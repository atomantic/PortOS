import { useState, useEffect, useRef, useCallback } from 'react';
import { Container, HardDrive, Download, ArrowRightLeft, Wrench, RefreshCw, Square, RotateCw, Play, Trash2, AlertTriangle, CheckCircle2 } from '../icons';
import toast from '../ui/Toast';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import BrailleSpinner from '../BrailleSpinner';
import PageSkeleton from '../ui/PageSkeleton';
import { formatBytes, formatCount, formatDurationMs } from '../../lib/formatters';
import {
  getDatabaseStatus,
  setupNativeDatabase,
  exportDatabase,
  fixDatabase,
  syncDatabase,
  startDatabase,
  stopDatabase,
  destroyDatabase,
  getDatabaseMaintenanceStatus,
  cutoverDatabase,
  recoverDatabaseCutover,
} from '../../services/apiDatabase.js';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { safeReadJsonSession, safeWriteJsonSession, safeRemoveSession } from '../../lib/safeStorage';
import { pluralize } from '../../lib/textUtils';
import { failureMessage } from '../messages/failureMessage';

// Session-scoped: the cutover restarts this server, so the tab reloads or
// reconnects mid-operation. Persisting only for the tab's lifetime keeps a
// stale marker from resurrecting a finished operation in a future session.
const OWN_OPERATION_KEY = 'portos-database-cutover-operation';
const CUTOVER_TOAST_ID = 'portos-database-cutover';

const STAGE_LABELS = {
  accepted: 'Preparing cutover',
  quiescing: 'Draining writers',
  exporting: 'Exporting source database',
  importing: 'Importing into target',
  committing: 'Committing configuration',
  verifying: 'Restarting and verifying target',
  verified: 'Verified',
};

function BackendCard({ label, icon: Icon, backend, isActive, dbStatus, runAction, setConfirmAction, actionInProgress, busy, exportDatabase: exportDb }) {
  const data = dbStatus?.[backend];
  const isRunning = backend === 'docker' ? data?.containerRunning : data?.running;
  const canStart = backend === 'docker'
    ? data?.installed && data?.daemonRunning && !data?.containerRunning
    : data?.configured && !data?.running;
  const canDestroy = backend === 'docker'
    ? !isActive && !isRunning && data?.installed
    : !isActive && isRunning && data?.configured;
  const dockerStoppedLabel = data?.responding === false ? 'Installed, engine not responding' : 'Stopped';
  const statusLabel = isRunning ? 'Running'
    : (backend === 'docker' ? (data?.installed ? dockerStoppedLabel : 'Not installed')
      : (data?.configured ? 'Stopped' : data?.installed ? 'Not configured' : 'Not installed'));
  const statusColor = isRunning ? 'bg-port-success' : (data?.installed || data?.configured) ? 'bg-port-warning' : 'bg-port-text-muted';
  const displayLabel = backend === 'docker' ? 'Docker' : 'Native';
  const activeLabel = backend === 'docker' ? 'Native' : 'Docker';

  const btnClass = 'flex items-center gap-1.5 px-2 py-1 text-xs font-medium rounded transition-colors disabled:opacity-50';

  return (
    <div className="bg-port-bg border border-port-border rounded-lg p-3 space-y-2">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm text-port-text-muted">
          <Icon size={14} />
          <h3 className="font-medium">{label}</h3>
        </div>
        <div className="flex items-center gap-1.5">
          {isActive && (
            <span className="text-xs px-1.5 py-0.5 bg-port-accent/20 text-port-accent rounded">Active</span>
          )}
          <span aria-hidden="true" className={`w-2 h-2 rounded-full ${statusColor}`} />
        </div>
      </div>

      <div className="text-sm text-port-text">{statusLabel}</div>

      {/* Resource stats */}
      {data?.stats && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs text-port-text-muted pt-1 border-t border-port-border/50">
          <span>CPU: <span className="text-port-text/85">{data.stats.cpu}</span></span>
          <span>Memory: <span className="text-port-text/85">{data.stats.memUsage}</span></span>
          <span>Mem%: <span className="text-port-text/85">{data.stats.memPercent}</span></span>
          <span>PIDs: <span className="text-port-text/85">{data.stats.pids}</span></span>
          {data.stats.netIO && <span>Net I/O: <span className="text-port-text/85">{data.stats.netIO}</span></span>}
          {data.stats.blockIO && <span>Block I/O: <span className="text-port-text/85">{data.stats.blockIO}</span></span>}
        </div>
      )}
      {data?.diskUsage && (
        <div className="text-xs text-port-text-muted">
          Disk: <span className="text-port-text/85">{data.diskUsage}</span>
        </div>
      )}

      {/* Card actions */}
      <div className="flex flex-wrap gap-1.5 pt-1 border-t border-port-border/50">
        {/* Start / Stop */}
        {isRunning && !isActive && (
          <button
            aria-label={`Stop ${displayLabel}`}
            onClick={() => runAction(`stop-${backend}`, () => stopDatabase(backend), `${displayLabel} stopped`)}
            disabled={busy}
            className={`${btnClass} bg-port-border hover:bg-port-border/70 text-port-text`}
          >
            {actionInProgress === `stop-${backend}` ? <BrailleSpinner /> : <Square size={12} />}
            Stop
          </button>
        )}
        {canStart && (
          <button
            aria-label={`Start ${displayLabel}`}
            onClick={() => runAction(`start-${backend}`, () => startDatabase(backend), `${displayLabel} started`)}
            disabled={busy}
            className={`${btnClass} bg-port-success/20 hover:bg-port-success/30 text-port-success`}
          >
            {actionInProgress === `start-${backend}` ? <BrailleSpinner /> : <Play size={12} />}
            Start
          </button>
        )}

        {/* Export/Backup from this backend */}
        {isRunning && (
          <button
            aria-label={`Backup ${displayLabel}`}
            onClick={() => runAction(`export-${backend}`, () => exportDb(backend), (r) => `Backed up to ${r.dumpFile}`)}
            disabled={busy}
            className={`${btnClass} bg-port-border hover:bg-port-border/70 text-port-text`}
            title={`Export ${displayLabel} database to SQL dump`}
          >
            {actionInProgress === `export-${backend}` ? <BrailleSpinner /> : <Download size={12} />}
            Backup
          </button>
        )}

        {/* Non-active backend actions */}
        {!isActive && (data?.installed || data?.configured) && (
          <>
            {/* Sync data from active into this backend */}
            {isRunning ? (
              <button
                type="button"
                onClick={(event) => setConfirmAction({
                  type: 'sync',
                  label: `Replace ${displayLabel} data with ${activeLabel} data?`,
                  detail: `This replaces matching tables and their records in ${displayLabel} with a snapshot of ${activeLabel}; records are not merged. Back up ${displayLabel} first if you need to keep its current records. ${activeLabel} remains the active database.`,
                  confirmText: `Replace ${displayLabel} data`,
                  action: () => runAction(`sync-${backend}`, syncDatabase, `Data synced from ${activeLabel} to ${displayLabel}`)
                }, event.currentTarget)}
                disabled={busy}
                className={`${btnClass} bg-port-border hover:bg-port-border/70 text-port-text`}
              >
                <RotateCw size={12} />
                Replace data from {activeLabel}...
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  disabled
                  className={`${btnClass} bg-port-border/50 text-port-text-muted cursor-not-allowed`}
                  title={`${displayLabel} must be running to replace its data`}
                >
                  <RotateCw size={12} />
                  Replace data from {activeLabel}...
                </button>
                <span className="text-xs text-port-text-muted">Start {displayLabel} before replacing its data</span>
              </div>
            )}

            {/* Destroy */}
            {canDestroy && (
              <button
                type="button"
                aria-label={backend === 'docker' ? `Destroy ${displayLabel}` : undefined}
                onClick={(event) => setConfirmAction({
                  type: 'destroy',
                  label: backend === 'native' ? 'Delete the inactive Native database?' : 'Destroy Docker database and all its data?',
                  detail: backend === 'native'
                    ? 'This permanently deletes its tables and records. System PostgreSQL and other databases are kept. The active Docker database is unchanged.'
                    : 'This permanently removes the Docker database files. You can set it up again later.',
                  confirmText: `Delete ${displayLabel} database`,
                  action: () => runAction(`destroy-${backend}`, () => destroyDatabase(backend), `${displayLabel} database destroyed`)
                }, event.currentTarget)}
                disabled={busy}
                className={`${btnClass} bg-port-error/20 hover:bg-port-error/30 text-port-error`}
              >
                <Trash2 size={12} />
                {backend === 'native' ? 'Delete Native database…' : 'Destroy'}
              </button>
            )}
          </>
        )}

        {/* Setup native (when not configured) */}
        {backend === 'native' && !data?.configured && (
          <button
            aria-label={`${data?.installed ? 'Setup' : 'Install'} ${displayLabel}`}
            onClick={() => runAction('setup', setupNativeDatabase, 'Native PostgreSQL installed and configured')}
            disabled={busy}
            className={`${btnClass} bg-port-border hover:bg-port-border/70 text-port-text`}
          >
            {actionInProgress === 'setup' ? <BrailleSpinner /> : <HardDrive size={12} />}
            {data?.installed ? 'Setup' : 'Install'}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Coordinated offline backend cutover (#8811). The journal that backs
 * `GET /database/maintenance/status` is durable on disk and outlives the
 * server restart the cutover performs, so it is the single source of truth
 * for "what happened" — never the accepted-request response, a reconnect, or
 * a saved-mode change alone. Only a `fenced: false` read whose `lastCutover.id`
 * matches the operation THIS tab started counts as a verified success.
 */
function MigrationPanel({ dbStatus, maintenance, maintenanceLoading, downtimeMs, verifiedOperationId, onMigrate, onRecover, recovering, busy, recoverDisabled }) {
  if (maintenanceLoading && !maintenance) {
    return <BrailleSpinner text="Checking migration status" />;
  }
  if (!maintenance) {
    return (
      <p role="alert" className="text-sm text-port-text-muted">Unable to check migration status. Use Refresh above to retry.</p>
    );
  }

  if (maintenance.fenced) {
    const needsRecovery = maintenance.coordinator === 'exited';
    const label = STAGE_LABELS[maintenance.stage] || maintenance.stage;
    return (
      <div className={`rounded-lg p-3 space-y-2 border ${needsRecovery ? 'bg-port-error/10 border-port-error/30' : 'bg-port-accent/10 border-port-accent/20'}`}>
        <div role={needsRecovery ? 'alert' : 'status'} className="flex items-center gap-2 text-sm">
          <span aria-hidden="true">
            {needsRecovery ? <AlertTriangle size={14} className="text-port-error" /> : <BrailleSpinner />}
          </span>
          <span className={needsRecovery ? 'text-port-error' : 'text-port-accent'}>
            {maintenance.source} &rarr; {maintenance.target}: {label}
            {needsRecovery && ' (interrupted)'}
          </span>
        </div>
        {needsRecovery ? (
          <>
            <p className="text-xs text-port-text-muted">
              The cutover worker exited before finishing. It is safe to resume — the operation resumes from its recorded
              stage and will not reverse direction or repeat completed work.
            </p>
            <button
              onClick={() => onRecover(maintenance)}
              disabled={recoverDisabled}
              className="flex items-center gap-2 px-3 py-1.5 bg-port-error/20 hover:bg-port-error/30 text-port-error text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
            >
              {recovering ? <BrailleSpinner /> : <RotateCw size={14} />}
              Resume cutover
            </button>
          </>
        ) : (
          <p className="text-xs text-port-text-muted">
            PortOS will stop and restart itself to complete this. Other database actions are disabled until it finishes.
          </p>
        )}
      </div>
    );
  }

  const target = dbStatus?.mode === 'docker' ? 'native' : 'docker';
  const targetLabel = target === 'docker' ? 'Docker' : 'Native';
  const sourceLabel = dbStatus?.mode === 'docker' ? 'Docker' : 'Native';

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold text-port-text">Migration</h3>
      {maintenance.lastCutover && verifiedOperationId === maintenance.lastCutover.id && (
        <div role="status" className="flex items-center gap-2 text-sm text-port-success bg-port-success/10 border border-port-success/20 rounded-lg px-3 py-2">
          <CheckCircle2 size={14} />
          <span>
            Verified — now running on {maintenance.lastCutover.target}
            {downtimeMs != null && ` (downtime ${formatDurationMs(downtimeMs)})`}
          </span>
        </div>
      )}
      <button
        type="button"
        onClick={(event) => onMigrate({ source: dbStatus?.mode, target }, event.currentTarget)}
        disabled={busy || !dbStatus?.mode}
        className="flex items-center gap-2 px-3 py-1.5 bg-port-border hover:bg-port-border/70 text-port-text text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
      >
        <ArrowRightLeft size={14} />
        Migrate {sourceLabel} &rarr; {targetLabel}
      </button>
      <p className="text-xs text-port-text-muted">
        Stops PortOS, transfers data, commits the new backend, and restarts — verifying the restarted server before
        reporting success. Expect brief downtime. Backups remain available regardless.
      </p>
    </div>
  );
}

export function DatabaseTab() {
  const [dbStatus, setDbStatus] = useState(null);
  const [dbLoading, setDbLoading] = useState(true);
  const [actionInProgress, setActionInProgress] = useState(null);
  const [progress, setProgress] = useState(null);
  const [confirmAction, setConfirmAction] = useState(null);
  const confirmOpenerRef = useRef(null);
  const openConfirmation = (action, opener) => {
    confirmOpenerRef.current = opener;
    setConfirmAction(action);
  };
  const [maintenance, setMaintenance] = useState(null);
  const [maintenanceLoading, setMaintenanceLoading] = useState(true);
  const [recovering, setRecovering] = useState(false);
  const [downtimeMs, setDowntimeMs] = useState(null);
  // The operation id THIS tab has confirmed verified, if any. Pinned to an id
  // (not a bare boolean) so a later CLI/other-tab cutover replacing
  // `maintenance.lastCutover` with a DIFFERENT operation can't make this tab
  // keep showing an earlier success as if it were that new operation's.
  const [verifiedOperationId, setVerifiedOperationId] = useState(null);
  const progressTimer = useRef(null);
  // The operation THIS tab started, if any: { id, source, target, acceptedAt }.
  // Session-scoped because the server restarts mid-operation; a page reload in
  // the same tab must still recognize its own cutover once it reconciles.
  const ownOperationRef = useRef(safeReadJsonSession(OWN_OPERATION_KEY));
  const wentDownAtRef = useRef(null);
  // Bumped by every reconcile call AND by the optimistic snapshot handleMigrate
  // / handleRecover set right after acceptance. A status read applies its
  // result only if it is still the latest — otherwise a slow, stale GET
  // (in flight before this tab accepted a cutover) could resolve afterward
  // and overwrite the just-established fence with old idle data.
  const reconcileSeqRef = useRef(0);

  const loadStatus = useCallback(() => {
    setDbLoading(true);
    getDatabaseStatus({ silent: true })
      .then(setDbStatus)
      .catch((err) => toast.error(failureMessage('Could not load database status', err)))
      .finally(() => setDbLoading(false));
  }, []);

  const reconcileMaintenance = useCallback(() => {
    const seq = ++reconcileSeqRef.current;
    setMaintenanceLoading(true);
    getDatabaseMaintenanceStatus()
      .then((status) => {
        if (seq !== reconcileSeqRef.current) return; // superseded — see reconcileSeqRef above
        setMaintenance(status);
        const own = ownOperationRef.current;
        if (!own) return;
        if (status.fenced && status.id !== own.id) {
          // A different operation is fenced (e.g. started from the CLI) —
          // this tab's own marker no longer applies.
          ownOperationRef.current = null;
          safeRemoveSession(OWN_OPERATION_KEY);
          toast.dismiss(CUTOVER_TOAST_ID);
          return;
        }
        if (!status.fenced) {
          if (status.lastCutover?.id === own.id) {
            const downtime = wentDownAtRef.current ? Date.now() - wentDownAtRef.current : null;
            setDowntimeMs(downtime);
            setVerifiedOperationId(own.id);
            toast.success(`Database migrated to ${status.lastCutover.target}`, { id: CUTOVER_TOAST_ID });
          } else {
            // No matching verified record — cancelled or superseded. Never
            // claim success for an accepted-but-unresolved operation.
            toast.dismiss(CUTOVER_TOAST_ID);
          }
          ownOperationRef.current = null;
          safeRemoveSession(OWN_OPERATION_KEY);
          wentDownAtRef.current = null;
        } else if (status.coordinator === 'exited') {
          toast.error('Database cutover was interrupted and needs recovery.', { id: CUTOVER_TOAST_ID });
        }
      })
      // A failed read (e.g. the server is mid-restart) tells us nothing new —
      // keep whatever fence state we last confirmed rather than dropping to
      // null, which would read as idle and re-enable competing actions while
      // a cutover may still be in flight. Only a first-ever failed read has
      // nothing to preserve, which correctly renders "unable to check".
      .catch(() => { if (seq === reconcileSeqRef.current) setMaintenance((prev) => prev); })
      .finally(() => { if (seq === reconcileSeqRef.current) setMaintenanceLoading(false); });
  }, []);

  useEffect(() => {
    loadStatus();
    reconcileMaintenance();

    const handleProgress = (data) => {
      clearTimeout(progressTimer.current);
      setProgress(data.message ? { event: data.event, message: data.message } : null);
      if (data.event === 'complete') {
        progressTimer.current = setTimeout(() => setProgress(null), 3000);
        loadStatus();
      }
      if (data.event === 'error') {
        progressTimer.current = setTimeout(() => setProgress(null), 5000);
      }
    };

    // Push, don't poll: the cutover restarts this server, so there is no
    // event stream during that gap. Socket.IO's own reconnect (not a
    // client-driven interval) is the signal that it's safe to re-read the
    // durable maintenance journal. Reconcile on EVERY connect, including the
    // first — a page reloaded while the server was still down gets its
    // mount-time HTTP reads refused, and this is the only later signal that
    // it's back. A duplicate read right after a successful mount fetch is
    // harmless.
    const handleConnect = () => {
      loadStatus();
      reconcileMaintenance();
    };
    const handleDisconnect = () => {
      if (ownOperationRef.current && wentDownAtRef.current == null) {
        wentDownAtRef.current = Date.now();
      }
    };

    const stopDatabaseProgress = subscribeSocketEvent('database:progress', handleProgress);
    const stopConnect = subscribeSocketEvent('connect', handleConnect);
    const stopDisconnect = subscribeSocketEvent('disconnect', handleDisconnect);
    return () => {
      stopDatabaseProgress();
      stopConnect();
      stopDisconnect();
      clearTimeout(progressTimer.current);
    };
  }, [loadStatus, reconcileMaintenance]);

  const runAction = useCallback((key, fn, successMsg) => {
    setConfirmAction(null);
    setActionInProgress(key);
    fn()
      .then((result) => {
        // Legacy/defensive: a resolved `success: false` is a failure, never a success toast.
        if (result?.success === false) {
          toast.error(result.output || result.error || 'Database operation failed');
          loadStatus();
          return;
        }
        if (successMsg) toast.success(typeof successMsg === 'function' ? successMsg(result) : successMsg);
        loadStatus();
      })
      .catch(() => { /* request() already surfaces API errors as a toast */ })
      .finally(() => setActionInProgress(null));
  }, [loadStatus]);

  const handleMigrate = useCallback((direction) => {
    setConfirmAction(null);
    setActionInProgress('cutover');
    cutoverDatabase(direction)
      .then((accepted) => {
        const own = { id: accepted.id, source: accepted.source, target: accepted.target, acceptedAt: Date.now() };
        ownOperationRef.current = own;
        safeWriteJsonSession(OWN_OPERATION_KEY, own);
        wentDownAtRef.current = null;
        setDowntimeMs(null);
        setVerifiedOperationId(null);
        // Accepted only — never a success toast. PortOS is about to restart.
        toast.loading(`Cutover accepted (${accepted.source} → ${accepted.target}) — PortOS will restart`, {
          id: CUTOVER_TOAST_ID, duration: Infinity,
        });
        // Invalidate any in-flight status read from BEFORE acceptance — it
        // could still resolve with stale idle data and clobber this snapshot.
        reconcileSeqRef.current += 1;
        setMaintenance({ id: accepted.id, stage: accepted.stage, source: accepted.source, target: accepted.target, coordinator: 'unclaimed', fenced: true });
      })
      .catch(() => { /* request() already surfaces API errors as a toast */ })
      .finally(() => setActionInProgress(null));
  }, []);

  const handleRecover = useCallback((operation) => {
    setRecovering(true);
    recoverDatabaseCutover(operation.id)
      .then(() => {
        // Claim the same operation id — even a tab that only resumed it
        // (rather than starting it) should see the eventual verified result.
        const own = { id: operation.id, source: operation.source, target: operation.target, acceptedAt: Date.now() };
        ownOperationRef.current = own;
        safeWriteJsonSession(OWN_OPERATION_KEY, own);
        wentDownAtRef.current = null;
        setDowntimeMs(null);
        setVerifiedOperationId(null);
        toast.loading('Resuming interrupted cutover — PortOS will restart', { id: CUTOVER_TOAST_ID, duration: Infinity });
        reconcileMaintenance();
      })
      .catch(() => { /* request() already surfaces API errors as a toast */ })
      .finally(() => setRecovering(false));
  }, [reconcileMaintenance]);

  // Fail closed: an unknown maintenance read (never loaded yet, or a failed
  // re-read with nothing previously confirmed — see reconcileMaintenance)
  // counts as busy too, not just a confirmed fence. A CLI operator (or
  // another tab) can hold a fence this browser has no session-storage record
  // of, so "we don't know" must disable competing actions exactly like a
  // confirmed one does — only a successful `fenced: false` read re-enables them.
  const busy = actionInProgress != null || recovering || maintenance == null || Boolean(maintenance?.fenced);
  // The Recover button lives INSIDE the fenced/interrupted state, so it must
  // not be gated by `maintenance.fenced` — that would make it permanently
  // disabled the one time it needs to be clickable.
  const recoverDisabled = actionInProgress != null || recovering;

  return (
    <div className="space-y-4">
      <h2 className="sr-only">Database</h2>
      <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-5">
        {/* Connection summary */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <span aria-hidden="true" className={`w-2 h-2 rounded-full ${dbStatus?.connected ? 'bg-port-success' : 'bg-port-error'}`} />
            <span className="text-sm text-port-text/85">
              {dbStatus?.connected ? 'Connected' : dbStatus ? 'Disconnected' : ''}
              {dbStatus?.memoryCount != null && ` — ${formatCount(dbStatus.memoryCount)} memories`}
              {dbStatus?.dbBytes != null && ` — ${formatBytes(dbStatus.dbBytes)}`}
              {dbStatus?.tableCount != null && ` (${pluralize(dbStatus.tableCount, 'table')})`}
            </span>
          </div>
          <button
            onClick={() => { loadStatus(); reconcileMaintenance(); }}
            disabled={dbLoading}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-port-text-muted hover:text-port-text transition-colors"
            title="Refresh status" aria-label="Refresh status"
          >
            <RefreshCw size={14} className={dbLoading ? 'animate-spin' : ''} />
          </button>
        </div>

        {dbLoading && !dbStatus ? (
          <PageSkeleton header="none" label="Loading database status" layout="grid" gridColsClass="sm:grid-cols-2" cards={2} sidebar={false} />
        ) : dbStatus ? (
          <>
            {/* Backend cards with inline actions */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <BackendCard
                label="Docker" icon={Container} backend="docker"
                isActive={dbStatus.mode === 'docker'} dbStatus={dbStatus}
                runAction={runAction} setConfirmAction={openConfirmation}
                actionInProgress={actionInProgress} busy={busy}
                exportDatabase={exportDatabase}
              />
              <BackendCard
                label="Native" icon={HardDrive} backend="native"
                isActive={dbStatus.mode === 'native'} dbStatus={dbStatus}
                runAction={runAction} setConfirmAction={openConfirmation}
                actionInProgress={actionInProgress} busy={busy}
                exportDatabase={exportDatabase}
              />
            </div>

            <MigrationPanel
              dbStatus={dbStatus}
              maintenance={maintenance}
              maintenanceLoading={maintenanceLoading}
              downtimeMs={downtimeMs}
              verifiedOperationId={verifiedOperationId}
              onMigrate={(direction, opener) => openConfirmation({
                type: 'migrate',
                label: `Migrate from ${direction.source} to ${direction.target}?`,
                detail: 'PortOS stops itself, transfers the data, and restarts on the new backend. This causes brief downtime and cannot be cancelled once the transfer starts.',
                confirmText: direction.target === 'docker' ? 'Migrate to Docker' : 'Migrate to Native',
                action: () => handleMigrate(direction),
              }, opener)}
              onRecover={handleRecover}
              recovering={recovering}
              busy={busy}
              recoverDisabled={recoverDisabled}
            />

            <div role="status" className={progress && progress.event !== 'error'
              ? 'flex items-center gap-2 text-sm text-port-accent bg-port-accent/10 border border-port-accent/20 rounded-lg px-3 py-2'
              : 'sr-only'}
            >
              {progress && progress.event !== 'error' && (
                <><span aria-hidden="true"><BrailleSpinner /></span> {progress.message}</>
              )}
            </div>
            {progress?.event === 'error' && (
              <p role="alert" className="text-sm text-port-error bg-port-error/10 border border-port-error/30 rounded-lg px-3 py-2">
                {progress.message}
              </p>
            )}

            {confirmAction && (
              <InlineConfirmRow
                key={confirmAction.label}
                question={confirmAction.label}
                description={confirmAction.detail}
                confirmText={confirmAction.confirmText}
                tone={confirmAction.type === 'destroy' ? 'error' : 'warning'}
                confirmDisabled={busy}
                onConfirm={confirmAction.action}
                onCancel={() => setConfirmAction(null)}
                autoFocus
                dismissOnEscape
                returnFocusRef={confirmOpenerRef}
              />
            )}

            {/* Global actions */}
            {!dbStatus.connected && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => runAction('fix', fixDatabase, 'Database fixed')}
                  disabled={busy}
                  className="flex items-center gap-2 px-3 py-1.5 bg-port-error/20 hover:bg-port-error/30 text-port-error text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
                  title="Fix stale PID files and other issues"
                >
                  {actionInProgress === 'fix' ? <BrailleSpinner /> : <Wrench size={14} />}
                  Fix
                </button>
              </div>
            )}
          </>
        ) : (
          <p role="alert" className="text-sm text-port-text-muted">Unable to load database status</p>
        )}
      </div>
    </div>
  );
}

export default DatabaseTab;
