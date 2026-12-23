// Catalog source for GalleryImagePicker: search/filter ingredients, then pick one of the
// ingredient's portrait, reference or sheet images. `onPick({ filename, label })` fires per image.
// With `onPickIngredient(ingredient)` a click picks the catalog item itself instead;
// ids in `excludedIngredients` are shown as already linked and cannot be picked.

import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Search } from '../icons';
import { getCatalogIngredientDetails, listCatalogIngredients } from '../../services/apiCatalog';
import { CATALOG_BADGE_BY_ID, CATALOG_TYPES, payloadSnippet } from '../../lib/catalogTypes';
import { sortByLabel } from '../../lib/sortByLabel.js';
import useListResource from '../../hooks/useListResource';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import ListLoadError from '../ui/ListLoadError';
import PickerImageGrid from './PickerImageGrid';
import { catalogReferenceImages } from './catalogReferenceImages';
import InlineStatus from '../ui/InlineStatus';

const PAGE_SIZE = 50;

function IngredientImages({ ingredient, excluded, onBack, onPick }) {
  const fetchImages = useCallback(async () => {
    const details = await getCatalogIngredientDetails(ingredient.id, { view: 'media', silent: true });
    return catalogReferenceImages(ingredient, details);
  }, [ingredient]);
  const { items: images, state, error, retry } = useListResource(fetchImages);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={onBack} className="min-h-11 inline-flex items-center gap-1 rounded border border-port-border px-2 text-xs text-port-accent hover:border-port-accent">
          <ArrowLeft size={14} aria-hidden="true" /> Choose another catalog item
        </button>
        <span className="text-sm text-gray-400 break-words min-w-0">{ingredient.name || 'Catalog item'}</span>
      </div>
      {state === 'loading' && <p className="text-sm text-gray-400">Loading images…</p>}
      {state === 'error' && <ListLoadError what="images" error={error} onRetry={retry} />}
      {state === 'ready' && images.length === 0 && <p className="text-sm text-gray-400">This catalog item has no reference images.</p>}
      {state === 'ready' && images.length > 0 && <PickerImageGrid images={images} excluded={excluded} onPick={onPick} />}
    </div>
  );
}

export default function CatalogPickerPane({ excluded, onPick, onPickIngredient, excludedIngredients = [] }) {
  const [searchInput, setSearchInput] = useState('');
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [ingredient, setIngredient] = useState(null);
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const offset = cursor || 0;
    const data = await listCatalogIngredients({ type: type || undefined, q: q || undefined, limit: PAGE_SIZE, offset, signal, silent: true });
    if (!Array.isArray(data?.items)) throw new Error('Ingredient search is unavailable');
    return { items: data.items, nextCursor: data.items.length === PAGE_SIZE ? data.nextOffset : null };
  }, [q, type]);
  const page = usePagedCollection(fetchPage);
  const { items, loading, error } = page;

  useEffect(() => {
    const timer = setTimeout(() => setQ(searchInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  if (ingredient) {
    return <IngredientImages ingredient={ingredient} excluded={excluded} onBack={() => setIngredient(null)}
      onPick={(row) => onPick({ ...row, ingredient })} />;
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1 min-w-0">
          <label htmlFor="catalog-picker-search" className="sr-only">Search catalog</label>
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-500" aria-hidden="true" />
          <input id="catalog-picker-search" type="search" value={searchInput} onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by name, tag, or text…"
            className="w-full pl-7 pr-2 py-1.5 text-xs bg-port-bg border border-port-border rounded-lg text-white placeholder-gray-500 focus:outline-none focus:border-port-accent" />
        </div>
        <div className="sm:w-36">
          <label htmlFor="catalog-picker-type" className="sr-only">Filter catalog by type</label>
          <select id="catalog-picker-type" value={type} onChange={(e) => setType(e.target.value)}
            className="w-full bg-port-bg border border-port-border rounded-lg px-2 py-1.5 text-xs text-white focus:outline-none focus:border-port-accent">
            <option value="">All types</option>
            {CATALOG_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </div>
      </div>
      {loading && items.length === 0 && !error ? (
        <InlineStatus as="div" iconClassName="w-4 h-4" className="flex items-center gap-2 text-sm text-gray-400">Searching…</InlineStatus>
      ) : error && items.length === 0 ? (
        <ListLoadError what="catalog items" error={error} onRetry={page.loadMore} />
      ) : items.length === 0 ? (
        <p className="text-sm text-gray-400">{q || type ? 'No catalog items match your search or filter.' : 'No catalog items yet.'}</p>
      ) : (
        <ul className="space-y-2">
          {sortByLabel(items, (it) => it.name || '(untitled)').map((it) => {
            const badge = CATALOG_BADGE_BY_ID[it.type] || 'bg-gray-500/20 text-gray-300 border-gray-500/40';
            const snippet = payloadSnippet(it.payload, it.type, 140);
            const linked = Boolean(onPickIngredient) && excludedIngredients.includes(it.id);
            return (
              <li key={it.id}>
                <button type="button" disabled={linked} onClick={() => (onPickIngredient ? onPickIngredient(it) : setIngredient(it))}
                  className="w-full text-left p-3 rounded border border-port-border bg-port-bg/40 hover:border-port-accent transition-colors disabled:opacity-50 disabled:hover:border-port-border">
                  <span className="flex items-start justify-between gap-2">
                    <span className="text-sm font-medium text-white truncate">{it.name || '(untitled)'}</span>
                    <span className={`text-[10px] uppercase tracking-wider px-2 py-0.5 rounded border ${badge} flex-shrink-0`}>{it.type}</span>
                  </span>
                  {snippet && <span className="block text-xs text-gray-400 line-clamp-2">{snippet}</span>}
                  {linked && <span className="block text-xs text-port-text-muted">Already linked to this image</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {items.length > 0 && (page.hasMore || error) && <InfiniteScrollFooter hasMore={page.hasMore} loading={loading} error={error}
        onLoadMore={page.loadMore} autoLoad={false} label="Load more catalog items" />}
    </div>
  );
}
