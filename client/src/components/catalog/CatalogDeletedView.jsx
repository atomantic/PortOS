import { useCallback, useEffect, useState } from 'react';
import { Trash2 } from '../icons';
import EmptyState from '../EmptyState';
import PageSkeleton from '../ui/PageSkeleton';
import ListLoadError from '../ui/ListLoadError';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import { listDeletedCatalogIngredients } from '../../services/apiCatalog';
import { formatDateTime } from '../../lib/formatters';
import { CATALOG_RESTORED_EVENT, restoreCatalogItem } from './catalogRestore';

const PAGE_SIZE = 50;

// "Recently deleted": soft-deleted items, newest first. Nothing purges them.
export default function CatalogDeletedView({ getType }) {
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const offset = cursor || 0;
    const data = await listDeletedCatalogIngredients({ limit: PAGE_SIZE, offset, signal, silent: true });
    if (!Array.isArray(data?.items)) throw new Error('Unexpected catalog response');
    return { items: data.items, total: data.total, nextCursor: data.items.length === PAGE_SIZE ? offset + PAGE_SIZE : null };
  }, []);
  const page = usePagedCollection(fetchPage);
  const { setItems, reconcileFirst } = page;
  const [restoring, setRestoring] = useState(() => new Set());

  // Covers both the row button and a delete toast's Undo clicked while this view is open.
  useEffect(() => {
    const onRestored = (event) => {
      setItems((prev) => prev.filter((item) => item.id !== event.detail.id));
      // A removed row shifts the offsets of the pages still to load.
      reconcileFirst();
    };
    window.addEventListener(CATALOG_RESTORED_EVENT, onRestored);
    return () => window.removeEventListener(CATALOG_RESTORED_EVENT, onRestored);
  }, [setItems, reconcileFirst]);

  const restore = async (id) => {
    setRestoring((prev) => new Set(prev).add(id));
    await restoreCatalogItem(id);
    setRestoring((prev) => new Set([...prev].filter((other) => other !== id)));
  };

  if (!page.loaded) {
    return page.error
      ? <ListLoadError what="deleted items" error={page.error} onRetry={page.reload} />
      : <PageSkeleton header="none" label="Loading deleted items" cards={3} sidebar={false} />;
  }
  if (page.items.length === 0 && !page.hasMore) {
    return <EmptyState icon={Trash2} message="No deleted items." />;
  }
  return (
    <>
      <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
        {page.items.map((item) => (
          <li key={item.id} className="flex items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              <div className="truncate text-sm text-port-text">{item.name || '(untitled)'}</div>
              <div className="text-xs text-port-text-muted">
                {getType(item.type)?.label ?? item.type} · Deleted {formatDateTime(item.deletedAt)}
              </div>
            </div>
            <button
              type="button"
              onClick={() => restore(item.id)}
              disabled={restoring.has(item.id)}
              aria-label={`Restore ${item.name || '(untitled)'}`}
              className="port-btn port-btn-secondary shrink-0 min-h-[40px]"
            >
              Restore
            </button>
          </li>
        ))}
      </ul>
      <InfiniteScrollFooter hasMore={page.hasMore} loading={page.loading} error={page.error} onLoadMore={page.loadMore} />
    </>
  );
}
