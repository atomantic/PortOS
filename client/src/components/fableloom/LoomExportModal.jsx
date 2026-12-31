import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, CircleDashed } from '../icons';
import Banner from '../ui/Banner';
import Modal from '../ui/Modal';
import * as api from '../../services/apiFableLoom.js';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { useSocketSubscription } from '../../hooks/useSocketSubscription.js';
import useMounted from '../../hooks/useMounted.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import { formatBytes, formatCount } from '../../lib/formatters.js';
import useLoomPreflight from './useLoomPreflight.js';

const gates = ['graph', 'outline', 'production', 'media', 'approval', 'cast'];
const GATE_LABELS = {
  graph: 'Story graph',
  outline: 'Episode outline',
  production: 'Production',
  media: 'Media files',
  approval: 'Approval',
  cast: 'Cast & voices',
};
const JOB_STATUS_LABELS = {
  queued: 'Queued for export',
  validating: 'Validating story and assets',
  packing: 'Packing ZIP archive',
  completed: 'Export ready',
  failed: 'Export failed',
  cancelled: 'Export cancelled',
};
const FINDING_SEVERITY_LABELS = {
  error: 'Error',
  warning: 'Warning',
  info: 'Info',
};
const terminal = job => ['completed', 'failed', 'cancelled'].includes(job?.status);

const formatFallbackLabel = value => {
  if (!value) return 'Unknown';
  const text = String(value).replace(/[-_]+/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : 'Unknown';
};
const formatGateLabel = gate => GATE_LABELS[gate] || formatFallbackLabel(gate);
const formatJobStatus = status => JOB_STATUS_LABELS[status] || formatFallbackLabel(status);
const formatFindingSeverity = severity => FINDING_SEVERITY_LABELS[severity] || formatFallbackLabel(severity || 'warning');

const GATE_BADGE_STYLES = {
  unavailable: { label: 'Unavailable', className: 'border-port-border bg-port-bg/50 text-port-text-muted', Icon: CircleDashed },
  checking: { label: 'Checking…', className: 'border-port-border bg-port-bg/50 text-port-text-muted', Icon: CircleDashed },
  blocked: { label: 'Blocked', className: 'border-port-error/30 bg-port-error/10 text-port-error', Icon: AlertCircle },
  warning: { label: 'Warning', className: 'border-port-warning/30 bg-port-warning/10 text-port-warning', Icon: AlertTriangle },
  passed: { label: 'Ready', className: 'border-port-success/30 bg-port-success/10 text-port-success', Icon: CheckCircle2 },
};

const getGateStatus = ({ preflightFailed, checked, findings, gate }) => {
  if (preflightFailed) return GATE_BADGE_STYLES.unavailable;
  if (!checked) return GATE_BADGE_STYLES.checking;
  if (findings.some(f => f.gate === gate && f.severity === 'error')) return GATE_BADGE_STYLES.blocked;
  if (findings.some(f => f.gate === gate)) return GATE_BADGE_STYLES.warning;
  return GATE_BADGE_STYLES.passed;
};

function FindingList({ items, label }) {
  if (!items.length) return null;
  return (
    <ul aria-label={label} className="space-y-1.5">
      {items.map((finding, index) => {
        const isError = finding.severity === 'error';
        const Icon = isError ? AlertCircle : AlertTriangle;
        const severityLabel = formatFindingSeverity(finding.severity);
        const toneClass = isError
          ? 'border-port-error/30 bg-port-error/10 text-port-error'
          : 'border-port-warning/30 bg-port-warning/10 text-port-warning';
        return (
          <li
            key={`${finding.gate || 'general'}-${finding.severity || 'warning'}-${index}`}
            className={`flex items-start gap-2 rounded border px-3 py-2 text-xs ${toneClass}`}
          >
            <Icon aria-hidden="true" className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span className="shrink-0 font-semibold">{severityLabel}</span>
            <span className="min-w-0 flex-1 break-words">{finding.message}</span>
          </li>
        );
      })}
    </ul>
  );
}

const isMissingOrExpiredExportError = err =>
  err?.status === 404 || err?.status === 410 || err?.code === 'NOT_FOUND' || err?.code === 'EXPORT_EXPIRED';

export default function LoomExportModal({ loom, open = true, onClose }) {
  const [options, setOptions] = useState({ episodeIds: loom.episodes.map(e => e.id), includePlayer: true,
    includeCharacters: false, includeVoice: false, allowDraft: false, mediaProfile: 'source' });
  const [jobId, setJobId] = useState(null);
  const [job, setJob] = useState(null);
  const [error, setError] = useState('');
  const [jobError, setJobError] = useState('');
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();
  const episodeIds = useMemo(() => {
    const availableIds = new Set(loom.episodes.map(episode => episode.id));
    return options.episodeIds.filter(id => availableIds.has(id));
  }, [loom.episodes, options.episodeIds]);
  const selectionNeedsPruning = episodeIds.length !== options.episodeIds.length;
  // Reopening can coincide with a deletion, before the pruning effect has updated options.
  const canPreflight = open && !selectionNeedsPruning && episodeIds.length > 0;
  const identity = JSON.stringify([loom, options]);
  const controller = useRef(null);
  const hydratedFor = useRef(null);
  const clearUnavailableJob = useCallback(message => {
    // Leave the modal ready to build, even if its initial hydration failed or was superseded.
    hydratedFor.current = loom.id;
    setJobId(null);
    setJob(null);
    setJobError('');
    setError(message);
  }, [loom.id]);
  useSocketSubscription('fableloom', { enabled: open || !!jobId, onResubscribe: () => controller.current?.() });

  useEffect(() => {
    if (selectionNeedsPruning) setOptions(previous => ({ ...previous, episodeIds }));
  }, [episodeIds, selectionNeedsPruning]);

  const {
    status: preflightStatus,
    preflight,
    error: preflightError,
    retry: retryPreflight,
  } = useLoomPreflight({
    enabled: canPreflight,
    identity,
    run: () => api.preflightLoomExport(loom.id, options, { silent: true }),
  });

  useEffect(() => {
    let active = true;
    setJob(null);
    setJobError('');
    let generation = 0;
    let latestRevision = -1;
    const accept = next => {
      if (!active || next.loomId !== loom.id || next.jobId !== jobId || next.revision < latestRevision) return;
      latestRevision = next.revision;
      setJobError('');
      setJob(previous => previous && previous.revision >= next.revision ? previous : next);
    };
    const read = () => {
      if (!jobId) return;
      const requestedGeneration = ++generation;
      const requestedRevision = latestRevision;
      return api.getLoomExport(loom.id, jobId, { silent: true }).then(next => {
        if (requestedGeneration === generation) accept(next);
      }).catch(err => {
        if (!active || requestedGeneration !== generation || requestedRevision !== latestRevision) return;
        if (isMissingOrExpiredExportError(err)) clearUnavailableJob(err.message);
        else setJobError(err.message);
      });
    };
    controller.current = read;
    const stopExportJob = subscribeSocketEvent('fableloom:export:job', accept);
    read();
    return () => { active = false; controller.current = null; stopExportJob(); };
  }, [loom.id, jobId, clearUnavailableJob]);

  useEffect(() => {
    if (open) controller.current?.();
  }, [open]);

  // Reattach once per loom to a job started before a reload or in another tab.
  useEffect(() => {
    if (!open || jobId || hydratedFor.current === loom.id) return;
    let active = true;
    let settled = false;
    hydratedFor.current = loom.id;
    api.getLatestLoomExport(loom.id, { silent: true }).then(result => {
      settled = true;
      if (active && result?.job) setJobId(previous => previous ?? result.job.jobId);
    }).catch(() => { settled = true; if (active) hydratedFor.current = null; });
    // A superseded request retries on the next open instead of latching the loom as hydrated.
    return () => { active = false; if (!settled) hydratedFor.current = null; };
  }, [open, jobId, loom.id]);

  const change = patch => setOptions(previous => ({ ...previous, ...patch }));
  const checked = !selectionNeedsPruning && preflightStatus === 'ready' ? preflight : null;
  const preflightFailed = !selectionNeedsPruning && preflightStatus === 'failed';
  const start = async () => {
    if (busy || !checked?.canBuild) return;
    setBusy(true);
    setError('');
    await api.startLoomExport(loom.id, options, { silent: true }).then(result => {
      if (mounted.current) setJobId(result.jobId);
    }).catch(err => { if (mounted.current) setError(err.message); });
    if (mounted.current) setBusy(false);
  };
  const cancel = async () => {
    if (busy || !jobId) return;
    setBusy(true);
    setError('');
    await api.cancelLoomExport(loom.id, jobId, { silent: true }).then(next => {
      if (mounted.current && next.jobId === jobId) setJob(previous => previous && previous.revision >= next.revision ? previous : next);
    }).catch(err => {
      if (!mounted.current) return;
      if (isMissingOrExpiredExportError(err)) clearUnavailableJob(err.message);
      else setError(err.message);
    });
    if (mounted.current) setBusy(false);
  };
  const download = async () => {
    if (busy || !jobId) return;
    setBusy(true);
    setError('');
    await api.downloadLoomExport(loom.id, jobId, { silent: true }).then(blob => {
      if (mounted.current) downloadBlob(blob, `fableloom-${jobId}.zip`);
    }).catch(err => { if (mounted.current) setError(err.message); });
    if (mounted.current) setBusy(false);
  };
  const findings = checked?.findings || [];
  const visibleGates = useMemo(() => {
    const extraGates = [];
    for (const finding of findings) {
      if (finding.gate && !gates.includes(finding.gate) && !extraGates.includes(finding.gate)) {
        extraGates.push(finding.gate);
      }
    }
    return [...gates, ...extraGates];
  }, [findings]);
  const removedEpisodes = loom.episodes.filter(e => !episodeIds.includes(e.id));
  const exportErrors = Array.from(new Set(
    [error, jobError, job?.error?.message]
      .map(message => (typeof message === 'string' ? message.trim() : ''))
      .filter(message => message && (!preflightFailed || message !== preflightError)),
  ));
  const running = jobId && (!job || !terminal(job));
  return <Modal open={open} onClose={onClose} size="lg" ariaLabel="Export story" panelClassName="bg-port-card border border-port-border rounded-lg p-4 space-y-4">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-lg font-semibold text-port-text">Export story</h2>
      <button type="button" onClick={onClose} className="port-btn port-btn-secondary min-h-11">Close</button>
    </div>
    <p className="text-sm text-port-text-muted">Build a static ZIP for handoff. Draft assets are refused by default. Voice requires character opt-in and approved voice references.</p>
    <fieldset disabled={busy || !!running} className="space-y-3">
      <legend className="text-sm font-medium text-port-text">Episodes in package order</legend>
      {episodeIds.map((id, index) => <div key={id} className="flex flex-wrap items-center gap-2 text-sm">
        <span className="min-w-0 flex-1 break-words">{loom.episodes.find(e => e.id === id)?.title || id}</span>
        <button type="button" disabled={index === 0} aria-label={`Move episode ${index + 1} up`} onClick={() => {
          const ids = [...episodeIds]; [ids[index - 1], ids[index]] = [ids[index], ids[index - 1]]; change({ episodeIds: ids });
        }} className="port-btn port-btn-secondary min-h-11">Up</button>
        <button type="button" onClick={() => change({ episodeIds: episodeIds.filter(value => value !== id) })} className="port-btn port-btn-secondary min-h-11">Remove</button>
      </div>)}
      {removedEpisodes.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {removedEpisodes.map(e => (
            <button type="button" key={e.id} className="port-btn port-btn-tint min-h-11" onClick={() => change({ episodeIds: [...episodeIds, e.id] })}>Add {e.title || e.id}</button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-4">
        {[['includePlayer', 'Reference player'], ['includeCharacters', 'Character inputs'], ['includeVoice', 'Approved voice references'], ['includeWebm', 'WebM alternative (web profiles only)'], ['allowDraft', 'Allow draft assets (not production approval)']].map(([key, label]) => <label key={key} htmlFor={`export-${key}`} className="flex items-center gap-2 text-sm">
          <input id={`export-${key}`} type="checkbox" checked={!!options[key]} disabled={(key === 'includeVoice' && !options.includeCharacters) || (key === 'includeWebm' && options.mediaProfile === 'source')}
            onChange={e => change({ [key]: e.target.checked, ...(key === 'includeCharacters' && !e.target.checked ? { includeVoice: false } : {}) })} />{label}
        </label>)}
      </div>
      <label htmlFor="export-profile" className="block text-sm">Media profile</label>
      <select id="export-profile" value={options.mediaProfile} onChange={e => change({ mediaProfile: e.target.value, ...(e.target.value === 'source' ? { includeWebm: false } : {}) })} className="bg-port-bg border border-port-border rounded p-2">
        <option value="source">Source</option><option value="web-720p">Web 720p</option><option value="web-1080p">Web 1080p</option>
      </select>
    </fieldset>
    <div className="space-y-2 text-sm">
      <p role="status">{!episodeIds.length ? 'Select at least one episode to export.' : preflightFailed ? 'Export check failed. Retry to verify readiness.' : !checked ? 'Checking export readiness…' : checked.canBuild ? 'Ready to build. Export will recheck source files before packing.' : 'Resolve the issues below before building.'}</p>
      <div className="flex flex-wrap gap-2">
        {visibleGates.map(gate => {
          const { label, className, Icon } = getGateStatus({ preflightFailed, checked, findings, gate });
          return (
            <span key={gate} className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${className}`}>
              <Icon aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
              <span>{formatGateLabel(gate)}: {label}</span>
            </span>
          );
        })}
      </div>
      {preflightFailed && (
        <Banner
          tone="error"
          icon={AlertCircle}
          title="Export readiness check failed"
          actions={<button type="button" onClick={retryPreflight} className="port-btn port-btn-secondary min-h-11 text-xs">Retry preflight</button>}
        >
          {preflightError}
        </Banner>
      )}
      <FindingList items={findings} label="Preflight findings" />
      {job && (
        <p className="text-port-text">
          <span role="status" className="font-medium">{formatJobStatus(job.status)}</span>
          {' · '}
          {formatCount(job.progress.completed)} / {formatCount(job.progress.total)} assets
          {job.sizeReport ? ` · ZIP ${formatBytes(job.sizeReport.archiveBytes)}` : ''}
        </p>
      )}
      {!!job?.findings?.length && (
        <div className="space-y-1.5">
          <p className="font-medium text-port-text">Export issues</p>
          <FindingList items={job.findings} label="Export issues" />
        </div>
      )}
      {exportErrors.length > 0 && (
        <Banner tone="error" icon={AlertCircle} title="Export error">
          {exportErrors.length === 1 ? exportErrors[0] : (
            <ul className="list-disc pl-4 space-y-1">
              {exportErrors.map(message => <li key={message}>{message}</li>)}
            </ul>
          )}
        </Banner>
      )}
    </div>
    <div className="flex flex-wrap gap-3">
      <button type="button" disabled={busy || !!running || !checked?.canBuild} onClick={start} className="port-btn port-btn-primary min-h-11">Build ZIP</button>
      {running && <button type="button" disabled={busy} onClick={cancel} className="port-btn port-btn-danger min-h-11">Cancel export</button>}
      {jobId && (error || jobError) && <button type="button" onClick={() => { controller.current?.(); }} className="port-btn port-btn-secondary min-h-11">Refresh export status</button>}
      {job?.jobId === jobId && job?.status === 'completed' && <button type="button" disabled={busy} onClick={download} className="port-btn port-btn-tint min-h-11">Download ZIP</button>}
    </div>
  </Modal>;
}
