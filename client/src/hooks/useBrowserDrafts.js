/**
 * A project's PortOS Browser drafts, one per slot (a publish target, a Making-Of post), rehydrated after a reload and followed over Socket.IO.
 *
 * `source` is a module-level description of one draft family:
 * `{ event, slotKey, list, prepare, discard, failMessage }`, where `slotKey`
 * names the slot field on a draft and its socket event, and the three API
 * calls take `(projectId, …, options)`. A selection lifetime, rather
 * than just the id, also rejects an old reply after switching A → B → A; the
 * previous project's state is hidden in the first render. `onPosted(event)`
 * runs when the server reports a post made from a filled tab, before the
 * draft is dropped.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeSocketEvent } from './useSocketEvent';

const EMPTY_DRAFTS = { drafts: {}, busy: {}, errors: {}, progress: {} };
const projectScope = (projectId) => ({ projectId, latestDraftIds: new Map(), finishedDraftStates: new Map() });

export default function useBrowserDrafts(projectId, source, { onPosted = null } = {}) {
  const { event: eventName, slotKey, failMessage } = source;
  const selection = useRef(null);
  if (selection.current?.projectId !== (projectId || null)) selection.current = projectScope(projectId || null);
  const scope = selection.current;
  const [state, setState] = useState({ ...EMPTY_DRAFTS, scope });
  const { drafts, busy, errors, progress } = state.scope === scope ? state : EMPTY_DRAFTS;
  // The socket handler below outlives renders; it reads the latest callback.
  const onPostedRef = useRef(onPosted);
  onPostedRef.current = onPosted;

  const setFor = (field, slot, value) => setState((prev) => {
    if (selection.current !== scope) return prev;
    const current = prev.scope === scope ? prev : { ...EMPTY_DRAFTS, scope };
    const next = { ...current[field] };
    if (value == null) delete next[slot];
    else next[slot] = value;
    return { ...current, [field]: next };
  });
  const presentDraft = (slot, draft) => {
    if (draft.state === 'discarded' || draft.state === 'posted') return;
    const shown = scope.finishedDraftStates.get(draft.draftId) ?? draft.state;
    if (shown === 'discarded' || shown === 'posted') return;
    setFor('drafts', slot, shown === draft.state ? draft : { ...draft, state: shown });
  };
  const finishDraft = (slot, draftId, finished) => {
    // A read or fill can still return this ID after its tab closes or is removed.
    const previous = scope.finishedDraftStates.get(draftId);
    if (previous === finished || previous === 'discarded' || previous === 'posted') return;
    scope.finishedDraftStates.set(draftId, finished);
    setState((prev) => {
      const current = selection.current === scope && prev.scope === scope ? prev.drafts[slot] : null;
      if (!current || current.draftId !== draftId) return prev;
      const next = { ...prev.drafts };
      if (finished === 'closed') next[slot] = { ...current, state: finished };
      else delete next[slot];
      return { ...prev, drafts: next };
    });
  };
  const fail = (slot, err) => {
    setFor('errors', slot, { message: err?.message || failMessage, code: err?.code || null, url: err?.context?.url || null, livePath: err?.context?.livePath || null, ...(typeof err?.context?.uploaded === 'boolean' && { uploaded: err.context.uploaded }) });
  };

  // Rehydrate from the server after a reload, and follow its draft events (a
  // tab filled elsewhere, closed by hand, discarded, or posted from by the
  // director). `draftsError` is scoped to the project so a failure never shows under another one.
  const [draftsError, setDraftsError] = useState(null);
  const draftsErrorRef = useRef(null);
  const [draftsAttempt, setDraftsAttempt] = useState(0);
  const retryDrafts = useCallback(() => setDraftsAttempt((n) => n + 1), []);
  useEffect(() => {
    if (!projectId) return undefined;
    let cancelled = false;
    const isCurrent = () => !cancelled && selection.current === scope;
    let readNumber = 0;
    const updateDraftsError = (next) => {
      // A successful read with no prior error has no error state to update.
      if (next === draftsErrorRef.current) return;
      draftsErrorRef.current = next;
      setDraftsError(next);
    };
    const readDrafts = (opened) => {
      const snapshot = opened ? null : new Map(scope.latestDraftIds);
      const read = ++readNumber;
      return source.list(projectId, { silent: true, hostControlOptional: true }).then((res) => {
        if (!isCurrent()) return;
        // The error clears only on success, so a slow retry never reads as "no drafts".
        if (read === readNumber) updateDraftsError(null);
        for (const draft of res?.drafts || []) {
          const slot = draft[slotKey];
          const currentId = scope.latestDraftIds.get(slot);
          if (opened) {
            if (slot !== opened[slotKey] || draft.draftId !== opened.draftId || draft.draftId !== currentId) continue;
          } else if (currentId !== snapshot.get(slot) && draft.draftId !== currentId) {
            // A list begun before an open or local fill may still hold the replaced draft.
            continue;
          }
          presentDraft(slot, draft);
        }
      }).catch((err) => {
        if (!isCurrent() || read !== readNumber) return;
        // Only the operator may read the drafts; any other device has none to show.
        updateDraftsError(err?.code === 'HOST_CONTROL_FORBIDDEN' ? null : { scope, error: err || new Error('Failed') });
      });
    };
    const onDraft = (e) => {
      if (!isCurrent() || e?.projectId !== projectId) return;
      const slot = e[slotKey];
      // A fill still running: what it waits on or is doing (shown only while this slot's fill is busy).
      if (e.state === 'queued' || e.state === 'filling') { setFor('progress', slot, e.message || null); return; }
      if (e.state === 'open') {
        scope.latestDraftIds.set(slot, e.draftId);
        readDrafts(e);
        return;
      }
      if (e.state === 'posted') onPostedRef.current?.(e);
      if (e.state === 'discarded' || e.state === 'posted' || e.state === 'closed') finishDraft(slot, e.draftId, e.state);
    };
    const stopEventName = subscribeSocketEvent(eventName, onDraft);
    readDrafts();
    return () => { cancelled = true; stopEventName(); };
    // Dependency list is intentionally partial.
  }, [projectId, scope, draftsAttempt, source, eventName, slotKey]);

  const prepare = (slot, options = {}) => {
    if (!projectId || !slot) return Promise.resolve(null);
    const previousId = scope.latestDraftIds.get(slot);
    setFor('busy', slot, 'prepare');
    setFor('errors', slot, null);
    return source.prepare(projectId, slot, options, { silent: true })
      .then((draft) => {
        const currentId = scope.latestDraftIds.get(slot);
        if (selection.current !== scope || (currentId !== previousId && currentId !== draft.draftId)) return null;
        scope.latestDraftIds.set(slot, draft.draftId);
        presentDraft(slot, draft);
        return draft;
      })
      .catch((err) => { fail(slot, err); return null; })
      .finally(() => { setFor('busy', slot, null); setFor('progress', slot, null); });
  };

  const discard = (slot) => {
    const draft = drafts[slot];
    if (!projectId || !draft || busy[slot]) return Promise.resolve();
    setFor('busy', slot, 'discard');
    setFor('errors', slot, null);
    return source.discard(projectId, draft.draftId, { silent: true })
      .then(() => finishDraft(slot, draft.draftId, 'discarded'))
      .catch((err) => fail(slot, err))
      .finally(() => setFor('busy', slot, null));
  };

  return {
    drafts,
    busy,
    errors,
    progress,
    draftsError: draftsError?.scope === scope ? draftsError.error : null,
    retryDrafts,
    prepare,
    discard,
    // The selection lifetime, for a caller's own replies that must also drop after a switch.
    selection,
    scope,
  };
}
