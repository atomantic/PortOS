import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle } from '../icons';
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
const terminal = job => ['completed', 'failed', 'cancelled'].includes(job?.status);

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
    setBusy(true);
    await api.downloadLoomExport(loom.id, jobId, { silent: true }).then(blob => {
      if (mounted.current) downloadBlob(blob, `fableloom-${jobId}.zip`);
    }).catch(err => { if (mounted.current) setError(err.message); });
    if (mounted.current) setBusy(false);
  };
  const findings = checked?.findings || [];
  const running = jobId && (!job || !terminal(job));
  return <Modal open={open} onClose={onClose} size="lg" ariaLabel="Export story" panelClassName="bg-port-card border border-port-border rounded-lg p-4 space-y-4">
    <div className="flex items-center justify-between gap-2"><h2 className="text-lg font-semibold">Export story</h2><button onClick={onClose}>Close</button></div>
    <p className="text-sm text-port-text-muted">Build a static ZIP for handoff. Draft assets are refused by default. Voice requires character opt-in and approved voice references.</p>
    <fieldset disabled={busy || !!running} className="space-y-3">
      <legend>Episodes in package order</legend>
      {episodeIds.map((id, index) => <div key={id} className="flex flex-wrap items-center gap-2 text-sm">
        <span className="min-w-0 flex-1 break-words">{loom.episodes.find(e => e.id === id)?.title || id}</span>
        <button disabled={index === 0} aria-label={`Move episode ${index + 1} up`} onClick={() => {
          const ids = [...episodeIds]; [ids[index - 1], ids[index]] = [ids[index], ids[index - 1]]; change({ episodeIds: ids });
        }}>Up</button>
        <button onClick={() => change({ episodeIds: episodeIds.filter(value => value !== id) })}>Remove</button>
      </div>)}
      {loom.episodes.filter(e => !episodeIds.includes(e.id)).map(e => <button key={e.id} className="text-sm mr-2" onClick={() => change({ episodeIds: [...episodeIds, e.id] })}>Add {e.title || e.id}</button>)}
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
      <p role="status">{!episodeIds.length ? 'Select at least one episode.' : preflightFailed ? 'Preflight check failed. Retry to verify server gates.' : !checked ? 'Checking server gates…' : checked.canBuild ? 'Preflight passed. Build rechecks source files and gates.' : 'Resolve the findings before building.'}</p>
      <div className="flex flex-wrap gap-2">{gates.map(gate => <span key={gate} className="border border-port-border rounded px-2 py-1">{gate}: {preflightFailed ? 'unavailable' : !checked ? 'checking' : findings.some(f => f.gate === gate && f.severity === 'error') ? 'blocked' : findings.some(f => f.gate === gate) ? 'warning' : 'passed'}</span>)}</div>
      {preflightFailed && (
        <Banner
          tone="error"
          icon={AlertCircle}
          title="Preflight check failed"
          actions={<button type="button" onClick={retryPreflight} className="port-btn port-btn-secondary text-xs">Retry preflight</button>}
        >
          {preflightError}
        </Banner>
      )}
      {findings.map((finding, index) => <p key={index} className="break-words">{finding.severity}: {finding.message}</p>)}
      {job && <p><span role="status">Job {job.jobId}: {job.status}</span> · {formatCount(job.progress.completed)} / {formatCount(job.progress.total)} assets{job.sizeReport ? ` · ZIP ${formatBytes(job.sizeReport.archiveBytes)}` : ''}</p>}
      {!!job?.findings?.length && <div><p>Selected job findings</p>{job.findings.map((finding, index) => <p key={index}>{finding.severity}: {finding.message}</p>)}</div>}
      {job?.error && <p role="alert">{job.error.message}</p>}
      {error && <p role="alert">{error}</p>}
      {jobError && <p role="alert">{jobError}</p>}
    </div>
    <div className="flex flex-wrap gap-3">
      <button disabled={busy || !!running || !checked?.canBuild} onClick={start} className="port-btn port-btn-primary">Build ZIP</button>
      {running && <button disabled={busy} onClick={cancel} className="rounded border border-port-border px-3 py-2">Cancel export</button>}
      {jobId && (error || jobError) && <button onClick={() => { controller.current?.(); }} className="rounded border border-port-border px-3 py-2">Refresh selected job</button>}
      {job?.jobId === jobId && job?.status === 'completed' && <button disabled={busy} onClick={download} className="rounded border border-port-border px-3 py-2">Download selected ZIP</button>}
    </div>
  </Modal>;
}
