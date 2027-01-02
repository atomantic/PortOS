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
import { rebaseFilmTakeAdditions } from '../writers-room/rebaseFilmTakeAdditions';
import { plural } from '../../lib/formatters';
import toast from '../ui/Toast';

const EVENT = 'writers-room:work-changed';
const SLOTS = ['soundtrack', 'finishing', 'previz', 'audioCue'];
const PARTS = new Set(['body', 'meta', 'all', 'deleted', ...SLOTS]);
// Renders skipped by one batch arrive as separate events; one toast covers those within this window.
const SKIP_TOAST_MS = 400;
const SKIP_REASONS = {
  inactive: (renders) => `${renders} finished for an earlier version and stayed in Media History.`,
  'shot-gone': (renders, shots) => `${renders} for ${shots} finished after the shot left the script and stayed in Media History.`,
  'text-pending': (renders, shots) => `${renders} for ${shots} finished before the latest script text arrived: in Media History now, in the script when the text is here.`,
};
const META_FIELDS = ['title', 'status', 'kind', 'folderId', 'imageStyle', 'releaseUrl', 'posterFile', 'moodBoardId', 'universeId'];
// Absent on a fresh copy means cleared (the server deletes them); the rest always arrive.
const CLEARABLE_FIELDS = new Set(['folderId', 'imageStyle', 'releaseUrl', 'posterFile', 'moodBoardId', 'universeId']);

/** Replace the named slots of the matching draft(s) with the fresh copy; a null draftId means every draft. */
const mergeSlots = (current, fresh, slots, draftId) => ({
  ...current,
  drafts: current.drafts?.map((item) => {
    const latest = (draftId === null || item.id === draftId) && fresh.drafts?.find((candidate) => candidate.id === item.id);
    return latest ? { ...item, ...Object.fromEntries(slots.map((slot) => [slot, latest[slot]])) } : item;
  }),
});

// `onDiscardText(saved)` runs before unsaved text is dropped for the text of the work `saved`, to take back what only the
// unsaved text had. `saved` is null when that text could not be read.
export default function useFilmWorkSync({ work, onChange, draft, renaming, onTextApplied, onDiscardText }) {
  const mounted = useMounted();
  const [elsewhere, showElsewhere] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  // The saved text the editor started from, `{ draftId, text }`, once that is known to be replaced. "Keep editing" only hides
  // the notice, and an editor that moves to a newer text or version is no longer behind.
  const replaced = useRef(null);
  const started = () => ({ draftId: latest.current.work.activeDraftVersionId, text: latest.current.draft.savedBodyRef.current });
  const setElsewhere = (changed) => { replaced.current = changed ? started() : null; showElsewhere(changed); };
  const isBehind = () => {
    const { draftId, text } = started();
    return replaced.current?.draftId === draftId && replaced.current.text === text;
  };
  const queue = useRef(new Map());
  const inFlight = useRef(false);
  // Counts this page's own slot saves landing, which outrank any read that began before them.
  const slotWrites = useRef(0);
  const busyRef = useRef(false);
  const latest = useRef({});
  latest.current = { work, onChange, draft, renaming, onTextApplied, onDiscardText };

  // A render the server filed on a shot the unsaved text no longer has one of: the file stays in Media History only.
  const noteUnfiled = (dropped) => {
    const detail = dropped.map((item) => `${item.filename} finished for shot ${item.shotId}`).join('; ');
    toast(`${detail}, which your unsaved edit renamed or removed. It is in Media History; add [[TAKE <file>]] in Script to keep it.`, { icon: 'ℹ️' });
  };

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
    // The saved text can be on its way from another machine, or arrive, while the editor's text stays as it is.
    change((previous) => (previous.activeDraftVersionId === fresh.activeDraftVersionId
      ? { ...previous, activeDraftTextPending: fresh.activeDraftTextPending } : previous));
    const sameText = fresh.activeDraftVersionId === current.activeDraftVersionId && (fresh.activeDraftBody ?? '') === editor.savedBodyRef.current;
    if (sameText) {
      setElsewhere(false);
    } else if (editor.bodyRef.current !== editor.savedBodyRef.current) {
      // A render filed as a TAKE note is replayed onto the unsaved text so the save baseline moves with it.
      const rebased = rebaseFilmTakeAdditions(editor, renamingNow ? { ...fresh, title: current.title } : fresh, current, noteUnfiled);
      setElsewhere(!rebased);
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

  const skipped = useRef({ reasons: new Map(), timer: null });
  useEffect(() => () => clearTimeout(skipped.current.timer), []);
  const noteSkipped = ({ reason, shotId }) => {
    const pending = skipped.current;
    const key = reason in SKIP_REASONS ? reason : 'inactive';
    const entry = pending.reasons.get(key) ?? { count: 0, shots: new Set() };
    entry.count += 1;
    if (shotId) entry.shots.add(shotId);
    pending.reasons.set(key, entry);
    if (pending.timer) return;
    pending.timer = setTimeout(() => {
      const batches = [...pending.reasons];
      pending.reasons.clear();
      pending.timer = null;
      for (const [key, { count, shots }] of batches) {
        toast(SKIP_REASONS[key](plural(count, 'render'), shots.size ? `${shots.size === 1 ? 'shot' : 'shots'} ${[...shots].join(', ')}` : 'shots'), { icon: 'ℹ️' });
      }
    }, SKIP_TOAST_MS);
  };

  useSocketEvent(EVENT, (payload) => {
    if (payload?.workId === latest.current.work.id && payload.part === 'take-skipped') {
      noteSkipped(payload);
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
    const { draft: editor, onChange: change, onTextApplied: textApplied, onDiscardText: discardText } = latest.current;
    discardText?.(fresh);
    editor.setBody(editor.savedBodyRef.current);
    change(fresh);
    setElsewhere(false);
    textApplied?.();
  };

  // Drops the unsaved text as the page is left. When the saved text is another one by now this reads it first, once the saves
  // that run have ended (`whenStored`). The director can still choose to stay meanwhile.
  const discard = async (whenStored) => {
    let saved = { ...latest.current.work, activeDraftBody: latest.current.draft.savedBodyRef.current };
    if (isBehind()) {
      setDiscarding(true);
      await whenStored();
      saved = await getWritersRoomWork(latest.current.work.id, { silent: true }).catch(() => null);
      if (!mounted.current) return;
      setDiscarding(false);
      if (!latest.current.draft.routeGuard.blocked) return;
    }
    latest.current.onDiscardText?.(saved);
    latest.current.draft.discardAndExit();
  };

  return { elsewhere, busyRef, flush, request, trackWrite, syncSlot, reload, discard, discarding, keepEditing: () => showElsewhere(false), markElsewhere: () => setElsewhere(true) };
}
