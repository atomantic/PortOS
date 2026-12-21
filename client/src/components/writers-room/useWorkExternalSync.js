// Keep an open Writers Room editor in step with edits made elsewhere (Film, another tab, an agent through the API).
//
// The server announces `writers-room:work-changed { workId, part }`. Metadata merges field-by-field so it never touches
// unsaved prose. Saved text applies when the editor is clean; with unsaved prose it raises `elsewhere` and leaves the
// buffer alone until the writer picks Reload latest or Keep editing. A refused save (DRAFT_CONFLICT) raises the same banner.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { getWritersRoomWork } from '../../services/apiWritersRoom';
import toast from '../ui/Toast';

const EVENT = 'writers-room:work-changed';
const META_FIELDS = ['title', 'status', 'kind', 'folderId', 'imageStyle', 'releaseUrl'];

export default function useWorkExternalSync({ work, onChange, persistence }) {
  const [elsewhere, setElsewhere] = useState(false);
  const pending = useRef(false);
  const inFlight = useRef(false);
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
    const fresh = await getWritersRoomWork(latest.current.work.id, { silent: true }).catch(() => null);
    inFlight.current = false;
    const { persistence: editor, work: current, onChange: change } = latest.current;
    // A failed read is covered by the next event, reconnect or tab show.
    if (!editor.mountedRef.current || !fresh || fresh.id !== current.id) return;
    // An older read must not land over a save that began while it was in flight.
    if (writing() || editor.ownerKeyRef.current !== startOwner) {
      pending.current = true;
      flush();
      return;
    }
    const sameText = fresh.activeDraftVersionId === current.activeDraftVersionId && (fresh.activeDraftBody ?? '') === editor.savedBodyRef.current;
    const unsaved = editor.bodyRef.current !== editor.savedBodyRef.current;
    if (sameText || unsaved) {
      // Fields the writer is not mid-edit on; an unsaved body is never replaced.
      const fields = META_FIELDS.filter((field) => !(field === 'title' && editor.titleRef.current !== current.title));
      change(fresh, { fields, ownerKey: startOwner });
      setElsewhere(!sameText);
    } else {
      setElsewhere(false);
      change(fresh);
    }
    flush();
  }, []);

  const request = useCallback(() => {
    pending.current = true;
    flush();
  }, [flush]);

  // Saves settling release any read that waited behind them.
  const busy = persistence.saving || persistence.switchingDraft;
  useEffect(() => { if (!busy) flush(); }, [busy, flush]);

  useSocketEvent(EVENT, (payload) => {
    if (payload?.workId === latest.current.work.id && payload.part !== 'take-skipped') request();
  }, { reconcile: request });

  const reload = useCallback(async () => {
    const { work: current, persistence: editor } = latest.current;
    const fresh = await getWritersRoomWork(current.id, { silent: true }).catch((err) => {
      if (editor.mountedRef.current) toast.error(`Could not load the latest saved text: ${err.message}`);
      return null;
    });
    if (!editor.mountedRef.current || !fresh || fresh.id !== latest.current.work.id) return;
    editor.rebase(fresh, fresh.activeDraftBody || '');
    setElsewhere(false);
  }, []);

  const keepEditing = useCallback(() => setElsewhere(false), []);
  const markElsewhere = useCallback(() => setElsewhere(true), []);

  return { elsewhere, reload, keepEditing, markElsewhere };
}
