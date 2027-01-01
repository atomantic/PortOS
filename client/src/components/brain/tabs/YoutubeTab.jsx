import ProgressBar from '../../ui/ProgressBar.jsx';
import { useEffect, useState } from 'react';
import ScheduledSyncSection from './ScheduledSyncSection.jsx';
import LastSyncSummaryCard from './LastSyncSummaryCard.jsx';
import PlaylistLibrarySection from './PlaylistLibrarySection.jsx';
import { usePlaylistLibrary } from './usePlaylistLibrary.js';
import { Loader2, MonitorPlay, CheckCircle2, AlertCircle, ShieldQuestion, ExternalLink, Download, X } from '../../icons';
import toast from '../../ui/Toast';
import OpenTabLink from '../../browser/OpenTabLink';
import { signInToast } from '../../../lib/signInToast.js';
import ListLoadError from '../../ui/ListLoadError';
import InlineStatus from '../../ui/InlineStatus.jsx';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import { useSyncSourceSettings } from '../../../hooks/useSyncSourceSettings';
import useVideoDownload from '../../../hooks/useVideoDownload.js';
import {
  getYoutubeStatus,
  getYoutubeSetupCheck,
  syncYoutube,
  getYoutubePlaylists,
  syncYoutubePlaylists,
} from '../../../services/apiTimeline.js';

const NEEDS_OPERATOR_NOTE = 'Setup check needs an operator session, or a local connection when no password is set.';

const getPlaylistVideos = (playlist) => playlist.videos || [];
const videoMatchesQuery = (video, needle) => String(video.title || '').toLowerCase().includes(needle)
  || String(video.channel || '').toLowerCase().includes(needle);

function syncFailureReport(error, fallback) {
  const { status, needsAuth, remediation, livePath } = error?.context || {};
  return { ok: false, error: error?.message || fallback, status, needsAuth, remediation, livePath };
}

function syncFailureMessage(result, fallback) {
  return result?.remediation
    || (result?.needsAuth ? 'Log into YouTube in the managed browser first' : result?.error)
    || fallback;
}

// Brain → YouTube (#2153). Opt-in, machine-local ingestion of YouTube watch
// history into the activity timeline. OFF by default — the YouTube watch-history
// API is gone, so this scrapes the signed-in history page in the managed browser.
// Requires being logged into YouTube there; the Takeout backfill on the Timeline
// page is the reliable historical path.
export function YoutubeTab() {
  const syncSettings = useSyncSourceSettings({ domain: 'youtube', defaultInterval: 480, getStatus: getYoutubeStatus });
  const { loading, loadError, retry, status, setStatus, statusError, loadStatus, save } = syncSettings;
  const [syncing, setSyncing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [setup, setSetup] = useState(null);
  const [playlistsSyncing, setPlaylistsSyncing] = useState(false);
  const [requestedVideoId, setRequestedVideoId] = useState(null);
  const { active: downloading, percent, stage, context: downloadingVideoId, start: startDownload, cancel: cancelDownload } = useVideoDownload();

  const playlistLibrary = usePlaylistLibrary({
    fetchPlaylists: getYoutubePlaylists,
    initialLoading: true,
    getItems: getPlaylistVideos,
    matchesItem: videoMatchesQuery,
  });
  const { snapshot: playlists, loadPlaylists } = playlistLibrary;

  useEffect(() => {
    if (!downloading) setRequestedVideoId(null);
  }, [downloading]);

  const handleSave = async () => {
    if (!await save()) return;
    toast.success('Saved');
  };

  const handleCheckSetup = async () => {
    setChecking(true);
    // The check drives the signed-in browser, so the server gates it (#13097);
    // a refused caller sees the note inline rather than a toast.
    const result = await getYoutubeSetupCheck({ silent: true, hostControlOptional: true }).catch((err) => (
      err?.code === 'HOST_CONTROL_FORBIDDEN' ? { ok: false, needsOperator: true, error: NEEDS_OPERATOR_NOTE } : null
    ));
    setChecking(false);
    setSetup(result);
    if (result?.ok) toast.success('Signed into YouTube in the managed browser');
    else if (result?.needsOperator) return;
    else if (result) toast.error(result.error || 'YouTube not ready');
    else toast.error('Setup check failed');
  };

  const handleSyncNow = async () => {
    setSyncing(true);
    const result = await syncYoutube({ silent: true }).catch((error) => syncFailureReport(error, 'Sync failed'));
    setSyncing(false);
    if (result?.ok) {
      toast.success(`Scraped ${result.scanned} entr${result.scanned === 1 ? 'y' : 'ies'} — ${result.recorded} new watch(es)`);
      setStatus((prev) => ({ ...(prev || {}), state: { ...(prev?.state || {}), lastResult: result, lastRunAt: new Date().toISOString() } }));
    } else {
      toast.error(syncFailureMessage(result, 'Sync failed'));
      setStatus((prev) => ({ ...(prev || {}), state: { ...(prev?.state || {}), lastResult: result } }));
    }
  };

  const handleSyncPlaylists = async () => {
    setPlaylistsSyncing(true);
    const result = await syncYoutubePlaylists({ silent: true }).catch((error) => syncFailureReport(error, 'Playlist sync failed'));
    setPlaylistsSyncing(false);
    if (result?.playlistCount !== undefined && !result.error) {
      await loadPlaylists();
      if (result.ok) toast.success(`Synced ${result.playlistCount} playlist(s) and ${result.videoCount} video(s)`);
      else toast.error(`Playlist sync completed with ${result.failed || 0} warning(s)`);
    } else {
      signInToast('error', syncFailureMessage(result, 'Playlist sync failed'), result?.livePath);
    }
  };

  const handleDownload = (video) => {
    if (downloading) return;
    setRequestedVideoId(video.id);
    startDownload(video.url, video.id);
  };

  const lastResult = status?.state?.lastResult;

  if (loading) return <StackedCardsSkeleton label="Loading YouTube settings" cards={3} />;
  if (statusError && !status) return <ListLoadError what="YouTube status" error={statusError} onRetry={loadStatus} />;

  return (
    <div className="space-y-6">
      {loadError && <ListLoadError what="saved settings (the values shown are not your saved configuration)" onRetry={retry} />}
      {statusError && <ListLoadError what="YouTube status" error={statusError} onRetry={loadStatus} />}
      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
        <div className="flex items-center gap-2 mb-2">
          <MonitorPlay size={16} className="text-port-accent" />
          <h3 className="text-lg font-semibold text-white">YouTube watch history</h3>
        </div>
        <p className="text-sm text-gray-400 mb-4">
          Scrapes your{' '}
          <a href="https://www.youtube.com/feed/history" target="_blank" rel="noreferrer" className="text-port-accent hover:underline">
            YouTube history
          </a>{' '}
          in the managed browser and feeds the activity timeline (taste signal for the digital twin). There is no
          watch-history API, so this reads the signed-in page — log into YouTube in the managed browser first.
          Machine-local — nothing federates to peers. For full historical data, use the Google Takeout backfill on
          the Timeline page.
        </p>

        {/* Step 1 — sign in / setup check */}
        <div className="space-y-3 border-b border-port-border pb-5 mb-5">
          <h4 className="text-sm font-semibold text-gray-200">1. Sign into YouTube in the managed browser</h4>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCheckSetup}
              disabled={checking}
              className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-bg border border-port-border hover:border-port-accent text-gray-200 rounded-lg text-sm transition-colors disabled:opacity-40"
            >
              {checking ? <Loader2 size={14} className="animate-spin" /> : <ShieldQuestion size={14} />}
              Check setup
            </button>
            {setup && (
              setup.ok ? (
                <span className="inline-flex items-center gap-1.5 text-port-success text-sm"><CheckCircle2 size={14} /> Signed in &amp; ready</span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-port-warning text-sm"><AlertCircle size={14} /> {setup.error || 'Not ready'}</span>
              )
            )}
          </div>
          {setup && !setup.ok && setup.remediation && (
            <p className="text-xs text-port-text-muted">{setup.remediation} <OpenTabLink path={setup.livePath} /></p>
          )}
        </div>

        {/* Step 2 — schedule */}
        <ScheduledSyncSection
          idPrefix="youtube"
          heading="2. Scheduled scrape"
          enabledLabel="Enable scheduled YouTube scrape"
          intervalLabel="Scrape interval (minutes)"
          intervalHelp="The history page only shows day-bucketed entries — a few times a day (e.g. 480 min) is plenty. Be a polite scraper."
          settings={syncSettings}
          onSave={handleSave}
          onRunNow={handleSyncNow}
          running={syncing}
          runLabel="Scrape now"
        />
      </div>

      {lastResult && (
        <LastSyncSummaryCard
          title="Last scrape"
          lastRunAt={status?.state?.lastRunAt}
          metrics={[
            { label: 'Watches recorded', value: lastResult?.recorded ?? '—' },
            { label: 'Entries scanned', value: lastResult?.scanned ?? '—' },
            { label: 'Status', value: lastResult?.ok ? 'ok' : (lastResult?.error || lastResult?.status || 'error') },
          ]}
        />
      )}
      {lastResult?.needsAuth && <div className="text-sm"><OpenTabLink path={lastResult.livePath} /></div>}

      <PlaylistLibrarySection
        icon={MonitorPlay}
        title="Playlist video library"
        description="Browse the videos you have organized in YouTube playlists. Download is always an explicit action and uses the shared Video Downloader, so completed videos also land in the PortOS media library."
        library={playlistLibrary}
        onSync={handleSyncPlaylists}
        syncing={playlistsSyncing}
        beforeContent={downloading && (
          <div className="mb-4 rounded border border-port-accent/30 bg-port-accent/10 p-3 text-sm text-port-accent">
            <div className="flex items-center gap-2">
              <InlineStatus iconSize={15}>{stage ? `${stage}…` : 'Downloading video…'}</InlineStatus>
              <span>{percent > 0 ? `${percent}%` : ''}</span>
              <button type="button" onClick={cancelDownload} className="ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-gray-300 hover:text-white"><X size={13} /> Cancel</button>
            </div>
            <ProgressBar percent={percent} label="Video download progress" valueText={`${percent}%`} track="border" className="mt-2" />
          </div>
        )}
        loadingLabel="Loading YouTube playlists"
        errorWhat="YouTube playlists"
        itemLabel="video reference(s)"
        extraStats={playlists?.warnings?.length > 0 && <span className="text-port-warning">{playlists.warnings.length} incomplete</span>}
        searchId="youtube-playlist-search"
        searchLabel="Search playlists and videos"
        searchPlaceholder="Search playlists, videos, or channels"
        renderCard={(playlist) => (
          <YoutubePlaylistCard key={playlist.id} playlist={playlist} downloading={downloading} downloadingVideoId={downloadingVideoId || requestedVideoId} onDownload={handleDownload} />
        )}
        emptySearchMessage="No playlists or videos match that search."
        afterList={playlists?.warnings?.length > 0 && (
          <p className="mt-4 text-xs text-port-warning">Some playlist pages could not be refreshed; existing references were retained where available.</p>
        )}
        emptyMessage="Sync playlists to build your local YouTube video reference library."
      />
    </div>
  );
}

function YoutubePlaylistCard({ playlist, downloading, downloadingVideoId, onDownload }) {
  const videos = playlist.videos || [];
  return (
    <section className="min-w-0 rounded border border-port-border bg-port-bg/40 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="truncate font-semibold text-gray-100">{playlist.name}</h4>
          <span className="text-xs text-gray-500">{playlist.videoCount} video(s)</span>
        </div>
        <a href={playlist.url} target="_blank" rel="noreferrer" className="shrink-0 text-gray-500 hover:text-port-accent" aria-label={`Open ${playlist.name} on YouTube`}>
          <ExternalLink size={15} />
        </a>
      </div>
      {videos.length > 0 && (
        <div className="mt-3 divide-y divide-port-border/60 border-t border-port-border/60">
          {videos.map((video) => (
            <div key={video.id} className="flex min-w-0 items-center gap-2 py-2">
              {video.thumbnail && <img src={video.thumbnail} alt="" className="h-12 w-20 shrink-0 rounded object-cover" />}
              <div className="min-w-0 flex-1">
                <a href={video.url} target="_blank" rel="noreferrer" className="block truncate text-xs text-gray-200 hover:text-port-accent hover:underline">{video.title}</a>
                <div className="truncate text-[11px] text-gray-500">{video.channel || 'Unknown channel'}{video.duration ? ` · ${video.duration}` : ''}</div>
              </div>
              <button
                type="button"
                onClick={() => onDownload(video)}
                disabled={downloading}
                aria-label={`Download ${video.title}`}
                className="inline-flex shrink-0 items-center justify-center gap-1 min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 rounded border border-port-border px-2 py-1.5 text-[11px] text-gray-300 hover:border-port-accent hover:text-port-accent disabled:cursor-not-allowed disabled:opacity-40"
                title={downloadingVideoId === video.id ? 'Downloading this video' : 'Download this video'}
              >
                {downloadingVideoId === video.id ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                <span className="max-sm:sr-only">{downloadingVideoId === video.id ? 'Downloading' : 'Download'}</span>
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="mt-3 text-[10px] uppercase tracking-wide text-gray-600">YouTube reference</div>
    </section>
  );
}

export default YoutubeTab;
