// One queued save loop for a draft version's Film slot (soundtrack, finishing, blocking), shared so a failed save behaves the same everywhere.

import { createElement, useLayoutEffect, useMemo, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { getWritersRoomWork } from '../../services/apiWritersRoom';
import toast from '../ui/Toast';
import { mergeSlotEdit } from './draftSlotMerge.js';

const slotIn = (work, id, slot) => work.drafts?.find((draft) => draft.id === id)?.[slot];

/** `edit` made again on `stored`, a newer state of its slot. When the two clash it keeps the older revision, so the server refuses it. */
function madeOn(slot, edit, stored) {
  if (!stored || stored.revision === edit.baseRevision) return edit;
  const body = mergeSlotEdit(slot, edit.stored, edit.body, stored);
  return body ? { ...edit, body, baseRevision: stored.revision, stored } : edit;
}

const sendSilently = (_slot, _draftId, send) => send({ silent: true });

/**
 * `save({ draftId, body, meta, baseRevision, options })` persists one body, with the request options that `ownSave` gives it
 * (useFilmWorkSync.js). Edits made while a save runs coalesce into the next one, sent with the revision the previous save
 * returned. A 409 drops the edit, toasts the server's explanation and calls `onConflict(onUnread)`, so the caller can adopt the
 * slot revision that won, or call `onUnread` when it could not be read. Any other failure keeps the edit on screen (`pending`,
 * `error`) until `retry()` or a newer edit. `inFlight` is true only while a request runs, so a failed edit never
 * blocks callers that merely wait for writes to settle. `commit(transform, { base, meta, version })` applies `transform` to the latest
 * desired body (or `base`); a null/identical result is ignored. It saves to `draftId`, or to `version`: the draft that is
 * about to open, with `base` from it. `whenStored()` resolves once no save runs: to 'failed' while an edit waits for Retry,
 * 'conflict' when one was dropped for a 409, or 'saved'.
 *
 * A failed edit belongs to its draft: it shows there, and edits of another draft leave it and its Retry alone. Only one is
 * kept, so the failed edit of another draft replaces it.
 *
 * A body is the whole slot, so each edit keeps the stored slot it was made on, `stored`, and is sent with that one's revision.
 * While an edit waits for Retry another page can save the slot. What the edit changed then goes onto the newer slot
 * (draftSlotMerge.js): on screen at once, and in the next save. When both changed the same setting, the edit keeps the older
 * revision, so the next save ends in the 409 above instead of a silent overwrite.
 *
 * `saveStored(version, transform, base)` is for a draft that is not on screen. It runs in the same loop, whether or not an
 * edit on screen fails, and resolves to `version` with the slot as it is stored now, or to null when it could not be
 * saved. It makes no pending edit, toast or Retry, and takes along an edit of that draft that waits for Retry.
 */
export default function useDraftSlotSave({ work, draftId, slot, baseRevision, save, ownSave = sendSilently, onChange, onConflict, onSettled, label }) {
  const [pending, setPending] = useState(null);
  // The edit that waits for Retry, with the `message` of its failure. `kept` is the same edit for the loop.
  const [failed, setFailed] = useState(null);
  const kept = useRef(null);
  // True only while a save request runs; a failed edit stays `pending` but is not in flight.
  const [inFlight, setInFlight] = useState(false);
  // By draft, as `{ draftId, body, meta, baseRevision, stored }`: the newest edit that no render has shown as stored yet, and
  // the one to send next.
  const desired = useRef(new Map());
  const queued = useRef(new Map());
  const others = useRef([]);
  const running = useRef(false);
  const run = useRef(null);
  // Slots saved ahead of the rendered one. They and `desired` outlive a save run until a render
  // shows its result, so an edit made in between does not build on the previous body and revision.
  const savedSlots = useRef(new Map());
  const [settled, setSettled] = useState(0);
  const toastId = useRef(null);
  const mounted = useMounted();
  const latest = useRef({});
  latest.current = { work, draftId, save, ownSave, onChange, onConflict, onSettled, slot, label };

  useLayoutEffect(() => {
    if (running.current) return;
    savedSlots.current.clear();
    for (const id of [...desired.current.keys()]) if (id !== kept.current?.draftId) desired.current.delete(id);
  }, [settled]);
  const newestSlot = (id) => savedSlots.current.get(id) ?? slotIn(latest.current.work, id, slot);
  /** The newest edit of a draft. One that waits for Retry is made on `stored`, the newest slot known. */
  const newestEdit = (id, stored) => (kept.current?.draftId === id ? madeOn(slot, kept.current, stored) : desired.current.get(id));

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
    const stored = version[slot];
    const edit = newestEdit(version.id, stored) ?? { body: base, baseRevision: stored?.revision ?? null, stored };
    const body = transform(edit.body);
    if (body == null || body === edit.body) {
      answer(version);
      return null;
    }
    return { ...edit, draftId: version.id, body, version, answer };
  };

  const flush = async () => {
    running.current = true;
    if (mounted.current) setInFlight(true);
    let outcome = null; // 'saved' or 'conflict', of the edits made with commit()
    let onUnread = null; // corrects the message of a 409
    while (queued.current.size || others.current.length) {
      const next = takeNext();
      if (!next) continue;
      let result = null;
      let failure = null;
      try {
        result = await latest.current.ownSave(slot, next.draftId, (options) => latest.current.save({ ...next, options }));
      } catch (err) {
        failure = err;
      }
      if (failure && next.answer) {
        // A next try starts from the version it is given, or from an edit of it that waits.
        if (kept.current?.draftId !== next.draftId && !queued.current.has(next.draftId)) {
          desired.current.delete(next.draftId);
          savedSlots.current.delete(next.draftId);
        }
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
          savedSlots.current.delete(next.draftId);
          const say = (next, id) => toast.error(`${failure.message || `${latest.current.label} changed elsewhere.`} ${next}`, { id, label: `${latest.current.label} changed elsewhere` });
          const toastOfIt = say('The latest version is loaded; make your change again.');
          onUnread = () => say('The latest version could not be loaded. Reload the page, then make your change again.', toastOfIt);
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
      // An edit made meanwhile holds this body, unless saveStored() made it: that one is not on screen.
      const landed = { baseRevision: result.revision, stored: result };
      const later = queued.current.get(next.draftId);
      const rebased = later && (next.answer ? madeOn(slot, later, result) : { ...later, ...landed });
      if (rebased) queued.current.set(next.draftId, rebased);
      desired.current.set(next.draftId, rebased ?? { draftId: next.draftId, body: next.body, ...landed });
      savedSlots.current.set(next.draftId, result);
      if (!next.answer) {
        outcome ??= 'saved';
      } else if (kept.current?.draftId === next.draftId) {
        clearError();
        if (mounted.current) setPending((current) => (current?.draftId === next.draftId ? null : current));
      }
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
      if (outcome === 'conflict') latest.current.onConflict?.(onUnread);
    }
    return kept.current ? 'failed' : outcome ?? 'saved';
  };

  const start = () => { if (!running.current) run.current = flush(); };
  const enqueue = (edit) => {
    desired.current.set(edit.draftId, edit);
    queued.current.set(edit.draftId, edit);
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
    const newest = version ? version[slot] : newestSlot(target);
    const from = newestEdit(target, newest)
      ?? { body: base, baseRevision: (version ? newest?.revision : baseRevision) ?? null, stored: version ? newest : slotIn(work, target, slot) };
    const body = transform(from.body);
    if (body == null || body === from.body) return;
    let edit = { ...from, draftId: target, body, meta };
    if (kept.current?.draftId === target) {
      // An Undo can take back the change that clashed with the newest slot.
      edit = madeOn(slot, edit, newest);
      clearError();
    }
    setPending({ draftId: target, body: edit.body });
    enqueue(edit);
  };

  /** The stored slot of a version that is not on screen. The page has old ones or none (`slotsOmitted`), so this reads the work. */
  const readSlot = async (id) => {
    const fresh = await getWritersRoomWork(latest.current.work.id, { silent: true, slotsFor: id }).catch(() => null);
    return slotIn(fresh ?? latest.current.work, id, slot);
  };
  const sendKept = (id, newest) => {
    if (kept.current?.draftId !== id) return;
    const edit = newestEdit(id, newest);
    clearError();
    if (mounted.current && id === latest.current.draftId) setPending({ draftId: id, body: edit.body });
    enqueue(edit);
  };
  const retry = () => {
    const id = kept.current?.draftId;
    if (!id) return;
    if (id === latest.current.draftId) sendKept(id, newestSlot(id));
    else readSlot(id).then((stored) => sendKept(id, stored));
  };
  const retryRef = useRef(retry);
  retryRef.current = retry;

  const stored = slotIn(work, draftId, slot);
  const onScreen = (edit) => (edit && edit.draftId === draftId ? edit : null);
  const waiting = onScreen(failed);
  const shown = useMemo(() => waiting && madeOn(slot, waiting, stored), [slot, waiting, stored]) ?? onScreen(pending);
  return { pending: shown?.body ?? null, inFlight, commit, saveStored, whenStored, retry, error: waiting?.message ?? null };
}
