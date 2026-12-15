import { useEffect, useState } from 'react';
import { ExternalLink, Music, RefreshCw } from '../../icons';
import { formatDateTime } from '../../../lib/formatters';
import { getSpotifyLikedSongs, syncSpotifyLikedSongs } from '../../../services/apiTimeline.js';

const PAGE_SIZE = 50;
const buttonClass = 'rounded-lg border border-port-border px-3 py-2 text-sm hover:bg-port-bg disabled:opacity-50';

export default function SpotifyLikedSongs({ auth, onReconnect, connecting }) {
  const authorized = auth?.hasTokens && String(auth.scope || '').split(/\s+/).includes('user-library-read');
  const [snapshot, setSnapshot] = useState(null);
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [readError, setReadError] = useState('');
  const [syncError, setSyncError] = useState(null);

  useEffect(() => {
    if (!authorized) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoading(true);
      setReadError('');
      getSpotifyLikedSongs({ q: query, offset, limit: PAGE_SIZE }, { signal: controller.signal, silent: true })
        .then((data) => { if (!controller.signal.aborted) setSnapshot(data); })
        .catch((error) => { if (!controller.signal.aborted) setReadError(error.message); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, query ? 200 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [authorized, query, offset, revision]);

  const sync = async () => {
    setSyncing(true);
    setSyncError(null);
    try {
      await syncSpotifyLikedSongs({ silent: true });
      setOffset(0);
      setRevision((value) => value + 1);
    } catch (error) {
      setSyncError({ message: error.message || 'Could not sync Liked Songs', needsAuth: error.context?.needsAuth });
    } finally {
      setSyncing(false);
    }
  };
  const total = snapshot?.total ?? 0;
  const syncedAt = snapshot?.summary?.syncedAt;

  return (
    <section className="rounded-lg border border-port-border bg-port-card p-4 sm:p-6" aria-labelledby="spotify-liked-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="spotify-liked-title" className="flex items-center gap-2 text-lg font-semibold text-white">
          <Music size={16} className="text-port-accent" aria-hidden="true" /> Liked Songs
        </h3>
        {authorized && (
          <button type="button" className={buttonClass} onClick={sync} disabled={syncing}>
            <RefreshCw size={14} className={`mr-1 inline ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
            {syncing ? 'Syncing Liked Songs…' : 'Sync Liked Songs'}
          </button>
        )}
      </div>
      <p className="mt-2 text-sm text-gray-400">Includes songs you liked without adding them to a playlist. Only metadata is saved on this instance.</p>
      {(!authorized || syncError?.needsAuth) && (
        <div role="status" className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <span>{auth?.hasTokens ? 'Reconnect Spotify to grant read-only library access.' : 'Connect Spotify to sync your liked library.'}</span>
          <button type="button" className={buttonClass} onClick={onReconnect} disabled={connecting || !auth?.hasCredentials}>
            {auth?.hasTokens ? 'Reconnect for Liked Songs' : 'Connect for Liked Songs'}
          </button>
        </div>
      )}
      {authorized && (
        <div className="mt-3 space-y-3" aria-busy={loading || syncing}>
          {syncError && <p className="text-sm text-port-error" role="alert">{syncError.message}</p>}
          {readError && (
            <p className="text-sm text-port-error" role="status">
              {readError} <button type="button" className={buttonClass} onClick={() => setRevision((value) => value + 1)}>Retry loading</button>
            </p>
          )}
          {syncedAt ? (
            <>
              <p className="text-xs text-gray-400">{snapshot.summary.trackCount} liked songs · Last synced {formatDateTime(syncedAt)}</p>
              <label htmlFor="spotify-liked-search" className="sr-only">Search Liked Songs</label>
              <input
                id="spotify-liked-search"
                type="search"
                value={query}
                maxLength={200}
                onChange={(event) => { setQuery(event.target.value); setOffset(0); }}
                placeholder="Search songs, artists, or albums"
                className="w-full max-w-md rounded border border-port-border bg-port-bg px-3 py-2 text-sm"
              />
              <ul className="divide-y divide-port-border">
                {snapshot.items.map((track) => (
                  <li key={track.id} className="flex flex-wrap items-center gap-x-2 py-2 text-sm">
                    <a href={track.spotifyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-port-accent">
                      {track.name} <ExternalLink size={12} aria-hidden="true" />
                    </a>
                    <span className="text-xs text-gray-400">{track.artists.map(({ name }) => name).join(', ')}{track.album ? ` · ${track.album}` : ''}</span>
                  </li>
                ))}
              </ul>
              {!loading && total === 0 && <p className="text-sm text-gray-400">{query ? 'No liked songs match.' : 'No liked songs in this Spotify account.'}</p>}
              {total > PAGE_SIZE && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <button type="button" className={buttonClass} disabled={loading || offset === 0} onClick={() => setOffset((value) => value - PAGE_SIZE)}>Previous</button>
                  <span>{offset + 1}–{Math.min(offset + PAGE_SIZE, total)} of {total}</span>
                  <button type="button" className={buttonClass} disabled={loading || offset + PAGE_SIZE >= total} onClick={() => setOffset((value) => value + PAGE_SIZE)}>Next</button>
                </div>
              )}
            </>
          ) : !loading && !readError && <p className="text-sm text-gray-400">No Liked Songs sync yet.</p>}
        </div>
      )}
    </section>
  );
}
