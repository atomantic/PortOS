import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Search } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import ListLoadError from '../ui/ListLoadError';
import toast from '../ui/Toast';
import { listMediaCollectionSummaries, createMediaCollection } from '../../services/apiImageVideo.js';
import usePopoverPosition, { VIEWPORT_PADDING } from '../../hooks/usePopoverPosition.js';
import useClickOutside from '../../hooks/useClickOutside.js';
import { useEscLayer } from '../../hooks/useEscLayer.js';
import useFocusTrap, { useFocusTrapPortalRef } from '../../hooks/useFocusTrap.js';
import { splitCollectionName } from '../../lib/mediaCollectionList.js';
import { tokenizeQuery, matchHaystack } from '../../lib/mediaSearch.js';
import { sortByLabel } from '../../lib/sortByLabel.js';

// Shared popover shell for the list-pick-or-create pickers:
//
//   - AddToCollectionMenu (one item → many collections, toggles membership)
//   - BulkTargetPicker     (many items → one destination, pick + dispatch)
//   - PinToMoodBoardMenu   (one media item → many mood boards, toggles pin)
//
// All portal a fixed-position popover into <body>, compute placement relative
// to a trigger element, ship a search input above a threshold, and end with a
// "create new" inline form. This shell owns all of that plumbing; the caller
// provides `renderItem` for the per-row UI and `onCreated`/`onPickCreated` for
// what to do after the inline create succeeds.
//
// Data flow:
//   - If `collections` is provided by the parent, we never call `loadItems()`
//     ourselves — this lets MediaCollectionDetail reuse its already-fetched
//     list instead of paying a per-mount round-trip.
//   - If `collections` is `null`/omitted, the shell auto-loads on mount (old
//     AddToCollectionMenu behavior). Use `onCollectionsLoaded` if the parent
//     wants to learn the fetched list (e.g. for membership rendering).
//
// The data source is injectable: `loadItems`/`createItem` default to the media-
// collection API so the two collection pickers need no extra wiring, but mood-
// board (or any future `{ id, name, items }`-shaped) pickers pass their own
// loader/creator + nouns. The record shape the shell assumes is minimal:
// `{ id, name }` plus whatever `renderItem` reads. Callers that render the full
// name can override the label used for sorting.
//
// `excludeId` is a single-item allow-list filter so BulkTargetPicker can hide
// the current collection from its move/copy target list.
//
// `listFirst(record)` lists the rows it accepts above the rest, each part in
// the usual order. The split is taken once per load, so a row the user ticks
// keeps its place. A record created after the load is judged by `listFirst`
// as it stands, so a new one that the caller ticks shows at the top.

const DEFAULT_MENU_WIDTH = 260;
const MENU_GAP = 6;
const SEARCH_THRESHOLD = 6;

const loadCollectionSummaries = (options) => listMediaCollectionSummaries({}, options);
const collectionTitle = (record) => splitCollectionName(record.name).title;

// The ids of a loaded list, and which of them `listFirst` put first. Ids not in `known` came after the load.
const leadSnapshot = (records, listFirst) => ({
  known: new Set(records.map((r) => r.id)),
  lead: new Set(records.filter((r) => listFirst(r)).map((r) => r.id)),
});

export default function CollectionPickerShell({
  anchorRef,
  open = true,
  title,
  emptyMessage = 'No collections yet — create one below.',
  noMatchMessage = (query) => `No matches for "${query}"`,
  excludeId,
  busy = false,
  width = DEFAULT_MENU_WIDTH,
  minWidth = 200,
  newCollectionPlaceholder = 'New collection',
  createTitle = 'Create and pick',
  // The caller renders each collection row — keeps the per-row UI flexible
  // (membership checkmarks vs item counts vs anything else) without dragging
  // every prop combination through the shell.
  renderItem,
  collections: collectionsProp,
  error = null,
  onRetry = null,
  onCollectionsLoaded,
  onCollectionsChange,
  onCreated,
  onClose,
  // Injectable data source — defaults to the media-collection API so the two
  // collection pickers stay zero-config. `loadItems()` resolves to an array of
  // `{ id, name, ... }`; `createItem({ name })` resolves to the created record.
  loadItems = loadCollectionSummaries,
  createItem = createMediaCollection,
  // `(records, query) => records` — filters AND orders the rows. Defaults to the
  // media-collection view; a non-collection data source (mood boards) must pass
  // its own, since the default's "auto-generated" bucketing is collection
  // provenance and would misread a board that merely looks like one.
  getSortLabel = collectionTitle,
  searchPlaceholder = 'Search collections…',
  listFirst = null,
}) {
  const [collectionsState, setCollectionsState] = useState(collectionsProp ?? null);
  // A rejected uncontrolled read keeps `collectionsState` null and lands here, so the panel shows
  // the load error with Retry instead of the empty message ("you have no collections").
  const [loadError, setLoadError] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  // Set once per load by the effect below and cleared when a load starts, so the split is not redone on each change.
  const [leads, setLeads] = useState(null);
  const {
    triggerRef,
    popoverRef: menuRef,
    style,
  } = usePopoverPosition({
    open,
    width,
    minWidth,
    gap: MENU_GAP,
    position: 'above',
    anchorRef,
    // The popover height changes as the user filters/searches or the list loads;
    // the hook re-measures synchronously (pre-paint) when these change. `filtered`
    // is a pure function of these plus `excludeId`, so they cover its height
    // effect without forward-referencing it.
    contentDeps: [collectionsState, query, excludeId],
  });

  const dialogRef = useFocusTrapPortalRef(triggerRef, menuRef);
  useEscLayer(open, () => {
    onClose?.();
    triggerRef.current?.focus();
  });

  // Wait for placement before claiming focus; the loading state already has
  // a stable create field, so resolving the list never strands keyboard focus.
  useFocusTrap(open && Boolean(style), menuRef);

  // Close on outside-click — placement and scroll/resize reflow are
  // owned by usePopoverPosition. The menu is portaled to <body>, so the trigger
  // and the panel both have to count as "inside": that's the array form of
  // useClickOutside. `triggerRef` mirrors the caller's `anchorRef` when one was
  // passed, so this works in either mode. The hook reads the handler through a
  // ref, so the inline arrow doesn't resubscribe on every parent render.
  useClickOutside([triggerRef, menuRef], open, () => onClose?.());

  // When the parent owns `collections`, mirror it into local state on each
  // change so the same render path works for both modes.
  useEffect(() => {
    if (collectionsProp !== undefined) setCollectionsState(collectionsProp);
  }, [collectionsProp]);

  useEffect(() => {
    if (listFirst && collectionsState && leads == null) setLeads(leadSnapshot(collectionsState, listFirst));
  }, [listFirst, collectionsState, leads]);

  // Auto-load only when uncontrolled (no `collections` prop) and no error. Mirrors the old
  // AddToCollectionMenu behavior of fetching when the popover opens.
  useEffect(() => {
    if (collectionsProp !== undefined || error) return undefined;
    if (!open) return undefined;
    let cancelled = false;
    setLoadError(null);
    setLeads(null);
    loadItems({ silent: true }).then(
      (data) => {
        if (cancelled) return;
        const list = Array.isArray(data) ? data : [];
        setCollectionsState(list);
        onCollectionsLoaded?.(list);
      },
      (err) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err : new Error('Failed to load list'));
      },
    );
    return () => { cancelled = true; };
  }, [open, collectionsProp, loadItems, loadAttempt]);

  const retryLoad = useCallback(() => setLoadAttempt((n) => n + 1), []);

  const filtered = useMemo(() => {
    if (!collectionsState) return null;
    const base = excludeId ? collectionsState.filter((c) => c.id !== excludeId) : collectionsState;
    const tokens = tokenizeQuery(query);
    const matches = base.filter((record) => (
      matchHaystack(`${record.name || ''} ${record.description || ''}`.toLowerCase(), tokens)
    ));
    const sorted = sortByLabel(matches, getSortLabel);
    if (!listFirst) return sorted;
    // Before the snapshot lands (the first render of a load), take the split from the list in hand.
    const split = leads ?? leadSnapshot(collectionsState, listFirst);
    const leadRow = (record) => (split.known.has(record.id) ? split.lead.has(record.id) : listFirst(record));
    return [...sorted.filter(leadRow), ...sorted.filter((record) => !leadRow(record))];
  }, [collectionsState, query, excludeId, getSortLabel, listFirst, leads]);

  const updateCollections = useCallback((updater) => {
    setCollectionsState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      onCollectionsChange?.(next);
      return next;
    });
  }, [onCollectionsChange]);

  const handleCreate = async (e) => {
    e.preventDefault();
    const name = newName.trim();
    if (!name) return;
    setCreating(true);
    const created = await createItem({ name }, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Create failed');
      return null;
    });
    setCreating(false);
    if (!created) return;
    setNewName('');
    // Parent decides what happens next — AddToCollectionMenu wants to also add
    // the item to the new collection, BulkTargetPicker just picks it as the
    // destination. The shell tells the parent which collection was created
    // and how the parent should merge it back into the local list.
    onCreated?.(created, { addToCollectionsState: (mergeFn) => updateCollections(mergeFn) });
  };

  if (!open) return null;

  const showSearch = (collectionsState?.length || 0) >= SEARCH_THRESHOLD;
  // `filtered` is null only while the list is still loading (same sentinel as
  // `collectionsState`), so it is the single render source once loaded.
  const list = filtered;

  return createPortal(
    // An anchored dialog owns focus while open. Keep native list/form
    // controls rather than menu semantics, which promise arrow-key navigation.
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed bg-port-card port-opaque-surface border border-port-border rounded-lg shadow-xl z-[100] p-1.5 flex flex-col max-h-dvh-cap"
      style={{
        left: style?.left ?? `${VIEWPORT_PADDING}px`,
        top: style?.top ?? `${VIEWPORT_PADDING}px`,
        width: style?.width ?? `${width}px`,
        '--dvh-cap': '360px',
        '--dvh-inset': '16px',
        visibility: style ? 'visible' : 'hidden',
      }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // Tab and Escape bubble to the shared focus and dismissal layers.
        if (e.key !== 'Tab' && e.key !== 'Escape') e.stopPropagation();
      }}
    >
      {title && (
        <div className="text-[10px] text-gray-500 uppercase tracking-wide px-1 pt-1 pb-1.5 shrink-0">{title}</div>
      )}
      {showSearch && (
        <div className="relative shrink-0 mb-1.5">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3 h-3 text-gray-500 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            className="w-full bg-port-bg border border-port-border rounded pl-7 pr-2 py-1 text-[11px] text-white focus:outline-none focus:border-port-accent"
          />
        </div>
      )}
      <div className="flex-1 min-h-0 overflow-y-auto">
        {error || loadError ? (
          <div className="p-2">
            <ListLoadError what="collections" error={error || loadError} onRetry={error ? onRetry : retryLoad} />
          </div>
        ) : (
          <>
            {collectionsState == null && (
              <div className="text-[11px] px-2 py-2"><BrailleSpinner text="Loading…" /></div>
            )}
            {collectionsState != null && collectionsState.length === 0 && (
              <div className="text-[11px] text-gray-500 px-2 py-2">{emptyMessage}</div>
            )}
            {list != null && collectionsState?.length > 0 && list.length === 0 && (
              <div className="text-[11px] text-gray-500 px-2 py-2">{noMatchMessage(query)}</div>
            )}
            {list != null && list.length > 0 && (
              // A real list — "list, N items" is the honest announcement for these
              // rows; the roles menu/menuitem promised arrow-key navigation this
              // popover does not implement.
              <ul>
                {list.map((c) => <li key={c.id}>{renderItem(c, { updateCollections })}</li>)}
              </ul>
            )}
          </>
        )}
      </div>
      <form onSubmit={handleCreate} className="mt-1.5 pt-1.5 border-t border-port-border flex gap-1 shrink-0">
        <input
          type="text"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder={newCollectionPlaceholder}
          aria-label={newCollectionPlaceholder}
          maxLength={80}
          disabled={busy}
          className="min-w-0 flex-1 bg-port-bg border border-port-border rounded px-2 py-1 text-[11px] text-white focus:outline-none focus:border-port-accent disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={creating || busy || !newName.trim()}
          className="port-studio-btn port-btn-tint pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 py-1 text-[11px] rounded disabled:opacity-40 flex items-center gap-1"
          title={createTitle} aria-label={createTitle}
        >
          <Plus className="w-3 h-3" />
        </button>
      </form>
    </div>,
    document.body,
  );
}
