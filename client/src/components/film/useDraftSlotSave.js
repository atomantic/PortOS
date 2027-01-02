// One queued save loop for a draft version's Film slot (soundtrack, finishing, blocking), shared so a failed save behaves the same everywhere.

import { createElement, useLayoutEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import toast from '../ui/Toast';

/**
 * `save({ draftId, body, meta, baseRevision })` persists one body. Edits made while a save runs
 * coalesce into the next one, sent with the revision the previous save returned. A 409 drops the
 * edit, toasts the server's explanation and calls `onConflict` so the caller can adopt the slot
 * revision that won; any other failure keeps the edit on screen (`pending`, `error`) until
 * `retry()` or a newer edit. `inFlight` is true only while a request runs, so a failed edit never
 * blocks callers that merely wait for writes to settle. `commit(transform, { base, meta, version })` applies `transform` to the latest
 * desired body (or `base`); a null/identical result is ignored. It saves to `draftId`, or to `version`: another draft of the
 * work, with `base` from it. Only one body is queued, so wait for `whenStored()` between commits to different versions.
 * `whenStored()` resolves once no save runs, to whether everything is stored.
 */
export default function useDraftSlotSave({ work, draftId, slot, baseRevision, save, onChange, onConflict, onSettled, label }) {
  const [pending, setPending] = useState(null);
  const [error, setError] = useState(null);
  // True only while a save request runs; a failed edit stays `pending` but is not in flight.
  const [inFlight, setInFlight] = useState(false);
  const desired = useRef(null);
  const queued = useRef(null);
  const kept = useRef(null);
  const running = useRef(false);
  const run = useRef(null);
  // Revisions saved ahead of the rendered slot. They and `desired` outlive a save run until a render
  // shows its result, so an edit made in between does not build on the previous body and revision.
  const savedRevisions = useRef(new Map());
  const [settled, setSettled] = useState(0);
  const toastId = useRef(null);
  const mounted = useMounted();
  const latest = useRef({});
  latest.current = { work, save, onChange, onConflict, onSettled, slot, label };

  useLayoutEffect(() => {
    if (running.current) return;
    savedRevisions.current.clear();
    if (!kept.current) desired.current = null;
  }, [settled]);

  const clearError = () => {
    kept.current = null;
    if (toastId.current) toast.dismiss(toastId.current);
    toastId.current = null;
    if (mounted.current) setError(null);
  };

  const flush = async () => {
    running.current = true;
    if (mounted.current) setInFlight(true);
    let outcome = 'saved';
    while (queued.current) {
      const next = queued.current;
      queued.current = null;
      const base = savedRevisions.current.has(next.draftId) ? savedRevisions.current.get(next.draftId) : next.baseRevision;
      let result = null;
      let failure = null;
      try {
        result = await latest.current.save({ ...next, baseRevision: base });
      } catch (err) {
        failure = err;
      }
      if (failure) {
        // Retry must keep the latest visible edit, e.g. a height set while the aspect save was in flight.
        const latestEdit = queued.current?.draftId === next.draftId ? queued.current : next;
        queued.current = null;
        if (failure.status === 409) {
          outcome = 'conflict';
          // The edit is dropped, so the next one starts from the rendered slot, body and revision alike.
          desired.current = null;
          savedRevisions.current.delete(next.draftId);
          toast.error(`${failure.message || `${latest.current.label} changed elsewhere.`} The latest version is loaded; make your change again.`, { label: `${latest.current.label} changed elsewhere` });
        } else {
          outcome = 'failed';
          kept.current = latestEdit;
          const message = failure.message || 'Save failed';
          if (mounted.current) setError(message);
          toastId.current = toast.error((t) => createElement(
            'span', { className: 'flex items-center gap-3' },
            `${latest.current.label} save failed: ${message}`,
            createElement('button', {
              type: 'button',
              className: 'min-h-[44px] px-3 rounded border border-port-border text-port-text hover:bg-port-border/50 focus:outline-hidden focus:ring-2 focus:ring-port-accent',
              onClick: () => { toast.dismiss(t.id); retryRef.current(); },
            }, 'Retry'),
          ), { duration: Infinity, label: `${latest.current.label} save failed` });
        }
        break;
      }
      savedRevisions.current.set(next.draftId, result.revision);
      // Merge only this slot: adopting other server fields would move the prose editor's conflict baseline past text it has not loaded.
      const slotName = latest.current.slot;
      latest.current.onChange((current) => ({
        ...current,
        drafts: current.drafts.map((draft) => (draft.id === next.draftId ? { ...draft, [slotName]: result } : draft)),
      }));
    }
    running.current = false;
    if (mounted.current) {
      setInFlight(false);
      setSettled((count) => count + 1);
    }
    if (outcome === 'failed') return false;
    if (mounted.current) setPending(null);
    latest.current.onSettled?.(outcome);
    if (outcome === 'conflict') latest.current.onConflict?.();
    return outcome === 'saved';
  };

  const enqueue = (item) => {
    queued.current = item;
    if (!running.current) run.current = flush();
  };
  const whenStored = () => (running.current ? run.current : Promise.resolve(!kept.current));

  const commit = (transform, { base, meta, version } = {}) => {
    const target = version?.id ?? draftId;
    if (!target) return;
    // A kept body belongs to the version it was edited on; another version starts from its own `base`.
    const from = desired.current?.draftId === target ? desired.current.body : base;
    const body = transform(from);
    if (body == null || body === from) return;
    clearError();
    desired.current = { draftId: target, body };
    setPending(desired.current);
    enqueue({ draftId: target, body, meta, baseRevision: (version ? version[slot]?.revision : baseRevision) ?? null });
  };

  const retry = () => {
    const item = kept.current;
    if (!item || running.current) return;
    const storedRevision = latest.current.work.drafts?.find((draft) => draft.id === item.draftId)?.[latest.current.slot]?.revision;
    clearError();
    enqueue({ ...item, baseRevision: storedRevision ?? null });
  };
  const retryRef = useRef(retry);
  retryRef.current = retry;

  return { pending: pending && pending.draftId === draftId ? pending.body : null, inFlight, commit, whenStored, retry, error };
}
