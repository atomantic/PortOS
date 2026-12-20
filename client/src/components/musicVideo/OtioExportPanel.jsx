import { useState, useSyncExternalStore } from 'react';
import { Film } from '../icons';
import { safeReadSession, safeRemoveSession, safeWriteSession } from '../../lib/safeStorage.js';
import { useSseProgress } from '../../hooks/useSseProgress.js';
import { cancelMusicVideoOtio, exportMusicVideoOtio, getMusicVideoOtioPreflight, musicVideoOtioDownloadUrl, musicVideoOtioEventsUrl } from '../../services/apiMusicVideo.js';
import { formatBytes, formatCount } from '../../lib/formatters.js';
import PublishCard from './publish/PublishCard.jsx';

const button = 'inline-flex items-center rounded border border-port-border px-3 py-2 min-h-[44px] hover:border-port-accent/60 disabled:opacity-50';
// Publish and Files can mount independently. Retain only the opaque handle
// in this tab so either entry point can reattach to server-owned job state.
const jobs = new Map();
const listeners = new Set();
const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const jobKey = projectId => `portos.musicVideo.otio.${projectId}`;
function rememberJob(projectId, id) {
  if (id) {
    jobs.set(projectId, id);
    safeWriteSession(jobKey(projectId), id);
  } else {
    jobs.delete(projectId);
    safeRemoveSession(jobKey(projectId));
  }
  for (const listener of listeners) listener();
}

const warningText = {
  'unrendered-take': 'Take has yet to be rendered',
  'missing-clip': 'Selected video is missing or unreadable locally',
  'missing-still': 'Still is missing locally',
  'missing-sequence-photos': 'Sequence photos are missing locally',
  'missing-end-frame': 'End frame is missing locally',
  'missing-frame-fit-image': 'Frame-fit image is missing locally',
  'untimed': 'Shot needs a start and end time',
  'subframe-span': 'Shot is shorter than one frame on this timeline',
  'empty-source-window': 'The selected source window is empty',
  'song-timing-stale': 'Song master changed since timing analysis. The affected beat grid or lyric cues were skipped.',
  'stale-performance-take': 'Selected performance is out of sync with the song',
};

function Inspection({ report }) {
  const count = (mode) => formatCount(report.segments.filter(segment => segment.mode === mode).length);
  return <div className="space-y-2">
    <p>{count('native')} native · {count('baked')} baked · {count('gap')} gaps · {formatCount(report.hardCuts.length)} hard-cut fallbacks</p>
    <p>Estimated ZIP size {formatBytes(report.estimatedBytes)} · {formatCount(report.fps, { maximumFractionDigits: 3 })} fps</p>
    {report.blocking.map(message => <p key={message} role="alert" className="text-port-error">{message}</p>)}
    {!!report.warnings.length && <ul className="list-disc pl-5">
      {report.warnings.map(({ label, reason }) => <li key={`${label}-${reason}`}>{label} · {warningText[reason] || reason}</li>)}
    </ul>}
    <p>Omitted from this cut · {report.omitted.join(' · ')}</p>
    {(report.hardCuts.length > 0 || report.segments.some(segment => segment.mode !== 'native')) && <details>
      <summary className="cursor-pointer">Review baked segments, gaps and cuts</summary>
      <ul className="list-disc pl-5">
        {report.segments.filter(segment => segment.mode !== 'native').map(({ label, startFrame, mode, reasons }) => (
          <li key={startFrame}>{label} · frame {formatCount(startFrame)} · {mode} · {reasons.map(reason => reason.replaceAll('-', ' ')).join(', ')}</li>
        ))}
        {report.hardCuts.map(({ frame, effects }) => (
          <li key={`cut-${frame}`}>Hard cut at frame {formatCount(frame)} · {effects.map(effect => effect.replaceAll('-', ' ')).join(', ')}</li>
        ))}
      </ul>
    </details>}
  </div>;
}

export default function OtioExportPanel({ projectId, cardId = 'otio', defaultOpen = true }) {
  const [report, setReport] = useState(null);
  const jobId = useSyncExternalStore(subscribe, () => jobs.get(projectId) ?? safeReadSession(jobKey(projectId)));
  const [pending, setPending] = useState(null);
  const [error, setError] = useState('');
  const eventsUrl = jobId && musicVideoOtioEventsUrl(projectId, jobId);
  const { latest, latestUrl, closed } = useSseProgress(eventsUrl, { maxFrames: 0 });
  const progress = latestUrl === eventsUrl ? latest : null;
  const active = !!jobId && !closed;

  async function check() {
    setPending('check');
    setReport(null);
    if (closed && progress?.type !== 'complete') rememberJob(projectId, null);
    setError('');
    try {
      setReport(await getMusicVideoOtioPreflight(projectId, { silent: true }));
    } catch (err) {
      setError(err.message || 'Could not check the editable cut.');
    } finally {
      setPending(null);
    }
  }

  async function start() {
    setPending('start');
    rememberJob(projectId, null);
    setError('');
    try {
      const { jobId: id } = await exportMusicVideoOtio(projectId, report.inspection, { silent: true });
      rememberJob(projectId, id);
    } catch (err) {
      setError(err.message || 'Could not start the editable cut export.');
      if (err.code === 'OTIO_PREFLIGHT_CHANGED') setReport(null);
    } finally {
      setPending(null);
    }
  }

  async function cancel() {
    setPending('cancel');
    setError('');
    try {
      await cancelMusicVideoOtio(projectId, jobId, { silent: true });
    } catch (err) {
      setError(err.message || 'Could not cancel the export.');
    } finally {
      setPending(null);
    }
  }

  return <PublishCard projectId={projectId} cardId={cardId} label="Export editable cut (OTIO)" icon={Film} defaultOpen={defaultOpen} lazy>
    <p>Download the rough cut, its local media, and a stereo song master. Unzip the package and open <code>content.otio</code> in your editor.</p>
    <button type="button" className={button} disabled={!!pending || active} onClick={check}>
      {pending === 'check' ? 'Checking…' : report ? 'Check cut again' : 'Check editable cut'}
    </button>
    {report && <Inspection report={report} />}
    {report && <button type="button" className={button} disabled={!!pending || active || !!report.blocking.length} onClick={start}>
      {pending === 'start' ? 'Starting…' : 'Create editable package'}
    </button>}
    {active && <div className="flex flex-wrap items-center gap-2">
      <p role="status">{progress?.stage || 'Preparing the package'} {progress?.total ? `(${formatCount(progress.completed)} / ${formatCount(progress.total)})` : ''}</p>
      <button type="button" className={button} disabled={!!pending} onClick={cancel}>Cancel export</button>
    </div>}
    {progress?.type === 'complete' && <a className={button} href={musicVideoOtioDownloadUrl(projectId, jobId)} download>Download editable cut ZIP</a>}
    {progress?.type === 'canceled' && <p role="status">Export canceled.</p>}
    {error && <p role="alert" className="text-port-error">{error}</p>}
    {(progress?.type === 'error' || (jobId && closed && !['complete', 'canceled'].includes(progress?.type))) &&
      <p role="alert" className="text-port-error">{progress?.error || 'Export progress is unavailable. Check the cut and try again.'}</p>}
  </PublishCard>;
}
