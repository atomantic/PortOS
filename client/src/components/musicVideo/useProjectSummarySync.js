import { useEffect, useRef, useState } from 'react';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import socket from '../../services/socket';
import { getMusicVideoCatalogCompletion, getMusicVideoProjectCard } from '../../services/apiMusicVideo.js';
import { matchesMusicVideoLibraryFilter } from '../../../../server/lib/musicVideo/musicVideoSummary.js';

const CATALOG_BATCH_MS = 50;
const MAX_INGREDIENTS_PER_READ = 50;

/**
 * Keeps the project index and header picker (`summaries`, a usePagedCollection)
 * current with projects changed elsewhere (#15724): a listed project's card is
 * read again by id (dropped on a 404), an unlisted one refreshes the first page. The
 * open project and this tab's own writes are skipped; the page follows those.
 */
export default function useProjectSummarySync({ summaries, selectedId, enabled, statusFilter = null, matches = null }) {
  const tracksCompletion = statusFilter === 'completed' || statusFilter === 'in-progress';
  const resetOnMembershipChange = Boolean(statusFilter);
  const [catalogError, setCatalogError] = useState(null);
  const retryCatalogRef = useRef(null);
  const summarySyncRef = useRef(null);
  summarySyncRef.current = {
    matches,
    selectedId,
    resetOnMembershipChange,
    statusFilter,
    reconcileFirst: summaries.reconcileFirst,
    replaceFirst: summaries.replaceFirst,
    items: summaries.items,
    refreshFirst: summaries.refreshFirst,
    removeItem: summaries.removeItem,
    setItems: summaries.setItems,
  };
  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    const inflight = new Map();
    const unlistedMembership = new Map();
    const readListed = (id, checkUnlisted = false) => {
      const slot = inflight.get(id);
      if (slot) { slot.queued = true; slot.checkUnlisted ||= checkUnlisted; return; }
      inflight.set(id, { queued: false, checkUnlisted });
      getMusicVideoProjectCard(id, { silent: true })
        .then((fresh) => {
          if (!active || !fresh) return;
          const current = summarySyncRef.current;
          const previous = current.items.find((p) => p.id === id);
          if (previous) unlistedMembership.delete(id);
          if (previous && (!matchesMusicVideoLibraryFilter(fresh, current.statusFilter) || (current.matches && !current.matches(fresh)))) {
            current.setItems((items) => items.filter((p) => p.id !== id));
            current.reconcileFirst();
          } else if (previous) current.setItems((prev) => prev.map((p) => (p.id === id ? fresh : p)));
          else if (inflight.get(id)?.checkUnlisted && current.resetOnMembershipChange) {
            const matches = matchesMusicVideoLibraryFilter(fresh, current.statusFilter) && (!current.matches || current.matches(fresh));
            if (!unlistedMembership.has(id) || unlistedMembership.get(id) !== matches) current.reconcileFirst();
            unlistedMembership.set(id, matches);
          }
        })
        .catch((err) => {
          if (active && err?.status === 404) {
            if (summarySyncRef.current.resetOnMembershipChange) {
              summarySyncRef.current.setItems((items) => items.filter((p) => p.id !== id));
              summarySyncRef.current.reconcileFirst();
            } else summarySyncRef.current.removeItem(id);
          }
        })
        .finally(() => {
          const current = inflight.get(id);
          inflight.delete(id);
          if (active && current?.queued) readListed(id, current.checkUnlisted);
        });
    };
    const onChanged = (data) => {
      const id = data?.id;
      if (!id) return;
      if (data.origin && data.origin === socket.id) return;
      if (id === summarySyncRef.current.selectedId) return;
      const listed = summarySyncRef.current.items.some((project) => project.id === id);
      if (!listed && summarySyncRef.current.resetOnMembershipChange) summarySyncRef.current.reconcileFirst();
      else if (!listed) summarySyncRef.current.refreshFirst();
      else readListed(id);
    };
    const onFilm = (data) => {
      if (!statusFilter || data?.kind !== 'state' || !data.projectId || data.projectId === summarySyncRef.current.selectedId) return;
      if (!tracksCompletion && !summarySyncRef.current.items.some((project) => project.id === data.projectId)) return;
      readListed(data.projectId, tracksCompletion);
    };
    const onRun = (data) => {
      if ((!tracksCompletion && statusFilter !== 'archived') || !data?.projectId || data.projectId === summarySyncRef.current.selectedId) return;
      if (summarySyncRef.current.items.some((project) => project.id === data.projectId)) readListed(data.projectId);
    };
    const unsubscribe = [
      subscribeSocketEvent('music-video:project:changed', onChanged),
      subscribeSocketEvent('music-video:blender', onFilm),
      subscribeSocketEvent('music-video:production', onRun),
      subscribeSocketEvent('music-video:autonomous', onRun),
      subscribeSocketReconcile(() => { void summarySyncRef.current.replaceFirst(); }),
    ];
    return () => {
      active = false;
      unsubscribe.forEach(stop => stop());
    };
  }, [enabled, statusFilter, tracksCompletion]);

  const { reconcileFirst } = summaries;
  useEffect(() => {
    setCatalogError(null);
    if (!enabled || !tracksCompletion) return undefined;
    let active = true;
    let timer = null;
    let request = null;
    const pending = new Set();

    const flush = async () => {
      timer = null;
      if (!active || request || !pending.size) return;
      const ids = [...pending];
      pending.clear();
      const controller = new AbortController();
      request = controller;
      try {
        const affected = [];
        for (let offset = 0; offset < ids.length; offset += MAX_INGREDIENTS_PER_READ) {
          affected.push(...await getMusicVideoCatalogCompletion(ids.slice(offset, offset + MAX_INGREDIENTS_PER_READ), {
            signal: controller.signal, silent: true,
          }));
          if (!active) return;
        }
        const { items, matches: matchesName, setItems } = summarySyncRef.current;
        const listed = new Set(items.map(({ id }) => id));
        const leaving = new Set();
        let refresh = false;
        for (const project of affected) {
          const matches = matchesMusicVideoLibraryFilter(project, statusFilter) && (!matchesName || matchesName(project));
          if (listed.has(project.id)) {
            if (!matches) leaving.add(project.id);
          } else if (!matchesName || matchesName(project)) {
            // Even an unlisted project that no longer matches may have
            // shifted the total or an offset on a later page.
            refresh = true;
          }
        }
        if (leaving.size) setItems(current => current.filter(({ id }) => !leaving.has(id)));
        if (leaving.size || refresh) void reconcileFirst();
        setCatalogError(null);
        schedule();
      } catch (err) {
        if (!active) return;
        const receivedWhileReading = pending.size > 0;
        ids.forEach(id => pending.add(id));
        setCatalogError(err?.message || 'Could not refresh projects after a catalog change');
        if (receivedWhileReading) schedule();
      } finally {
        request = null;
      }
    };

    function schedule() {
      if (pending.size && !timer) timer = setTimeout(() => { void flush(); }, CATALOG_BATCH_MS);
    }
    const onChanged = ({ ingredientId, sourceId, survivorId } = {}) => {
      for (const id of [ingredientId, sourceId, survivorId]) if (id) pending.add(id);
      if (!request) schedule();
    };
    retryCatalogRef.current = () => { if (!request && !timer) void flush(); };
    const events = ['catalog:assets-changed', 'catalog:primitive-changed', 'catalog:identity-changed'];
    const unsubscribe = events.map(event => subscribeSocketEvent(event, onChanged));
    return () => {
      active = false;
      clearTimeout(timer);
      request?.abort();
      retryCatalogRef.current = null;
      unsubscribe.forEach(stop => stop());
    };
  }, [enabled, reconcileFirst, tracksCompletion, statusFilter]);

  return { catalogError, retryCatalog: () => retryCatalogRef.current?.() };
}
