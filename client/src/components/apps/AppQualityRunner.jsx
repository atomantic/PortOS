import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from '../../lib/router/index.js';
import ProviderModelSelector from '../ProviderModelSelector';
import MaintenanceRunStatus, { maintenanceRoutineReason, maintenanceRunProgress, maintenanceStepName } from '../cos/tabs/schedule/MaintenanceRunStatus';
import useProviderModels from '../../hooks/useProviderModels';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatCount } from '../../lib/formatters';
import { enabledProcessProviderFilter } from '../../lib/providers/providerTypes';
import { getMaintenanceRuns, startMaintenanceRun, stopMaintenanceRun, setMaintenanceRunArchived } from '../../services/apiAgents';
import { QUALITY_HEALTHY_THRESHOLD, selectQualityCategories } from '../../../../server/lib/auditDomains.js';

const RUN_EVENTS = ['cos:maintenance:updated'];
const RUNNER_ACTION = 'inline-flex items-center justify-center rounded border border-port-border px-2.5 py-1 pointer-coarse:min-h-11 text-xs text-port-accent hover:border-port-accent disabled:opacity-50';

const BELOW_COMPOSITE = 'below-composite';

export default function AppQualityRunner({ app, children }) {
  const categories = app.quality?.categories || [];
  const compositeScore = app.quality?.score;
  const [params, setParams] = useSearchParams();
  const requested = params.get('qualityCheck');
  const selection = requested === 'all' || requested === BELOW_COMPOSITE || categories.some(category => category.id === requested) ? requested : 'missing';
  const setSelection = value => setParams(previous => {
    const next = new URLSearchParams(previous);
    next.set('qualityCheck', value);
    return next;
  });
  const [mode, setMode] = useState('file-issues');
  const [auditDepth, setAuditDepth] = useState('deep');
  const [prCompletion, setPrCompletion] = useState('inherit');
  const [effort, setEffort] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const appIdRef = useRef(app.id);
  appIdRef.current = app.id;
  useEffect(() => {
    setBusy(false);
    setError('');
  }, [app.id]);
  const picker = useProviderModels({ filter: enabledProcessProviderFilter, withEffort: true, silent: true });
  const batchSelection = selection === 'missing' || selection === 'all' || selection === BELOW_COMPOSITE;
  const { data, loading, error: loadError, refetch: loadRuns, updateData: setRuns } = useSocketResource(
    () => getMaintenanceRuns({ silent: true }).then(response => response.runs.filter(entry => entry.appId === app.id)),
    { namespace: 'cos', events: RUN_EVENTS, resourceKey: app.id, matchesEvent: run => run?.appId === app.id },
  );
  const runs = data ?? [];
  // The server refuses a second open task for the same check and stops that
  // batch, so checks a running batch has not finished stay out of a new one.
  const openChecks = new Set(runs.filter(run => run.status === 'running').flatMap(run => (run.steps || [])
    .filter(step => !run.completed?.[step.id]).map(step => step.taskRef?.taskType)));
  const matching = selectQualityCategories(app.quality, selection);
  const openCount = matching.filter(category => openChecks.has(category.id)).length;
  const selectedCategories = batchSelection ? matching.filter(category => !openChecks.has(category.id)) : matching;
  const taskTypes = selectedCategories.map(category => category.id);
  // A failed check holds its batch until its task is retried or the batch is stopped.
  const blocked = runs.some(run => run.status === 'running' && run.active?.status === 'blocked' && run.active.taskType === selection);
  const emptySelectionMessage = openCount
    ? 'Every matching check is already in another batch.'
    : selection === BELOW_COMPOSITE
    ? compositeScore == null
      ? 'No overall composite score is available, so below-score checks cannot be selected.'
      : `No applicable checks currently score below the target of ${QUALITY_HEALTHY_THRESHOLD}/100 and the overall score of ${compositeScore}/100.`
    : selection === 'all'
      ? 'No applicable checks are available.'
      : 'No checks need evidence. Recent unavailable assessments and categories that do not apply to this repository are excluded.';
  const runDisabledReason = busy ? null
    : app.quality?.unavailable ? 'Quality data is unavailable — refresh to retry.'
    : !data ? 'Checks can start once runner status has loaded.'
    : blocked ? 'This check is blocked in another batch. Retry its task, or stop that batch and run the check again.'
    : !batchSelection && openCount ? 'This check is already running or queued.'
    : picker.loading ? 'Loading providers and models…'
    : picker.error ? 'Providers could not be loaded.'
    : (!picker.selectedProviderId || !picker.selectedModel) ? 'Select a provider and model to run checks.'
    : !taskTypes.length ? (batchSelection ? emptySelectionMessage : 'No matching checks selected.')
    : null;
  const showArchived = params.get('qualityHistory') === 'archived';
  const visibleRuns = runs.filter(run => Boolean(run.archivedAt) === showArchived);
  const archive = async (id, archived) => {
    setBusy(true);
    setError('');
    const response = await setMaintenanceRunArchived(id, app.id, archived, { silent: true }).catch(err => { if (appIdRef.current === app.id) setError(err.message); return null; });
    if (appIdRef.current !== app.id) return;
    if (response) setRuns(previous => (previous ?? []).map(entry => entry.id === response.run.id ? response.run : entry));
    setBusy(false);
  };
  const start = async () => {
    setBusy(true);
    setError('');
    const response = await startMaintenanceRun({ appId: app.id, providerId: picker.selectedProviderId, model: picker.selectedModel,
      effort: effort || null, mode, auditDepth, claimBetweenAudits: false, taskTypes,
      ...(mode === 'fix' && prCompletion ? { prCompletion } : {}),
      // A category picked by name is the user's explicit choice and runs even if
      // the repository scan says it cannot apply; batch selections stay gated.
      ...(!batchSelection ? { explicitCheck: true } : {}) }, { silent: true }).catch(err => { if (appIdRef.current === app.id) setError(err.message); return null; });
    if (appIdRef.current !== app.id) return;
    if (response) setRuns(previous => [response.run, ...(previous ?? []).filter(entry => entry.id !== response.run.id)]);
    setBusy(false);
  };
  const stop = async (id) => {
    setBusy(true);
    setError('');
    const response = await stopMaintenanceRun(id, { silent: true }).catch(err => { if (appIdRef.current === app.id) setError(err.message); return null; });
    if (appIdRef.current !== app.id) return;
    if (response) setRuns(previous => (previous ?? []).map(entry => entry.id === response.run.id ? response.run : entry));
    setBusy(false);
  };
  const controls = <section id="quality-runner" aria-label="Run quality checks" className="space-y-3">
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
      <label htmlFor="quality-checks">Checks
        <select id="quality-checks" className="block w-full bg-port-bg border border-port-border rounded p-2 pointer-coarse:min-h-11" value={selection} disabled={busy} onChange={event => setSelection(event.target.value)}>
          <option value="missing">Missing or outdated evidence</option><option value={BELOW_COMPOSITE}>Below composite and target (&lt; {QUALITY_HEALTHY_THRESHOLD})</option><option value="all">All applicable categories</option>
          {categories.map(category => <option key={category.id} value={category.id}>{category.label}</option>)}
        </select>
      </label>
      <label htmlFor="quality-mode">Mode
        <select id="quality-mode" className="block w-full bg-port-bg border border-port-border rounded p-2 pointer-coarse:min-h-11" value={mode} disabled={busy} onChange={event => setMode(event.target.value)}>
          <option value="file-issues">File issues</option><option value="fix">Audit and fix</option>
        </select>
      </label>
    </div>
    <label htmlFor="quality-depth" className="block text-sm">Audit depth
      <select id="quality-depth" className="block w-full bg-port-bg border border-port-border rounded p-2 pointer-coarse:min-h-11" value={auditDepth} disabled={busy} onChange={event => setAuditDepth(event.target.value)}>
        <option value="deep">{mode === 'fix' ? 'Deep — extended investigation and multiple fixes' : 'Deep — extended investigation and thorough issue filing'}</option>
        <option value="quick">Quick — broad scan, focused review</option>
      </select>
    </label>
    {auditDepth === 'deep' && <p className="text-xs text-port-text-muted">Spend more time investigating high-risk paths and {mode === 'fix' ? 'fixing multiple worthwhile issues' : 'thoroughly filing worthwhile findings as issues'} in one run. The summary reports coverage and remaining limits; Deep does not certify every file.</p>}
    {mode === 'fix' && <div><label htmlFor="quality-publication" className="block text-sm">Pull requests
      <select id="quality-publication" className="block w-full bg-port-bg border border-port-border rounded p-2 pointer-coarse:min-h-11" value={prCompletion} disabled={busy} onChange={event => setPrCompletion(event.target.value)}>
        <option value="draft">Drafts for review — never merge</option>
        <option value="inherit">Follow saved policy — may merge automatically</option>
      </select>
    </label>
      <p className="text-xs text-port-text-muted mt-1">{prCompletion === 'inherit' ? 'Each check uses its saved PR completion policy; fixes and quality snapshots may merge automatically.' : 'Fixes stay in draft pull requests for review. Automatic quality snapshot publication is skipped.'} This setting does not schedule additional checks or rescans.</p>
    </div>}
    <ProviderModelSelector layout="stacked" composeMethods={['cli', 'tui']} providers={picker.providers} selectedProviderId={picker.selectedProviderId} selectedModel={picker.selectedModel}
      availableModels={picker.availableModels} onProviderChange={value => { picker.setSelectedProviderId(value); setEffort(''); }}
      onModelChange={picker.setSelectedModel} effort={effort} onEffortChange={setEffort} loading={picker.loading} disabled={busy}
      emptyProviderOption="Select a coding agent provider" emptyModelOption="Select a model" includeDefaultModel highlightToolUse />
    {picker.error && !picker.loading && <p role="alert" className="text-xs text-port-error flex flex-wrap items-center gap-2">
      <span>Providers could not be loaded.</span>
      <button type="button" className={RUNNER_ACTION} onClick={picker.retry}>Retry</button>
    </p>}
    <p className="text-xs text-port-text-muted">Batch execution: selected checks run one after another. A separately launched batch can run in parallel. {mode === 'file-issues' && 'Findings become issues; no fixes.'}</p>
    <details className="text-xs"><summary className="cursor-pointer text-port-accent">Selected checks ({taskTypes.length})</summary><p className="mt-1">{selectedCategories.map(category => category.label).join(', ') || emptySelectionMessage}</p></details>
    {batchSelection && openCount > 0 && taskTypes.length > 0 && <p className="text-xs text-port-text-muted">Left out: {formatCount(openCount)} already in another batch.</p>}
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" onClick={start} disabled={busy || Boolean(runDisabledReason)}
        className="port-btn port-btn-primary pointer-coarse:min-h-11">{taskTypes.length > 1 ? `Run ${taskTypes.length} checks now` : 'Run now'}</button>
      <button type="button" className={RUNNER_ACTION} onClick={() => setParams(previous => {
        const next = new URLSearchParams(previous);
        if (showArchived) next.delete('qualityHistory'); else next.set('qualityHistory', 'archived');
        return next;
      })}>{showArchived ? 'View current runs' : `View archived runs (${formatCount(runs.filter(run => run.archivedAt).length)})`}</button>
      {runDisabledReason && <span className="text-xs text-port-text-muted">{runDisabledReason}</span>}
    </div>
    {(loading || loadError) && (
      <p className="text-xs flex flex-wrap items-center gap-2" role="status">
        {loadError ? (
          <>
            <span>Runner status is unavailable.</span>
            <button type="button" className={RUNNER_ACTION} onClick={() => { setError(''); loadRuns(); }}>Retry</button>
          </>
        ) : 'Loading runner status…'}
      </p>
    )}
    {error && <p role="alert" className="text-sm text-port-error flex flex-wrap items-center gap-2">
      <span>{error}</span>
      <button type="button" className={RUNNER_ACTION} onClick={() => setError('')}>Dismiss</button>
    </p>}
    {showArchived && <p className="text-xs text-port-text-muted">Archived history retains evidence and findings. Restoring a card does not restart its run.</p>}
    {showArchived && visibleRuns.length === 0 && !loading && !loadError && <p className="text-xs text-port-text-muted">No archived runs yet.</p>}
    {visibleRuns.filter((run, index) => showArchived || (run.status !== 'completed' && (run.status === 'running' || run.auditDepth === 'deep' || index === 0))).map(run => <div key={run.id} className="space-y-2 border-t border-port-border pt-3">
      <MaintenanceRunStatus run={run} stepLabel={categories.find(category => category.id === maintenanceRunProgress(run).step)?.label} hideReason />
      {run.reason && !maintenanceRoutineReason(run) && !(run.auditDepth === 'deep' && !run.auditWorkflow) && <p className="text-xs break-words">{run.reason} <Link className="text-port-accent underline" to="/cos/schedule">Open runner settings</Link></p>}
      {run.auditDepth === 'deep' && !run.auditWorkflow && <p className="text-xs text-port-text-muted">Historical exhaustive audit — evidence retained; start a new Deep run above.</p>}
      {run.status !== 'running' && <button type="button" className={RUNNER_ACTION} disabled={busy} onClick={() => archive(run.id, !run.archivedAt)}>{run.archivedAt ? 'Restore run history' : 'Archive run history'}</button>}
      {run.status === 'running' && <button type="button" className={RUNNER_ACTION} disabled={busy} onClick={() => stop(run.id)}>Stop remaining checks</button>}
    </div>)}
  </section>;
  const status = <QualityRunStatus runs={runs} categories={categories} loadError={loadError}
    error={error} busy={busy} onStop={stop} onRetry={() => { setError(''); loadRuns(); }} onDismiss={() => setError('')} />;
  return children ? children(controls, status) : controls;
}

function QualityRunStatus({ runs, categories, loadError, error, busy, onStop, onRetry, onDismiss }) {
  const batches = runs.filter(run => run.status === 'running').map(run => {
    const { done, total, step } = maintenanceRunProgress(run);
    const active = ['running', 'in_progress'].includes(run.active?.status) ? 1 : 0;
    const pending = Math.max(0, total - done - active);
    const state = active ? 'Active' : run.active?.status === 'blocked' ? 'Blocked' : run.active ? 'Queued' : 'Waiting';
    const label = categories.find(category => category.id === step)?.label || maintenanceStepName(step) || 'Quality checks';
    return { run, done, total, active, pending, state, label };
  });
  const active = batches.reduce((sum, batch) => sum + batch.active, 0);
  const pending = batches.reduce((sum, batch) => sum + batch.pending, 0);
  // Idle (or still loading) takes no space, so the chart and categories stay above the fold.
  if (!loadError && !error && batches.length === 0) return null;
  return <section aria-label="Checks in flight" className="min-w-0 w-full border-t border-port-border pt-3 space-y-2 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">Checks in flight</h3>
      {batches.length > 0 && <p role="status" className="tabular-nums">{formatCount(active)} active · {formatCount(pending)} pending</p>}
    </div>
    {loadError && <p role="status">
      Runner status is unavailable.{' '}
      <button type="button" className="rounded border border-port-border px-2.5 py-1 min-h-[44px] text-port-accent hover:border-port-accent" onClick={onRetry}>Retry</button>
    </p>}
    {error && <p role="alert" className="text-port-error flex flex-wrap items-center gap-2">
      <span>{error}</span>
      <button type="button" className="rounded border border-port-border px-2.5 py-1 pointer-coarse:min-h-11 text-port-accent hover:border-port-accent" onClick={onDismiss}>Dismiss</button>
    </p>}
    {batches.length > 0 && <>
      <ul className="space-y-1" aria-label="Check batches">
        {batches.map(({ run, done, total, pending: remaining, state, label }) => <li key={run.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex-1 min-w-0 basis-48 space-y-1">
            <p className="break-words"><span className="font-medium">{label}</span> · {state} · {formatCount(done)}/{formatCount(total)} complete · {formatCount(remaining)} pending
              {run.active?.agentId && <> · <Link className="text-port-accent underline pointer-coarse:inline-block pointer-coarse:py-3 pointer-coarse:-my-3" to={`/cos/agents/${encodeURIComponent(run.active.agentId)}`}>View active agent</Link></>}
            </p>
            {run.reason && !maintenanceRoutineReason(run) && <p className="text-port-text-muted break-words">{run.reason}</p>}
          </div>
          <button type="button" disabled={busy} onClick={() => onStop(run.id)} aria-label="Stop remaining checks"
            className="min-h-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded border border-port-border px-3 text-port-accent hover:border-port-accent disabled:opacity-50">Stop<span className="hidden sm:inline"> remaining checks</span></button>
        </li>)}
      </ul>
      <p className="text-port-text-muted">Stopping prevents later checks. Work already queued or running can still finish.</p>
    </>}
  </section>;
}
