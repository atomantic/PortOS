// Keep an open Writers Room editor in step with edits made elsewhere (Film, another tab, an agent through the API).
//
// The server announces `writers-room:work-changed { workId, part }`. Metadata merges field-by-field so it never touches
// unsaved prose. Saved text applies when the editor is clean; with unsaved prose it raises `elsewhere` and leaves the
// buffer alone until the writer chooses in `DraftTextNotice`. A refused save (DRAFT_CONFLICT) raises the same notice.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { getWritersRoomWork } from '../../services/apiWritersRoom';
import toast from '../ui/Toast';
import { rebaseFilmTakeAdditions } from './rebaseFilmTakeAdditions';

const EVENT = 'writers-room:work-changed';
const META_FIELDS = ['title', 'status', 'kind', 'folderId', 'imageStyle', 'releaseUrl'];

export default function useWorkExternalSync({ work, onChange, persistence }) {
  const [elsewhere, setElsewhere] = useState(false);
  const pending = useRef(false);
  // One read at a time, whether the sync or a manual reload started it, so reads cannot land out of order.
  const inFlight = useRef(false);
  // Counts saves and draft transitions settling, which outrank any read that began before them.
  const writeGen = useRef(0);
  const latest = useRef({});
  latest.current = { work, onChange, persistence };

  // A new work or draft starts with no stale notice.
  useEffect(() => { setElsewhere(false); }, [work.id, work.activeDraftVersionId]);

  const writing = () => latest.current.persistence.savingRef.current || latest.current.persistence.draftTransitionRef.current;

  const flush = useCallback(async () => {
    if (inFlight.current || !pending.current) return;
    if (writing()) return; // the caller's settle effect flushes again
    pending.current = false;
    inFlight.current = true;
    const startOwner = latest.current.persistence.ownerKeyRef.current;
    const startGen = writeGen.current;
    const startBody = latest.current.work.activeDraftBody;
    const fresh = await getWritersRoomWork(latest.current.work.id, { silent: true }).catch(() => null);
    inFlight.current = false;
    const { persistence: editor, work: current, onChange: change } = latest.current;
    if (!editor.mountedRef.current) return;
    if (!fresh || fresh.id !== current.id) {
      // A failed read is covered by the next event, reconnect or tab show; drain any event that arrived meanwhile.
      flush();
      return;
    }
    // An older read must not land over a save or draft switch that ran while it was in flight.
    if (writing() || writeGen.current !== startGen || editor.ownerKeyRef.current !== startOwner || current.activeDraftBody !== startBody) {
      pending.current = true;
      flush();
      return;
    }
    const sameText = fresh.activeDraftVersionId === current.activeDraftVersionId && (fresh.activeDraftBody ?? '') === editor.savedBodyRef.current;
    const unsaved = editor.bodyRef.current !== editor.savedBodyRef.current;
    // Film renders file TAKE notes into the saved screenplay; replay them onto the unsaved prose instead of raising the banner.
    if (!sameText && unsaved && current.kind === 'screenplay'
      // An unsaved title edit survives the rebase, as it does an external body change.
      && rebaseFilmTakeAdditions(editor, editor.titleRef.current !== current.title ? { ...fresh, title: current.title } : fresh, current)) {
      setElsewhere(false);
    } else if (sameText || unsaved) {
      // Fields the writer is not mid-edit on; an unsaved body is never replaced.
      const fields = ['activeDraftTextPending', ...META_FIELDS.filter((field) => !(field === 'title' && editor.titleRef.current !== current.title))];
      change(fresh, { fields, ownerKey: startOwner });
      setElsewhere(!sameText);
    } else {
      setElsewhere(false);
      // An unsaved title edit survives an external body change.
      change(editor.titleRef.current !== current.title ? { ...fresh, title: current.title } : fresh);
    }
    flush();
  }, []);

  const request = useCallback(() => {
    pending.current = true;
    flush();
  }, [flush]);

  // Saves settling release any read that waited behind them.
  const busy = persistence.saving || persistence.switchingDraft;
  useEffect(() => {
    writeGen.current += 1;
    if (!busy) flush();
  }, [busy, flush]);

  useSocketEvent(EVENT, (payload) => {
    // Neither changes the work itself.
    if (payload?.workId === latest.current.work.id && payload.part !== 'take-skipped' && payload.part !== 'analysis') request();
  }, { reconcile: request });

  const reload = useCallback(async () => {
    const { work: current, persistence: editor } = latest.current;
    if (writing()) {
      toast('Wait for the save to finish, then reload.', { icon: '⚠️' });
      return;
    }
    if (inFlight.current) return;
    const startOwner = editor.ownerKeyRef.current;
    const startGen = writeGen.current;
    const startBody = editor.bodyRef.current;
    inFlight.current = true;
    const fresh = await getWritersRoomWork(current.id, { silent: true }).catch((err) => {
      if (editor.mountedRef.current) toast.error(`Could not load the latest saved text: ${err.message}`);
      return null;
    });
    inFlight.current = false;
    if (!editor.mountedRef.current || !fresh || fresh.id !== latest.current.work.id) return;
    // A save or draft switch that ran during the read makes it stale; the banner stays so the writer can retry.
    if (writing() || writeGen.current !== startGen || editor.ownerKeyRef.current !== startOwner || editor.bodyRef.current !== startBody) {
      toast('The work changed while reloading. Try Reload again.', { icon: '⚠️' });
      return;
    }
    editor.rebase(fresh, fresh.activeDraftBody || '');
    setElsewhere(false);
    flush();
  }, [flush]);

  const keepEditing = useCallback(() => setElsewhere(false), []);
  const markElsewhere = useCallback(() => setElsewhere(true), []);

  return { elsewhere, reload, keepEditing, markElsewhere };
}
