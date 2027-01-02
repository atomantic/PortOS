import { useCallback, useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import useSingleFlight from '../../hooks/useSingleFlight';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';
import { getWritersRoomWork, saveWritersRoomDraft, setWritersRoomActiveDraft, snapshotWritersRoomDraft, updateWritersRoomWork } from '../../services/apiWritersRoom';
import toast from '../ui/Toast';

// `ownSave(part, draftId, send)` sends a save of the text for a page that skips the change event of its own saves (useFilmWorkSync.js).
export default function useWorkDraftPersistence({ work, onChange, exercisePending, beginDraftMutation, endDraftMutation, guardScopePath, onDraftConflict, beforeKeep, ownSave }) {
  const [body, setBody] = useState(work.activeDraftBody || '');
  const [title, setTitle] = useState(work.title);
  // Optimistic mirror of work.status so the dropdown changes show immediately
  // before the PATCH round-trip resolves. Re-synced from the prop when it changes.
  const [status, setStatus] = useState(work.status);
  const [savedBody, setSavedBody] = useState(work.activeDraftBody || '');
  const [saving, setSaving] = useState(false);
  const [switchingDraft, setSwitchingDraft] = useState(false);
  const [polishBusy, setPolishBusy] = useState(false);
  const draftTransitionRef = useRef(false);

  // Rehydrate the body when the parent swaps the active work OR switches to
  // a different draft version of the same work.
  const prevKey = useRef({ id: work.id, draftId: work.activeDraftVersionId });
  const dirty = body !== savedBody;
  // Pin the revision the writer actually saw, even if metadata refreshes
  // while they are typing. Older manifests may have no content hash.
  const baseline = useRef();
  if (work.activeDraftBody === savedBody) {
    const active = work.drafts?.find(item => item.id === work.activeDraftVersionId);
    baseline.current = active?.contentHash ? { id: active.id, contentHash: active.contentHash } : undefined;
  }
  const writeOptions = () => baseline.current ? { silent: true, baseDraft: baseline.current } : { silent: true };
  useEffect(() => {
    const key = { id: work.id, draftId: work.activeDraftVersionId };
    const hasNewCleanBody = work.activeDraftBody !== savedBody && !dirty;
    if (prevKey.current.id === key.id && prevKey.current.draftId === key.draftId && !hasNewCleanBody) return;
    prevKey.current = key;
    setBody(work.activeDraftBody || '');
    setSavedBody(work.activeDraftBody || '');
  }, [work.id, work.activeDraftVersionId, work.activeDraftBody, savedBody, dirty]);

  useEffect(() => { setStatus(work.status); }, [work.id, work.activeDraftVersionId, work.status]);
  // The title follows the saved one until the writer edits it; another work always brings its own.
  const savedTitle = useRef({ id: work.id, title: work.title });
  useEffect(() => {
    const previous = savedTitle.current;
    savedTitle.current = { id: work.id, title: work.title };
    setTitle((current) => (previous.id !== work.id || current === previous.title ? work.title : current));
  }, [work.id, work.title]);

  // Live mirror of `body` for callbacks that only READ the prose (#3387).
  // Typing is the hot path here: `setBody` re-renders WorkEditor on every
  // keystroke, and any handler with `body` in its useCallback deps would get a
  // fresh identity each time — which defeats the memo boundary on the heavy
  // <StoryboardPanel> sibling and re-renders the whole storyboard tree per
  // character. Reading through the ref keeps those handlers referentially
  // stable. Assigned during render (same pattern as `handleSaveRef` below) so
  // the value is current before any child effect or event handler runs.
  const bodyRef = useRef(body);
  bodyRef.current = body;
  // Same idea for the saved baseline and the work/draft identity: async
  // completions (Format pass, Polish refresh) compare against these at
  // resolution time instead of the values closed over when they started (#9738).
  const savedBodyRef = useRef(savedBody);
  savedBodyRef.current = savedBody;
  const ownerKey = `${work.id}:${work.activeDraftVersionId || ''}`;
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;

  const titleRef = useRef(title);
  titleRef.current = title;
  const mountedRef = useMounted();

  // savingRef gates parallel saves synchronously — `saving` state lags React
  // re-renders, so rapid Cmd+S key-repeats can slip past it otherwise.
  const savingRef = useRef(false);
  const handleSaveRef = useRef(null);
  // For a page with edits that save themselves (film/undo/useFilmBodyEdits.js): the newest one as `{ text, sent }`. `saveQuietly`
  // sends its text, without what was typed since. Any other save sends the screen, which has that edit too.
  const selfSave = useRef(null);
  // The text of the last save.
  const sentBodyRef = useRef(null);
  // A failure without an HTTP status (a client timeout sets its own) can follow a stored write, and the old baseline would
  // then refuse the next save. Returns the work if `draftId`, the version written to, is active and holds `sent`.
  const readStoredSave = async (err, draftId, sent) => {
    if (err.status && err.code !== 'REQUEST_TIMEOUT') return null;
    const fresh = await getWritersRoomWork(work.id, { silent: true }).catch(() => null);
    const stored = fresh?.activeDraftVersionId === draftId && fresh?.activeDraftBody === sent && !fresh.activeDraftTextPending;
    return stored ? fresh : null;
  };
  // Return true only if the editor still shows the text that just landed.
  // `quiet` is for a save the writer did not ask for: only a failure is announced.
  handleSaveRef.current = async ({ replacePendingText, quiet = false } = {}) => {
    if (savingRef.current || draftTransitionRef.current || polishBusy || exercisePending) return false;
    const startOwner = ownerKeyRef.current;
    const transaction = beginDraftMutation?.(startOwner, 'save');
    if (beginDraftMutation && !transaction) return false;
    savingRef.current = true;
    setSaving(true);
    const edit = quiet ? selfSave.current : null;
    selfSave.current = edit && { ...edit, sent: true };
    const text = edit?.text ?? body;
    sentBodyRef.current = text;
    const send = (options) => saveWritersRoomDraft(work.id, text, { ...options, ...writeOptions(), ...(replacePendingText ? { replacePendingText } : {}) });
    const updated = await (ownSave ? ownSave('body', work.activeDraftVersionId, send) : send()).catch(async (err) => {
      const stored = mountedRef.current ? await readStoredSave(err, work.activeDraftVersionId, text) : null;
      if (stored) return stored;
      if (mountedRef.current) {
        toast.error(`Save failed: ${err.message}`);
        if (err.code === 'DRAFT_CONFLICT') onDraftConflict?.();
        notePendingText(err, startOwner);
      }
      return null;
    });
    endDraftMutation?.(transaction);
    savingRef.current = false;
    if (!mountedRef.current) return false;
    setSaving(false);
    if (!updated || ownerKeyRef.current !== startOwner) return false;
    setSavedBody(text);
    onChange?.(updated);
    if (bodyRef.current !== text) {
      if (!quiet) toast('Earlier changes saved. New edits are still unsaved.');
      return false;
    }
    if (!quiet) toast.success('Saved');
    return true;
  };
  const handleSave = useCallback(() => handleSaveRef.current?.(), []);
  const saveQuietly = useCallback(() => handleSaveRef.current?.({ quiet: true }), []);
  // The writer keeps their text although the latest one has not arrived from another machine.
  const saveOverPendingText = useCallback(() => handleSaveRef.current?.({ replacePendingText: true }), []);

  useEffect(() => {
    const onKey = (e) => {
      const isSave = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's';
      if (!isSave) return;
      e.preventDefault();
      handleSaveRef.current?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Guard unsaved draft edits at BOTH exit doors (#3958/#3995) — tab
  // close/reload, and any in-app navigation (sidebar link, ⌘K, voice
  // `ui_navigate`, browser Back) — otherwise the body reset in the effect above
  // silently discards them. The confirm renders below the header banners.
  const routeGuard = useUnsavedChangesGuard(dirty || switchingDraft || exercisePending, { scopePath: guardScopePath });
  const { proceed: proceedExit } = routeGuard;
  const discardAndExit = useCallback(() => {
    setBody(savedBody);
    proceedExit();
  }, [proceedExit, savedBody]);


  const handleSnapshot = async (runningKind) => {
    if (savingRef.current || draftTransitionRef.current || polishBusy || runningKind || exercisePending) return;
    if (dirty) {
      toast('Save before snapshotting', { icon: '⚠️' });
      return;
    }
    const startOwner = ownerKeyRef.current;
    const transaction = beginDraftMutation?.(startOwner, 'version');
    if (beginDraftMutation && !transaction) return;
    draftTransitionRef.current = true;
    setSwitchingDraft(true);
    const updated = await snapshotWritersRoomDraft(work.id, undefined, writeOptions()).catch((err) => {
      if (mountedRef.current) {
        toast.error(`Snapshot failed: ${err.message}`);
        notePendingText(err, startOwner);
      }
      return null;
    });
    endDraftMutation?.(transaction);
    draftTransitionRef.current = false;
    if (!mountedRef.current) return;
    setSwitchingDraft(false);
    if (!updated || ownerKeyRef.current !== startOwner) return;
    onChange?.({ ...updated, activeDraftBody: body });
    toast.success(`Created ${updated.drafts[updated.drafts.length - 1].label}`);
  };

  const publishMetadata = useCallback((updated, fields, startOwner) => {
    if (!updated || !mountedRef.current || ownerKeyRef.current !== startOwner) return false;
    onChange?.(updated, { fields, ownerKey: startOwner });
    return true;
  }, [onChange, mountedRef]);

  // The row can get ahead of its text between this page's read and its write; show the notice at once.
  const notePendingText = (err, startOwner) => {
    if (err.code === 'DRAFT_TEXT_PENDING') publishMetadata({ ...work, activeDraftTextPending: true }, ['activeDraftTextPending'], startOwner);
  };

  const commitTitle = useSingleFlight(async () => {
    if (title === work.title) return;
    const startOwner = ownerKeyRef.current;
    const updated = await updateWritersRoomWork(work.id, { title }, { silent: true }).catch((err) => {
      if (mountedRef.current) toast.error(`Title save failed: ${err.message}`);
      return null;
    });
    if (!publishMetadata(updated, ['title'], startOwner)) return;
    if (updated.title !== title) setTitle((current) => (current === title ? updated.title : current));
  }, () => `${work.id}:${title}`);

  // useCallback + bodyRef: this is a StoryboardPanel prop, and the panel is
  // memoized — a fresh identity per keystroke would defeat the memo boundary.
  const commitImageStyle = useCallback(async (next) => {
    const startOwner = ownerKeyRef.current;
    const updated = await updateWritersRoomWork(work.id, { imageStyle: next }, { silent: true }).catch((err) => {
      if (mountedRef.current) toast.error(`Style save failed: ${err.message}`);
      return null;
    });
    if (publishMetadata(updated, ['imageStyle'], startOwner)) {
      toast.success(next.presetId === 'none' ? 'World style cleared' : 'World style saved');
    }
    return updated?.imageStyle;
  }, [work.id, publishMetadata, mountedRef]);

  const commitStatus = async (next) => {
    if (next === status) return;
    const startOwner = ownerKeyRef.current;
    setStatus(next);
    const updated = await updateWritersRoomWork(work.id, { status: next }, { silent: true }).catch((err) => {
      if (mountedRef.current && ownerKeyRef.current === startOwner) {
        toast.error(`Status save failed: ${err.message}`);
        setStatus(work.status);
      }
      return null;
    });
    if (publishMetadata(updated, ['status'], startOwner)) setStatus(updated.status);
  };

  const switchToDraft = async (draftId, runningKind) => {
    if (draftId === work.activeDraftVersionId || draftTransitionRef.current || savingRef.current || polishBusy || runningKind || exercisePending) return;
    if (dirty) {
      toast('Save before switching versions', { icon: '⚠️' });
      return;
    }
    const startOwner = ownerKeyRef.current;
    const transaction = beginDraftMutation?.(startOwner, 'version');
    if (beginDraftMutation && !transaction) return;
    draftTransitionRef.current = true;
    setSwitchingDraft(true);
    const updated = await setWritersRoomActiveDraft(work.id, draftId, { silent: true, slotsFor: draftId }).catch((err) => {
      if (mountedRef.current) toast.error(`Switch failed: ${err.message}`);
      return null;
    });
    endDraftMutation?.(transaction);
    draftTransitionRef.current = false;
    if (!mountedRef.current) return;
    setSwitchingDraft(false);
    if (!updated || ownerKeyRef.current !== startOwner) return;
    onChange?.(updated);
    return true;
  };


  const applyFormatText = (text) => {
    if (draftTransitionRef.current || savingRef.current || exercisePending) return;
    setBody(text);
    toast('Applied to editor — save to persist', { icon: '💾' });
  };

  // The Polish loop mutates the SAVED draft body on the server (cuts/revise +
  // keep/revert). After a completed run or a manual revert, pull the fresh body
  // back into the editor as the new saved baseline so the buffer isn't stale.
  const reloadBodyFromServer = useCallback(async () => {
    if (draftTransitionRef.current || exercisePending) return;
    const startOwner = ownerKeyRef.current;
    const startBody = bodyRef.current;
    const wasDirty = startBody !== savedBodyRef.current;
    const fresh = await getWritersRoomWork(work.id, { silent: true }).catch(() => null);
    if (!fresh || !mountedRef.current || ownerKeyRef.current !== startOwner || draftTransitionRef.current) return;
    const nextBody = fresh.activeDraftBody || '';
    // Adopt the server body as the saved baseline always; replace the buffer
    // only when the writer had nothing unsaved and typed nothing during the GET.
    // Otherwise the local draft stays and the dirty indicator reflects the diff.
    if (!wasDirty && bodyRef.current === startBody) setBody(nextBody);
    setSavedBody(nextBody);
    onChange?.(fresh);
  }, [work.id, onChange, mountedRef, exercisePending]);

  // Move the editor onto a newer saved revision in one step, keeping `nextBody` as the unsaved buffer. `replay(text)` adds to an
  // older text what the newer revision has. With it, an edit that saves itself is sent again. Without it, that edit is dropped.
  const rebase = useCallback((freshWork, nextBody, replay = null) => {
    const edit = selfSave.current;
    selfSave.current = edit && replay ? { text: replay(edit.text), sent: false } : null;
    prevKey.current = { id: freshWork.id, draftId: freshWork.activeDraftVersionId };
    bodyRef.current = nextBody;
    savedBodyRef.current = freshWork.activeDraftBody || '';
    setBody(nextBody);
    setSavedBody(savedBodyRef.current);
    onChange?.(freshWork);
  }, [onChange]);

  /**
   * Save the editor's text although `saved` (the work just read) holds another one. The saved text stays as its
   * version and the editor's becomes a new version. A text that has not arrived yet cannot be copied, so it is
   * replaced. True once the editor is based on the newest saved text.
   *
   * `beforeKeep(saved)` is for a page that saves settings with the text. It runs when the editor's text goes to another
   * version, before anything is written, and can refuse by throwing. It returns a function that is awaited with the work the
   * editor moves to, before it does, and that resolves to this work with what it saved. It is not called when the editor stays.
   */
  const keepMine = async (saved) => {
    if (savingRef.current || draftTransitionRef.current || polishBusy || exercisePending) return false;
    const startOwner = ownerKeyRef.current;
    const transaction = beginDraftMutation?.(startOwner, 'version');
    if (beginDraftMutation && !transaction) return false;
    draftTransitionRef.current = true;
    setSwitchingDraft(true);
    const mine = bodyRef.current;
    const replacing = saved.activeDraftTextPending === true;
    const options = (from) => {
      const { id, contentHash } = from.drafts.find(item => item.id === from.activeDraftVersionId);
      return { silent: true, baseDraft: { id, contentHash } };
    };
    let base = replacing ? saved : null;
    let afterKeep;
    const kept = await (async () => {
      if (!replacing || saved.activeDraftVersionId !== work.activeDraftVersionId) afterKeep = await beforeKeep?.(saved);
      base ??= { ...await snapshotWritersRoomDraft(work.id, undefined, options(saved)), activeDraftBody: saved.activeDraftBody };
      return saveWritersRoomDraft(work.id, mine, { ...options(base), ...(replacing ? { replacePendingText: true } : {}) }).catch(async (err) => {
        const stored = mountedRef.current ? await readStoredSave(err, base.activeDraftVersionId, mine) : null;
        if (stored) return stored;
        throw err;
      });
    })().catch((err) => {
      if (mountedRef.current) toast.error(`Save failed: ${err.message}`);
      return null;
    });
    // A new version whose save failed still becomes the base, so a second try saves into it.
    let next = kept ?? (replacing ? null : base);
    if (next && afterKeep) next = await afterKeep(next);
    endDraftMutation?.(transaction);
    draftTransitionRef.current = false;
    if (!mountedRef.current) return false;
    setSwitchingDraft(false);
    if (!next || ownerKeyRef.current !== startOwner) return false;
    rebase(next, bodyRef.current);
    if (kept) toast.success(replacing ? 'Saved' : 'Saved as a new version');
    return true;
  };

  return {
    rebase, body, savedBody, setBody, title, setTitle, status, dirty, saving, switchingDraft, polishBusy, setPolishBusy,
    bodyRef, savedBodyRef, selfSave, sentBodyRef, titleRef, ownerKeyRef, mountedRef, savingRef, draftTransitionRef,
    handleSave, saveQuietly, saveOverPendingText, keepMine, handleSnapshot, commitTitle, commitImageStyle, commitStatus, switchToDraft,
    publishMetadata, applyFormatText, reloadBodyFromServer, routeGuard, discardAndExit,
  };
}
