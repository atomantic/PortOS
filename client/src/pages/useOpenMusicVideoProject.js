import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../hooks/useSocketEvent';
import toast from '../components/ui/Toast';
import socket from '../services/socket';
import { getMusicVideoProject } from '../services/apiMusicVideo.js';
import { keepTypedFields } from '../components/musicVideo/typedProjectFields.js';
import { applyMusicVideoEdit } from '../../../server/lib/musicVideo/musicVideoEditResult.js';

// Shot fields typed locally and not yet saved keep their text over an incoming scene list.
// Returns the merged scenes and whether a kept field differs from the incoming one (a conflict).
export function preserveUnsavedScenes(prev, next, unsaved) {
  let conflict = false;
  const local = new Map((prev.scenes || []).map((s) => [s.sceneId, s]));
  const scenes = (next.scenes || []).map((scene) => {
    const mine = local.get(scene.sceneId);
    const keys = unsaved.get(scene.sceneId);
    if (!mine || !keys?.size) return scene;
    const kept = { ...scene };
    keys.forEach((k) => { if (kept[k] !== mine[k]) { conflict = true; kept[k] = mine[k]; } });
    return kept;
  });
  return { scenes, conflict };
}

const isOlder = (incoming, held) => !!incoming && !!held && incoming < held;

// The one acceptance rule for a record that may replace the open project, whatever carried it:
// 'push' (socket and run frames), 'read' (a fetch) or 'edit' (this tab's own mutation reply).
// Nothing older than the newest revision this tab applied (`appliedAt`) is accepted, and a push or
// read is not accepted over a held copy that is newer. Equal revisions pass (optimistic rollbacks).
// An edit reply is a diff, so it is checked against the ledger only; applyMusicVideoEdit refuses
// one the held record cannot take.
export function acceptsIncoming({ updatedAt }, source, { appliedAt = null, held = null } = {}) {
  if (isOlder(updatedAt, appliedAt)) return false;
  return source === 'edit' || !isOlder(updatedAt, held?.updatedAt);
}

// Open-project sync for the Music Video page: the full record of the open project, its applied
// revision ledger, and every way a newer record reaches it (pushes, reads, edit replies, reloads).
export default function useOpenMusicVideoProject({ selectedId, selectedProject, setSelectedProject, summaries }) {
  // The newest saved revision of the open project this tab has applied (a read or an edit reply).
  // An edit reply is a diff against the record before it, and a read can be older than a reply that
  // landed first, so neither is applied over a newer one (#16247).
  const savedRevision = useRef({ id: null, updatedAt: null });
  // Shot fields typed locally and not yet saved: a refetch after a change made elsewhere keeps these.
  const unsavedSceneFields = useRef(new Map());
  // The open workspace's take actions: a change made elsewhere is read once this tab's queued take decisions land.
  const takesRef = useRef(null);

  const appliedAtFor = (projectId) => (savedRevision.current.id === projectId ? savedRevision.current.updatedAt : null);
  const acceptIncoming = (next, source, held = null) => acceptsIncoming(next, source, { appliedAt: appliedAtFor(next.id), held });
  const noteApplied = useCallback((projectId, updatedAt) => {
    if (!updatedAt || !acceptsIncoming({ updatedAt }, 'edit', { appliedAt: savedRevision.current.id === projectId ? savedRevision.current.updatedAt : null })) return;
    savedRevision.current = { id: projectId, updatedAt };
  }, []);
  // A first read of a project resets the ledger to that record.
  const resetApplied = (project) => { savedRevision.current = { id: project.id, updatedAt: project.updatedAt ?? null }; };

  const appliedProjectId = selectedProject?.id;
  const appliedUpdatedAt = selectedProject?.updatedAt;
  // Functional patches derive their revision from the record they actually update.
  useLayoutEffect(() => {
    if (appliedProjectId) noteApplied(appliedProjectId, appliedUpdatedAt);
  }, [appliedProjectId, appliedUpdatedAt, noteApplied]);

  // A full record replaces its summary in the index list; the project card
  // derives from whichever it holds, so no summary-only field can go stale.
  // `renderSpend` is attached only when the server presents a read (#16506); a mutation or run
  // event's record without it keeps the one already held until the next read or spend event.
  const replaceProject = (next) => {
    if (!acceptIncoming(next, 'push')) return;
    if (next.id === savedRevision.current.id) noteApplied(next.id, next.updatedAt);
    const withSpend = (prev) => (next.renderSpend || !prev?.renderSpend ? next : { ...next, renderSpend: prev.renderSpend });
    setSelectedProject((prev) => {
      if (prev?.id !== next.id || !acceptIncoming(next, 'push', prev)) return prev;
      const merged = keepTypedFields(prev, withSpend(prev));
      if (!merged.scenes) return merged;
      return { ...merged, scenes: preserveUnsavedScenes(prev, merged, unsavedSceneFields.current).scenes };
    });
    summaries.setItems((prev) => prev.map((p) => (p.id === next.id && acceptIncoming(next, 'push', p) ? withSpend(p) : p)));
  };

  // A freshly read record replaces the open project; shot fields typed and not yet saved keep their text.
  // Returns true for a conflict, or null when the read is older than what this tab applied.
  const mergeFetchedProject = (fresh) => {
    let conflict = false;
    let stale = false;
    flushSync(() => setSelectedProject((prev) => {
      if (prev?.id !== fresh.id) return prev;
      if (!acceptIncoming(fresh, 'read', prev)) {
        stale = true;
        return prev;
      }
      const merged = preserveUnsavedScenes(prev, fresh, unsavedSceneFields.current);
      if (merged.conflict) conflict = true;
      return { ...keepTypedFields(prev, fresh), scenes: merged.scenes };
    }));
    if (stale) return null;
    noteApplied(fresh.id, fresh.updatedAt);
    summaries.setItems((prev) => prev.map((p) => (p.id === fresh.id ? fresh : p)));
    return conflict;
  };

  // The one full reload of the open project after first load: a change made elsewhere, a reconnect,
  // a refused edit, or an edit reply that cannot be applied. It reads once this tab's queued take
  // decisions land, and reads again when an edit reply newer than the read landed meanwhile (that
  // reply's diff assumed every change before it, which the stale read does not carry past it).
  const reloadOpenProject = (projectId, { onMerged = null } = {}) => {
    const read = () => getMusicVideoProject(projectId, { silent: true });
    const attempt = (left) => (takesRef.current ? takesRef.current.afterTakeWrites(read) : read()).then((fresh) => {
      if (!fresh || fresh.id !== projectId) return;
      const conflict = mergeFetchedProject(fresh);
      if (conflict === null) return left > 0 ? attempt(left - 1) : undefined;
      onMerged?.(conflict);
    });
    return attempt(2).catch(() => {});
  };

  // A board edit's reply (lib/musicVideoEditResult.js) patched into the open project; fields typed and
  // not yet saved keep their text. One that cannot be applied safely reloads instead.
  const applyEdit = (projectId, edit) => {
    if (!edit || !acceptIncoming({ id: projectId, updatedAt: edit.updatedAt }, 'edit')) { void reloadOpenProject(projectId); return; }
    noteApplied(projectId, edit.updatedAt);
    let refused = false;
    // Applied at once, so a reply the open record refuses (one older than a change that landed since,
    // say a rename) is known here and reloads.
    flushSync(() => setSelectedProject((prev) => {
      if (prev?.id !== projectId) return prev;
      const next = applyMusicVideoEdit(prev, edit, { keep: unsavedSceneFields.current });
      if (!next) refused = true;
      return next ? keepTypedFields(prev, next) : prev;
    }));
    if (refused) { void reloadOpenProject(projectId); return; }
    if (edit.updatedAt) summaries.setItems((prev) => prev.map((p) => (p.id === projectId ? { ...p, updatedAt: edit.updatedAt } : p)));
  };

  // An edit made elsewhere (an agent, another tab) reaches the open project here; fields typed
  // locally and not yet saved keep their text, with a notice that the shot changed. A reconnect
  // reloads too: events sent while the socket was down are not replayed.
  useEffect(() => {
    if (!selectedId) return undefined;
    let active = true;
    const reload = () => reloadOpenProject(selectedId, { onMerged: (conflict) => {
      if (active && conflict) toast.info('A shot changed elsewhere. Your unsaved text is kept; saving it replaces the other edit.');
    } });
    const onChanged = (data) => {
      if (data?.id !== selectedId) return;
      // This tab's own edit: its reply already updated the board.
      if (data.origin && data.origin === socket.id) return;
      void reload();
    };
    const stopProjectChanged = subscribeSocketEvent('music-video:project:changed', onChanged);
    const stopReconcile = subscribeSocketReconcile(reload);
    return () => {
      active = false;
      stopProjectChanged();
      stopReconcile();
    };
  }, [selectedId]);

  return { replaceProject, mergeFetchedProject, reloadOpenProject, applyEdit, resetApplied, unsavedSceneFields, takesRef };
}
