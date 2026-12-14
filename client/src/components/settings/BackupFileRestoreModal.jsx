import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { pluralize } from '../../lib/textUtils';
import { restoreBackup } from '../../services/apiSystem.js';
import { AlertTriangle, CheckCircle, Eye, RotateCcw } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import Modal from '../ui/Modal';
import toast from '../ui/Toast';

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

export default function BackupFileRestoreModal({ snapshot, onClose, onRestoringChange, showDatabaseSettingsLink = false }) {
  const headingId = useId();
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
  const [restoring, setRestoring] = useState(false);
  const restoringRef = useRef(false);

  useEffect(() => () => { previewGenerationRef.current += 1; }, []);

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
    if (!previewMatchesCurrentRequest || restoringRef.current) return;

    restoringRef.current = true;
    setRestoring(true);
    onRestoringChange?.(true);
    const result = await restoreBackup({
      ...acceptedPreview.request,
      dryRun: false,
    }, { silent: true }).catch(err => {
      toast.error(`Restore failed: ${err.message}`);
      return null;
    });
    restoringRef.current = false;
    setRestoring(false);
    onRestoringChange?.(false);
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
  }, [acceptedPreview, onClose, onRestoringChange, previewMatchesCurrentRequest]);

  const handleClose = () => {
    if (!restoringRef.current) onClose();
  };

  const preview = previewMatchesCurrentRequest ? acceptedPreview.result : null;
  const hasTypeConflicts = Boolean(preview?.typeConflicts?.length);
  const canRestore = hasTypeConflicts || Boolean(preview?.changedFiles?.length);

  return (
    <Modal
      open
      onClose={handleClose}
      closeOnBackdrop={!restoring}
      closeOnEsc={!restoring}
      ariaLabelledBy={headingId}
      panelClassName="p-4 bg-port-card rounded-xl border border-port-border space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 id={headingId} className="min-w-0 break-words text-sm font-semibold text-gray-300">
          Restore files from snapshot: {snapshot.id}
        </h3>
        <button
          type="button"
          onClick={handleClose}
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
        {showDatabaseSettingsLink && (
          <Link to="/settings/backup" className="mt-1 inline-block text-xs text-port-accent hover:underline">
            Restore PostgreSQL records in Backup settings
          </Link>
        )}
      </div>

      {/* Preview button */}
      <button
        type="button"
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
          type="button"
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
    </Modal>
  );
}
