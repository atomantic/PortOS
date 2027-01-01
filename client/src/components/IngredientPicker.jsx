/**
 * IngredientPicker — modal for attaching catalog ingredients to a parent
 * record (universe, series, issue, writers-room).
 *
 * Built on top of the shared `ui/Modal` chrome so Esc / backdrop / portal
 * stacking match every other modal in the app.
 *
 * Props:
 *   open         — visibility flag.
 *   onClose      — fires on Esc, backdrop click, or the X button.
 *   onSelect     — fires with the chosen ingredient when `multi` is false,
 *                  or with an array of chosen ingredients when `multi` is
 *                  true (user hit "Add Selected").
 *   type         — optional `'character' | 'place' | ...` to scope the search.
 *   multi        — checkbox-mode toggle; defaults to single-click select.
 *   maxSelected  — optional; how many may be checked at once in `multi` mode.
 *   excludeIds   — ids to hide from the result list (already-attached set).
 *   preferUniverseId — optional; that universe's Catalog entries are listed first (a film's linked universe).
 *   refKind/refId — currently unused by this component, but accepted so
 *                   callers can wire up an "Already attached" section without
 *                   the API surface changing later.
 */

import { sortByLabel } from '../lib/sortByLabel.js';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Link } from '../lib/router/index.js';
import { Search, Plus, X, Sparkles } from './icons';
import Modal from './ui/Modal';
import { listCatalogIngredients, listCatalogIngredientsForRef } from '../services/apiCatalog';
import { CATALOG_BADGE_BY_ID, payloadSnippet } from '../lib/catalogTypes';
import { ingredientPath, usageSummary } from '../lib/creativeLibraries';
import ListLoadError from './ui/ListLoadError';
import InfiniteScrollFooter from './ui/InfiniteScrollFooter';
import { usePagedCollection } from '../hooks/usePagedCollection';
import InlineStatus from './ui/InlineStatus';
import OwnershipNote from './catalog/OwnershipNote';

// Type chip color comes from the shared registry. Snippet uses the registry's
// per-type fallback chain at a slightly longer cap for the picker rows.
const snippet = (payload, type) => payloadSnippet(payload, type, 140);

export default function IngredientPicker({
  open,
  onClose,
  onSelect,
  type,
  multi = false,
  maxSelected = Number.POSITIVE_INFINITY,
  excludeIds = [],
  preferUniverseId = null,
}) {
  const checkboxIdPrefix = useId();
  const [searchInput, setSearchInput] = useState('');
  const [q, setQ] = useState('');
  // Holds the ticked records, not only ids: a new search drops the earlier rows from `items`.
  const [selected, setSelected] = useState(() => new Map());
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const offset = cursor || 0;
    const data = await listCatalogIngredients({ type: type || undefined, q: q || undefined, limit: 50, offset, signal, silent: true });
    if (!Array.isArray(data?.items)) throw new Error('Ingredient search is unavailable');
    return { items: data.items, nextCursor: data.items.length === 50 ? data.nextOffset : null };
  }, [q, type]);
  const page = usePagedCollection(fetchPage, { enabled: open });
  const { items, loading, error: loadError } = page;

  // Debounce search input (300ms) before pinning to `q`.
  useEffect(() => {
    if (!open) return undefined;
    const t = setTimeout(() => setQ(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput, open]);

  // Reset transient state every time the modal opens — single-shot pickers
  // should never inherit yesterday's checkboxes or search.
  useEffect(() => {
    if (!open) return;
    setSearchInput('');
    setQ('');
    setSelected(new Map());
  }, [open]);

  // Exclusion set lookup — Set is O(1), array .includes is O(n) per row.
  const excludeSet = useMemo(() => new Set(excludeIds || []), [excludeIds]);
  // The preferred universe's own entries are read once per open, so they lead the list even when the paged search has not reached them.
  const [universeEntries, setUniverseEntries] = useState([]);
  useEffect(() => {
    setUniverseEntries([]);
    if (!open || !preferUniverseId) return undefined;
    let current = true;
    listCatalogIngredientsForRef('universe', preferUniverseId, { silent: true })
      .then((rows) => { if (current && Array.isArray(rows)) setUniverseEntries(rows.map((row) => row.ingredient).filter(Boolean)); })
      .catch(() => {});
    return () => { current = false; };
  }, [open, preferUniverseId]);
  // Display order: the preferred universe's entries, then the rest, each alphabetical. `leadingCount` marks the boundary.
  const { filtered, leadingCount } = useMemo(() => {
    const byName = (list) => sortByLabel(list, (it) => it.name || '(untitled)');
    const visible = items.filter((it) => !excludeSet.has(it.id));
    if (!preferUniverseId) return { filtered: byName(visible), leadingCount: 0 };
    const needle = q.toLowerCase();
    // Same name/alias/tag substring the server search applies to the other rows.
    const matches = (it) => [it.name, ...(Array.isArray(it.payload?.aliases) ? it.payload.aliases : []), ...(it.tags || [])]
      .some((label) => String(label || '').toLowerCase().includes(needle));
    const leading = new Map(universeEntries
      .filter((it) => !excludeSet.has(it.id) && (!type || it.type === type) && (!needle || matches(it)))
      .map((it) => [it.id, it]));
    for (const it of visible) if (it.owningUniverse?.id === preferUniverseId) leading.set(it.id, it);
    return { filtered: [...byName([...leading.values()]), ...byName(visible.filter((it) => !leading.has(it.id)))], leadingCount: leading.size };
  }, [items, excludeSet, preferUniverseId, universeEntries, q, type]);

  const toggleSelected = (it) => {
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(it.id)) next.delete(it.id); else next.set(it.id, it);
      return next;
    });
  };
  // A record the parent attaches while the picker is open is no longer a pick.
  const picked = [...selected.values()].filter((it) => !excludeSet.has(it.id));

  const handleSingleSelect = (it) => {
    onSelect?.(it);
    onClose?.();
  };

  const handleAddSelected = () => {
    if (picked.length === 0) return;
    onSelect?.(picked);
    onClose?.();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      closeOnBackdrop
      // Portal to <body>, as GalleryImagePicker does: opened from inside a
      // drawer or a glass-theme card, an inline fixed overlay is trapped in
      // that ancestor's stacking context.
      usePortal
      panelClassName="bg-port-card border border-port-border rounded-xl flex flex-col"
      ariaLabelledBy="ingredient-picker-title"
    >
      <div className="flex items-center justify-between p-4 border-b border-port-border shrink-0">
        <div className="flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-port-accent" aria-hidden="true" />
          <h2 id="ingredient-picker-title" className="text-lg font-bold text-white">
            {multi ? 'Pick ingredients' : 'Pick an ingredient'}
            {type ? <span className="text-sm font-normal text-gray-400 ml-2">({type})</span> : null}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close ingredient picker"
          className="p-2 text-gray-500 hover:text-white rounded min-h-[44px] min-w-[44px] flex items-center justify-center"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <div className="p-4 border-b border-port-border shrink-0">
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" aria-hidden="true" />
          <label htmlFor="ingredient-picker-search" className="sr-only">Search ingredients</label>
          <input
            id="ingredient-picker-search"
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by name, tag, or text…"
            autoFocus
            className="w-full pl-9 pr-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm focus:outline-hidden focus:border-port-accent"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4 min-h-0">
        {loading && items.length === 0 ? (
          <InlineStatus as="div" iconClassName="w-4 h-4" className="flex items-center gap-2 text-sm text-gray-400">Searching…</InlineStatus>
        ) : loadError && items.length === 0 ? (
          <ListLoadError
            what="ingredients"
            error={loadError}
            onRetry={page.loadMore}
          />
        ) : filtered.length === 0 ? (
          <div className="text-sm text-gray-400 space-y-2">
            <p>No matching ingredients.</p>
            <Link to="/catalog" onClick={onClose} className="inline-flex items-center gap-1 text-port-accent hover:underline">
              <Plus size={12} aria-hidden="true" />
              Create new in Catalog
            </Link>
          </div>
        ) : (
          <ul className="space-y-2">
            {filtered.map((it, index) => {
              const badge = CATALOG_BADGE_BY_ID[it.type] || 'bg-gray-500/20 text-gray-300 border-gray-500/40';
              const checkboxId = `${checkboxIdPrefix}-${it.id}`;
              const checked = selected.has(it.id);
              const rowBase = 'w-full text-left p-3 rounded border bg-port-bg/40 transition-colors';
              const rowClass = multi
                ? `${rowBase} ${checked ? 'border-port-accent' : 'border-port-border hover:border-gray-500'}`
                : `${rowBase} border-port-border hover:border-port-accent`;
              const inner = (
                <>
                  <span className="flex items-start justify-between gap-2 mb-1">
                    <span className="flex items-center gap-2 min-w-0">
                      {multi && (
                        <input
                          id={checkboxId}
                          type="checkbox"
                          checked={checked}
                          disabled={!checked && picked.length >= maxSelected}
                          onChange={() => toggleSelected(it)}
                          className="accent-port-accent"
                          aria-label={`Select ${it.name || it.id}`}
                        />
                      )}
                      <span className="text-sm font-medium text-white truncate">
                        {it.name || '(untitled)'}
                      </span>
                    </span>
                    <span className={`text-[10px] uppercase tracking-wider px-2 py-0.5 rounded border ${badge} shrink-0`}>
                      {it.type}
                    </span>
                  </span>
                  {snippet(it.payload, it.type) && (
                    <span className="text-xs text-gray-400 line-clamp-2">{snippet(it.payload, it.type)}</span>
                  )}
                  <OwnershipNote ingredient={it} className="text-xs" />
                  {usageSummary(it.usage) && <span className="block text-xs text-port-text-muted">{usageSummary(it.usage)}</span>}
                  {Array.isArray(it.tags) && it.tags.length > 0 && (
                    <span className="flex flex-wrap gap-1 mt-1.5">
                      {it.tags.slice(0, 5).map((tag) => (
                        <span key={tag} className="text-[10px] px-1.5 py-0.5 rounded bg-port-bg border border-port-border text-gray-500">
                          {tag}
                        </span>
                      ))}
                    </span>
                  )}
                </>
              );
              return (
                <li key={it.id}>
                  {index < leadingCount && <span className="mb-1 block text-[10px] uppercase tracking-wider text-port-accent">In the linked universe</span>}
                  {multi ? (
                    <label htmlFor={checkboxId} className={`${rowClass} block cursor-pointer`}>
                      {inner}
                    </label>
                  ) : (
                    <button type="button" onClick={() => handleSingleSelect(it)} className={rowClass}>
                      {inner}
                    </button>
                  )}
                  <Link to={ingredientPath(it)} onClick={onClose} className="inline-block mt-1 text-xs text-port-accent hover:underline"
                    aria-label={`Inspect ${it.name || it.id} ownership, usages and forks`}>Inspect ownership, usages &amp; forks</Link>
                </li>
              );
            })}
          </ul>
        )}
        {items.length > 0 && (page.hasMore || loadError) && <InfiniteScrollFooter hasMore={page.hasMore} loading={loading} error={loadError}
          onLoadMore={page.loadMore} autoLoad={false} label="Load more ingredients" />}
      </div>

      {multi && picked.length > 0 && (
        <ul aria-label="Selected ingredients" className="flex flex-wrap gap-2 px-4 py-2 border-t border-port-border max-h-28 overflow-y-auto shrink-0">
          {picked.map((it) => (
            <li key={it.id} className="inline-flex items-center gap-1 max-w-full rounded border border-port-border bg-port-bg pl-2 text-xs text-port-text">
              <span className="truncate">{it.name || '(untitled)'}</span>
              <button
                type="button"
                onClick={() => toggleSelected(it)}
                aria-label={`Remove ${it.name || it.id}`}
                className="inline-flex shrink-0 items-center justify-center min-h-6 min-w-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-port-text-muted hover:text-port-text"
              >
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {multi && (
        <div className="p-4 border-t border-port-border flex items-center justify-between shrink-0">
          <span className="text-xs text-gray-400">{picked.length} selected{Number.isFinite(maxSelected) ? ` of up to ${maxSelected}` : ''}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-2 rounded text-sm text-gray-400 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleAddSelected}
              disabled={picked.length === 0}
              className="port-btn port-btn-primary gap-2"
            >
              <Plus size={14} aria-hidden="true" />
              Add Selected
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
