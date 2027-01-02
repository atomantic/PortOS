import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from '../../lib/router/index.js';
import { ArrowUpCircle, ChevronRight, Package, RefreshCw, ShieldCheck } from '../icons';
import toast from '../ui/Toast';
import Pill from '../ui/Pill';
import BrailleSpinner from '../BrailleSpinner';
import PageSkeleton from '../ui/PageSkeleton';
import LoadFailedState from '../ui/LoadFailedState';
import HomebrewUpgrades from './HomebrewUpgrades';
import SoftwareAutoMaintenancePanel from './SoftwareAutoMaintenancePanel';
import {
  getBrowserUpdatePreflight,
  getSoftwareHistory,
  getSoftwareInventory,
  installDocker, installFfmpeg, installGhCli,
  installManagedBlender,
  rebuildSuperCollider,
  repairPm2BootPrivacy,
  restartBrowser,
  updateNodeRuntime,
  updatePm2Runtime,
} from '../../services/apiSystem.js';
import { runHarnessAction } from '../../services/apiHarnesses.js';
import { installYtDlp, updateYtDlp } from '../../services/apiVideoDownload.js';
import { controlManagedInklingRuntime, upgradeLocalLlmBackend } from '../../services/apiLocalLlm.js';
import { probeCodeAnimationExecution } from '../../services/apiCodeAnimation.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { usePortosRestartWatch } from '../../hooks/usePortosRestartWatch';
import { appendSoftwareJobLine, mergeSoftwareJobLines } from '../../lib/softwareJobLines.js';
import { formatDateTime } from '../../lib/formatters';

const EVENTS = ['portos:node-runtime:changed', 'review:queue:changed', 'software:changed'];
const readInventory = () => getSoftwareInventory({ silent: true });

const STATE_ORDER = ['security', 'attention', 'update', 'unknown', 'current', 'missing', 'unsupported'];
const STATES = {
  security: { label: 'Security update', tone: 'error' },
  attention: { label: 'Needs attention', tone: 'warning' },
  update: { label: 'Update available', tone: 'accent' },
  unknown: { label: 'Unknown', tone: 'muted' },
  current: { label: 'Current', tone: 'success' },
  missing: { label: 'Not installed', tone: 'note' },
  unsupported: { label: 'Not on this platform', tone: 'note' },
};
// A missing component that features require stays listed: errors send people here.
const HIDDEN_BY_DEFAULT = new Set(['missing', 'unsupported']);
const hiddenByDefault = (row) => !row.required && HIDDEN_BY_DEFAULT.has(row.state);

// Each action is the component home's own endpoint, so guards (busy install,
// pinned formula, unsupported platform) behave exactly as they do there.
// `opts` carries `silent` and the owner's `acknowledgeBusy` override.
const ACTIONS = {
  'node-update': (action, opts) => updateNodeRuntime(action.version, opts),
  'pm2-sync': (action, opts) => updatePm2Runtime({ ...opts, ...(action.applyPrivacy ? { applyPrivacy: true } : {}) }),
  'pm2-boot-privacy': (_action, { silent, signal }) => repairPm2BootPrivacy({ silent, ...(signal ? { signal } : {}) }),
  'ytdlp-update': (_action, { silent, signal }) => updateYtDlp({ silent, ...(signal ? { signal } : {}) }),
  'ytdlp-install': (_action, { silent, signal }) => installYtDlp({ silent, ...(signal ? { signal } : {}) }),
  'ffmpeg-install': (_action, { silent, signal }) => installFfmpeg({ silent, ...(signal ? { signal } : {}) }),
  'supercollider-rebuild': (_action, { silent, signal }) => rebuildSuperCollider({ silent, ...(signal ? { signal } : {}) }),
  'docker-install': (_action, { silent, signal }) => installDocker({ silent, ...(signal ? { signal } : {}) }),
  'gh-install': (_action, { silent, signal }) => installGhCli({ silent, ...(signal ? { signal } : {}) }),
  'harness-update': (action, opts) => runHarnessAction(action.runtime, 'update', opts),
  'restart-browser': (_action, opts) => restartManagedBrowser(opts),
  'ollama-upgrade': (_action, { silent, signal, acknowledgeBusy }) => upgradeLocalLlmBackend('ollama', {
    silent, acknowledgeBusy, ...(signal ? { signal } : {}),
  }),
  'blender-install': (_action, opts) => installManagedBlender(opts),
  'blender-check': (_action, opts) => runBlenderCheck(opts),
  'managed-local-runtime': ({ runtime, verb }, opts) => controlManagedInklingRuntime(runtime, verb, opts),
};

// Jobs accepted by the server share one frame contract and are correlated by jobId.
const backgroundJob = (event, kind, rowId) => ({ event, kind, rowId });
const BACKGROUND_JOBS = {
  'node-update': backgroundJob('portos:update:step', 'node-update', 'node'),
  'pm2-sync': backgroundJob('portos:update:step', 'pm2-update', 'pm2'),
  'ollama-upgrade': backgroundJob('localLlm:progress', 'ollama-upgrade', 'ollama'),
  'ytdlp-update': backgroundJob('ytdlp:update', 'ytdlp-update', 'yt-dlp'),
  'ytdlp-install': backgroundJob('ytdlp:update', 'ytdlp-install', 'yt-dlp'),
  'ffmpeg-install': backgroundJob('software:ffmpeg', 'ffmpeg-install', 'ffmpeg'),
  'supercollider-rebuild': backgroundJob('software:supercollider', 'supercollider-rebuild', 'supercollider'),
  'docker-install': backgroundJob('software:docker', 'docker-install', 'docker'),
  'gh-install': backgroundJob('software:gh', 'gh-install', 'gh'),
  'blender-install': backgroundJob('software:blender', 'blender-install', 'blender'),
};
const JOB_SPECS = Object.values(BACKGROUND_JOBS);
const JOB_EVENTS = [...new Set(JOB_SPECS.map(({ event }) => event))];

function applyTerminal(job, frame) {
  if (frame?.event === 'complete') {
    job.finished = true;
    if (frame.jobId && frame.message) job.success = frame.message;
  } else if (frame?.event === 'error' || frame?.event === 'cancelled') {
    job.error = frame.message || '';
    job.errorCode = frame.code;
  }
}

function rowJobLines(row, live = []) {
  if (!row.activeJobId) return mergeSoftwareJobLines(row.activeJobLines?.length ? row.activeJobLines : row.recentJobLines, live);
  return mergeSoftwareJobLines(row.activeJobLines, live.filter((line) => line.jobId === row.activeJobId));
}

// Checks, unlike updates, finish in the request; their toast names what passed.
const CHECKS = { 'blender-check': 'Blender passed the execution check' };

const safeUpdate = (row) => Boolean(row.action && !row.action.restarts && !CHECKS[row.action.kind] && ['update', 'security'].includes(row.state));

// The check answers with the execution state either way; a refused lane is the failure to show.
async function runBlenderCheck({ signal }) {
  const execution = await probeCodeAnimationExecution({ silent: true, ...(signal ? { signal } : {}) });
  const lane = execution?.lanes?.blender;
  if (!lane?.ready) throw new Error(lane?.reason || 'Blender did not pass the execution check.');
  return execution;
}

async function restartManagedBrowser(opts) {
  const preflight = await getBrowserUpdatePreflight({ silent: true, ...(opts.signal ? { signal: opts.signal } : {}) });
  if (preflight?.state === 'forbidden' || preflight?.state === 'downgrade-risk' || !preflight?.ticket) {
    const message = preflight?.message || (preflight?.state === 'downgrade-risk'
      ? 'Installed Chrome is older than the running browser. Update it before restarting.'
      : 'The browser version could not be verified. Restart it from the Browser page.');
    throw Object.assign(new Error(message), { code: 'BROWSER_RESTART_REVIEW_REQUIRED' });
  }
  return restartBrowser({ silent: true, ...(opts.signal ? { signal: opts.signal } : {}), ticket: preflight.ticket });
}

const actionOptions = ({ silent = true, acknowledgeBusy = false, signal, onProgress }) => ({
  silent, acknowledgeBusy, ...(signal ? { signal } : {}), ...(onProgress ? { onProgress } : {}),
});

const rank = (row) => STATE_ORDER.indexOf(row.state);

function Versions({ row }) {
  if (!row.version && !row.latest) return null;
  // A current row can be ahead of a cached latest (just upgraded), which is no update.
  const differs = row.latest && row.version && row.latest !== row.version && row.state !== 'current';
  return (
    <span className="font-mono text-xs text-gray-300">
      {row.version || '—'}
      {differs && <span className="text-gray-500"> → <span className="text-port-accent">{row.latest}</span></span>}
    </span>
  );
}

function SoftwareRow({ row, pending, locked, progress, lines, busyPrompt, onAction, onDismissBusy }) {
  const state = STATES[row.state] || STATES.unknown;
  return (
    <li className="space-y-2 px-3 py-3">
      <div className="flex flex-col gap-2 @sm/group:flex-row @sm/group:items-center @sm/group:gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-white">{row.name}</span>
            <Pill tone={state.tone} size="xs">{state.label}</Pill>
            <Versions row={row} />
            {row.busy && <Pill tone="warning" size="xs">{row.busy}</Pill>}
          </div>
          {row.summary && <p className="text-xs text-gray-400 break-words">{row.summary}</p>}
          {row.hint && <p className="text-xs text-gray-500 break-words">{row.hint}</p>}
          {row.usedBy && <p className="text-xs text-gray-500">Used by: {row.usedBy}</p>}
          {row.detail && <p className="whitespace-pre-line break-words text-xs text-gray-300">{row.detail}</p>}
          {lines.length > 0 && (
            <div className="space-y-0.5 font-mono text-xs text-gray-400">
              {lines.map((line, index) => (
                <p key={`${line.jobId || 'line'}-${line.sequence ?? index}`} className={line.event === 'error' || line.status === 'error' ? 'break-words text-port-error' : 'break-words'}>
                  {line.message}
                </p>
              ))}
            </div>
          )}
          {progress && !lines.length && <p className="text-xs text-port-accent break-words">{progress}</p>}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {row.action && (
            <button
              type="button"
              onClick={() => onAction(row)}
              disabled={locked || Boolean(row.busy) || Boolean(busyPrompt)}
              title={row.action.restarts ? 'PortOS restarts to finish this update.' : undefined}
              className="port-btn port-btn-tint min-h-[36px] gap-1.5 rounded px-3 text-xs disabled:opacity-50"
            >
              {pending === row.id ? <BrailleSpinner /> : CHECKS[row.action.kind] ? <ShieldCheck size={13} /> : <ArrowUpCircle size={13} />}
              {row.action.label}
            </button>
          )}
          {row.home && (
            <Link
              to={row.home.path}
              className="inline-flex min-h-[36px] items-center gap-1 rounded border border-port-border px-3 text-xs text-gray-300 hover:border-port-accent hover:text-white"
            >
              {row.home.label} <ChevronRight size={13} />
            </Link>
          )}
        </div>
      </div>
      {/* Full row width: beside the action buttons the message squeezed into a few letters per line. */}
      {busyPrompt && (
        <div className="flex flex-col gap-2 rounded border border-port-warning/30 bg-port-warning/10 px-3 py-2 text-xs text-port-warning @sm/group:flex-row @sm/group:items-center">
          <p className="min-w-0 flex-1 break-words">{busyPrompt}</p>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={() => onAction(row, { acknowledgeBusy: true })}
              className="min-h-[36px] rounded border border-port-warning/50 px-3 hover:bg-port-warning/20">Update anyway</button>
            <button type="button" onClick={onDismissBusy} className="min-h-[36px] px-2 text-gray-400 hover:text-white">Cancel</button>
          </div>
        </div>
      )}
    </li>
  );
}

/**
 * Settings › Software: one inventory of the additional software PortOS manages
 * (runtimes, browser, harness CLIs, local AI, media tools, environments). The
 * per-area homes stay the full controls; this page shows state and offers the
 * updates those homes already run.
 */
export default function SoftwareTab() {
  const { data, error, loading, refetch, updateData } = useSocketResource(readInventory, { events: EVENTS });
  const [searchParams, setSearchParams] = useSearchParams();
  const showAll = searchParams.get('all') === '1';
  const [pending, setPending] = useState(null);
  const [batch, setBatch] = useState(null);
  const [filter, setFilter] = useState('');
  const [history, setHistory] = useState(null);
  const [historyError, setHistoryError] = useState(false);
  const [brewNonce, setBrewNonce] = useState(0);
  const [brewActivity, setBrewActivity] = useState({ outdated: 0, checking: false });
  const [refreshing, setRefreshing] = useState(false);
  const [restarting, setRestarting] = useState(false);
  // A job that answered `started` keeps running on the server and ends with the
  // socket events its BACKGROUND_JOBS spec names. Events can arrive before the
  // start response, so the job is tracked before the request and its outcome
  // recorded until the response says it started.
  const [backgroundJob, setBackgroundJob] = useState(null);
  const [progress, setProgress] = useState(null);
  const [liveLines, setLiveLines] = useState({});
  const [busyPrompt, setBusyPrompt] = useState(null);
  const jobRef = useRef(null);
  const batchAbort = useRef(null);
  const onBrewActivity = useCallback((next) => setBrewActivity(next), []);
  const settleJob = (job, { quiet = false } = {}) => {
    if (jobRef.current !== job) return;
    jobRef.current = null;
    setBackgroundJob(null);
    setProgress(null);
    const outcome = job.error !== undefined ? 'error' : 'ok';
    if (!quiet) {
      if (job.errorCode === 'SYSTEM_BUSY') setBusyPrompt({ id: job.id, message: job.error });
      else if (outcome === 'error') toast.error(`${job.name} ${job.firstInstall ? 'install' : 'update'} failed${job.error ? `: ${job.error}` : ''}`);
      else if (!job.quiet) toast.success(job.success || `${job.name} ${job.firstInstall ? 'installed' : 'updated'}`);
    }
    job.onSettled?.(quiet ? 'error' : outcome);
  };
  const settleRef = useRef(settleJob);
  settleRef.current = settleJob;
  useEffect(() => {
    const handlers = JOB_EVENTS.map((event) => [event, (frame = {}) => {
      const spec = JOB_SPECS.find((spec) => spec.event === event && spec.kind === frame.kind);
      const rowId = spec?.rowId;
      if (rowId && frame.message && frame.jobId) {
        setLiveLines((current) => ({
          ...current, [rowId]: appendSoftwareJobLine(current[rowId], frame),
        }));
      }
      const job = jobRef.current;
      if (!job || (job.jobId && job.jobId !== frame.jobId)) return;
      const matches = job.runtime
        ? event === 'localLlm:progress' && frame.runtime === job.runtime
        : spec && job.spec === spec && frame.jobId;
      if (!matches) return;
      if (frame.event === 'complete' || frame.event === 'error' || (job.runtime && frame.event === 'cancelled')) {
        if (!job.started) {
          job.terminals.set(frame.jobId, frame);
          return;
        }
        applyTerminal(job, frame);
        settleRef.current(job);
      } else if (job.runtime && frame.event === 'progress' && frame.message) {
        setProgress({ id: job.id, message: frame.message });
      }
    }]);
    const unsubscribe = handlers.map(([event, handler]) => subscribeSocketEvent(event, handler));
    return () => { unsubscribe.forEach(stop => stop()); };
  }, []);
  // A refetch (including the one on reconnect) is authoritative: a started job
  // whose row no longer reports a running job has ended, even if its events were
  // lost. Without them the outcome is unknown, so the row's state speaks for it.
  useEffect(() => {
    const job = jobRef.current;
    if (!job?.started) return;
    const row = data?.components?.find((component) => component.id === job.id);
    if (!row || row.busy) return;
    const terminal = row.recentJobLines?.at(-1);
    if (job.jobId && terminal?.jobId === job.jobId) applyTerminal(job, terminal);
    settleRef.current(job, { quiet: !job.finished && job.error === undefined });
  }, [data]);
  const { captureBaseline } = usePortosRestartWatch({
    active: restarting,
    onRestart: () => setRestarting(false),
    onFailure: ({ message }) => { setRestarting(false); if (message) toast.error(message); },
  });

  useEffect(() => {
    let live = true;
    const load = () => getSoftwareHistory({ silent: true })
      .then((payload) => {
        if (!live) return;
        setHistoryError(false);
        setHistory(Array.isArray(payload?.runs) ? payload.runs : []);
      })
      .catch(() => { if (live) setHistoryError(true); });
    load();
    const stop = EVENTS.map((event) => subscribeSocketEvent(event, load));
    return () => { live = false; stop.forEach((unsubscribe) => unsubscribe()); };
  }, []);

  const refresh = async () => {
    setRefreshing(true);
    setBrewNonce((nonce) => nonce + 1);
    const fresh = await getSoftwareInventory({ fresh: true }).catch(() => null);
    if (fresh) updateData(fresh);
    setRefreshing(false);
  };

  const runAction = async (row, { acknowledgeBusy = false, signal, fromBatch = false } = {}) => {
    const launch = ACTIONS[row.action.kind];
    if (!launch) return;
    setBusyPrompt(null);
    setPending(row.id);
    if (row.action.restarts) {
      await captureBaseline();
      setRestarting(true);
    }
    const runtimeAction = row.action.kind === 'managed-local-runtime';
    const harnessUpdate = row.action.kind === 'harness-update';
    const spec = BACKGROUND_JOBS[row.action.kind];
    const firstInstall = row.state === 'missing';
    const success = runtimeAction ? `${row.name} ${{ install: 'installed', upgrade: 'updated', start: 'started', stop: 'stopped' }[row.action.verb]}` : null;
    const job = spec || runtimeAction ? {
      id: row.id, name: row.name, spec, success, firstInstall, quiet: fromBatch,
      runtime: runtimeAction ? row.action.runtime : null, terminals: new Map(),
    } : null;
    jobRef.current = job;
    const result = await launch(row.action, actionOptions({
      acknowledgeBusy,
      signal,
      onProgress: harnessUpdate ? (message) => setProgress({ id: row.id, message }) : undefined,
    })).catch((err) => {
      if (err?.name === 'AbortError' || signal?.aborted) return 'cancelled';
      // The busy guard warns; the owner decides whether to go ahead anyway.
      if (err?.code === 'SYSTEM_BUSY') setBusyPrompt({ id: row.id, message: err.message });
      else toast.error(err?.message || `${row.name} ${firstInstall ? 'install' : 'update'} failed`);
      return null;
    });
    if (result === 'cancelled') {
      if (job && jobRef.current === job) jobRef.current = null;
      setRestarting(false);
      setPending(null);
      return 'cancelled';
    }
    if (!result || result.restart === false) setRestarting(false);
    let outcome = result ? 'ok' : 'error';
    if (job && (result?.started || (runtimeAction && result?.operation)) && result.restart !== true) {
      job.started = true;
      job.jobId = result.jobId;
      applyTerminal(job, job.terminals.get(job.jobId));
      job.terminals.clear();
      if (job.finished || job.error !== undefined) {
        settleJob(job);
        outcome = job.error !== undefined ? 'error' : 'ok';
      } else {
        setBackgroundJob(job);
        outcome = fromBatch ? await new Promise((resolve) => { job.onSettled = resolve; }) : 'ok';
      }
    } else {
      if (job && jobRef.current === job) jobRef.current = null;
      if (result && !row.action.restarts && !fromBatch && !harnessUpdate) {
        toast.success(CHECKS[row.action.kind] || `${row.name} ${firstInstall ? 'installed' : 'updated'}`);
      }
    }
    // A forced check and a finished harness update both leave the inventory
    // snapshot untouched. Read it afresh before enabling the action again.
    if (CHECKS[row.action.kind] || (harnessUpdate && result)) {
      const fresh = await getSoftwareInventory({ fresh: true, silent: true }).catch(() => null);
      if (fresh) updateData(fresh); else refetch();
    } else refetch();
    setPending(null);
    return outcome;
  };

  const runSafeBatch = async () => {
    const rows = (data?.components || []).filter(safeUpdate);
    if (rows.length < 2 || batchAbort.current) return;
    const controller = new AbortController();
    batchAbort.current = controller;
    let completed = 0;
    for (let index = 0; index < rows.length; index += 1) {
      if (controller.signal.aborted) break;
      setBatch({ index: index + 1, total: rows.length, name: rows[index].name });
      const outcome = await runAction(rows[index], { signal: controller.signal, fromBatch: true });
      if (outcome === 'ok') completed += 1;
      else break;
    }
    const stopped = controller.signal.aborted;
    batchAbort.current = null;
    setBatch(null);
    if (stopped) {
      if (completed) toast.success(`Stopped after updating ${completed} of ${rows.length}`);
    } else if (completed === rows.length) toast.success(`Updated ${completed} components`);
    else if (completed) toast.success(`Updated ${completed} of ${rows.length}`);
  };

  const cancelBatch = () => {
    const controller = batchAbort.current;
    if (!controller) return;
    controller.abort();
    setBatch((current) => current ? { ...current, stopping: true } : current);
  };

  if (loading && !data) {
    return <PageSkeleton header="none" label="Loading installed software" layout="grid" cards={4} sidebar={false} />;
  }
  if (error && !data) {
    return <LoadFailedState title="Could not read installed software" onRetry={refetch} />;
  }

  const components = data?.components || [];
  const query = showAll ? filter.trim().toLowerCase() : '';
  const visible = components.filter((row) => (showAll || row.busy || pending === row.id || backgroundJob?.id === row.id || !hiddenByDefault(row))
    && (!query || `${row.name} ${row.summary || ''} ${row.usedBy || ''}`.toLowerCase().includes(query)));
  const hiddenCount = components.filter(hiddenByDefault).length;
  const counts = STATE_ORDER
    .map((state) => [state, components.filter((row) => row.state === state).length])
    .filter(([state, count]) => count > 0 && !HIDDEN_BY_DEFAULT.has(state));
  const groups = (data?.groups || [])
    .map((group) => ({ group, rows: visible.filter((row) => row.group === group).sort((a, b) => rank(a) - rank(b)) }))
    .filter(({ rows }) => rows.length > 0);
  const safeUpdates = components.filter(safeUpdate);
  const restartingUpdates = components.filter((row) => row.action?.restarts);
  const actionable = safeUpdates.length + brewActivity.outdated;
  const locked = pending !== null || batch !== null;
  const toggleAll = () => {
    setFilter('');
    setSearchParams((params) => {
      const next = new URLSearchParams(params);
      if (showAll) next.delete('all'); else next.set('all', '1');
      return next;
    }, { replace: true });
  };

  // Wide content areas: the inventory groups flow into balanced columns and
  // Homebrew becomes a side rail. Container queries (not viewport breakpoints)
  // so the sidebar, a drawer or a narrow monitor still get the stacked layout.
  return (
    <div className="@container/software mx-auto max-w-[120rem] space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Package size={18} className="text-port-accent" />
        <h2 className="text-base font-semibold text-white">Software</h2>
        <div className="flex flex-wrap gap-1.5">
          {counts.map(([state, count]) => <Pill key={state} tone={STATES[state].tone} size="xs">{count} {STATES[state].label.toLowerCase()}</Pill>)}
          {actionable > 0 && <Pill tone="accent" size="xs" title={`${safeUpdates.length} software, ${brewActivity.outdated} Homebrew`}>{actionable} actionable</Pill>}
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          {safeUpdates.length >= 2 && (
            <button type="button" onClick={runSafeBatch} disabled={locked || refreshing}
              className="port-btn port-btn-tint min-h-[36px] gap-1.5 rounded px-3 text-xs disabled:opacity-50">
              <ArrowUpCircle size={13} /> Update all safe
            </button>
          )}
          <button
            type="button"
            onClick={refresh}
            disabled={refreshing || brewActivity.checking || locked}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded border border-port-border px-3 text-xs text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
          >
            <RefreshCw size={13} className={refreshing || brewActivity.checking ? 'animate-spin' : undefined} /> Check now
          </button>
        </div>
      </div>
      {safeUpdates.length >= 2 && restartingUpdates.length > 0 && (
        <p className="text-xs text-gray-400">Update all safe skips {restartingUpdates.map((row) => row.name).join(', ')} because those updates restart PortOS.</p>
      )}
      {batch && (
        <p className="flex flex-wrap items-center gap-2 rounded border border-port-accent/30 bg-port-accent/10 px-3 py-2 text-xs text-port-accent">
          <span aria-hidden="true"><BrailleSpinner /></span>
          <span role="status">{batch.stopping ? `Stopping after ${batch.name} finishes…` : `Updating ${batch.index} of ${batch.total}: ${batch.name}…`}</span>
          <button type="button" onClick={cancelBatch} disabled={batch.stopping} className="min-h-[32px] rounded border border-port-accent/40 px-2 text-gray-200 hover:text-white disabled:opacity-50">Cancel</button>
        </p>
      )}
      {restarting && <p className="rounded border border-port-warning/30 bg-port-warning/10 px-3 py-2 text-xs text-port-warning">Updating. PortOS restarts to finish and this page reloads when it is back.</p>}

      <SoftwareAutoMaintenancePanel />

      <div className="flex flex-col gap-4 @6xl/software:flex-row @6xl/software:items-start">
        <div className="@container/inventory min-w-0 flex-1 space-y-4">
          <div className="gap-4 @2xl/inventory:columns-2 @[90rem]/inventory:columns-3">
            {groups.length === 0 && query && <p className="text-xs text-gray-400">No matching software.</p>}
            {groups.map(({ group, rows }) => (
              <section key={group} className="@container/group mb-4 break-inside-avoid overflow-hidden rounded-lg border border-port-border bg-port-card last:mb-0">
                <h3 className="border-b border-port-border px-3 py-2 text-xs font-medium uppercase tracking-wide text-gray-400">{group}</h3>
                <ul className="divide-y divide-port-border/60">
                  {rows.map((row) => (
                    <SoftwareRow
                      key={row.id}
                      row={row}
                      pending={pending ?? backgroundJob?.id ?? null}
                      locked={locked || backgroundJob !== null}
                      lines={rowJobLines(row, liveLines[row.id])}
                      progress={progress?.id === row.id ? progress.message : null}
                      busyPrompt={busyPrompt?.id === row.id ? busyPrompt.message : null}
                      onAction={runAction}
                      onDismissBusy={() => setBusyPrompt(null)}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
            {hiddenCount > 0 || showAll
              ? <button type="button" onClick={toggleAll} aria-expanded={showAll} className="min-h-[36px] text-port-accent hover:text-white">{showAll ? 'Hide not installed' : `Show ${hiddenCount} not installed`}</button>
              : <span />}
            {showAll && (
              <input id="software-filter" value={filter} onChange={(event) => setFilter(event.target.value)}
                aria-label="Filter software" placeholder="Filter"
                className="min-h-[36px] w-40 rounded border border-port-border bg-transparent px-2 text-xs text-white" />
            )}
            {data?.checkedAt && <span>Checked {formatDateTime(data.checkedAt)}</span>}
          </div>
        </div>

        <HomebrewUpgrades className="@6xl/software:w-[28rem] @6xl/software:shrink-0 @[100rem]/software:w-[34rem]" refreshNonce={brewNonce} onActivity={onBrewActivity} />
      </div>
      <details className="rounded-lg border border-port-border bg-port-card">
        <summary className="cursor-pointer px-3 py-2 text-xs font-medium uppercase tracking-wide text-gray-400">Recent activity</summary>
        {historyError && <p role="status" className="px-3 pb-2 text-xs text-port-error">Recent activity could not be read.</p>}
        {history === null && !historyError ? null
          : history?.length
            ? (
              <ul className="divide-y divide-port-border/60">
                {history.map((run, index) => (
                  <li key={`${run.at}-${index}`} className="space-y-1 px-3 py-2 text-xs">
                    <p className="text-gray-300">{formatDateTime(run.at)} · {run.component || run.packages?.join(', ') || run.area} · {run.kind}</p>
                    {(run.before || run.after) && <p className="font-mono text-gray-400">{run.before || '—'} → {run.after || '—'}</p>}
                    {run.error && <p role="status" className="text-port-error break-words">{run.error}</p>}
                    {run.note && <p role="status" className="text-port-warning break-words">{run.note}</p>}
                  </li>
                ))}
              </ul>
            )
            : !historyError && <p className="px-3 pb-3 text-xs text-gray-500">No software maintenance runs yet.</p>}
      </details>
    </div>
  );
}
