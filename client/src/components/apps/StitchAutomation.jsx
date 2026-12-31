import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Workflow, RefreshCw, ExternalLink, Clock } from '../icons';
import { formatDateTime } from '../../lib/formatters.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import useMounted from '../../hooks/useMounted.js';
import { getStitchBrowser, discoverStitchBrowserLoops, discoverStitchBrowserRoster, findStitchBrowserWorkspaceUrl, switchStitchBrowserNativeMode, saveStitchBrowserLoop, deleteStitchBrowserLoop, runStitchBrowserLoop, saveStitchEvaluationMode } from '../../services/apiStitchBrowser.js';
import Pill from '../ui/Pill';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import InlineStatus from '../ui/InlineStatus';
import StitchEvaluationMode, { isEvaluated } from './StitchEvaluationMode';
import ListLoadError from '../ui/ListLoadError';
import { SkeletonCard } from '../ui/Skeleton';

const STITCH_URL = 'https://stitch.google.com/';
const STITCH_LOOP_HOME = `${STITCH_URL}loop/`;
const STITCH_EVENTS = ['stitch-browser:changed', 'browser:changed'];
const DEFAULT_AUTOMATION = { enabled: false, dryRun: true, intervalMinutes: 120 };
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
const savedConfig = entry => ({ loopName: entry.loopName, enabled: entry.enabled === true, dryRun: entry.dryRun !== false, intervalMinutes: entry.intervalMinutes });
const validInterval = value => Number.isInteger(Number(value)) && Number(value) >= 60 && Number(value) <= 1440;
const sameWorkspace = (entry, workspace) => entry.workspaceId === workspace.workspaceId
  && entry.repository?.toLowerCase() === workspace.repository?.toLowerCase();
const sameLoop = (entry, workspace, loop) => sameWorkspace(entry, workspace) && entry.loopId === loop.loopId;
const validSlug = slug => typeof slug === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(slug);
const workspaceUrl = (slug, repo) => `${STITCH_URL}loop/${encodeURIComponent(slug)}/${encodeURIComponent(repo)}/loops`;
function parseWorkspaceUrl(value) {
  try {
    const url = new URL(value.trim());
    const segments = url.pathname.replace(/\/$/, '').slice(1).split('/');
    if (url.origin === 'https://stitch.google.com' && !url.username && !url.password
      && segments.length === 4 && segments[0] === 'loop' && segments[3] === 'loops'
      && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(segments[2]) && validSlug(segments[1])) {
      return { workspaceSlug: segments[1], browserRepoSlug: segments[2], url: workspaceUrl(segments[1], segments[2]) };
    }
  } catch { /* Only an official Loops URL is a candidate. */ }
  return null;
}

function AutomationPills({ entry, state, observation, evaluated, dirty = false }) {
  const scheduled = entry?.enabled === true;
  const mode = observation?.mode;
  return <div className="flex flex-wrap gap-1.5 items-center">
    <Pill tone={evaluated ? 'warning' : scheduled ? 'success' : 'muted'}>{evaluated ? 'Direct automation held · Agent evaluation' : scheduled ? `Scheduled · ${entry.intervalMinutes} min` : 'Automation off'}</Pill>
    {scheduled && !evaluated && <Pill tone={entry.dryRun ? 'accent' : 'warning'}>{entry.dryRun ? 'Dry run' : 'Live mode'}</Pill>}
    <Pill tone={mode === 'CREATE_SUGGESTIONS' && !observation.held ? 'muted' : 'warning'}>{mode === 'CREATE_ASSETS' || mode === 'SUBMIT_ASSETS' ? `Native active · ${MODES[mode]}` : `Native: ${MODES[mode] ?? 'Unverified'}`}</Pill>
    {entry && isRunning(state, entry) && <Pill tone="accent">Running</Pill>}
    {(mode !== 'CREATE_SUGGESTIONS' || observation?.held || entry?.lastStart?.state === 'pending' || !state.featureEnabled || !state.browser.connected || !discoveryAvailable(state)) && <Pill tone="warning">Browser Start held</Pill>}
    {dirty && <Pill tone="warning">Unsaved edits</Pill>}
  </div>;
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
          <p className="text-sm text-port-text-muted mt-1">Manage Google Stitch loops for this PortOS instance. Choose direct per-loop recommendations or one Chief of Staff evaluation task for each app; dry runs never start work. Enable automation on only one PortOS installation: authorization and pending attempts are local, not coordinated between machines.</p>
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
        <a href={STITCH_LOOP_HOME} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-port-accent hover:underline">Open Google Stitch <ExternalLink size={12} aria-hidden="true" /></a>
      </p>
      {state.automaticRateLimitUntil && <p role="status" className="text-sm text-port-warning">Automatic checks paused through {formatDateTime(state.automaticRateLimitUntil)} after a Stitch rate limit. Manual checks remain available; avoid repeated retries.</p>}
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

function useExpandedLoop() {
  const [expandedKey, setExpandedKey] = useState(null);
  const [dirtyKey, setDirtyKey] = useState(null);
  const [pendingToggle, setPendingToggle] = useState(null);
  const toggle = useCallback(key => {
    const nextKey = expandedKey === key ? null : key;
    if (expandedKey && dirtyKey === expandedKey) {
      setPendingToggle({ nextKey });
      return;
    }
    setPendingToggle(null);
    setExpandedKey(nextKey);
  }, [expandedKey, dirtyKey]);
  const setDirty = useCallback((key, isDirty) => {
    setDirtyKey(current => (isDirty ? key : current === key ? null : current));
    if (!isDirty) setPendingToggle(null);
  }, []);
  const confirmDiscard = useCallback(() => {
    setDirtyKey(null);
    setExpandedKey(pendingToggle?.nextKey ?? null);
    setPendingToggle(null);
  }, [pendingToggle]);
  const cancelDiscard = useCallback(() => setPendingToggle(null), []);
  const closeIfExpanded = useCallback(key => {
    setDirtyKey(current => (current === key ? null : current));
    setPendingToggle(null);
    setExpandedKey(current => (current === key ? null : current));
  }, []);
  return { expandedKey, pendingToggle, toggle, setDirty, confirmDiscard, cancelDiscard, closeIfExpanded };
}

function LoopCard({ entry, stored, remoteLoop, slug, browserRepoSlug, observation, state, disabled, newBlocked, collision, busy, pendingAction, feedback, onClearFeedback, onSave, onRun, onDelete, onSwitch, onFocusWorkspaceUrl, expanded, onToggle, confirmDiscard = false, onConfirmDiscard, onCancelDiscard, expansionKey, onDirtyChange }) {
  const id = useId();
  const evaluated = isEvaluated(state, entry.appId);
  const saved = savedConfig(entry);
  const fingerprint = JSON.stringify({ ...saved, revision: stored?.revision ?? null });
  const [draft, setDraft] = useState(null);
  const [confirmLive, setConfirmLive] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [switchVerifiedAt, setSwitchVerifiedAt] = useState(null);
  const proposed = remoteLoop ? { ...saved, loopName: remoteLoop.loopName } : saved;
  const values = draft?.values ?? proposed;
  const dirty = JSON.stringify(values) !== JSON.stringify(saved);
  const hasUnsavedEdits = draft !== null && dirty;
  const changedElsewhere = draft !== null && draft.base !== fingerprint;
  const remoteChanged = remoteLoop && values.loopName !== remoteLoop.loopName;
  const running = !!stored && isRunning(state, entry);
  const evaluationRunning = state.running.some(run => run.appId === entry.appId && run.loopId === 'evaluation');
  const pendingStart = stored?.lastStart?.state === 'pending';
  const rateLimitActive = Boolean(stored?.rateLimitUntil && Date.parse(stored.rateLimitUntil) > Date.now());
  const busyRun = state.running.length > 0 || busy;
  const isSaving = pendingAction === 'save';
  const isRunningDry = pendingAction === 'run-dry';
  const isRunningLive = pendingAction === 'run-live';
  const isSwitching = pendingAction === 'switch';
  const isDeleting = pendingAction === 'delete';
  const boundSlug = stored?.workspaceSlug ?? slug;
  const saveBlocked = evaluated || disabled || busy || (!stored && (newBlocked || collision || !validSlug(boundSlug))) || changedElsewhere || remoteChanged || !validInterval(values.intervalMinutes);
  const runBlocked = evaluated || !stored || disabled || !state.featureEnabled || !state.browser.connected || !discoveryAvailable(state)
    || busyRun || dirty || changedElsewhere || remoteChanged;
  const deleteBlockedReason = running ? 'Wait for the active run on this loop to finish before removing it.'
    : evaluationRunning ? 'Wait for the active app evaluation to finish before removing this loop.'
      : pendingStart ? 'Cannot remove while a Start is awaiting Stitch confirmation.'
        : rateLimitActive ? 'Cannot remove while this loop holds an active rate-limit cooldown.' : null;
  const deleteBlocked = disabled || busy || Boolean(deleteBlockedReason);
  const allowLive = !evaluated && !!stored && saved.enabled && !saved.dryRun && !observation?.held
    && observation?.mode === 'CREATE_SUGGESTIONS' && !pendingStart;
  const nativeActive = ['CREATE_ASSETS', 'SUBMIT_ASSETS'].includes(observation?.mode);
  const switchTarget = remoteLoop && { workspaceId: entry.workspaceId, loopName: remoteLoop.loopName,
    expectedMode: remoteLoop.nativeMode, expectedUpdatedAt: remoteLoop.nativeUpdatedAt, confirmed: true };
  const confirmSwitchCurrent = confirmSwitch && JSON.stringify(confirmSwitch) === JSON.stringify(switchTarget);
  const alreadySwitched = switchVerifiedAt != null && remoteLoop?.nativeUpdatedAt === switchVerifiedAt;
  const allowSwitch = !evaluated && nativeActive && remoteLoop?.nativeMode === observation.mode && !observation.stale && !newBlocked
    && !!remoteLoop.nativeUpdatedAt && discoveryAvailable(state) && !disabled && !collision && !busyRun && !dirty && !changedElsewhere
    && !(stored?.enabled && !stored?.dryRun) && !pendingStart && !alreadySwitched;
  useEffect(() => {
    if (!expanded || !expansionKey || !onDirtyChange) return;
    onDirtyChange(expansionKey, hasUnsavedEdits);
    return () => onDirtyChange(expansionKey, false);
  }, [expanded, expansionKey, hasUnsavedEdits, onDirtyChange]);
  const change = (key, value) => {
    setConfirmLive(false);
    setConfirmSwitch(null);
    setConfirmDelete(false);
    onClearFeedback?.();
    setDraft(current => ({ base: current?.base ?? fingerprint, values: { ...(current?.values ?? proposed), [key]: value } }));
  };
  const save = async event => {
    event.preventDefault();
    if (saveBlocked || (stored && !dirty)) return;
    if (await onSave(entry.loopId, { workspaceSlug: boundSlug, workspaceId: entry.workspaceId, loopName: values.loopName,
      ...(!stored && browserRepoSlug && browserRepoSlug !== entry.repoSlug ? { browserRepoSlug } : {}),
      enabled: values.enabled, dryRun: values.dryRun, intervalMinutes: Number(values.intervalMinutes) })) {
      setDraft(null);
      setConfirmLive(false);
      setConfirmDelete(false);
    }
  };
  const blockedReason = evaluated ? 'Direct loop actions are held while agent evaluation is selected for this app.' : !stored ? 'Save automation settings before running a dry check.'
    : dirty || changedElsewhere || remoteChanged ? 'Save or reset edits before running.'
      : !state.featureEnabled ? 'Enable Stitch in Settings → Features to run.'
        : !state.browser.connected ? 'Connect the managed browser and sign in to Stitch.'
          : !discoveryAvailable(state) ? 'Set up the Stitch CLI runtime and credential first.'
            : busyRun ? 'A Stitch operation is already running.' : null;
  return (
    <article className={`${CARD} ${expanded ? '' : 'space-y-1'}`} aria-label={`Loop ${remoteLoop?.loopName ?? entry.loopName}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-40">
          <h3 className="font-semibold text-port-text break-words">{remoteLoop?.loopName ?? entry.loopName}</h3>
          {stored?.lastResult?.message && <p className="text-xs text-port-text-muted break-words mt-1">{stored.lastResult.message}</p>}
          {observation?.at && <p className="text-xs text-port-text-muted">{observation.source} · {formatDateTime(observation.at)}</p>}
          {collision && <p className="text-xs text-port-warning">This loop ID conflicts with saved automation in another workspace.</p>}
        </div>
        <AutomationPills entry={stored} state={state} observation={observation} evaluated={evaluated} dirty={hasUnsavedEdits} />
        <button type="button" className="port-btn port-btn-secondary" aria-expanded={expanded} aria-controls={`${id}-settings`} disabled={collision}
          onClick={() => { setConfirmLive(false); setConfirmSwitch(null); setConfirmDelete(false); onToggle(); }}>{expanded ? 'Close settings' : 'Configure automation'}</button>
      </div>
      {expanded && <div id={`${id}-settings`} className="border-t border-port-border pt-3 space-y-3">
        {confirmDiscard && (
          <InlineConfirmRow
            tone="warning"
            question="Discard unsaved edits?"
            confirmText="Discard edits"
            cancelText="Keep editing"
            dismissOnEscape
            onConfirm={() => { setDraft(null); setConfirmLive(false); setConfirmSwitch(null); setConfirmDelete(false); onConfirmDiscard?.(); }}
            onCancel={() => onCancelDiscard?.()}
          />
        )}
        <p className="text-xs text-port-text-muted">Native mode: {MODES[observation?.mode] ?? 'Not verified yet'}</p>
        {running && <p className="text-xs text-port-text-muted">You can disable scheduled checks and save to stop further Starts; an already dispatched Start cannot be undone here.</p>}
        <form onSubmit={save} className="space-y-3">
          {remoteLoop && stored?.loopName !== remoteLoop.loopName && stored && <p className="text-xs text-port-warning">Stitch renamed this loop. Saving uses its current name.</p>}
          <div className="flex flex-wrap items-end gap-4">
            <div className="min-w-0 max-w-48">
              <label htmlFor={`${id}-interval`} className="block mb-1 text-sm text-port-text-muted">Interval (minutes)</label>
              <input id={`${id}-interval`} className={FIELD} type="number" min={60} max={1440} step={1} value={values.intervalMinutes} onChange={event => change('intervalMinutes', event.target.value)} disabled={evaluated || disabled || busy} required />
            </div>
            <label className="flex items-center gap-2 text-sm text-port-text">
              <input type="checkbox" checked={values.enabled} onChange={event => change('enabled', event.target.checked)} disabled={evaluated || disabled || busy} /> Enable scheduled checks
            </label>
            <label className="flex items-center gap-2 text-sm text-port-text">
              <input type="checkbox" checked={values.dryRun} onChange={event => change('dryRun', event.target.checked)} disabled={evaluated || disabled || busy} /> Dry run only
            </label>
          </div>
          {!values.dryRun && <p className="text-xs text-port-warning">Live mode can start every verified pending recommended item when the saved schedule is enabled. Only turn this on for a loop you intend to automate.</p>}
          {!stored && !validSlug(boundSlug) && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-port-warning">
              <span>Provide the official workspace Loops URL above before saving.</span>
              {onFocusWorkspaceUrl && (
                <button type="button" className="port-btn port-btn-secondary py-1 px-2 text-xs" onClick={onFocusWorkspaceUrl}>Jump to Workspace URL</button>
              )}
            </div>
          )}
          {(changedElsewhere || remoteChanged) && <p role="alert" className="text-sm text-port-warning">Settings or the remote loop identity changed. Reset edits to use the latest values.</p>}
          {newBlocked && !stored && <p className="text-xs text-port-warning">Refresh discovery and verify the workspace before saving new automation.</p>}
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className="port-btn port-btn-primary" disabled={saveBlocked || !!stored && !dirty}>{isSaving ? <InlineStatus iconSize={14}>Saving…</InlineStatus> : 'Save settings'}</button>
            {(dirty || changedElsewhere || remoteChanged) && <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => { setDraft(null); setConfirmLive(false); setConfirmDelete(false); onClearFeedback?.(); }}>Reset edits</button>}
          </div>
        </form>
        <div className="border-t border-port-border pt-3 space-y-2">
          {stored && <div className="flex flex-wrap items-center gap-2"><Outcome result={stored.lastResult} />{stored.lastAttemptAt && <span className="text-xs text-port-text-muted">Last attempt {formatDateTime(stored.lastAttemptAt)}</span>}</div>}
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="port-btn port-btn-secondary" disabled={runBlocked} onClick={() => onRun(entry.loopId, true)}>{isRunningDry ? <InlineStatus iconSize={14}>Starting dry check…</InlineStatus> : 'Run dry check'}</button>
            {allowLive && !confirmLive && <button type="button" className="port-btn port-btn-secondary" disabled={runBlocked} onClick={() => setConfirmLive(true)}>{isRunningLive ? <InlineStatus iconSize={14}>Starting live run…</InlineStatus> : 'Run live'}</button>}
            {allowLive && confirmLive && <>
              <span className="text-sm text-port-warning">Start all currently verified pending recommended items for this loop? Stops on an uncertain outcome.</span>
              <button type="button" className="port-btn port-btn-primary" disabled={runBlocked} onClick={() => { setConfirmLive(false); onRun(entry.loopId, false); }}>Start pending recommendations</button>
              <button type="button" className="port-btn port-btn-secondary" onClick={() => setConfirmLive(false)}>Cancel</button>
            </>}
          </div>
          {blockedReason && <p className="text-xs text-port-text-muted">{blockedReason}</p>}
          {observation?.held && (observation.mode == null || observation.stale) ? <p className="text-xs text-port-warning">Native mode discovery is unverified or stale. Refresh or run a dry check before starting.</p>
            : nativeActive ? <div className="space-y-2">
              <p className="text-xs text-port-warning">Native automation is active. Browser Start is held until native mode returns to Suggestions. <a href={validSlug(boundSlug) ? workspaceUrl(boundSlug, stored?.repoSlug ?? browserRepoSlug ?? entry.repoSlug) : STITCH_LOOP_HOME} target="_blank" rel="noopener noreferrer" className="text-port-accent hover:underline">Open Stitch</a> to inspect the loop.</p>
              {stored?.enabled && !stored.dryRun && <p className="text-xs text-port-text-muted">Save automation off or dry-run first, so switching the native mode won't admit a scheduled live Start.</p>}
              {!remoteLoop?.nativeUpdatedAt && <p className="text-xs text-port-text-muted">Refresh discovery before switching native mode.</p>}
              {alreadySwitched && <p role="status" className="text-sm text-port-text-muted">Suggestions mode confirmed. Refresh discovery to see the new mode.</p>}
              {allowSwitch && !confirmSwitchCurrent && <button type="button" className="port-btn port-btn-secondary" onClick={() => setConfirmSwitch(switchTarget)}>{isSwitching ? <InlineStatus iconSize={14}>Switching…</InlineStatus> : 'Switch native mode to Suggestions'}</button>}
              {isSwitching && !allowSwitch && <InlineStatus iconSize={14} className="text-xs text-port-text-muted">Switching…</InlineStatus>}
              {allowSwitch && confirmSwitchCurrent && <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm text-port-warning">Change {remoteLoop.loopName} in Google Stitch from {MODES[observation.mode]} to Suggestions? This changes the remote loop only. It will not enable PortOS automation or start recommendations.</p>
                <button type="button" className="port-btn port-btn-primary" onClick={async () => {
                  setConfirmSwitch(null);
                  const changed = await onSwitch(entry.loopId, confirmSwitch);
                  if (changed) setSwitchVerifiedAt(confirmSwitch.expectedUpdatedAt);
                }}>Confirm switch to Suggestions</button>
                <button type="button" className="port-btn port-btn-secondary" onClick={() => setConfirmSwitch(null)}>Cancel switch</button>
              </div>}
            </div> : !allowLive && !evaluated && <p className="text-xs text-port-text-muted">To run live, save an enabled schedule with dry-run mode off and verify native mode.</p>}
        </div>
        {stored && onDelete && (
          <div className="border-t border-port-border pt-3 space-y-2">
            {!confirmDelete ? (
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="port-btn port-btn-danger" disabled={deleteBlocked} onClick={() => { setConfirmLive(false); setConfirmSwitch(null); setConfirmDelete(true); }}>
                  Remove saved loop
                </button>
                {deleteBlockedReason && <p className="text-xs text-port-text-muted">{deleteBlockedReason}</p>}
              </div>
            ) : (
              <InlineConfirmRow
                tone="error"
                question={`Remove saved loop ${remoteLoop?.loopName ?? entry.loopName}?`}
                description="Removes this loop from PortOS saved settings while keeping Start receipts and audit history to prevent duplicate Starts. It does not delete the loop in Google Stitch or disable app-level evaluation, which can recreate this entry for a future insight."
                confirmText={isDeleting ? <InlineStatus iconSize={12}>Removing…</InlineStatus> : 'Remove loop'}
                confirmDisabled={deleteBlocked}
                cancelDisabled={isDeleting}
                dismissOnEscape
                onConfirm={async () => {
                  const removed = await onDelete(entry.loopId);
                  if (removed) {
                    setDraft(null);
                    setConfirmDelete(false);
                  }
                }}
                onCancel={() => setConfirmDelete(false)}
              />
            )}
          </div>
        )}
        {feedback && (
          <p role={feedback.tone === 'error' ? 'alert' : 'status'} className={`text-xs ${feedback.tone === 'error' ? 'text-port-error' : 'text-port-success'}`}>
            {feedback.message}
          </p>
        )}
        {stored && <History entry={stored} />}
      </div>}
      {!expanded && feedback && (
        <p role={feedback.tone === 'error' ? 'alert' : 'status'} className={`text-xs ${feedback.tone === 'error' ? 'text-port-error' : 'text-port-success'}`}>
          {feedback.message}
        </p>
      )}
    </article>
  );
}

const discoveryAvailable = state => state.featureEnabled && state.cli?.signedIn === true && state.cli?.runtimeReady === true;

// Read once on entry/readiness and on explicit refresh, not on local schedule events.
function useLoopDiscovery(state, appId) {
  const enabled = discoveryAvailable(state);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState({ data: null, unavailableApps: [], error: null, loading: false });
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const controller = new AbortController();
    setResult(previous => ({ ...previous, loading: true, error: null }));
    const options = { silent: true, signal: controller.signal };
    const read = appId ? discoverStitchBrowserLoops(appId, options) : discoverStitchBrowserRoster(options);
    read.then(data => {
      if (!disposed) setResult({ data: appId ? data : data.workspaces, unavailableApps: appId ? [] : data.unavailableApps, error: null, loading: false });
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

// The URL is required once per workspace; existing exact workspace/repo
// settings supply it for the other loops. Never infer it from a workspace ID.
function WorkspaceLoops({ workspace, app, central, state, entries, discoveryStale, disabled, busy, pendingAction, feedbackByTarget, onClearFeedback, onSave, onRun, onDelete, onSwitch, expandedKey, pendingToggle, onToggle, onDirtyChange, onConfirmDiscard, onCancelDiscard }) {
  const id = useId();
  const urlInputRef = useRef(null);
  const [url, setUrl] = useState('');
  const [verifiedPath, setVerifiedPath] = useState(null);
  const [finding, setFinding] = useState(false);
  const [urlError, setUrlError] = useState(null);
  const mounted = useMounted();
  const inFlight = useRef(false);
  const focusWorkspaceUrl = () => {
    const input = urlInputRef.current;
    if (!input) return;
    input.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    input.focus();
  };
  const findUrl = async () => {
    if (inFlight.current || disabled || busy || discoveryStale || !state.browser.connected) return;
    inFlight.current = true;
    setFinding(true);
    setUrlError(null);
    try {
      const result = await findStitchBrowserWorkspaceUrl(app.id, workspace.workspaceId, { silent: true });
      const path = parseWorkspaceUrl(result?.url ?? '');
      if (!path) throw new Error('Stitch did not return a verified workspace Loops URL.');
      if (mounted.current) { setVerifiedPath(path); setUrl(path.url); }
    } catch (err) {
      if (mounted.current) setUrlError(err?.message || 'Unable to verify the workspace URL. Paste the official URL instead.');
    } finally {
      inFlight.current = false;
      if (mounted.current) setFinding(false);
    }
  };
  const savedPaths = [...new Set(state.entries.filter(entry => sameWorkspace(entry, workspace) && validSlug(entry.workspaceSlug))
    .map(entry => workspaceUrl(entry.workspaceSlug, entry.repoSlug)))];
  const knownPath = savedPaths.length === 1 ? parseWorkspaceUrl(savedPaths[0]) : null;
  const pasted = parseWorkspaceUrl(url);
  // A Git basename may be pasted directly. An alias must be confirmed by our
  // browser locator's exact Code repository proof or an immutable saved path.
  const accepted = pasted && (pasted.browserRepoSlug === workspace.repoSlug || pasted.url === verifiedPath?.url) ? pasted : null;
  const path = knownPath ?? accepted;
  const slug = path?.workspaceSlug ?? '';
  const findSaved = loop => entries.find(entry => sameLoop(entry, workspace, loop));
  const keyFor = loop => `${workspace.workspaceId}:${loop.loopId}`;
  const needsUrl = !isEvaluated(state, app.id) && !knownPath && workspace.loops.some(loop => keyFor(loop) === expandedKey && !findSaved(loop));
  return <section className="space-y-2" aria-label={`Workspace ${workspace.label}`}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0"><h3 className="font-semibold text-port-text break-words">{workspace.label}</h3><p className="text-xs text-port-text-muted">{workspace.repository}</p></div>
      {central && <Link to={appPath(app.id)} className="text-xs text-port-accent hover:underline">Open {app.name} Stitch tab</Link>}
      {knownPath && <a href={knownPath.url} target="_blank" rel="noopener noreferrer" className="text-xs text-port-accent hover:underline">Saved workspace Loops page <ExternalLink size={12} className="inline" aria-hidden="true" /></a>}
    </div>
    {needsUrl && <div className="rounded-lg border border-port-border bg-port-card p-3 space-y-2">
      <label htmlFor={id} className="block text-sm font-medium text-port-text">Workspace Loops URL (once)</label>
      <p className="text-xs text-port-text-muted">Open <a href={STITCH_LOOP_HOME} target="_blank" rel="noopener noreferrer" className="text-port-accent hover:underline">Google Stitch</a>, go to this repository's Loops page, and paste its actual URL. It is shared by all automation settings for this workspace. {savedPaths.length > 1 ? 'Saved settings disagree on the workspace URL; use the actual page.' : 'The CLI verifies the repository and loop IDs but does not provide the browser URL.'}</p>
      <button type="button" className="port-btn port-btn-secondary" disabled={disabled || busy || finding || discoveryStale || !state.browser.connected} onClick={findUrl}>{finding ? 'Finding workspace URL…' : 'Find workspace URL in Browser'}</button>
      {!state.browser.connected && <p className="text-xs text-port-text-muted">Connect and sign in to PortOS Browser to find the URL, or paste it manually.</p>}
      {urlError && <p role="alert" className="text-xs text-port-warning">{urlError}</p>}
      <input id={id} ref={urlInputRef} className={FIELD} type="url" autoComplete="off" spellCheck={false} value={url} disabled={disabled || busy || finding} aria-invalid={Boolean(url && !slug)} onChange={event => { setUrl(event.target.value); setUrlError(null); }} />
      {url && !slug && <p role="alert" className="text-xs text-port-warning">{pasted ? 'This browser repository alias needs verification. Use Find workspace URL in Browser.' : `Use the official Loops URL for ${workspace.repository}.`}</p>}
      {path && <p className="text-xs text-port-text-muted break-all">Workspace URL to save: {path.url}</p>}
    </div>}
    {!workspace.loops.length && <p className="text-sm text-port-text-muted">No loops in this workspace.</p>}
    {workspace.loops.map(loop => {
      const stored = findSaved(loop);
      const collision = !stored && state.entries.some(entry => entry.appId === app.id && entry.loopId === loop.loopId
        || entry.workspaceId === workspace.workspaceId && entry.loopId === loop.loopId);
      const entry = stored ?? { appId: app.id, workspaceId: workspace.workspaceId, repository: workspace.repository, repoSlug: workspace.repoSlug, loopId: loop.loopId, loopName: loop.loopName, ...DEFAULT_AUTOMATION };
      const observation = modeObservation(stored, workspace, loop, discoveryStale);
      const key = keyFor(loop);
      const targetKey = loopKey(entry);
      return <LoopCard key={key} entry={entry} stored={stored} remoteLoop={loop} slug={slug} browserRepoSlug={path?.browserRepoSlug} observation={observation} state={state}
        disabled={disabled} newBlocked={discoveryStale || finding || state.running.length > 0} collision={collision} busy={busy}
        pendingAction={pendingAction?.target === targetKey ? pendingAction.action : null}
        feedback={feedbackByTarget?.[targetKey] ?? null}
        onClearFeedback={() => onClearFeedback?.(targetKey)}
        onFocusWorkspaceUrl={needsUrl ? focusWorkspaceUrl : undefined}
        expanded={expandedKey === key} onToggle={() => onToggle(key)}
        confirmDiscard={expandedKey === key && pendingToggle !== null}
        onConfirmDiscard={onConfirmDiscard} onCancelDiscard={onCancelDiscard}
        expansionKey={key} onDirtyChange={onDirtyChange}
        onSave={onSave} onRun={onRun} onDelete={onDelete} onSwitch={onSwitch} />;
    })}
  </section>;
}

function GlobalOverview({ state, apps, appsLoaded, appsError, onRefreshApps, disabled, busy, pendingAction, feedbackByTarget, onClearFeedback, onSave, onRun, onDelete, onSwitch, onSaveEvaluation }) {
  const { expandedKey, pendingToggle, toggle, setDirty, confirmDiscard, cancelDiscard, closeIfExpanded } = useExpandedLoop();
  const discovery = useLoopDiscovery(state);
  const workspaces = discovery.data;
  const discoveryStale = !!discovery.error || discovery.loading || !discoveryAvailable(state);
  const discoveredCount = workspaces?.reduce((total, workspace) => total + (workspace.loops?.length ?? 0), 0);
  const incomplete = workspaces?.filter(workspace => workspace.loops === null).length ?? 0;
  const findEntry = (workspace, loop) => state.entries.find(entry => entry.workspaceId === workspace.workspaceId
    && entry.loopId === loop.loopId && workspace.apps?.some(app => app.appId === entry.appId && app.repository.toLowerCase() === entry.repository?.toLowerCase()));
  const unmatchedEntries = state.entries.filter(entry => !workspaces?.some(workspace => workspace.loops?.some(loop => findEntry(workspace, loop) === entry)));

  const appNames = new Map(apps.map(app => [app.id, app.name]));
  const configured = state.entries.filter(entry => entry.enabled && !isEvaluated(state, entry.appId));
  const evaluationAppIds = new Set((state.evaluationApps ?? []).map(entry => entry.appId));
  const modeApps = new Map(apps.filter(app => evaluationAppIds.has(app.id)).map(app => [app.id, app]));
  for (const workspace of workspaces ?? []) {
    if (workspace.apps?.length === 1) {
      const binding = workspace.apps[0];
      modeApps.set(binding.appId, { id: binding.appId, name: binding.appName });
    }
  }
  const configuredEvaluations = (state.evaluationApps ?? []).filter(config => config.mode === 'evaluate').length;
  const history = state.entries.flatMap(entry => (entry.history ?? []).map(item => ({ entry, item })))
    .sort((a, b) => String(b.item.at).localeCompare(String(a.item.at))).slice(0, 20);
  return <>
    <section className={CARD} aria-label="Managed apps and configured Stitch loops">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-port-text">Existing Stitch loops</h2>
        <div className="flex flex-wrap gap-1.5">{discoveredCount != null && <Pill>{incomplete > 0 && discoveredCount === 0 ? 'Discovery incomplete' : `${discoveredCount} discovered${incomplete > 0 ? ' (partial)' : ''}`}</Pill>}<Pill tone={workspaces && unmatchedEntries.length > 0 ? 'warning' : 'muted'}>{state.entries.length} configured{workspaces && unmatchedEntries.length > 0 ? ` (${unmatchedEntries.length} unmatched)` : ''}</Pill><Pill tone="success">{configured.length} scheduled</Pill>{configuredEvaluations > 0 && <Pill tone="accent">{configuredEvaluations} agent evaluation apps</Pill>}<Pill>{state.running.length} running</Pill></div>
      </div>
      <DiscoveryStatus state={state} discovery={discovery} />
      <p className="text-xs text-port-text-muted">Discovery is read-only. Configure automation only for the loops you want PortOS to check or start.</p>
      {workspaces?.length === 0 && <p className="text-sm text-port-text-muted">No Stitch workspaces found for this credential.</p>}
      {incomplete > 0 && <p role="alert" className="text-sm text-port-warning">{incomplete} workspace(s) could not be fully read. Refresh discovery to retry.</p>}
      {discovery.unavailableApps.length > 0 && <div role="alert" className="text-sm text-port-warning space-y-1">
        <p>Could not read the Git checkout for these apps. Verify their repository paths in Edit app, then refresh discovery. Other workspaces are still shown.</p>
        <ul>{discovery.unavailableApps.map(app => <li key={app.appId}><Link to={`/apps/${encodeURIComponent(app.appId)}`} className="text-port-accent hover:underline">{app.appName}</Link></li>)}</ul>
      </div>}
      {[...modeApps.values()].map(app => {
        const scoped = workspaces?.filter(workspace => workspace.apps?.length === 1 && workspace.apps[0].appId === app.id);
        // A partial or ambiguous roster cannot prove every workspace for this app.
        const incompleteBinding = workspaces?.some(workspace => workspace.apps?.some(binding => binding.appId === app.id)
          && workspace.apps.length !== 1);
        const evalTarget = `eval:${app.id}`;
        return <StitchEvaluationMode key={app.id} app={app} state={state} workspaces={scoped}
          discoveryStale={discoveryStale || incomplete > 0 || !!incompleteBinding || discovery.unavailableApps.some(binding => binding.appId === app.id)}
          disabled={disabled} busy={busy} saving={pendingAction?.target === evalTarget && pendingAction.action === 'save-mode'}
          feedback={feedbackByTarget?.[evalTarget] ?? null} onClearFeedback={() => onClearFeedback?.(evalTarget)}
          onSave={body => onSaveEvaluation(app.id, body)} parseWorkspaceUrl={parseWorkspaceUrl} />;
      })}
      {workspaces && [true, false].map(managed => {
        const group = workspaces.filter(workspace => !!workspace.apps?.length === managed);
        return group.length > 0 && <div key={String(managed)} className="space-y-2">
          <h3 className="text-sm font-medium text-port-text">{managed ? 'Managed workspaces' : 'Other Stitch workspaces'}</h3>
          {group.map(workspace => {
            if (workspace.apps?.length === 1 && Array.isArray(workspace.loops)) {
              const { appId, appName, repoSlug } = workspace.apps[0];
              return <WorkspaceLoops key={workspace.workspaceId} workspace={{ ...workspace, repoSlug }} app={{ id: appId, name: appName }} central
                state={state} entries={state.entries.filter(entry => entry.appId === appId)} discoveryStale={discoveryStale}
                disabled={disabled} busy={busy} pendingAction={pendingAction} feedbackByTarget={feedbackByTarget} onClearFeedback={onClearFeedback}
                onSave={(loopId, body) => onSave(appId, loopId, body)} onRun={(loopId, dryRun) => onRun(appId, loopId, dryRun)}
                onDelete={async loopId => { const removed = await onDelete(appId, loopId); if (removed) closeIfExpanded(`${workspace.workspaceId}:${loopId}`); return removed; }}
                onSwitch={async (loopId, body) => { const changed = await onSwitch(appId, loopId, body); discovery.refresh(); return changed; }}
                expandedKey={expandedKey} pendingToggle={pendingToggle} onToggle={toggle} onDirtyChange={setDirty} onConfirmDiscard={confirmDiscard} onCancelDiscard={cancelDiscard} />;
            }
            return <div key={workspace.workspaceId} className="rounded-lg border border-port-border p-3 space-y-2">
        <div className="flex flex-wrap justify-between items-start gap-2">
          <div className="min-w-0"><h3 className="font-medium text-port-text break-words">{workspace.label}</h3>
            <p className="text-xs text-port-text-muted break-words">{workspace.repositories?.join(', ') || workspace.repository || 'No verified repository binding'}</p>
          </div>
          {workspace.apps?.length === 1 ? <Link to={appPath(workspace.apps[0].appId)} className="text-sm text-port-accent hover:underline">Configure {workspace.apps[0].appName}</Link>
            : <Pill tone="warning">{workspace.apps?.length > 1 ? 'Multiple matching managed apps' : workspace.error && !workspace.repository ? 'Repository not verified' : discovery.unavailableApps.length > 0 ? 'No verified local app match' : 'Not managed on this instance'}</Pill>}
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
              <Pill tone={observation.mode === 'CREATE_SUGGESTIONS' && !observation.held ? 'muted' : 'warning'}>{observation.mode === 'CREATE_ASSETS' || observation.mode === 'SUBMIT_ASSETS' ? `Native active · ${MODES[observation.mode]}` : `Native: ${MODES[observation.mode] ?? 'Unverified'}`}</Pill>{observation.at && <span className="text-xs text-port-text-muted">{observation.source} · {formatDateTime(observation.at)}</span>}
              {entry ? <>
                <Pill>{isEvaluated(state, entry.appId) ? 'Direct automation held · Agent evaluation' : entry.enabled ? `Scheduled · ${entry.intervalMinutes} min` : 'Automation off'}</Pill>
                {entry.enabled && !isEvaluated(state, entry.appId) && <Pill tone={entry.dryRun ? 'accent' : 'warning'}>{entry.dryRun ? 'Dry run' : 'Live mode'}</Pill>}
                {isRunning(state, entry) && <Pill tone="accent">Running</Pill>}
                <Outcome result={entry.lastResult} />
              </> : <Pill>Automation off</Pill>}
              {(observation.mode !== 'CREATE_SUGGESTIONS' || observation.held || !state.featureEnabled || !state.browser.connected || !discoveryAvailable(state) || entry?.lastStart?.state === 'pending') && <Pill tone="warning">Browser Start held</Pill>}
            </div>
          </li>;
        })}</ul>
      </div>;
          })}
        </div>;
      })}
      {unmatchedEntries.length > 0 && <h3 className="text-sm font-medium text-port-text">Saved loops{workspaces ? ' not in current discovery' : ''}</h3>}
      {unmatchedEntries.map(entry => {
        const key = `${entry.workspaceId}:${entry.loopId}`;
        const targetKey = loopKey(entry);
        const observation = modeObservation(entry, null, null, discoveryStale);
        return <div key={targetKey} className="space-y-1">
          <Link to={appPath(entry.appId)} className="text-xs text-port-accent hover:underline">{appNames.get(entry.appId) || entry.appId}</Link>
          <LoopCard entry={entry} stored={entry} observation={observation} state={state} disabled={disabled || discovery.loading && !workspaces && !isRunning(state, entry)} busy={busy}
            pendingAction={pendingAction?.target === targetKey ? pendingAction.action : null}
            feedback={feedbackByTarget?.[targetKey] ?? null} onClearFeedback={() => onClearFeedback?.(targetKey)}
            onSave={(loopId, body) => onSave(entry.appId, loopId, body)} onRun={(loopId, dryRun) => onRun(entry.appId, loopId, dryRun)}
            onDelete={async loopId => { const removed = await onDelete(entry.appId, loopId, true); if (removed) closeIfExpanded(key); return removed; }}
            expanded={expandedKey === key} onToggle={() => toggle(key)}
            confirmDiscard={expandedKey === key && pendingToggle !== null}
            onConfirmDiscard={confirmDiscard} onCancelDiscard={cancelDiscard}
            expansionKey={key} onDirtyChange={setDirty} />
        </div>;
      })}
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

function AppOverview({ app, state, entries, disabled, busy, pendingAction, feedbackByTarget, onClearFeedback, onSave, onRun, onDelete, onSwitch, onSaveEvaluation }) {
  const discovery = useLoopDiscovery(state, app.id);
  const { expandedKey, pendingToggle, toggle, setDirty, confirmDiscard, cancelDiscard, closeIfExpanded } = useExpandedLoop();
  const workspaces = discovery.data;
  const discoveryStale = !!discovery.error || discovery.loading || !discoveryAvailable(state);
  const unmatched = entries.filter(entry => !workspaces?.some(workspace => workspace.loops.some(loop => sameLoop(entry, workspace, loop))));
  const evalTarget = `eval:${app.id}`;
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold text-port-text">Loops for {app.name}</h2>
      <Link to="/apps/stitch" className="text-sm text-port-accent hover:underline">All Stitch configuration &amp; health</Link>
    </div>
    <StitchEvaluationMode app={app} state={state} workspaces={workspaces} discoveryStale={discoveryStale} disabled={disabled} busy={busy}
      saving={pendingAction?.target === evalTarget && pendingAction.action === 'save-mode'}
      feedback={feedbackByTarget?.[evalTarget] ?? null} onClearFeedback={() => onClearFeedback?.(evalTarget)}
      onSave={onSaveEvaluation} parseWorkspaceUrl={parseWorkspaceUrl} />
    <section className={CARD}>
      <p className="text-sm text-port-text-muted">These are existing Google Stitch loops. Direct mode is opt-in per loop; Agent evaluation mode uses one scheduled evaluation for the app. Opening settings and dry checks never start work.</p>
      <DiscoveryStatus state={state} discovery={discovery} />
      {workspaces?.length === 0 && <p className="text-sm text-port-text-muted">No matching workspaces found for this repository.</p>}
      {workspaces?.map(workspace => <WorkspaceLoops key={`${workspace.workspaceId}:${workspace.repository}`} workspace={workspace} app={app} state={state} entries={entries} discoveryStale={discoveryStale} disabled={disabled} busy={busy}
        pendingAction={pendingAction} feedbackByTarget={feedbackByTarget} onClearFeedback={onClearFeedback}
        onSave={onSave} onRun={onRun}
        onDelete={async loopId => { const removed = await onDelete(loopId); if (removed) closeIfExpanded(`${workspace.workspaceId}:${loopId}`); return removed; }}
        onSwitch={async (loopId, body) => { const changed = await onSwitch(loopId, body); discovery.refresh(); return changed; }}
        expandedKey={expandedKey} pendingToggle={pendingToggle} onToggle={toggle} onDirtyChange={setDirty} onConfirmDiscard={confirmDiscard} onCancelDiscard={cancelDiscard} />)}
      {unmatched.length > 0 && <h3 className="text-sm font-medium text-port-text">Saved automation{workspaces ? ' not in current discovery' : ''}</h3>}
      {unmatched.map(entry => {
        const key = `${entry.workspaceId}:${entry.loopId}`;
        const targetKey = loopKey(entry);
        const observation = modeObservation(entry, null, null, discoveryStale);
        return <LoopCard key={key} entry={entry} stored={entry} observation={observation} state={state} disabled={disabled || discovery.loading && !workspaces && !isRunning(state, entry)} busy={busy}
          pendingAction={pendingAction?.target === targetKey ? pendingAction.action : null}
          feedback={feedbackByTarget?.[targetKey] ?? null} onClearFeedback={() => onClearFeedback?.(targetKey)}
          onSave={onSave} onRun={onRun}
          onDelete={async loopId => { const removed = await onDelete(loopId, true); if (removed) closeIfExpanded(key); return removed; }}
          expanded={expandedKey === key} onToggle={() => toggle(key)}
          confirmDiscard={expandedKey === key && pendingToggle !== null}
          onConfirmDiscard={confirmDiscard} onCancelDiscard={cancelDiscard}
          expansionKey={key} onDirtyChange={setDirty} />;
      })}
      {!entries.length && !workspaces && !discovery.loading && <p className="text-sm text-port-text-muted">No local automation configured.</p>}
    </section>
  </>;
}

export default function StitchAutomation({ app, apps = [], appsLoaded = false, appsError, onRefreshApps }) {
  const { data: state, loading, error, refetch, updateData } = useSocketResource(readStatus, { events: STITCH_EVENTS, resourceKey: app?.id ?? null });
  const mounted = useMounted();
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [pendingAction, setPendingAction] = useState(null);
  const [feedbackByTarget, setFeedbackByTarget] = useState({});
  const [statusNotice, setStatusNotice] = useState(null);
  const [actionError, setActionError] = useState(null);
  const clearFeedback = useCallback(target => {
    setFeedbackByTarget(current => {
      if (!Object.hasOwn(current, target)) return current;
      const { [target]: _removed, ...rest } = current;
      return rest;
    });
  }, []);
  const mutate = async (action, { target, actionType, successMessage, topLevelNotice = false } = {}) => {
    if (busyRef.current || error || !state) return false;
    busyRef.current = true;
    setBusy(true);
    setPendingAction(target ? { target, action: actionType } : null);
    setActionError(null);
    setStatusNotice(null);
    if (target) clearFeedback(target);
    try {
      const next = await action();
      if (mounted.current) {
        updateData(next, { reconcilePending: true });
        if (target && successMessage) setFeedbackByTarget(current => ({ ...current, [target]: { tone: 'success', message: successMessage } }));
        if (topLevelNotice && successMessage) setStatusNotice(successMessage);
      }
      return true;
    } catch (err) {
      if (mounted.current) {
        setActionError(err);
        if (target) setFeedbackByTarget(current => ({ ...current, [target]: { tone: 'error', message: err?.message || 'Stitch operation failed.' } }));
        refetch();
      }
      return false;
    } finally {
      busyRef.current = false;
      if (mounted.current) {
        setBusy(false);
        setPendingAction(null);
      }
    }
  };
  const switchMode = async (appId, loopId, body) => {
    if (busyRef.current || error || !state) return false;
    const target = `${appId}:${loopId}`;
    busyRef.current = true;
    setBusy(true);
    setPendingAction({ target, action: 'switch' });
    setActionError(null);
    setStatusNotice(null);
    clearFeedback(target);
    try {
      const result = await switchStitchBrowserNativeMode(appId, loopId, body, { silent: true });
      if (result?.nativeMode !== 'CREATE_SUGGESTIONS') throw new Error('Stitch did not confirm Suggestions mode. Refresh discovery.');
      if (mounted.current) setFeedbackByTarget(current => ({ ...current, [target]: { tone: 'success', message: 'Switched native mode to Suggestions' } }));
      return true;
    } catch (err) {
      if (mounted.current) {
        setActionError(err);
        setFeedbackByTarget(current => ({ ...current, [target]: { tone: 'error', message: err?.message || 'Stitch operation failed.' } }));
      }
      return false;
    } finally {
      busyRef.current = false;
      if (mounted.current) {
        setBusy(false);
        setPendingAction(null);
        refetch();
      }
    }
  };
  if (!state) return loading ? <SkeletonCard /> : <ListLoadError what="Stitch automation status" error={error} onRetry={refetch} />;
  const entries = state.entries.filter(entry => entry.appId === app?.id);
  const onSave = (appId, loopId, body) => mutate(() => saveStitchBrowserLoop(appId, loopId, body, { silent: true }), {
    target: `${appId}:${loopId}`, actionType: 'save', successMessage: 'Settings saved',
  });
  const onRun = (appId, loopId, dryRun) => mutate(() => runStitchBrowserLoop(appId, loopId, dryRun, { silent: true }), {
    target: `${appId}:${loopId}`, actionType: dryRun ? 'run-dry' : 'run-live', successMessage: dryRun ? 'Dry check started' : 'Live run started',
  });
  const onDelete = (appId, loopId, topLevelNotice = false) => mutate(() => deleteStitchBrowserLoop(appId, loopId, { silent: true }), {
    target: `${appId}:${loopId}`, actionType: 'delete', successMessage: 'Saved loop removed', topLevelNotice,
  });
  const onSaveEvaluation = (appId, body) => mutate(() => saveStitchEvaluationMode(appId, body, { silent: true }), {
    target: `eval:${appId}`, actionType: 'save-mode', successMessage: 'Automation mode saved',
  });
  return <div className="space-y-4 min-w-0" aria-busy={busy || undefined}>
    <Health state={state} onRefresh={() => { setActionError(null); setStatusNotice(null); refetch(); }} stale={Boolean(error)} busy={busy} />
    {actionError && <p role="alert" className="rounded-lg border border-port-error/30 bg-port-error/5 p-3 text-sm text-port-error">{actionError.message || 'Stitch operation failed.'}</p>}
    {statusNotice && <p role="status" className="rounded-lg border border-port-success/30 bg-port-success/5 p-3 text-sm text-port-success">{statusNotice}</p>}
    {app ? <AppOverview key={app.id} app={app} state={state} entries={entries} disabled={Boolean(error)} busy={busy} pendingAction={pendingAction} feedbackByTarget={feedbackByTarget} onClearFeedback={clearFeedback} onSave={(loopId, body) => onSave(app.id, loopId, body)} onRun={(loopId, dryRun) => onRun(app.id, loopId, dryRun)} onDelete={(loopId, topLevelNotice) => onDelete(app.id, loopId, topLevelNotice)} onSwitch={(loopId, body) => switchMode(app.id, loopId, body)} onSaveEvaluation={body => onSaveEvaluation(app.id, body)} /> : <GlobalOverview state={state} apps={apps} appsLoaded={appsLoaded} appsError={appsError} onRefreshApps={onRefreshApps} disabled={Boolean(error)} busy={busy} pendingAction={pendingAction} feedbackByTarget={feedbackByTarget} onClearFeedback={clearFeedback} onSave={onSave} onRun={onRun} onDelete={onDelete} onSwitch={switchMode} onSaveEvaluation={onSaveEvaluation} />}
  </div>;
}
