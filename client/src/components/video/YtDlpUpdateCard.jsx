import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, Loader2, RefreshCw } from '../icons';
import toast from '../ui/Toast';
import { useSocketResource } from '../../hooks/useSocketResource';
import { appendSoftwareJobLine, mergeSoftwareJobLines } from '../../lib/softwareJobLines.js';
import { getYtDlpStatus, installYtDlp, updateYtDlp } from '../../services/apiVideoDownload.js';

const EVENTS = ['software:changed'];
const readStatus = () => getYtDlpStatus({ silent: true });
const matchesEvent = (frame) => frame?.reason === 'yt-dlp';

/**
 * yt-dlp version + one-click installation and update, on the Video Downloader page.
 *
 * YouTube gates media URLs behind a player handshake that yt-dlp tracks
 * release-to-release, so a binary only weeks old fails downloads the browser
 * plays fine. The failure message already names the remedy (#7255); this is the
 * remedy itself, next to the field that hit it — the same affordance the Local
 * LLMs page gives llama.cpp and Ollama.
 */
export default function YtDlpUpdateCard() {
  const { data: status, refetch } = useSocketResource(readStatus, { events: EVENTS, matchesEvent });
  const [starting, setStarting] = useState(false);
  const [liveLines, setLiveLines] = useState([]);
  const busy = starting || Boolean(status?.job);
  const lines = mergeSoftwareJobLines(status?.job ? status.job.lines : status?.lastJob?.lines, liveLines);

  useEffect(() => subscribeSocketEvent('ytdlp:update', (frame) => {
    if (!frame?.message) return;
    setLiveLines((previous) => appendSoftwareJobLine(previous, frame));
    if (frame.event === 'complete') toast.success(frame.message);
    if (frame.event === 'error') toast.error(frame.message);
  }), []);

  const onAction = async () => {
    const installing = !status.installed;
    const action = installing ? installYtDlp : updateYtDlp;
    setStarting(true);
    try {
      await action({ silent: true });
      await refetch();
    } catch (error) {
      toast.error(error.message || `yt-dlp ${installing ? 'installation' : 'update'} failed`);
    } finally {
      setStarting(false);
    }
  };

  // Nothing known yet — stay silent rather than flashing a "not installed" claim
  // the first response may contradict.
  if (!status) return null;

  const canInstall = !status.installed && status.canInstall;
  const actionLabel = canInstall ? 'Install yt-dlp' : 'Update yt-dlp';
  const busyLabel = canInstall || status.job?.kind === 'ytdlp-install' ? 'Installing…' : 'Updating…';
  const ActionIcon = canInstall ? Download : RefreshCw;
  const outdated = status.installed && status.updateAvailable;

  return (
    <div className="bg-port-card border border-port-border rounded-lg p-3 flex flex-col sm:flex-row sm:items-center gap-3">
      <div className="flex-1 min-w-0">
        <p className="text-sm text-gray-300 flex items-center gap-2">
          {status.installed ? (
            outdated
              ? <AlertTriangle size={14} className="text-port-warning shrink-0" />
              : <CheckCircle2 size={14} className="text-port-success shrink-0" />
          ) : (
            <AlertTriangle size={14} className="text-port-error shrink-0" />
          )}
          <span className="truncate">
            {status.installed
              ? `yt-dlp ${status.version || 'installed'}`
              : 'yt-dlp is not installed'}
            {outdated && status.latestVersion ? ` — ${status.latestVersion} is available` : ''}
          </span>
        </p>
        <p className="text-[11px] text-gray-500 mt-0.5 truncate">
          {lines.at(-1)?.message
            || status.blockedReason
            || (outdated
              ? 'A stale yt-dlp is the usual cause of a failed YouTube download.'
              : status.installed
                ? `Up to date via ${status.methodLabel}.`
                : canInstall ? 'Install with Homebrew on the PortOS host.' : null)}
        </p>
      </div>
      {(canInstall || (status.installed && status.canUpdate)) && (
        <button
          type="button"
          onClick={onAction}
          disabled={busy}
          className={`shrink-0 inline-flex items-center justify-center gap-2 px-3 py-1.5 text-sm rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
            canInstall || outdated ? 'bg-port-accent hover:bg-blue-600 text-port-on-accent' : 'border border-port-border text-gray-300 hover:text-white'
          }`}
        >
          {busy ? <Loader2 size={14} className="animate-spin" /> : <ActionIcon size={14} />}
          {busy ? busyLabel : actionLabel}
        </button>
      )}
      {!status.installed && status.downloadUrl && (
        <a
          href={status.downloadUrl}
          target="_blank"
          rel="noreferrer"
          className="shrink-0 px-3 py-1.5 text-sm rounded border border-port-border text-gray-300 hover:text-white transition-colors"
        >
          Install instructions
        </a>
      )}
    </div>
  );
}
