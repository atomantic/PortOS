import { useEffect, useMemo, useState } from 'react';
import SpotifyLikedSongs from './SpotifyLikedSongs.jsx';
import ListLoadError from '../../ui/ListLoadError';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import UnreadableSyncStateNotice from '../../ui/UnreadableSyncStateNotice';
import { useSearchParams } from '../../../lib/router/index.js';
import { Save, Loader2, Music, Link2, LogOut, RefreshCw, CheckCircle2, AlertCircle, ExternalLink, Search } from '../../icons';
import toast from '../../ui/Toast';
import BrailleSpinner from '../../BrailleSpinner';
import { formatDateTime } from '../../../lib/formatters';
import { useSyncSourceSettings } from '../../../hooks/useSyncSourceSettings';
import {
  getSpotifyStatus,
  getSpotifyAuthUrl,
  saveSpotifyCredentials,
  clearSpotifyAuth,
  syncSpotify,
  getSpotifyPlaylists,
  syncSpotifyPlaylists,
} from '../../../services/apiTimeline.js';

const PREVIEW_TRACK_LIMIT = 8;
const MATCHING_TRACK_LIMIT = 25;

// `needle` is already trimmed and lower-cased. One rule decides both which
// playlists are listed and which of their tracks are shown.
const trackMatchesQuery = (track, needle) => String(track.name || '').toLowerCase().includes(needle)
  || Boolean(track.artists?.some((artist) => String(artist.name || '').toLowerCase().includes(needle)));

// Brain → Spotify (#2152). Opt-in, machine-local ingestion of Spotify
// listening history (recently-played) into the activity timeline. OFF by
// default — requires a user-created Spotify developer app + OAuth connection.
export function SpotifyTab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    loading, loadError, retry, enabled, setEnabled, intervalMinutes, setIntervalMinutes, saving,
    status, setStatus, statusError, loadStatus, dirty, save,
  } = useSyncSourceSettings({ domain: 'spotify', defaultInterval: 25, getStatus: getSpotifyStatus });

  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [savingCreds, setSavingCreds] = useState(false);

  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState(null);
  const [connectNotice, setConnectNotice] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [playlists, setPlaylists] = useState(null);
  const [playlistsLoading, setPlaylistsLoading] = useState(false);
  const [playlistsError, setPlaylistsError] = useState(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [playlistsSyncing, setPlaylistsSyncing] = useState(false);
  const [playlistQuery, setPlaylistQuery] = useState('');
  const auth = status?.auth;

  const loadPlaylists = () => {
    setPlaylistsLoading(true);
    setPlaylistsError(null);
    return getSpotifyPlaylists({ silent: true })
      .then((result) => setPlaylists(result?.snapshot || null))
      .catch((err) => setPlaylistsError(err || new Error('Request failed')))
      .finally(() => setPlaylistsLoading(false));
  };

  useEffect(() => {
    if (!loading && auth?.hasTokens) loadPlaylists();
  }, [loading, auth?.hasTokens]);

  // The redirect reports an attempt, not the status of a previously saved grant.
  useEffect(() => {
    if (loading) return;
    const connected = searchParams.get('oauthConnected');
    const callbackError = searchParams.get('oauthError');
    if (!connected && !callbackError) return;
    setConnectError(null);
    setConnectNotice(null);
    if (connected) {
      toast.success('Spotify connected');
      loadStatus();
    } else if (searchParams.get('oauthErrorCode') === 'invalid-state' && auth?.hasTokens && !statusError) {
      const message = 'That Spotify sign-in link was already used or expired. Your saved connection was not changed.';
      setConnectNotice(message);
    } else {
      const message = `Spotify connect failed: ${callbackError}`;
      setConnectError(message);
      toast.error(message);
    }
    const next = new URLSearchParams(searchParams);
    next.delete('oauthConnected');
    next.delete('oauthError');
    next.delete('oauthErrorCode');
    setSearchParams(next, { replace: true });
  }, [loading, auth?.hasTokens, statusError, searchParams, setSearchParams, loadStatus]);

  const handleSave = async () => {
    if (!await save()) return;
    toast.success('Saved');
  };

  const handleSaveCreds = async () => {
    if (!clientId.trim() || !clientSecret.trim()) {
      toast.error('Enter both client ID and client secret');
      return;
    }
    setSavingCreds(true);
    const result = await saveSpotifyCredentials(
      { clientId: clientId.trim(), clientSecret: clientSecret.trim() }
    ).catch(() => null);
    setSavingCreds(false);
    if (!result) return;
    toast.success('Spotify credentials saved');
    setClientSecret('');
    loadStatus();
  };

  const handleConnect = async () => {
    setConnecting(true);
    setConnectError(null);
    setConnectNotice(null);
    try {
      const result = await getSpotifyAuthUrl({ silent: true });
      if (!result?.url) throw new Error('PortOS did not receive a Spotify authorization URL. Try connecting again.');
      window.location.href = result.url;
    } catch (error) {
      const message = error?.message || 'Could not start Spotify authorization. Try connecting again.';
      setConnectError(message);
      toast.error(message);
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    setConfirmDisconnect(false);
    const result = await clearSpotifyAuth().catch(() => null);
    if (result?.cleared) {
      setConnectNotice(null);
      setPlaylists(null);
      setPlaylistsError(null);
      setStatus((previous) => ({
        ...previous,
        auth: { ...previous?.auth, hasTokens: false, expiresAt: null, scope: null },
        state: null,
        stateError: null,
      }));
      toast.success('Spotify disconnected');
      loadStatus();
    }
  };

  const handleSyncNow = async () => {
    setSyncing(true);
    const result = await syncSpotify({ silent: true }).catch((error) => ({
      ok: false,
      error: error?.message || 'Sync failed',
      needsAuth: error?.context?.needsAuth,
    }));
    setSyncing(false);
    if (result?.ok) {
      setConnectNotice(null);
      toast.success(`Synced: ${result.recorded} listen(s)${result.hasMore ? ' — more history remains, run again' : ''}`);
      setStatus((prev) => ({ ...(prev || {}), state: { ...(prev?.state || {}), cursorAfter: result.cursorAfter, lastResult: result, lastRunAt: new Date().toISOString() } }));
    } else {
      const authMessage = auth?.hasTokens ? (result?.error || 'Connect Spotify first') : 'Connect Spotify first';
      toast.error(result?.needsAuth ? authMessage : (result?.error || 'Sync failed'));
      setStatus((prev) => ({ ...(prev || {}), state: { ...(prev?.state || {}), lastResult: result } }));
    }
  };

  const handleSyncPlaylists = async () => {
    setPlaylistsSyncing(true);
    const result = await syncSpotifyPlaylists({ silent: true }).catch((error) => ({
      ok: false,
      error: error?.message || 'Playlist sync failed',
    }));
    setPlaylistsSyncing(false);
    if (!result?.ok && result?.error) {
      toast.error(result.error);
    } else if (result?.playlistCount !== undefined) {
      await loadPlaylists();
      if (result.ok) {
        toast.success(`Synced ${result.playlistCount} playlist(s) and ${result.trackCount} track(s)`);
      } else {
        const refreshed = Math.max(0, (result.scanned ?? 0) - (result.failed ?? 0));
        if (refreshed > 0) toast.warning(`Refreshed ${refreshed} of ${result.scanned} playlists. See sync details below.`);
        else toast.error('No playlists could be refreshed. See sync details below.');
      }
    } else {
      toast.error(result?.needsAuth ? 'Connect Spotify first' : (result?.error || 'Playlist sync failed'));
    }
  };

  const lastResult = status?.state?.lastResult;
  const hasPlaylistScope = String(auth?.scope || '').split(/\s+/).includes('playlist-read-private');
  const storedPlaylists = auth?.hasTokens && Array.isArray(playlists?.playlists) ? playlists.playlists : [];
  const filteredPlaylists = useMemo(() => {
    const query = playlistQuery.trim().toLowerCase();
    if (!query) return storedPlaylists;
    return storedPlaylists.filter((playlist) => String(playlist.name || '').toLowerCase().includes(query)
      || playlist.tracks?.some((track) => trackMatchesQuery(track, query)));
  }, [playlistQuery, storedPlaylists]);
  const playlistTrackCount = storedPlaylists.reduce((total, playlist) => total + (playlist.tracks?.length || 0), 0);

  if (loading) return <BrailleSpinner />;
  if (statusError && !status) return <ListLoadError what="Spotify status" error={statusError} onRetry={loadStatus} />;

  return (
    <div className="space-y-6">
      {loadError && <ListLoadError what="saved settings (the values shown are not your saved configuration)" onRetry={retry} />}
      {statusError && <ListLoadError what="Spotify status" error={statusError} onRetry={loadStatus} />}
      <UnreadableSyncStateNotice status={status} />
      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
        <div className="flex items-center gap-2 mb-2">
          <Music size={16} className="text-port-accent" />
          <h3 className="text-lg font-semibold text-white">Spotify listening history</h3>
        </div>
        <p className="text-sm text-gray-400 mb-4">
          Polls your Spotify recently-played tracks and feeds the activity timeline (taste signal for the digital
          twin). Machine-local — nothing federates to peers. Requires a free{' '}
          <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noreferrer" className="text-port-accent hover:underline">
            Spotify developer app
          </a>{' '}
          — create one, add the redirect URI below, then paste its client ID and secret.
        </p>

        {/* Step 1 — developer app credentials */}
        <div className="space-y-3 border-b border-port-border pb-5 mb-5">
          <h4 className="text-sm font-semibold text-gray-200">1. Developer app credentials</h4>
          {auth?.redirectUri && (
            <p className="text-xs text-gray-500">
              Add this exact redirect URI in your Spotify app settings:{' '}
              <code className="text-gray-300 break-all">{auth.redirectUri}</code>
            </p>
          )}
          <div>
            <label htmlFor="spotify-client-id" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
              Client ID
            </label>
            <input
              id="spotify-client-id"
              type="text"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder={auth?.hasCredentials ? '•••••••• (saved — re-enter to change)' : 'Spotify app client ID'}
              className="w-full max-w-md px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
            />
          </div>
          <div>
            <label htmlFor="spotify-client-secret" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
              Client secret
            </label>
            <input
              id="spotify-client-secret"
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder={auth?.hasCredentials ? '•••••••• (saved — re-enter to change)' : 'Spotify app client secret'}
              className="w-full max-w-md px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
            />
          </div>
          <button
            type="button"
            onClick={handleSaveCreds}
            disabled={savingCreds}
            className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-40"
          >
            {savingCreds ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
            Save credentials
          </button>
        </div>

        {/* Step 2 — connect via OAuth */}
        <div className="space-y-3 border-b border-port-border pb-5 mb-5">
          <h4 className="text-sm font-semibold text-gray-200">2. Connect your Spotify account</h4>
          <div className="flex items-center gap-2 text-sm">
            {auth?.hasTokens ? (
              <span className="inline-flex items-center gap-1.5 text-port-success"><CheckCircle2 size={14} /> Connected</span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-gray-400"><AlertCircle size={14} /> Not connected</span>
            )}
            {auth?.expiresAt && <span className="text-gray-500 text-xs">token expires {formatDateTime(auth.expiresAt)}</span>}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleConnect}
              disabled={connecting || !auth?.hasCredentials}
              className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-bg border border-port-border hover:border-port-accent text-gray-200 rounded-lg text-sm transition-colors disabled:opacity-40"
            >
              {connecting ? <Loader2 size={14} className="animate-spin" /> : <Link2 size={14} />}
              {auth?.hasTokens ? 'Reconnect' : 'Connect Spotify'}
            </button>
            {auth?.hasTokens && !confirmDisconnect && (
              <button
                type="button"
                onClick={() => setConfirmDisconnect(true)}
                className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-bg border border-port-border hover:border-port-error text-gray-200 rounded-lg text-sm transition-colors"
              >
                <LogOut size={14} /> Disconnect
              </button>
            )}
          </div>
          {connectNotice && <p role="status" className="break-words text-sm text-gray-400">{connectNotice}</p>}
          {connectError && <p role="status" className="break-words text-sm text-port-error">{connectError}</p>}
          {!auth?.hasCredentials && <p className="text-xs text-gray-500">Save your client ID and secret above to enable Connect Spotify.</p>}
          {auth?.hasTokens && !confirmDisconnect && (
            <p className="text-xs text-gray-400">
              Signing in to a different Spotify account deletes Spotify listening history, playlists, and Liked Songs stored in PortOS.
            </p>
          )}
          {confirmDisconnect && (
            <InlineConfirmRow
              question="Disconnect Spotify and delete all Spotify listening history, playlists, and Liked Songs stored in PortOS?"
              confirmText="Disconnect"
              onConfirm={handleDisconnect}
              onCancel={() => setConfirmDisconnect(false)}
            />
          )}
        </div>

        {/* Step 3 — schedule */}
        <div className="space-y-3">
          <h4 className="text-sm font-semibold text-gray-200">3. Scheduled sync</h4>
          <label htmlFor="spotify-enabled" className="flex items-center gap-2 text-sm text-gray-200 cursor-pointer">
            <input
              id="spotify-enabled"
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="w-4 h-4 accent-port-accent"
            />
            Enable scheduled Spotify sync
          </label>

          <div>
            <label htmlFor="spotify-interval" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
              Sync interval (minutes)
            </label>
            <input
              id="spotify-interval"
              type="number"
              min={1}
              max={1440}
              value={intervalMinutes}
              onChange={(e) => setIntervalMinutes(e.target.value)}
              className="w-32 px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
            />
            <p className="text-xs text-gray-500 mt-1">
              Regular syncs capture plays while they are still available from Spotify.
            </p>
          </div>

          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              onClick={handleSave}
              disabled={!dirty || saving || loadError}
              className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
              {saving ? 'Saving...' : 'Save'}
            </button>
            <button
              type="button"
              onClick={handleSyncNow}
              disabled={syncing || !auth?.hasTokens}
              className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-bg border border-port-border hover:border-port-accent text-gray-200 rounded-lg text-sm transition-colors disabled:opacity-40"
            >
              {syncing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              Sync now
            </button>
          </div>
          {!auth?.hasTokens && <p className="text-xs text-gray-500">Connect Spotify (step 2) to enable Sync now.</p>}
        </div>
      </div>

      {(lastResult || status?.state?.cursorAfter > 0) && (
        <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6 space-y-3">
          <h3 className="text-sm font-semibold text-white mb-2">Last sync</h3>
          {lastResult?.ok === false && (
            <div role="alert" className="rounded-lg border border-port-error/40 bg-port-error/10 p-3 text-sm text-gray-200 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertCircle size={16} className="text-port-error shrink-0 mt-0.5" />
                <div>
                  <p className="text-port-error font-medium">Sync failed{lastResult.failedAt ? ` (${formatDateTime(lastResult.failedAt)})` : ''}</p>
                  <p className="text-xs text-gray-300 mt-0.5">{lastResult.error || 'Unknown sync error'}</p>
                </div>
              </div>
              {lastResult.needsAuth && (
                <button
                  type="button"
                  onClick={handleConnect}
                  disabled={connecting || !auth?.hasCredentials}
                  className="px-3 py-1.5 text-xs rounded bg-port-accent/20 hover:bg-port-accent/30 text-port-accent transition-colors disabled:opacity-40"
                >
                  {auth?.hasTokens ? 'Reconnect Spotify' : 'Connect Spotify'}
                </button>
              )}
            </div>
          )}
          <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
            <div><dt className="text-gray-500 text-xs uppercase">Listens recorded</dt><dd className="text-gray-200">{lastResult?.recorded ?? '—'}</dd></div>
            <div><dt className="text-gray-500 text-xs uppercase">Scanned</dt><dd className="text-gray-200">{lastResult?.scanned ?? '—'}</dd></div>
            <div><dt className="text-gray-500 text-xs uppercase">More remaining</dt><dd className="text-gray-200">{lastResult?.hasMore ? 'yes' : 'no'}</dd></div>
            <div><dt className="text-gray-500 text-xs uppercase">Last run</dt><dd className="text-gray-200">{formatDateTime(status?.state?.lastRunAt, '—')}</dd></div>
          </dl>
        </div>
      )}

      <SpotifyLikedSongs auth={auth} onReconnect={handleConnect} connecting={connecting} />

      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3 mb-2">
          <div className="flex items-center gap-2">
            <Music size={16} className="text-port-accent" />
            <h3 className="text-lg font-semibold text-white">Playlist taste library</h3>
          </div>
          <button
            type="button"
            onClick={handleSyncPlaylists}
            disabled={playlistsSyncing || !auth?.hasTokens || !hasPlaylistScope}
            title={!auth?.hasTokens ? 'Connect Spotify first' : (!hasPlaylistScope ? 'Reconnect Spotify to grant playlist access' : undefined)}
            className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {playlistsSyncing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            Sync playlists
          </button>
        </div>
        <p className="text-sm text-gray-400 mb-4">
          A local reference shelf for the music you keep and revisit. PortOS stores playlist and track metadata here
          so your musical context stays alongside your Brain consumption history. It never sends this library to peers.
        </p>

        {auth?.hasTokens && !hasPlaylistScope && (
          <div className="mb-4 flex items-start gap-2 rounded border border-port-warning/30 bg-port-warning/10 p-3 text-sm text-port-warning">
            <AlertCircle size={16} className="mt-0.5 shrink-0" />
            <span>Reconnect Spotify above to grant playlist access. Your existing listening-history connection remains usable.</span>
          </div>
        )}

        {auth?.hasTokens && !playlistsLoading && playlists?.warnings?.length > 0 && (
          <details className="mb-4 rounded border border-port-warning/30 bg-port-warning/10 p-3 text-sm text-port-warning">
            <summary className="cursor-pointer">Sync details: {playlists.warnings.length} {playlists.warnings.length === 1 ? 'playlist' : 'playlists'} could not be refreshed</summary>
            <p className="mt-2 text-xs">Previously saved tracks for these playlists were kept when available.</p>
            <p className="mt-2 whitespace-pre-line break-words text-xs">{playlists.warnings.join('\n')}</p>
          </details>
        )}
        {auth?.hasTokens && playlistsLoading ? <BrailleSpinner /> : storedPlaylists.length > 0 ? (
          <>
            <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-500">
              <span>{storedPlaylists.length} playlist(s)</span>
              <span>{playlistTrackCount} track reference(s)</span>
              {playlists.syncedAt && <span>Last synced {formatDateTime(playlists.syncedAt)}</span>}
            </div>
            <label htmlFor="spotify-playlist-search" className="sr-only">Search playlists and tracks</label>
            <div className="relative mb-4 max-w-md">
              <Search size={15} className="pointer-events-none absolute left-3 top-2.5 text-gray-500" />
              <input
                id="spotify-playlist-search"
                type="search"
                value={playlistQuery}
                onChange={(event) => setPlaylistQuery(event.target.value)}
                placeholder="Search playlists or tracks"
                className="w-full rounded border border-port-border bg-port-bg py-2 pl-9 pr-3 text-sm text-white placeholder:text-gray-500"
              />
            </div>
            {filteredPlaylists.length > 0 ? (
              <div className="grid gap-3 xl:grid-cols-2">
                {filteredPlaylists.map((playlist) => (
                  <PlaylistCard key={playlist.id} playlist={playlist} query={playlistQuery} />
                ))}
              </div>
            ) : (
              <p className="rounded border border-dashed border-port-border p-6 text-center text-sm text-gray-500">No playlists or tracks match that search.</p>
            )}
          </>
        ) : auth?.hasTokens && playlistsError ? (
          <ListLoadError what="Spotify playlists" error={playlistsError} onRetry={loadPlaylists} retrying={playlistsLoading} />
        ) : (
          <div className="rounded border border-dashed border-port-border p-6 text-center text-sm text-gray-500">
            {auth?.hasTokens && hasPlaylistScope
              ? 'Sync playlists to build your local music reference shelf.'
              : 'Connect Spotify and grant playlist access to build your local music reference shelf.'}
          </div>
        )}
      </div>
    </div>
  );
}

function PlaylistCard({ playlist, query }) {
  const tracks = playlist.tracks || [];
  const needle = query.trim().toLowerCase();
  const matches = needle ? tracks.filter((track) => trackMatchesQuery(track, needle)) : [];
  // A playlist listed for its name alone keeps the ordinary preview.
  const isMatchList = matches.length > 0;
  const candidates = isMatchList ? matches : tracks;
  const visibleTracks = candidates.slice(0, isMatchList ? MATCHING_TRACK_LIMIT : PREVIEW_TRACK_LIMIT);
  const remaining = candidates.length - visibleTracks.length;
  const image = playlist.images?.[0];
  return (
    <section className="min-w-0 rounded border border-port-border bg-port-bg/40 p-3">
      <div className="flex gap-3">
        {image && <img src={image.url} alt="" className="h-16 w-16 shrink-0 rounded object-contain" />}
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <h4 className="truncate font-semibold text-gray-100">{playlist.name}</h4>
            <a href={playlist.spotifyUrl} target="_blank" rel="noreferrer" className="shrink-0 text-gray-500 hover:text-port-accent" aria-label={`Open ${playlist.name} in Spotify`}>
              <ExternalLink size={15} />
            </a>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-2 text-xs text-gray-500">
            <span>{playlist.trackCount} track(s)</span>
            {playlist.public === false && <span>Private</span>}
            {playlist.collaborative && <span>Collaborative</span>}
          </div>
          {playlist.description && <p className="mt-1 line-clamp-2 text-xs text-gray-400">{playlist.description}</p>}
        </div>
      </div>
      {visibleTracks.length > 0 && (
        <div className="mt-3 divide-y divide-port-border/60 border-t border-port-border/60">
          {visibleTracks.map((track, index) => (
            <div key={`${track.id}-${track.addedAt || index}`} className="flex min-w-0 items-center gap-2 py-2 text-xs">
              <span className="w-5 shrink-0 text-right text-gray-600">{index + 1}</span>
              <div className="min-w-0 flex-1">
                <a href={track.spotifyUrl} target="_blank" rel="noreferrer" className="block truncate text-gray-200 hover:text-port-accent hover:underline">{track.name}</a>
                <div className="truncate text-gray-500">{track.artists?.map((artist) => artist.name).join(', ') || 'Unknown artist'}{track.album ? ` · ${track.album}` : ''}</div>
              </div>
            </div>
          ))}
          {remaining > 0 && <div className="pt-2 text-center text-xs text-gray-500">+ {remaining} more {isMatchList ? 'matching ' : ''}track(s)</div>}
        </div>
      )}
      <div className="mt-3 text-[10px] uppercase tracking-wide text-gray-600">Spotify reference</div>
    </section>
  );
}

export default SpotifyTab;
