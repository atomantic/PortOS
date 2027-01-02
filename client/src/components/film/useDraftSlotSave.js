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
 * desired body (or `base`); a null/identical result is ignored. It saves to `draftId`, or to `version`: the draft that is
 * about to open, with `base` from it. `whenStored()` resolves once no save runs: to 'failed' while an edit waits for Retry,
 * 'conflict' when one was dropped for a 409, or 'saved'.
 *
 * A failed edit belongs to its draft: it shows there, and edits of another draft leave it and its Retry alone. Only one is
 * kept, so the failed edit of another draft replaces it.
 *
 * `saveStored(version, transform, base)` is for a draft that is not on screen. It runs in the same loop, whether or not an
 * edit on screen fails, and resolves to `version` with the slot as it is stored now, or to null when it could not be
 * saved. It makes no pending edit, toast or Retry, and takes along an edit of that draft that waits for Retry.
 */
export default function useDraftSlotSave({ work, draftId, slot, baseRevision, save, onChange, onConflict, onSettled, label }) {
  const [pending, setPending] = useState(null);
  // The edit that waits for Retry, with the `message` of its failure. `kept` is the same edit for the loop.
  const [failed, setFailed] = useState(null);
  const kept = useRef(null);
  // True only while a save request runs; a failed edit stays `pending` but is not in flight.
  const [inFlight, setInFlight] = useState(false);
  // By draft: the newest body that no render has shown as stored yet, and the edit to send next.
  const desired = useRef(new Map());
  const queued = useRef(new Map());
  const others = useRef([]);
  const running = useRef(false);
  const run = useRef(null);
  // Revisions saved ahead of the rendered slot. They and `desired` outlive a save run until a render
  // shows its result, so an edit made in between does not build on the previous body and revision.
  const savedRevisions = useRef(new Map());
  const [settled, setSettled] = useState(0);
  const toastId = useRef(null);
  const mounted = useMounted();
  const latest = useRef({});
  latest.current = { work, draftId, save, onChange, onConflict, onSettled, slot, label };

  useLayoutEffect(() => {
    if (running.current) return;
    savedRevisions.current.clear();
    for (const id of [...desired.current.keys()]) if (id !== kept.current?.draftId) desired.current.delete(id);
  }, [settled]);

  const clearError = () => {
    kept.current = null;
    if (toastId.current) toast.dismiss(toastId.current);
    toastId.current = null;
    if (mounted.current) setFailed(null);
  };

  /** The next save to send. An edit of a draft that is not on screen is made now, on the newest body of that draft. */
  const takeNext = () => {
    if (queued.current.size) {
      const [next] = queued.current.values();
      queued.current.delete(next.draftId);
      return next;
    }
    const { version, transform, base, answer } = others.current.shift();
    const from = desired.current.get(version.id) ?? base;
    const body = transform(from);
    if (body == null || body === from) {
      answer(version);
      return null;
    }
    return { draftId: version.id, body, baseRevision: version[slot]?.revision ?? null, version, answer };
  };

  const flush = async () => {
    running.current = true;
    if (mounted.current) setInFlight(true);
    let outcome = null; // 'saved' or 'conflict', of the edits made with commit()
    while (queued.current.size || others.current.length) {
      const next = takeNext();
      if (!next) continue;
      const base = savedRevisions.current.has(next.draftId) ? savedRevisions.current.get(next.draftId) : next.baseRevision;
      let result = null;
      let failure = null;
      try {
        result = await latest.current.save({ ...next, baseRevision: base });
      } catch (err) {
        failure = err;
      }
      if (failure && next.answer) {
        // A next try starts from the version it is given, or from the edit that waits for Retry.
        if (kept.current?.draftId !== next.draftId) desired.current.delete(next.draftId);
        savedRevisions.current.delete(next.draftId);
        next.answer(null);
        continue;
      }
      if (failure) {
        // Retry must keep the latest visible edit, e.g. a height set while the aspect save was in flight.
        const latestEdit = queued.current.get(next.draftId) ?? next;
        queued.current.delete(next.draftId);
        if (failure.status === 409) {
          outcome = 'conflict';
          // The edit is dropped, so the next one starts from the rendered slot, body and revision alike.
          desired.current.delete(next.draftId);
          savedRevisions.current.delete(next.draftId);
          toast.error(`${failure.message || `${latest.current.label} changed elsewhere.`} The latest version is loaded; make your change again.`, { label: `${latest.current.label} changed elsewhere` });
        } else {
          clearError(); // of another draft
          kept.current = latestEdit;
          const message = failure.message || 'Save failed';
          if (mounted.current) setFailed({ ...latestEdit, message });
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
        continue;
      }
      if (next.answer) {
        desired.current.set(next.draftId, next.body);
        if (kept.current?.draftId === next.draftId) {
          clearError();
          if (mounted.current) setPending((current) => (current?.draftId === next.draftId ? null : current));
        }
      } else {
        outcome ??= 'saved';
      }
      savedRevisions.current.set(next.draftId, result.revision);
      // Merge only this slot: adopting other server fields would move the prose editor's conflict baseline past text it has not loaded.
      const slotName = latest.current.slot;
      latest.current.onChange((current) => ({
        ...current,
        drafts: current.drafts.map((draft) => (draft.id === next.draftId ? { ...draft, [slotName]: result } : draft)),
      }));
      next.answer?.({ ...next.version, [slotName]: result });
    }
    running.current = false;
    if (mounted.current) {
      setInFlight(false);
      setSettled((count) => count + 1);
    }
    // An edit on screen that waits for Retry stays there.
    if (outcome && kept.current?.draftId !== latest.current.draftId) {
      if (mounted.current) setPending(null);
      latest.current.onSettled?.(outcome);
      if (outcome === 'conflict') latest.current.onConflict?.();
    }
    return kept.current ? 'failed' : outcome ?? 'saved';
  };

  const start = () => { if (!running.current) run.current = flush(); };
  const enqueue = (item) => {
    queued.current.set(item.draftId, item);
    start();
  };
  const whenStored = () => (running.current ? run.current : Promise.resolve(kept.current ? 'failed' : 'saved'));
  const saveStored = (version, transform, base) => new Promise((answer) => {
    others.current.push({ version, transform, base, answer });
    start();
  });

  const commit = (transform, { base, meta, version } = {}) => {
    const target = version?.id ?? draftId;
    if (!target) return;
    const from = desired.current.get(target) ?? base;
    const body = transform(from);
    if (body == null || body === from) return;
    if (kept.current?.draftId === target) clearError();
    desired.current.set(target, body);
    setPending({ draftId: target, body });
    enqueue({ draftId: target, body, meta, baseRevision: (version ? version[slot]?.revision : baseRevision) ?? null });
  };

  const retry = () => {
    const item = kept.current;
    if (!item) return;
    const storedRevision = latest.current.work.drafts?.find((draft) => draft.id === item.draftId)?.[latest.current.slot]?.revision;
    clearError();
    enqueue({ ...item, baseRevision: storedRevision ?? null });
  };
  const retryRef = useRef(retry);
  retryRef.current = retry;

  const shown = [pending, failed].find((item) => item && item.draftId === draftId);
  const error = failed && failed.draftId === draftId ? failed.message : null;
  return { pending: shown?.body ?? null, inFlight, commit, saveStored, whenStored, retry, error };
}
