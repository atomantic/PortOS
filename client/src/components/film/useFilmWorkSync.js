// Keep an open Film page in step with changes to its work made elsewhere (an agent through the API, another tab, a peer).
//
// The server announces `writers-room:work-changed { workId, draftId, part }`. A Film slot (soundtrack, finishing, previz) merges
// just that slot of that draft, so it never touches unsaved screenplay text. Saved text applies when the editor is clean; with
// unsaved text it raises `elsewhere` and leaves the buffer alone until the director chooses. Reads wait while this page has a
// write in flight, so an older read cannot move a slot revision backwards under a save.
//
// The page shows the replies of its own saves (`ownSave`), so it reads nothing for an event that names this tab as its `origin`.
// A read asks for the slots of the version on screen only. The server marks the other versions `slotsOmitted`: their slots are
// not known here, and whoever needs them reads the work first.

import { useCallback, useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { getWritersRoomWork } from '../../services/apiWritersRoom';
import socket from '../../services/socket';
import { ownWrite } from '../../services/socketWriteOrigin.js';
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

const slotsOf = (version, slots = SLOTS) => Object.fromEntries(slots.map((slot) => [slot, version[slot]]));

/** Replace the named slots of the matching draft(s) with the fresh copy; a null draftId means every draft. */
const mergeSlots = (current, fresh, slots, draftId) => ({
  ...current,
  drafts: current.drafts?.map((item) => {
    const latest = (draftId === null || item.id === draftId) && fresh.drafts?.find((candidate) => candidate.id === item.id);
    if (!latest || latest.slotsOmitted) return item;
    const { slotsOmitted, ...version } = item;
    return { ...version, ...slotsOf(latest, slotsOmitted ? SLOTS : slots) };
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
  // What to call when the next read fails, for the refused saves that asked for it.
  const refused = useRef([]);
  const inFlight = useRef(false);
  // Counts this page's own saves landing, which outrank any read that began before them.
  const ownWrites = useRef(0);
  // The saves this page sent, by `${part}:${draftId}`, each with whether an event of it was skipped since.
  const ownSaves = useRef(new Map());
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
    const refusals = refused.current.splice(0);
    const putBack = () => requests.forEach((item) => {
      const key = `${item.part}:${item.draftId}`;
      if (!queue.current.has(key)) queue.current.set(key, item);
    });
    inFlight.current = true;
    const startWrites = ownWrites.current;
    const { id, activeDraftVersionId: slotsFor } = latest.current.work;
    const fresh = await getWritersRoomWork(id, { silent: true, slotsFor }).catch(() => null);
    inFlight.current = false;
    if (!mounted.current) return;
    if (!fresh) {
      // Only what was asked for during this read is tried now. The rest waits for the flush after this page's next save, whose
      // own event is skipped, or for the next event, reconnect or tab show.
      const asked = queue.current.size > 0;
      putBack();
      if (asked) {
        refused.current.push(...refusals);
        flush();
      } else {
        refusals.forEach((onUnread) => onUnread());
      }
      return;
    }
    if (ownWrites.current !== startWrites || writing()) {
      putBack();
      refused.current.push(...refusals);
      // While a write runs, the caller's busy effect flushes once it settles.
      if (!writing()) flush();
      return;
    }
    // Every read says which files of its version are not here. Without this one, the last answer stays.
    if (fresh.missingFiles) {
      latest.current.onChange((previous) => (previous.activeDraftVersionId === fresh.activeDraftVersionId ? { ...previous, missingFiles: fresh.missingFiles } : previous));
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
    if (payload?.workId !== latest.current.work.id || !PARTS.has(payload.part)) return;
    const key = `${payload.part}:${payload.draftId}`;
    // A page that this tab opened while a save of its last page was on the way did not send that save, so it reads.
    if (payload.origin && payload.origin === socket.id && ownSaves.current.has(key)) {
      ownSaves.current.set(key, true);
      return;
    }
    request(payload.part, payload.draftId ?? null);
  }, { reconcile: () => request('all') });

  /**
   * Sends a save of this page: `send(options)` gets the request options that name this tab. The caller shows the reply.
   * A Retry message outlives its page. Its save names no tab, so that the page open by then reads it.
   */
  const ownSave = useCallback((part, draftId, send) => {
    const key = `${part}:${draftId}`;
    ownSaves.current.set(key, false);
    return send(mounted.current ? ownWrite() : { silent: true }).catch((err) => {
      // The server can have stored it although the answer was lost. The page then needs the event, skipped or still to come.
      const missed = ownSaves.current.get(key);
      ownSaves.current.delete(key);
      if (missed) request(part, draftId);
      throw err;
    });
  }, [mounted, request]);

  const trackWrite = useCallback((updater) => {
    ownWrites.current += 1;
    latest.current.onChange(updater);
  }, []);

  /**
   * Shows the work that a save of the script, or a switch of the version, returned. The reply of a save does not look for
   * files, so the last list stays: it goes by file, and a newly chosen take is not in it.
   */
  const adopt = useCallback((reply) => trackWrite((previous) => {
    const updated = { missingFiles: previous.missingFiles, ...reply };
    const shown = previous.drafts?.find((item) => item.id === updated.activeDraftVersionId);
    if (!shown || shown.id !== previous.activeDraftVersionId) return updated;
    // The slots of the version on screen save beside the script, so this reply can hold older ones than the page shows.
    return { ...updated, drafts: updated.drafts.map((item) => (item.id === shown.id ? { ...item, ...slotsOf(shown) } : item)) };
  }), [trackWrite]);

  // The active draft's slot after a refused save: adopt the revision that won, so the next edit saves. `onUnread` runs when
  // that revision could not be read.
  const syncSlot = useCallback((slot, onUnread) => {
    if (onUnread) refused.current.push(onUnread);
    request(slot, latest.current.work.activeDraftVersionId);
  }, [request]);

  const reload = async () => {
    const fresh = await getWritersRoomWork(latest.current.work.id, { silent: true }).catch((err) => {
      if (mounted.current) toast.error(`Could not load the latest saved text: ${err.message}`);
      return null;
    });
    if (!mounted.current || !fresh) return;
    const { draft: editor, onChange: change, onTextApplied: textApplied, onDiscardText: discardText } = latest.current;
    discardText?.(fresh);
    editor.setBody(editor.savedBodyRef.current);
    change((previous) => ({ missingFiles: previous.missingFiles, ...fresh }));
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

  return { elsewhere, busyRef, flush, request, ownSave, trackWrite, adopt, syncSlot, reload, discard, discarding, keepEditing: () => showElsewhere(false), markElsewhere: () => setElsewhere(true) };
}
