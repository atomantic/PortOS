import { useEffect, useId, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Workflow, RefreshCw, ExternalLink, Plus, Clock } from '../icons';
import { formatDateTime } from '../../lib/formatters.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import useMounted from '../../hooks/useMounted.js';
import { getStitchBrowser, discoverStitchBrowserLoops, discoverStitchBrowserRoster, saveStitchBrowserLoop, runStitchBrowserLoop } from '../../services/apiStitchBrowser.js';
import Pill from '../ui/Pill';
import ListLoadError from '../ui/ListLoadError';
import { SkeletonCard } from '../ui/Skeleton';

const STITCH_URL = 'https://stitch.google.com/';
const STITCH_EVENTS = ['stitch-browser:changed', 'browser:changed'];
const EMPTY_LOOP = { workspaceSlug: '', workspaceId: '', loopId: '', loopName: '', enabled: false, dryRun: true, intervalMinutes: 120 };
const FIELD = 'w-full min-w-0 rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text focus:border-port-accent focus:outline-hidden disabled:opacity-60';
const CARD = 'min-w-0 rounded-lg border border-port-border bg-port-card p-4 space-y-3';
const OUTCOMES = {
  'dry-run': ['Dry run', 'accent'], started: ['Started', 'success'], held: ['Held', 'warning'],
  error: ['Error', 'error'], uncertain: ['Uncertain', 'warning'], 'no-candidate': ['No candidate', 'muted'],
};
const MODES = {
  CREATE_SUGGESTIONS: 'Suggestions', CREATE_ASSETS: 'Assets', SUBMIT_ASSETS: 'Submit assets',
};

const loopKey = (entry) => `${entry.appId}:${entry.loopId}`;
const appPath = (appId) => `/apps/${encodeURIComponent(appId)}/stitch`;
const isRunning = (state, entry) => state.running.some(run => run.appId === entry.appId && run.loopId === entry.loopId);
const readStatus = ({ signal }) => getStitchBrowser({ silent: true, signal });
const savedConfig = (entry) => ({
  workspaceSlug: entry.workspaceSlug, workspaceId: entry.workspaceId, loopId: entry.loopId,
  loopName: entry.loopName, enabled: entry.enabled === true, dryRun: entry.dryRun !== false,
  intervalMinutes: entry.intervalMinutes,
});
const validInterval = (value) => Number.isInteger(Number(value)) && Number(value) >= 60 && Number(value) <= 1440;
const validIdentity = (values) => [values.workspaceSlug, values.workspaceId, values.loopId, values.loopName].every(value => typeof value === 'string' && value.trim());
function toPayload(values) {
  return {
    workspaceSlug: values.workspaceSlug.trim(), workspaceId: values.workspaceId.trim(), loopName: values.loopName.trim(),
    enabled: values.enabled, dryRun: values.dryRun, intervalMinutes: Number(values.intervalMinutes),
  };
}

function Outcome({ result }) {
  if (!result) return <Pill>Not checked yet</Pill>;
  const [label, tone] = OUTCOMES[result.outcome] ?? [result.outcome || 'Unknown', 'muted'];
  return <Pill tone={tone}>{label}</Pill>;
}

function Health({ state, onRefresh, stale, busy }) {
  const signedIn = state.cli?.signedIn;
  const runtimeReady = state.cli?.runtimeReady;
  return (
    <section className={CARD} aria-label="Stitch connection and health">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-port-text flex items-center gap-2"><Workflow size={18} className="text-port-accent shrink-0" /> Stitch automation</h2>
          <p className="text-sm text-port-text-muted mt-1">Manage Google Stitch loops for this PortOS instance. Each loop is individually opt-in; dry runs never start work. Enable each loop on only one PortOS installation: authorization and pending attempts are local, not coordinated between machines.</p>
        </div>
        <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={onRefresh}>
          <RefreshCw size={14} aria-hidden="true" /> Refresh status
        </button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-2">
        <div className="rounded-lg border border-port-border p-3 space-y-1">
          <h3 className="text-sm font-medium text-port-text">Instance feature</h3>
          <Pill tone={state.featureEnabled ? 'success' : 'warning'}>{state.featureEnabled ? 'Enabled' : 'Off'}</Pill>
          <p className="text-xs text-port-text-muted"><Link to="/settings/features" className="text-port-accent hover:underline">Settings → Features</Link></p>
        </div>
        <div className="rounded-lg border border-port-border p-3 space-y-1">
          <h3 className="text-sm font-medium text-port-text">Managed browser</h3>
          <Pill tone={state.browser.connected ? 'success' : 'warning'}>{state.browser.connected ? 'Connected' : 'Disconnected'}</Pill>
          <p className="text-xs text-port-text-muted"><Link to="/browser" className="text-port-accent hover:underline">Open Browser</Link> to connect and sign in to Stitch. A connection alone does not verify sign-in.</p>
        </div>
        <div className="rounded-lg border border-port-border p-3 space-y-1">
          <h3 className="text-sm font-medium text-port-text">Stitch CLI</h3>
          <Pill tone={signedIn === true ? 'success' : 'warning'}>{signedIn === true ? 'Credential configured' : signedIn === false ? 'No credential configured' : 'Unknown'}</Pill>
          <p className="text-xs text-port-text-muted">{runtimeReady === true ? 'Runtime ready. ' : runtimeReady === false ? 'Runtime unavailable. ' : ''}<Link to="/settings/features" className="text-port-accent hover:underline">Stitch setup</Link> contains Google sign-in and credential setup. A configured credential is not proof of reachability; discovery and runs verify access.</p>
        </div>
      </div>
      <p className="text-xs text-port-text-muted">Stitch browser actions are scoped to the configured repository and exact loop. An active or unverified native loop is held rather than started again.{' '}
        <a href={STITCH_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-port-accent hover:underline">Open Google Stitch <ExternalLink size={12} aria-hidden="true" /></a>
      </p>
      {stale && <p role="alert" className="text-sm text-port-warning">Showing the last loaded status. Refresh before changing settings or running a loop.</p>}
    </section>
  );
}

function History({ entry }) {
  const history = Array.isArray(entry.history) ? entry.history : [];
  return (
    <details className="border-t border-port-border pt-3">
      <summary className="cursor-pointer text-sm font-medium text-port-text-muted hover:text-port-text">Recent activity ({history.length})</summary>
      {!history.length ? <p className="text-xs text-port-text-muted mt-2">No attempts yet. Run a dry check to verify this loop.</p> : (
        <ol className="divide-y divide-port-border mt-2">
          {history.map((item, index) => <li key={`${item.at}:${index}`} className="py-2 min-w-0 space-y-1">
            <div className="flex items-center flex-wrap gap-2">
              <Outcome result={item} />
              <time dateTime={item.at} className="text-xs text-port-text-muted">{formatDateTime(item.at)}</time>
              {item.itemId && <span className="text-xs text-port-text-muted break-all">Item {item.itemId}</span>}
            </div>
            <p className="text-sm text-port-text break-words">{item.message}</p>
          </li>)}
        </ol>
      )}
    </details>
  );
}

function LoopCard({ entry, observation, state, disabled, busy, onSave, onRun }) {
  const id = useId();
  const saved = savedConfig(entry);
  const fingerprint = JSON.stringify(saved);
  const [draft, setDraft] = useState(null);
  const [confirmLive, setConfirmLive] = useState(false);
  const values = draft?.values ?? saved;
  const dirty = JSON.stringify(values) !== fingerprint;
  const changedElsewhere = draft !== null && draft.base !== fingerprint;
  const running = isRunning(state, entry);
  const busyRun = state.running.length > 0 || busy;
  const runBlocked = disabled || !state.featureEnabled || !state.browser.connected || state.cli?.signedIn !== true || state.cli?.runtimeReady !== true || busyRun || dirty || changedElsewhere;
  const allowLive = saved.enabled && !saved.dryRun && !observation?.held && (entry.nativeMode == null || entry.nativeMode === 'CREATE_SUGGESTIONS');
  const change = (key, value) => {
    setConfirmLive(false);
    setDraft(current => ({ base: current?.base ?? fingerprint, values: { ...(current?.values ?? saved), [key]: value } }));
  };
  const save = async (event) => {
    event.preventDefault();
    if (!dirty || changedElsewhere || disabled || busy || !validInterval(values.intervalMinutes) || !validIdentity(values)) return;
    if (await onSave(entry.loopId, toPayload(values))) setDraft(null);
  };
  const blockedReason = dirty || changedElsewhere ? 'Save or reset edits before running.'
    : !state.featureEnabled ? 'Enable Stitch in Settings → Features to run.'
      : !state.browser.connected ? 'Connect the managed browser and sign in to Stitch.'
        : state.cli?.signedIn !== true || state.cli?.runtimeReady !== true ? 'Set up the Stitch CLI runtime and credential first.'
          : busyRun ? 'A Stitch operation is already running.' : null;
  return (
    <article className={CARD} aria-label={`Loop ${entry.loopName}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-semibold text-port-text break-words">{entry.loopName}</h3>
          <p className="text-xs text-port-text-muted break-all">{entry.repository || entry.repoSlug} · {entry.workspaceSlug}</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Pill tone={saved.enabled ? 'success' : 'muted'}>{saved.enabled ? 'Scheduled' : 'Schedule off'}</Pill>
          <Pill tone={saved.dryRun ? 'accent' : 'warning'}>{saved.dryRun ? 'Dry run' : 'Live mode'}</Pill>
          {running && <Pill tone="accent">Running</Pill>}
        </div>
      </div>
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2 text-xs text-port-text-muted">
        <div className="min-w-0"><dt>Workspace ID</dt><dd className="text-port-text break-all">{entry.workspaceId}</dd></div>
        <div className="min-w-0"><dt>Loop ID</dt><dd className="text-port-text break-all">{entry.loopId}</dd></div>
        <div className="min-w-0"><dt>Native mode</dt><dd className="text-port-text break-words">{MODES[entry.nativeMode] ?? 'Not verified yet'}{observation?.at && <span className="block text-port-text-muted">{observation.source} · {formatDateTime(observation.at)}</span>}</dd></div>
      </dl>
      {running && <p className="text-xs text-port-text-muted">You can disable scheduled checks and save to stop further Starts; an already dispatched Start cannot be undone here.</p>}
      <form onSubmit={save} className="space-y-3">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3">
          <div className="min-w-0">
            <label htmlFor={`${id}-name`} className="block mb-1 text-sm text-port-text-muted">Loop name</label>
            <input id={`${id}-name`} className={FIELD} value={values.loopName} onChange={(event) => change('loopName', event.target.value)} disabled={disabled || busy} required />
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-interval`} className="block mb-1 text-sm text-port-text-muted">Interval (minutes)</label>
            <input id={`${id}-interval`} className={FIELD} type="number" min={60} max={1440} step={1} value={values.intervalMinutes} onChange={(event) => change('intervalMinutes', event.target.value)} disabled={disabled || busy} required />
          </div>
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <label className="flex items-center gap-2 text-sm text-port-text">
            <input type="checkbox" checked={values.enabled} onChange={(event) => change('enabled', event.target.checked)} disabled={disabled || busy} /> Enable scheduled checks
          </label>
          <label className="flex items-center gap-2 text-sm text-port-text">
            <input type="checkbox" checked={values.dryRun} onChange={(event) => change('dryRun', event.target.checked)} disabled={disabled || busy} /> Dry run only
          </label>
        </div>
        {!values.dryRun && <p className="text-xs text-port-warning">Live mode can start every verified pending recommended item when the saved schedule is enabled. Only turn this on for a loop you intend to automate.</p>}
        {changedElsewhere && <p role="alert" className="text-sm text-port-warning">Settings changed elsewhere. Reset edits to use the latest saved settings.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className="port-btn port-btn-primary" disabled={disabled || busy || !dirty || changedElsewhere || !validInterval(values.intervalMinutes) || !validIdentity(values)}>Save settings</button>
          {dirty && <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => { setDraft(null); setConfirmLive(false); }}>Reset edits</button>}
        </div>
      </form>
      <div className="border-t border-port-border pt-3 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Outcome result={entry.lastResult} />
          {entry.lastAttemptAt && <span className="text-xs text-port-text-muted">Last attempt {formatDateTime(entry.lastAttemptAt)}</span>}
        </div>
        {entry.lastResult?.message && <p className="text-sm text-port-text break-words">{entry.lastResult.message}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="port-btn port-btn-secondary" disabled={runBlocked} onClick={() => onRun(entry.loopId, true)}>Run dry check</button>
          {allowLive && !confirmLive && <button type="button" className="port-btn port-btn-secondary" disabled={runBlocked} onClick={() => setConfirmLive(true)}>Run live</button>}
          {allowLive && confirmLive && <>
            <span className="text-sm text-port-warning">Start all currently verified pending recommended items for this loop? Stops on an uncertain outcome.</span>
            <button type="button" className="port-btn port-btn-primary" disabled={runBlocked} onClick={() => { setConfirmLive(false); onRun(entry.loopId, false); }}>Start pending recommendations</button>
            <button type="button" className="port-btn port-btn-secondary" onClick={() => setConfirmLive(false)}>Cancel</button>
          </>}
        </div>
        {allowLive && entry.nativeMode == null && <p className="text-xs text-port-text-muted">Native mode is not yet verified. A dry check is recommended; Start also verifies mode before taking action.</p>}
        {blockedReason && <p className="text-xs text-port-text-muted">{blockedReason}</p>}
        {observation?.held && (entry.nativeMode == null || observation.stale) ? <p className="text-xs text-port-warning">Native mode discovery is unverified or stale. Refresh or run a dry check before starting.</p> : entry.nativeMode && entry.nativeMode !== 'CREATE_SUGGESTIONS' ? <p className="text-xs text-port-warning">Native automation is active. Browser Start is held until native mode returns to suggestions.</p> : !allowLive && <p className="text-xs text-port-text-muted">To run live, save an enabled schedule with dry-run mode off.</p>}
      </div>
      <History entry={entry} />
    </article>
  );
}

const discoveryAvailable = state => state.featureEnabled && state.cli?.signedIn === true && state.cli?.runtimeReady === true;

// Read once on entry/readiness and on explicit refresh, not on local schedule events.
function useLoopDiscovery(state, appId) {
  const enabled = discoveryAvailable(state);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState({ data: null, error: null, loading: false });
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const controller = new AbortController();
    setResult(previous => ({ ...previous, loading: true, error: null }));
    const options = { silent: true, signal: controller.signal };
    const read = appId ? discoverStitchBrowserLoops(appId, options) : discoverStitchBrowserRoster(options);
    read.then(data => {
      if (!disposed) setResult({ data, error: null, loading: false });
    }).catch(error => {
      if (!disposed) setResult(previous => ({ ...previous, error, loading: false }));
    });
    return () => { disposed = true; controller.abort(); };
  }, [enabled, appId, revision]);
  return { ...result, loading: enabled && result.loading, refresh: () => setRevision(value => value + 1) };
}

function DiscoveryStatus({ state, discovery }) {
  return <>
    <button type="button" className="port-btn port-btn-secondary" disabled={!discoveryAvailable(state) || discovery.loading} onClick={discovery.refresh}>
      <RefreshCw size={14} aria-hidden="true" />{discovery.loading ? 'Finding loops…' : 'Refresh discovered loops'}
    </button>
    {discovery.loading && <p role="status" className="text-xs text-port-text-muted">Reading existing Stitch workspaces and loops…</p>}
    {!state.featureEnabled ? <p className="text-xs text-port-text-muted">Enable Stitch in <Link to="/settings/features" className="text-port-accent hover:underline">Settings → Features</Link> to discover loops.</p> : !discoveryAvailable(state) && <p className="text-xs text-port-text-muted">Set up the Stitch CLI runtime and credential to discover loops.</p>}
    {!discoveryAvailable(state) && discovery.data && <p className="text-xs text-port-text-muted">Showing the last loaded discovery.</p>}
    {discovery.error && <p role="alert" className="text-sm text-port-error">{discovery.error.message || 'Unable to discover Stitch loops.'}{discovery.data && ' Showing the last loaded discovery.'}</p>}
  </>;
}

// A completed check can observe remote mode after an earlier page discovery.
// Compare server timestamps, never client clock or response arrival order.
const modeObservation = (entry, workspace, loop, stale) => {
  const checkAt = entry?.lastResult?.at;
  const observedAt = workspace?.observedAt;
  if (!loop || (Number.isFinite(Date.parse(checkAt)) && (!Number.isFinite(Date.parse(observedAt))
    || Date.parse(checkAt) >= Date.parse(observedAt)))) {
    // A held check can fail before mode is read, leaving the old saved
    // Suggestions value unchanged. Without a verified mode receipt, do not
    // represent that as fresh Start readiness; known native-active stays held.
    const unverified = ['error', 'uncertain'].includes(entry?.lastResult?.outcome)
      || (entry?.lastResult?.outcome === 'held' && (!entry.nativeMode || entry.nativeMode === 'CREATE_SUGGESTIONS'));
    return { mode: unverified ? null : entry?.nativeMode, at: checkAt, source: 'Last check',
      held: unverified || entry?.nativeMode === null && Boolean(checkAt) };
  }
  return { mode: loop.nativeMode, at: observedAt, source: stale ? 'Last loaded discovery' : 'Discovery',
    held: stale || loop.nativeMode == null, stale };
};

function AddLoop({ state, discovery, entries, disabled, busy, onSave }) {
  const id = useId();
  const [values, setValues] = useState(EMPTY_LOOP);
  const [open, setOpen] = useState(false);
  const { data: workspaces, loading: discovering } = discovery;
  const [workspaceUrl, setWorkspaceUrl] = useState('');
  const workspace = workspaces?.find(item => item.workspaceId === values.workspaceId);
  const loop = workspace?.loops.find(item => item.loopId === values.loopId);
  const existingIds = new Set(entries.map(entry => entry.loopId));
  const duplicate = existingIds.has(values.loopId);
  const registered = (workspace, loop) => entries.some(entry => entry.workspaceId === workspace.workspaceId
    && entry.loopId === loop.loopId && entry.repository?.toLowerCase() === workspace.repository?.toLowerCase());
  const locked = disabled || busy || discovering || !!discovery.error || !discoveryAvailable(state);
  const reset = () => { setValues(EMPTY_LOOP); setWorkspaceUrl(''); };
  const chooseWorkspace = event => {
    const selected = workspaces.find(item => item.workspaceId === event.target.value);
    setWorkspaceUrl('');
    setValues({ ...EMPTY_LOOP, workspaceId: selected?.workspaceId ?? '', workspaceSlug: selected?.workspaceSlug ?? '' });
  };
  const chooseLoop = event => {
    const selected = workspace?.loops.find(item => item.loopId === event.target.value);
    setValues(current => ({ ...current, loopId: selected?.loopId ?? '', loopName: selected?.loopName ?? '' }));
  };
  const changeWorkspaceUrl = event => {
    const value = event.target.value;
    setWorkspaceUrl(value);
    let slug = '';
    try {
      const url = new URL(value.trim());
      const segments = url.pathname.slice(1).split('/');
      if (url.origin === 'https://stitch.google.com' && !url.username && !url.password && !url.search && !url.hash
        && segments.length === 4 && segments[0] === 'loop' && segments[3] === 'loops'
        && segments[2] === workspace.repoSlug && /^[a-zA-Z0-9_-]+$/.test(segments[1])) slug = segments[1];
    } catch { /* An incomplete or unrelated URL never identifies a workspace. */ }
    setValues(current => ({ ...current, workspaceSlug: slug }));
  };
  const add = async event => {
    event.preventDefault();
    if (locked || duplicate || !loop || values.loopName !== loop.loopName || !validIdentity(values)) return;
    if (await onSave(values.loopId, toPayload(values))) {
      reset();
      setOpen(false);
    }
  };
  return (
    <section className={CARD}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0"><h3 className="text-sm font-semibold text-port-text">Discovered Stitch loops</h3><p className="text-xs text-port-text-muted">Discover existing loops for this repository. Registration does not create or start work on Google.</p></div>
        {!open && <button type="button" className="port-btn port-btn-primary" onClick={() => setOpen(true)} disabled={disabled || busy}><Plus size={15} aria-hidden="true" /> Add loop</button>}
      </div>
      <DiscoveryStatus state={state} discovery={discovery} />
      {workspaces?.length === 0 && <p className="text-sm text-port-text-muted">No matching workspaces found for this repository.</p>}
      {!open && workspaces?.map(workspace => <div key={workspace.workspaceId} className="space-y-1">
        <h4 className="text-xs font-medium text-port-text-muted">{workspace.label}</h4>
        {workspace.loops.length === 0 && <p className="text-xs text-port-text-muted">No loops in this workspace.</p>}
        {workspace.loops.length > 0 && workspace.loops.every(loop => registered(workspace, loop)) && <p className="text-xs text-port-text-muted">All discovered loops are registered above.</p>}
        <ul className="divide-y divide-port-border">{workspace.loops.filter(loop => !registered(workspace, loop)).map(loop => <li key={loop.loopId} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <div className="min-w-0"><p className="text-sm text-port-text break-words">{loop.loopName}</p><p className="text-xs text-port-text-muted">Native: {MODES[loop.nativeMode] ?? 'Unverified'}</p></div>
          {existingIds.has(loop.loopId) ? <Pill tone="warning">Conflicting saved loop ID</Pill> : <div className="flex flex-wrap items-center gap-1.5"><Pill>Not registered</Pill>{loop.nativeMode !== 'CREATE_SUGGESTIONS' && <Pill tone="warning">Browser Start held</Pill>}<button type="button" className="port-btn port-btn-secondary" disabled={locked} onClick={() => {
            setValues({ ...EMPTY_LOOP, workspaceId: workspace.workspaceId, workspaceSlug: workspace.workspaceSlug ?? '', loopId: loop.loopId, loopName: loop.loopName });
            setWorkspaceUrl(''); setOpen(true);
          }}>Configure loop</button></div>}
        </li>)}</ul>
      </div>)}
      {open && <form onSubmit={add} className="space-y-3">
        {workspaces?.length > 0 && <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-3">
          <div className="min-w-0"><label htmlFor={`${id}-workspace`} className="block mb-1 text-sm text-port-text-muted">Workspace</label><select id={`${id}-workspace`} className={FIELD} value={values.workspaceId} required disabled={locked} onChange={chooseWorkspace}>
            <option value="">Choose a workspace</option>
            {workspaces.map(item => <option key={item.workspaceId} value={item.workspaceId}>{item.label} · {item.repository}</option>)}
          </select></div>
          {workspace && <div className="min-w-0"><label htmlFor={`${id}-loop`} className="block mb-1 text-sm text-port-text-muted">Loop</label><select id={`${id}-loop`} className={FIELD} value={values.loopId} required disabled={locked} onChange={chooseLoop}>
            <option value="">{workspace.loops.length ? 'Choose a loop' : 'No loops in this workspace'}</option>
            {workspace.loops.map(item => <option key={item.loopId} value={item.loopId} disabled={existingIds.has(item.loopId)}>{item.loopName}{existingIds.has(item.loopId) ? ' (registered)' : ''}</option>)}
          </select></div>}
          {workspace && !workspace.workspaceSlug && <div className="min-w-0"><label htmlFor={`${id}-slug`} className="block mb-1 text-sm text-port-text-muted">Stitch repository URL</label><input id={`${id}-slug`} className={FIELD} type="url" required autoComplete="off" spellCheck={false} value={workspaceUrl} disabled={locked} aria-invalid={Boolean(workspaceUrl && !values.workspaceSlug)} onChange={changeWorkspaceUrl} placeholder={`https://stitch.google.com/loop/workspace/${workspace.repoSlug}/loops`} /><p className="mt-1 text-xs text-port-text-muted">Paste the Loops page URL for this repository from Google Stitch. Only the matching official URL is accepted.</p></div>}
        </div>}
        {loop && <p className="text-xs text-port-text-muted">Native mode: {MODES[loop.nativeMode] ?? 'Not verified yet'}. Browser automation will not start work when native automation is active.</p>}
        {duplicate && <p role="alert" className="text-sm text-port-warning">This loop is already registered. Edit its saved settings above.</p>}
        <p className="text-xs text-port-text-muted">Saved with schedule off, dry-run only, and a 120-minute interval.</p>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className="port-btn port-btn-primary" disabled={locked || duplicate || !loop || values.loopName !== loop.loopName || !validIdentity(values)}>Register loop</button>
          <button type="button" className="port-btn port-btn-secondary" disabled={busy || discovering} onClick={() => { setOpen(false); reset(); }}>Cancel</button>
        </div>
      </form>}
    </section>
  );
}

function GlobalOverview({ state, apps, appsLoaded, appsError, onRefreshApps }) {
  const discovery = useLoopDiscovery(state);
  const workspaces = discovery.data;
  const discoveredCount = workspaces?.reduce((total, workspace) => total + (workspace.loops?.length ?? 0), 0);
  const incomplete = workspaces?.filter(workspace => workspace.loops === null).length ?? 0;
  const findEntry = (workspace, loop) => state.entries.find(entry => entry.workspaceId === workspace.workspaceId
    && entry.loopId === loop.loopId && workspace.apps?.some(app => app.appId === entry.appId && app.repository.toLowerCase() === entry.repository?.toLowerCase()));
  const unmatchedEntries = state.entries.filter(entry => !workspaces?.some(workspace => workspace.loops?.some(loop => findEntry(workspace, loop) === entry)));

  const appNames = new Map(apps.map(app => [app.id, app.name]));
  const configured = state.entries.filter(entry => entry.enabled);
  const history = state.entries.flatMap(entry => (entry.history ?? []).map(item => ({ entry, item })))
    .sort((a, b) => String(b.item.at).localeCompare(String(a.item.at))).slice(0, 20);
  return <>
    <section className={CARD} aria-label="Managed apps and configured Stitch loops">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-port-text">Existing Stitch loops</h2>
        <div className="flex flex-wrap gap-1.5">{discoveredCount != null && <Pill>{incomplete > 0 && discoveredCount === 0 ? 'Discovery incomplete' : `${discoveredCount} discovered${incomplete > 0 ? ' (partial)' : ''}`}</Pill>}<Pill>{state.entries.length} configured</Pill><Pill tone="success">{configured.length} scheduled</Pill><Pill>{state.running.length} running</Pill></div>
      </div>
      <DiscoveryStatus state={state} discovery={discovery} />
      <p className="text-xs text-port-text-muted">Discovery is read-only. Register a loop only if you want PortOS to automate it.</p>
      {workspaces?.length === 0 && <p className="text-sm text-port-text-muted">No Stitch workspaces found for this credential.</p>}
      {incomplete > 0 && <p role="alert" className="text-sm text-port-warning">{incomplete} workspace(s) could not be fully read. Refresh discovery to retry.</p>}
      {workspaces && [true, false].map(managed => {
        const group = workspaces.filter(workspace => !!workspace.apps?.length === managed);
        return group.length > 0 && <div key={String(managed)} className="space-y-2">
          <h3 className="text-sm font-medium text-port-text">{managed ? 'Managed workspaces' : 'Other Stitch workspaces'}</h3>
          {group.map(workspace => <div key={workspace.workspaceId} className="rounded-lg border border-port-border p-3 space-y-2">
        <div className="flex flex-wrap justify-between items-start gap-2">
          <div className="min-w-0"><h3 className="font-medium text-port-text break-words">{workspace.label}</h3>
            <p className="text-xs text-port-text-muted break-words">{workspace.repositories?.join(', ') || workspace.repository || 'No verified repository binding'}</p>
          </div>
          {workspace.apps?.length === 1 ? <Link to={appPath(workspace.apps[0].appId)} className="text-sm text-port-accent hover:underline">Configure {workspace.apps[0].appName}</Link>
            : <Pill tone="warning">{workspace.apps?.length > 1 ? 'Multiple matching managed apps' : workspace.error && !workspace.repository ? 'Repository not verified' : 'Not managed on this instance'}</Pill>}
        </div>
        {workspace.error && <p role="alert" className="text-sm text-port-error">{workspace.error}</p>}
        {workspace.loops?.length === 0 && <p className="text-sm text-port-text-muted">No loops in this workspace.</p>}
        <ul className="divide-y divide-port-border">{workspace.loops?.map(loop => {
          const entry = findEntry(workspace, loop);
          const observation = modeObservation(entry, workspace, loop, !!discovery.error || discovery.loading || !discoveryAvailable(state));
          return <li key={loop.loopId} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="min-w-0 flex-1 basis-48">
              <p className="text-sm text-port-text break-words">{loop.loopName}</p>
              {entry?.lastResult?.message && <p className="text-xs text-port-text-muted break-words">{entry.lastResult.message}</p>}
              {workspace.apps?.map(app => <Link key={app.appId} to={appPath(app.appId)} className="text-xs text-port-accent hover:underline mr-2">{app.appName} settings</Link>)}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Pill tone={observation.mode === 'CREATE_SUGGESTIONS' && !observation.held ? 'muted' : 'warning'}>Native: {MODES[observation.mode] ?? 'Unverified'}</Pill>{observation.at && <span className="text-xs text-port-text-muted">{observation.source} · {formatDateTime(observation.at)}</span>}
              {entry ? <>
                <Pill>{entry.enabled ? `Scheduled · ${entry.intervalMinutes} min` : 'Schedule off'}</Pill>
                <Pill tone={entry.dryRun ? 'accent' : 'warning'}>{entry.dryRun ? 'Dry run' : 'Live mode'}</Pill>
                {isRunning(state, entry) && <Pill tone="accent">Running</Pill>}
                <Outcome result={entry.lastResult} />
              </> : <Pill>Not registered</Pill>}
              {(observation.mode !== 'CREATE_SUGGESTIONS' || observation.held || !state.featureEnabled || !state.browser.connected || !discoveryAvailable(state) || entry?.lastStart?.state === 'pending') && <Pill tone="warning">Browser Start held</Pill>}
            </div>
          </li>;
        })}</ul>
      </div>)}
        </div>;
      })}
      {unmatchedEntries.length > 0 && <h3 className="text-sm font-medium text-port-text">Saved loops{workspaces ? ' not in current discovery' : ''}</h3>}
      {unmatchedEntries.length > 0 ? <ul className="divide-y divide-port-border">{unmatchedEntries.map(entry => <li key={loopKey(entry)} className="flex flex-wrap items-start justify-between gap-2 py-3">
        <div className="min-w-0 flex-1 basis-48 space-y-1">
          <Link to={appPath(entry.appId)} className="font-medium text-port-accent hover:underline break-words">{appNames.get(entry.appId) || entry.appId}</Link>
          <p className="text-sm text-port-text break-words">{entry.loopName}</p>
          <p className="text-xs text-port-text-muted break-all">{entry.repository || entry.repoSlug} · {entry.workspaceSlug}</p>
          {entry.lastResult?.message && <p className="text-xs text-port-text-muted break-words">{entry.lastResult.message}</p>}
        </div>
        <div className="flex flex-wrap gap-1.5 items-center">
          {isRunning(state, entry) && <Pill tone="accent">Running</Pill>}
          <Pill>{entry.enabled ? `Scheduled · ${entry.intervalMinutes} min` : 'Schedule off'}</Pill>
          <Pill tone={entry.dryRun ? 'accent' : 'warning'}>{entry.dryRun ? 'Dry run' : 'Live mode'}</Pill>
          <Pill tone={entry.nativeMode === 'CREATE_SUGGESTIONS' ? 'muted' : 'warning'}>Native: {MODES[entry.nativeMode] ?? 'Unverified'}</Pill>
          {entry.lastResult?.at && <span className="text-xs text-port-text-muted">Last check · {formatDateTime(entry.lastResult.at)}</span>}
          <Outcome result={entry.lastResult} />
        </div>
      </li>)}</ul> : null}
      <h3 className="text-sm font-medium text-port-text">Configure an app</h3>
      {appsError && <ListLoadError what="managed apps" error={appsError} onRetry={onRefreshApps} />}
      {!appsLoaded && !appsError && <p className="text-xs text-port-text-muted">Loading managed apps…</p>}
      {appsLoaded && apps.length > 0 && <div className="flex flex-wrap gap-2">{apps.map(app => <Link key={app.id} to={appPath(app.id)} className="port-btn port-btn-secondary min-w-0 max-w-full break-words">{app.name}</Link>)}</div>}
      {appsLoaded && apps.length === 0 && !appsError && <p className="text-xs text-port-text-muted">No managed apps found.</p>}
    </section>
    <section className={CARD} aria-label="Recent Stitch activity">
      <h2 className="font-semibold text-port-text flex items-center gap-2"><Clock size={16} className="text-port-text-muted" /> Recent activity</h2>
      {history.length === 0 ? <p className="text-sm text-port-text-muted">No attempts yet.</p> : <ol className="divide-y divide-port-border">{history.map(({ entry, item }, index) => <li key={`${loopKey(entry)}:${item.at}:${index}`} className="space-y-1 py-2 min-w-0">
        <div className="flex flex-wrap items-center gap-2"><Outcome result={item} /><Link to={appPath(entry.appId)} className="text-sm text-port-accent hover:underline break-words">{appNames.get(entry.appId) || entry.appId}</Link><span className="text-xs text-port-text-muted break-words">{entry.loopName}</span><time dateTime={item.at} className="text-xs text-port-text-muted">{formatDateTime(item.at)}</time></div>
        <p className="text-sm text-port-text break-words">{item.message}</p>
      </li>)}</ol>}
    </section>
  </>;
}

function AppOverview({ app, state, entries, disabled, busy, onSave, onRun }) {
  const discovery = useLoopDiscovery(state, app.id);
  const findWorkspace = entry => discovery.data?.find(workspace => workspace.workspaceId === entry.workspaceId
    && workspace.repository?.toLowerCase() === entry.repository?.toLowerCase());
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold text-port-text">Loops for {app.name}</h2>
      <Link to="/apps/stitch" className="text-sm text-port-accent hover:underline">All Stitch configuration &amp; health</Link>
    </div>
    {!entries.length && <p className="text-sm text-port-text-muted">No local automation registered for this app.</p>}
    {entries.map(entry => {
      const workspace = findWorkspace(entry);
      const loop = workspace?.loops.find(loop => loop.loopId === entry.loopId);
      const observation = modeObservation(entry, workspace, loop, !!discovery.error || discovery.loading || !discoveryAvailable(state));
      return <LoopCard key={loopKey(entry)} observation={observation} entry={{ ...entry, nativeMode: observation.mode }} state={state} disabled={disabled} busy={busy} onSave={onSave} onRun={onRun} />;
    })}
    <AddLoop state={state} discovery={discovery} entries={entries} disabled={disabled} busy={busy || state.running.length > 0} onSave={onSave} />
  </>;
}

export default function StitchAutomation({ app, apps = [], appsLoaded = false, appsError, onRefreshApps }) {
  const { data: state, loading, error, refetch, updateData } = useSocketResource(readStatus, { events: STITCH_EVENTS, resourceKey: app?.id ?? null });
  const mounted = useMounted();
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(null);
  const mutate = async (action) => {
    if (busyRef.current || error || !state) return false;
    busyRef.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const next = await action();
      if (mounted.current) updateData(next, { reconcilePending: true });
      return true;
    } catch (err) {
      if (mounted.current) { setActionError(err); refetch(); }
      return false;
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  if (!state) return loading ? <SkeletonCard /> : <ListLoadError what="Stitch automation status" error={error} onRetry={refetch} />;
  const entries = state.entries.filter(entry => entry.appId === app?.id);
  const onSave = (loopId, body) => mutate(() => saveStitchBrowserLoop(app.id, loopId, body, { silent: true }));
  const onRun = (loopId, dryRun) => mutate(() => runStitchBrowserLoop(app.id, loopId, dryRun, { silent: true }));
  return <div className="space-y-4 min-w-0" aria-busy={busy || undefined}>
    <Health state={state} onRefresh={() => { setActionError(null); refetch(); }} stale={Boolean(error)} busy={busy} />
    {actionError && <p role="alert" className="rounded-lg border border-port-error/30 bg-port-error/5 p-3 text-sm text-port-error">{actionError.message || 'Stitch operation failed.'}</p>}
    {app ? <AppOverview key={app.id} app={app} state={state} entries={entries} disabled={Boolean(error)} busy={busy} onSave={onSave} onRun={onRun} /> : <GlobalOverview state={state} apps={apps} appsLoaded={appsLoaded} appsError={appsError} onRefreshApps={onRefreshApps} />}
  </div>;
}
