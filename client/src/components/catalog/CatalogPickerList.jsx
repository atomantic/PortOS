// The one catalog picker list: search, type filter, paging and picture rows.
// `IngredientPicker` (modal) and `media/CatalogPickerPane` (pane) both render it.
//
// `types` limits what can be offered (absent = every active type of this install).
// `preferUniverseId` lists that universe's entries first. Rows are buttons calling
// `onPick`, or checkbox labels when `selection` is given.

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Search, Sparkles } from '../icons';
import { listCatalogIngredients, listCatalogIngredientsForRef } from '../../services/apiCatalog';
import { CATALOG_BADGE_BY_ID, payloadSnippet } from '../../lib/catalogTypes';
import { ingredientCoverUrl, libraryForType, usageSummary } from '../../lib/creativeLibraries';
import { imageThumbnailSrc } from '../../lib/imageThumbnailSrc';
import { sortByLabel } from '../../lib/sortByLabel.js';
import useCatalogTypes from '../../hooks/useCatalogTypes';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import MediaImage from '../MediaImage';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import InlineStatus from '../ui/InlineStatus';
import ListLoadError from '../ui/ListLoadError';
import OwnershipNote from './OwnershipNote';

const PAGE_SIZE = 50;

// Only the 512px derivative is requested; a picture without one shows the type's icon.
function RowPicture({ ingredient }) {
  const cover = ingredientCoverUrl(ingredient);
  const thumbnail = cover && imageThumbnailSrc(cover);
  const Icon = libraryForType(ingredient.type)?.icon || Sparkles;
  return (
    <span className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded border border-port-border bg-port-bg">
      {thumbnail
        ? <MediaImage src={thumbnail} assetSrc={cover} alt="" loading="lazy" className="h-full w-full object-cover" placeholderClassName="[&>span]:hidden" />
        : <Icon size={20} className="text-port-text-muted" aria-hidden="true" />}
    </span>
  );
}

export default function CatalogPickerList({
  types,
  preferUniverseId = null,
  excludeIds,
  onPick,
  selection = null,
  disabledNote,
  renderRowFooter,
  renderEmpty,
  searchLabel,
  typeLabel,
  what,
  loadMoreLabel,
  autoFocus = false,
  toolbarClassName = '',
  listClassName = '',
}) {
  const idPrefix = useId();
  const { types: activeTypes, getType } = useCatalogTypes();
  const [searchInput, setSearchInput] = useState('');
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  // A string key, so a caller's inline array does not restart the search on every render.
  const allowedKey = types?.join(',') || '';
  const allowed = useMemo(() => (allowedKey ? allowedKey.split(',') : null), [allowedKey]);
  const typeOptions = allowed ? activeTypes.filter((t) => allowed.includes(t.id)) : activeTypes;
  // The one type to search for: the filter's, or the only one the caller allows.
  const onlyType = type || (allowed?.length === 1 ? allowed[0] : '');

  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const offset = cursor || 0;
    const data = await listCatalogIngredients({ type: onlyType || undefined, types: onlyType ? undefined : allowed || undefined, q: q || undefined, limit: PAGE_SIZE, offset, signal, silent: true });
    if (!Array.isArray(data?.items)) throw new Error('Ingredient search is unavailable');
    return { items: data.items, nextCursor: data.items.length === PAGE_SIZE ? data.nextOffset : null };
  }, [q, onlyType, allowed]);
  const page = usePagedCollection(fetchPage);
  const { items, loading, error } = page;

  useEffect(() => {
    const timer = setTimeout(() => setQ(searchInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // The preferred universe's own entries are read once, so they lead the list even when the paged search has not reached them.
  const [universeEntries, setUniverseEntries] = useState([]);
  useEffect(() => {
    setUniverseEntries([]);
    if (!preferUniverseId) return undefined;
    let current = true;
    listCatalogIngredientsForRef('universe', preferUniverseId, { view: 'summary', silent: true })
      .then((rows) => { if (current && Array.isArray(rows)) setUniverseEntries(rows.map((row) => row.ingredient).filter(Boolean)); })
      .catch(() => {});
    return () => { current = false; };
  }, [preferUniverseId]);

  // Display order: the preferred universe's entries, then the rest, each alphabetical. `leadingCount` marks the boundary.
  const { rows, leadingCount } = useMemo(() => {
    const byName = (list) => sortByLabel(list, (it) => it.name || '(untitled)');
    const excluded = new Set(excludeIds || []);
    const visible = items.filter((it) => !excluded.has(it.id));
    if (!preferUniverseId) return { rows: byName(visible), leadingCount: 0 };
    const needle = q.toLowerCase();
    // Same name/alias/tag substring the server search applies to the other rows.
    const matches = (it) => [it.name, ...(Array.isArray(it.payload?.aliases) ? it.payload.aliases : []), ...(it.tags || [])]
      .some((label) => String(label || '').toLowerCase().includes(needle));
    const offered = (it) => (onlyType ? it.type === onlyType : !allowed || allowed.includes(it.type));
    const leading = new Map(universeEntries
      .filter((it) => !excluded.has(it.id) && offered(it) && (!needle || matches(it)))
      .map((it) => [it.id, it]));
    for (const it of visible) if (it.owningUniverse?.id === preferUniverseId) leading.set(it.id, it);
    return { rows: [...byName([...leading.values()]), ...byName(visible.filter((it) => !leading.has(it.id)))], leadingCount: leading.size };
  }, [items, excludeIds, preferUniverseId, universeEntries, q, onlyType, allowed]);

  const renderRow = (it) => {
    const typeDef = getType(it.type);
    const badge = typeDef?.badgeColor || CATALOG_BADGE_BY_ID[it.type] || 'bg-gray-500/20 text-gray-300 border-gray-500/40';
    const snippet = payloadSnippet(it.payload, it.type, 140, getType);
    const usage = usageSummary(it.usage);
    const note = disabledNote?.(it);
    const checked = Boolean(selection?.isChecked(it));
    const checkboxId = `${idPrefix}-${it.id}`;
    const rowClass = `flex w-full items-start gap-3 rounded border bg-port-bg/40 p-3 text-left transition-colors ${checked ? 'border-port-accent' : selection ? 'border-port-border hover:border-gray-500' : 'border-port-border hover:border-port-accent'}`;
    const inner = (
      <>
        {selection && (
          <input
            id={checkboxId}
            type="checkbox"
            checked={checked}
            disabled={selection.isDisabled(it)}
            onChange={() => selection.onToggle(it)}
            className="accent-port-accent"
            aria-label={`Select ${it.name || it.id}`}
          />
        )}
        <RowPicture ingredient={it} />
        <span className="block min-w-0 flex-1">
          <span className="mb-1 flex items-start justify-between gap-2">
            <span className="truncate text-sm font-medium text-white">{it.name || '(untitled)'}</span>
            <span className={`shrink-0 rounded border px-2 py-0.5 text-[10px] uppercase tracking-wider ${badge}`}>{typeDef?.label || it.type}</span>
          </span>
          {snippet && <span className="line-clamp-2 text-xs text-gray-400">{snippet}</span>}
          <OwnershipNote ingredient={it} className="text-xs" />
          {usage && <span className="block text-xs text-port-text-muted">{usage}</span>}
          {note && <span className="block text-xs text-port-text-muted">{note}</span>}
          {Array.isArray(it.tags) && it.tags.length > 0 && (
            <span className="mt-1.5 flex flex-wrap gap-1">
              {it.tags.slice(0, 5).map((tag) => (
                <span key={tag} className="rounded border border-port-border bg-port-bg px-1.5 py-0.5 text-[10px] text-gray-500">{tag}</span>
              ))}
            </span>
          )}
        </span>
      </>
    );
    return selection
      ? <label htmlFor={checkboxId} className={`${rowClass} cursor-pointer`}>{inner}</label>
      : (
        <button type="button" disabled={Boolean(note)} onClick={() => onPick(it)} className={`${rowClass} disabled:opacity-50 disabled:hover:border-port-border`}>
          {inner}
        </button>
      );
  };

  return (
    <>
      <div className={`flex flex-col gap-2 sm:flex-row ${toolbarClassName}`}>
        <div className="relative min-w-0 flex-1">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" aria-hidden="true" />
          <label htmlFor={`${idPrefix}-search`} className="sr-only">{searchLabel}</label>
          <input
            id={`${idPrefix}-search`}
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by name, tag, or text…"
            autoFocus={autoFocus}
            className="w-full rounded border border-port-border bg-port-bg py-2 pl-9 pr-3 text-sm text-white focus:border-port-accent focus:outline-hidden"
          />
        </div>
        {typeOptions.length > 1 && (
          <div className="sm:w-40">
            <label htmlFor={`${idPrefix}-type`} className="sr-only">{typeLabel}</label>
            <select id={`${idPrefix}-type`} value={type} onChange={(e) => setType(e.target.value)}
              className="w-full rounded border border-port-border bg-port-bg px-2 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden">
              <option value="">All types</option>
              {typeOptions.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          </div>
        )}
      </div>

      <div className={listClassName}>
        {loading && items.length === 0 && !error ? (
          <InlineStatus as="div" iconClassName="w-4 h-4" className="flex items-center gap-2 text-sm text-gray-400">Searching…</InlineStatus>
        ) : error && items.length === 0 ? (
          <ListLoadError what={what} error={error} onRetry={page.loadMore} />
        ) : rows.length === 0 ? (
          renderEmpty({ filtering: Boolean(q || type) })
        ) : (
          <ul className="space-y-2">
            {rows.map((it, index) => (
              <li key={it.id}>
                {index < leadingCount && <span className="mb-1 block text-[10px] uppercase tracking-wider text-port-accent">In the linked universe</span>}
                {renderRow(it)}
                {renderRowFooter?.(it)}
              </li>
            ))}
          </ul>
        )}
        {items.length > 0 && (page.hasMore || error) && <InfiniteScrollFooter hasMore={page.hasMore} loading={loading} error={error}
          onLoadMore={page.loadMore} autoLoad={false} label={loadMoreLabel} />}
      </div>
    </>
  );
}
