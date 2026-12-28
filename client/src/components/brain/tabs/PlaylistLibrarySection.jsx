import { Loader2, RefreshCw, Search } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import { formatDateTime } from '../../../lib/formatters';

export default function PlaylistLibrarySection({
  icon: Icon, title, description, library, onSync, syncDisabled, syncTitle, syncing,
  beforeContent, loadingLabel, errorWhat, itemLabel, extraStats,
  searchId, searchLabel, searchPlaceholder, renderCard, emptySearchMessage, afterList, emptyMessage,
}) {
  const { snapshot, storedPlaylists, filteredPlaylists, itemCount, loading, error, query, setQuery, loadPlaylists, canLoad } = library;
  return (
    <section className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-2">
        <div className="flex items-center gap-2">
          <Icon size={16} className="text-port-accent" />
          <h3 className="text-lg font-semibold text-white">{title}</h3>
        </div>
        <button
          type="button"
          onClick={onSync}
          disabled={syncDisabled ?? syncing}
          title={syncTitle}
          className="port-btn port-btn-tint gap-2 min-h-[40px] px-4 py-2 rounded-lg text-sm disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {syncing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          Sync playlists
        </button>
      </div>
      <p className="text-sm text-gray-400 mb-4">{description}</p>
      {beforeContent}
      {canLoad && error && storedPlaylists.length === 0 ? (
        <ListLoadError what={errorWhat} error={error} onRetry={loadPlaylists} retrying={loading} />
      ) : canLoad && loading ? (
        <StackedCardsSkeleton label={`${loadingLabel || 'Loading playlists'}`} cards={2} />
      ) : storedPlaylists.length > 0 ? (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-500">
            <span>{storedPlaylists.length} playlist(s)</span>
            <span>{itemCount} {itemLabel}</span>
            {snapshot?.syncedAt && <span>Last synced {formatDateTime(snapshot.syncedAt)}</span>}
            {extraStats}
          </div>
          <label htmlFor={searchId} className="sr-only">{searchLabel}</label>
          <div className="relative mb-4 max-w-md">
            <Search size={15} className="pointer-events-none absolute left-3 top-2.5 text-gray-500" />
            <input
              id={searchId}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={searchPlaceholder}
              className="w-full rounded border border-port-border bg-port-bg py-2 pl-9 pr-3 text-sm text-white placeholder:text-gray-500"
            />
          </div>
          {filteredPlaylists.length > 0 ? (
            <div className="grid gap-3 xl:grid-cols-2">{filteredPlaylists.map(renderCard)}</div>
          ) : (
            <p className="rounded border border-dashed border-port-border p-6 text-center text-sm text-gray-500">{emptySearchMessage}</p>
          )}
          {afterList}
        </>
      ) : (
        <div className="rounded border border-dashed border-port-border p-6 text-center text-sm text-gray-500">{emptyMessage}</div>
      )}
    </section>
  );
}
