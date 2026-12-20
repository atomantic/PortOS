// Keep an open Film page in step with changes to its work made elsewhere (an agent through the API, another tab, a peer).
//
// The server announces `writers-room:work-changed { workId, draftId, part }`. A Film slot (soundtrack, finishing, previz) merges
// just that slot of that draft, so it never touches unsaved screenplay text. Saved text applies when the editor is clean; with
// unsaved text it raises `elsewhere` and leaves the buffer alone until the director chooses. Reads wait while this page has a
// write in flight, so an older read cannot move a slot revision backwards under a save.

import { useCallback, useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { getWritersRoomWork } from '../../services/apiWritersRoom';
import { filmTakeAdditions, insertFilmTake } from '../../lib/filmScript';
import { plural } from '../../lib/formatters';
import toast from '../ui/Toast';

const EVENT = 'writers-room:work-changed';
const SLOTS = ['soundtrack', 'finishing', 'previz'];
const PARTS = new Set(['body', 'meta', ...SLOTS]);
// Renders skipped by one batch arrive as separate events; one toast covers those within this window.
const SKIP_TOAST_MS = 400;
const META_FIELDS = ['title', 'status', 'kind', 'folderId', 'imageStyle', 'releaseUrl'];
// Absent on a fresh copy means cleared (the server deletes them); the rest always arrive.
const CLEARABLE_FIELDS = new Set(['folderId', 'imageStyle', 'releaseUrl']);

/** Replace the named slots of the matching draft(s) with the fresh copy; a null draftId means every draft. */
const mergeSlots = (current, fresh, slots, draftId) => ({
  ...current,
  drafts: current.drafts?.map((item) => {
    const latest = (draftId === null || item.id === draftId) && fresh.drafts?.find((candidate) => candidate.id === item.id);
    return latest ? { ...item, ...Object.fromEntries(slots.map((slot) => [slot, latest[slot]])) } : item;
  }),
});

export default function useFilmWorkSync({ work, onChange, draft, renaming, onTextApplied }) {
  const mounted = useMounted();
  const [elsewhere, setElsewhere] = useState(false);
  const queue = useRef(new Map());
  const inFlight = useRef(false);
  // Counts this page's own slot saves landing, which outrank any read that began before them.
  const slotWrites = useRef(0);
  const busyRef = useRef(false);
  const latest = useRef({});
  latest.current = { work, onChange, draft, renaming, onTextApplied };

  const apply = (fresh, { part, draftId }) => {
    const { work: current, onChange: change, draft: editor, renaming: renamingNow, onTextApplied: textApplied } = latest.current;
    const target = part === 'all' ? null : (draftId ?? current.activeDraftVersionId);
    if (part === 'all' || SLOTS.includes(part)) {
      change((previous) => mergeSlots(previous, fresh, part === 'all' ? SLOTS : [part], target));
    }
    if (part === 'meta' || part === 'all') {
      const fields = META_FIELDS.filter((field) => (fresh[field] !== undefined || CLEARABLE_FIELDS.has(field)) && !(field === 'title' && renamingNow));
      change((previous) => ({ ...previous, ...Object.fromEntries(fields.map((field) => [field, fresh[field] ?? undefined])) }));
    }
    if (part !== 'body' && part !== 'all') return;
    const sameText = fresh.activeDraftVersionId === current.activeDraftVersionId && (fresh.activeDraftBody ?? '') === editor.savedBodyRef.current;
    if (sameText) {
      setElsewhere(false);
    } else if (editor.bodyRef.current !== editor.savedBodyRef.current) {
      // A render filed as a TAKE note is replayed onto the unsaved text so the save baseline moves with it.
      const additions = fresh.activeDraftVersionId === current.activeDraftVersionId
        ? filmTakeAdditions(editor.savedBodyRef.current, fresh.activeDraftBody ?? '')
        : null;
      if (additions?.length) {
        const merged = additions.reduce((text, item) => insertFilmTake(text, item.shotId, item.filename, item.label), editor.bodyRef.current);
        setElsewhere(false);
        // No editor remount: the open shot editor keeps its text and focus, and its excerpt holds no take lines.
        editor.rebase(renamingNow ? { ...fresh, title: current.title } : fresh, merged);
      } else {
        setElsewhere(true);
      }
    } else {
      setElsewhere(false);
      change(renamingNow ? { ...fresh, title: current.title } : fresh);
      textApplied?.();
    }
  };

  // A save in flight (the screenplay's or a slot's) makes any read taken now unsafe to apply.
  const writing = () => busyRef.current || latest.current.draft.savingRef.current || latest.current.draft.draftTransitionRef.current;

  const flush = useCallback(async () => {
    if (inFlight.current || writing() || !queue.current.size) return;
    const requests = [...queue.current.values()];
    queue.current.clear();
    inFlight.current = true;
    const startWrites = slotWrites.current;
    const fresh = await getWritersRoomWork(latest.current.work.id, { silent: true }).catch(() => null);
    inFlight.current = false;
    // A failed read is covered by the next event, reconnect or tab show.
    if (!mounted.current || !fresh) return;
    if (slotWrites.current !== startWrites || writing()) {
      requests.forEach((item) => queue.current.set(`${item.part}:${item.draftId}`, item));
      // While a write runs, the caller's busy effect flushes once it settles.
      if (!writing()) flush();
      return;
    }
    requests.forEach((item) => apply(fresh, item));
    flush();
  }, [mounted]);

  const request = useCallback((part, draftId = null) => {
    queue.current.set(`${part}:${draftId}`, { part, draftId });
    flush();
  }, [flush]);

  const skipped = useRef({ count: 0, timer: null });
  useEffect(() => () => clearTimeout(skipped.current.timer), []);
  const noteSkipped = () => {
    const pending = skipped.current;
    pending.count += 1;
    if (pending.timer) return;
    pending.timer = setTimeout(() => {
      const { count } = pending;
      pending.count = 0;
      pending.timer = null;
      toast(`${plural(count, 'render')} finished for an earlier version and stayed in Media History.`, { icon: 'ℹ️' });
    }, SKIP_TOAST_MS);
  };

  useSocketEvent(EVENT, (payload) => {
    if (payload?.workId === latest.current.work.id && payload.part === 'take-skipped') {
      noteSkipped();
      return;
    }
    if (payload?.workId === latest.current.work.id && PARTS.has(payload.part)) request(payload.part, payload.draftId ?? null);
  }, { reconcile: () => request('all') });

  const trackWrite = useCallback((updater) => {
    slotWrites.current += 1;
    latest.current.onChange(updater);
  }, []);

  // The active draft's slot after a refused save: adopt the revision that won, so the next edit saves.
  const syncSlot = useCallback((slot) => request(slot, latest.current.work.activeDraftVersionId), [request]);

  const reload = async () => {
    const fresh = await getWritersRoomWork(latest.current.work.id, { silent: true }).catch((err) => {
      if (mounted.current) toast.error(`Could not load the latest saved text: ${err.message}`);
      return null;
    });
    if (!mounted.current || !fresh) return;
    const { draft: editor, onChange: change, onTextApplied: textApplied } = latest.current;
    editor.setBody(editor.savedBodyRef.current);
    change(fresh);
    setElsewhere(false);
    textApplied?.();
  };

  return { elsewhere, busyRef, flush, request, trackWrite, syncSlot, reload, keepEditing: () => setElsewhere(false), markElsewhere: () => setElsewhere(true) };
}
