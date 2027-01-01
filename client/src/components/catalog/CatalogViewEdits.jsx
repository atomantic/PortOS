import { useCallback, useEffect, useRef, useState } from 'react';
import QuickImageEdit from '../media/QuickImageEdit';
import MediaJobThumb from '../pipeline/MediaJobThumb';
import CatalogMediaTile from './CatalogMediaTile';
import toast from '../ui/Toast';
import useMounted from '../../hooks/useMounted';
import { safeReadJsonSession, safeWriteJsonSession, safeRemoveSession } from '../../lib/safeStorage';
import { acceptCatalogViewEdit } from '../../services/apiCatalog';
import { cancelMediaJob } from '../../services/apiMediaJobs';
import { viewEditRole } from '../../../../server/lib/catalog/catalogSurfaceMaps.js';

const matchesSource = (candidate, image) => image
  && candidate.library?.derivedFrom?.mediaKey === image.mediaKey
  && candidate.library?.derivedFrom?.kind === image.kind;

/** Contextual edits remain unassigned references until explicitly accepted.
 * The catalog image hook files their role/lineage durably; session storage
 * remembers the in-flight job for a tab revisit, never the selection decision.
 */
export default function CatalogViewEdits({ ingredientId, slot, label, image, media, missingMedia, readOnly, open, onClose, onChanged }) {
  const storageKey = `catalog_view_edit_${ingredientId}_${slot}`;
  const mounted = useMounted();
  const [pending, setPending] = useState(() => {
    const saved = safeReadJsonSession(storageKey, null);
    return typeof saved?.jobId === 'string' ? saved : null;
  });
  const [canceling, setCanceling] = useState(false);
  const [accepting, setAccepting] = useState(null);
  const [accepted, setAccepted] = useState(null);
  const [error, setError] = useState('');
  const acceptingRef = useRef(false);
  const pendingRef = useRef(pending);
  const remember = useCallback((job) => {
    pendingRef.current = job;
    if (job) safeWriteJsonSession(storageKey, job);
    else safeRemoveSession(storageKey);
    if (mounted.current) setPending(job);
  }, [storageKey, mounted]);
  const candidates = media.filter(m => !m.deleted && m.kind === 'reference' && m.role === viewEditRole(slot) && !m.library?.view);
  const attached = pending?.filename && media.some(m => !m.deleted && m.mediaKey === pending.filename && m.role === viewEditRole(slot));
  useEffect(() => {
    if (attached) remember(null);
  }, [attached, remember]);
  // Optimistic acceptance is only a guard while the original source is still
  // shown. Once the authoritative view changes, a later deliberate selection
  // of that original source must make its candidates usable again.
  useEffect(() => {
    if (accepted && (image?.mediaKey !== accepted.sourceMediaKey || image?.kind !== accepted.sourceKind)) {
      setAccepted(null);
    }
  }, [accepted, image?.mediaKey, image?.kind]);

  const queued = (result) => {
    if (result?.jobId) {
      remember({ jobId: result.jobId });
      if (mounted.current) {
        setError('');
        onClose();
      }
    } else if (mounted.current) {
      setError('No render job was returned. The current view was kept.');
    }
  };
  const completed = useCallback(filename => {
    if (!pending?.jobId || pendingRef.current?.jobId !== pending.jobId || pendingRef.current.filename === filename) return;
    remember({ jobId: pending.jobId, filename });
    onChanged?.();
  }, [pending?.jobId, remember, onChanged]);
  const terminal = useCallback((status, reason) => {
    if (!pending?.jobId || pendingRef.current?.jobId !== pending.jobId || !['failed', 'canceled'].includes(status)) return;
    remember(null);
    setCanceling(false);
    setError(status === 'canceled' ? 'Edit canceled. Your view was kept.' : (typeof reason?.message === 'string' ? reason.message : typeof reason === 'string' ? reason : 'Edit failed. Your view was kept.'));
  }, [pending?.jobId, remember]);
  const cancel = async () => {
    if (!pending?.jobId || canceling) return;
    setCanceling(true);
    await cancelMediaJob(pending.jobId, { silent: true }).catch(err => {
      if (mounted.current) setError(err?.message || 'Could not cancel the edit');
    });
    if (mounted.current) setCanceling(false);
  };
  const accept = async (candidate) => {
    if (acceptingRef.current || !matchesSource(candidate, image) || readOnly || image?.readOnly || candidate.readOnly) return;
    acceptingRef.current = true;
    setAccepting(candidate.mediaKey);
    setError('');
    try {
      await acceptCatalogViewEdit(ingredientId, {
        slot, mediaKey: candidate.mediaKey, sourceMediaKey: image.mediaKey, sourceKind: image.kind,
      }, { silent: true });
      if (mounted.current) {
        setAccepted({ mediaKey: candidate.mediaKey, sourceMediaKey: image.mediaKey, sourceKind: image.kind });
        toast.success(`${label} updated. The previous view and its maps are kept.`);
        onChanged?.();
      }
    } catch (err) {
      if (mounted.current) {
        setError(err?.message || 'Could not use this edit. Your view was kept.');
        onChanged?.();
      }
    } finally {
      acceptingRef.current = false;
      if (mounted.current) setAccepting(null);
    }
  };
  return (
    <>
      {open && image && !readOnly && !image.readOnly && !pending && (
        <div className="rounded border border-port-border p-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-port-text-muted">Edit this {label.toLowerCase()}. Review the result before replacing it.</p>
            <button type="button" className="port-btn port-btn-secondary text-xs" onClick={onClose}>Close edit</button>
          </div>
          <QuickImageEdit
            key={`${image.kind}:${image.mediaKey}`}
            item={{ key: `catalog-view:${ingredientId}:${slot}:${image.kind}:${image.mediaKey}`, filename: image.mediaKey,
              width: image.metadata?.width, height: image.metadata?.height }}
            generateParams={{ catalogIngredientId: ingredientId, catalogMediaKind: 'reference',
              catalogViewEdit: { slot, mediaKey: image.mediaKey, kind: image.kind } }}
            onDone={queued}
          />
        </div>
      )}
      {pending && !attached && (
        <div className="rounded border border-port-border p-2 space-y-2">
          <p className="text-xs text-port-text-muted">{pending.filename ? 'Filing the edited reference…' : `Editing ${label.toLowerCase()}…`}</p>
          <MediaJobThumb jobId={pending.jobId} fallbackFilename={pending.filename} size="fill" label={`Edited ${label.toLowerCase()}`} onFilename={completed} onStatus={terminal} />
          <div className="flex flex-wrap gap-1">
            {!readOnly && !pending.filename && <button type="button" className="port-btn port-btn-secondary text-xs" onClick={cancel} disabled={canceling}>{canceling ? 'Canceling…' : 'Cancel edit'}</button>}
            {pending.filename && <button type="button" className="port-btn port-btn-secondary text-xs" onClick={onChanged}>Refresh edits</button>}
            <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => remember(null)}>Hide progress</button>
          </div>
        </div>
      )}
      {candidates.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-port-text">Edited candidates</h4>
          {candidates.map(candidate => {
            const stale = !matchesSource(candidate, image);
            const cannotUse = stale || candidate.readOnly || image?.readOnly || missingMedia?.has(candidate.mediaKey);
            return (
              <div key={candidate.mediaKey} className="rounded border border-port-border p-2 space-y-1">
                <CatalogMediaTile m={candidate} missing={missingMedia?.has(candidate.mediaKey)} contain />
                {stale ? <p className="text-xs text-port-warning">The original view changed. This edit is kept in references; use Change or Choose image to choose it instead.</p>
                  : !readOnly && <button type="button" className="port-btn port-btn-primary text-xs"
                    disabled={cannotUse || accepting !== null || accepted?.mediaKey === candidate.mediaKey}
                    onClick={() => accept(candidate)}>{accepting === candidate.mediaKey ? 'Updating…' : accepted?.mediaKey === candidate.mediaKey ? 'Applied' : `Use as ${label.toLowerCase()}`}</button>}
              </div>
            );
          })}
        </div>
      )}
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
    </>
  );
}
