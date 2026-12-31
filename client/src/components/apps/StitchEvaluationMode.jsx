import { useId, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import useMounted from '../../hooks/useMounted.js';
import { findStitchBrowserWorkspaceUrl } from '../../services/apiStitchBrowser.js';
import Pill from '../ui/Pill';
import InlineStatus from '../ui/InlineStatus';
import StitchEvaluationReport from './StitchEvaluationReport';
import { DEFAULT_EVALUATION_POLICY, EVALUATION_POLICIES } from './stitchEvaluationPolicy.js';

const DEFAULT = { mode: 'direct', dryRun: true, bindings: [], policy: DEFAULT_EVALUATION_POLICY };
const normalize = config => ({
  mode: config?.mode ?? 'direct', dryRun: config?.dryRun !== false, policy: config?.policy ?? DEFAULT_EVALUATION_POLICY,
  bindings: (config?.bindings ?? []).map(binding => ({
    workspaceId: binding.workspaceId, workspaceSlug: binding.workspaceSlug, browserRepoSlug: binding.repoSlug,
  })),
});

export const evaluationFor = (state, appId) => state.evaluationApps?.find(config => config.appId === appId);
export const isEvaluated = (state, appId) => evaluationFor(state, appId)?.mode === 'evaluate';

/** One app-level authority mode. Discovery/URL checks never persist or enable a schedule. */
export default function StitchEvaluationMode({ app, state, workspaces, discoveryStale, disabled, busy, saving = false, feedback = null, onClearFeedback, onSave, parseWorkspaceUrl }) {
  const id = useId();
  const config = evaluationFor(state, app.id);
  const saved = normalize(config);
  const fingerprint = JSON.stringify({ ...saved, revision: config?.revision ?? null });
  const [draft, setDraft] = useState(null);
  const [confirmed, setConfirmed] = useState(false);
  const [finding, setFinding] = useState(null);
  const [error, setError] = useState(null);
  const inFlight = useRef(false);
  const mounted = useMounted();
  const values = draft?.values ?? saved;
  const changedElsewhere = draft !== null && draft.base !== fingerprint;
  const currentWorkspaces = workspaces ?? [];
  const complete = !discoveryStale && currentWorkspaces.length > 0
    && currentWorkspaces.every(workspace => Array.isArray(workspace.loops) && workspace.repository && !workspace.error)
    && new Set(currentWorkspaces.map(workspace => workspace.workspaceId)).size === currentWorkspaces.length;
  const bindingFor = workspace => values.bindings.find(binding => binding.workspaceId === workspace.workspaceId);
  const bindingsReady = complete && currentWorkspaces.every(workspace => bindingFor(workspace));
  const bindingIdsChanged = bindingsReady && currentWorkspaces.length !== values.bindings.length;
  const dirty = JSON.stringify(values) !== JSON.stringify(saved) || values.mode === 'evaluate' && bindingIdsChanged;
  const isLive = values.mode === 'evaluate' && !values.dryRun;
  const resumesDirect = saved.mode === 'evaluate' && values.mode === 'direct';
  const needsConfirmation = isLive || resumesDirect;
  const revokingLive = saved.mode === 'evaluate' && !saved.dryRun && values.mode === 'evaluate' && values.dryRun
    && values.policy === saved.policy && JSON.stringify(values.bindings) === JSON.stringify(saved.bindings);
  const controlsBlocked = disabled || busy || finding !== null || changedElsewhere;
  const blocked = controlsBlocked || state.running.length > 0;
  const canSave = !controlsBlocked && dirty && (!needsConfirmation || confirmed)
    && (revokingLive || !blocked && (values.mode === 'direct' || bindingsReady && state.featureEnabled && state.browser.connected));
  const change = (patch) => {
    setConfirmed(false);
    onClearFeedback?.();
    setDraft(current => ({ base: current?.base ?? fingerprint, values: { ...(current?.values ?? saved), ...patch } }));
  };
  const find = async workspace => {
    if (inFlight.current || blocked || !complete || !state.browser.connected) return;
    inFlight.current = true;
    setFinding(workspace.workspaceId);
    setError(null);
    try {
      const result = await findStitchBrowserWorkspaceUrl(app.id, workspace.workspaceId, { silent: true });
      const path = parseWorkspaceUrl(result?.url ?? '');
      if (!path) throw new Error('Stitch did not return a verified workspace URL.');
      if (mounted.current) change({ bindings: [...values.bindings.filter(binding => binding.workspaceId !== workspace.workspaceId),
        { workspaceId: workspace.workspaceId, workspaceSlug: path.workspaceSlug, browserRepoSlug: path.browserRepoSlug }] });
    } catch (err) {
      if (mounted.current) setError(err?.message || 'Unable to verify the workspace URL.');
    } finally {
      inFlight.current = false;
      if (mounted.current) setFinding(null);
    }
  };
  const save = async event => {
    event.preventDefault();
    if (!canSave) return;
    const body = values.mode === 'direct' ? { ...DEFAULT, policy: saved.policy } : { mode: 'evaluate', dryRun: values.dryRun, policy: values.policy,
      bindings: revokingLive ? saved.bindings : currentWorkspaces.map(bindingFor) };
    if (await onSave(body)) { setDraft(null); setConfirmed(false); }
  };
  return <section className="rounded-lg border border-port-border bg-port-card p-4 space-y-3 min-w-0" aria-label={`Stitch mode for ${app.name}`}>
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div>
        <h3 className="font-semibold text-port-text">{app.name} · Automation mode</h3>
        <p className="text-xs text-port-text-muted">Choose one execution mode for this repository. Existing direct-loop schedules are preserved but held in agent evaluation mode.</p>
      </div>
      <Pill tone={saved.mode === 'evaluate' ? 'accent' : 'muted'}>{saved.mode === 'evaluate' ? 'Agent evaluation' : 'Direct recommendations'}</Pill>
    </div>
    <form className="space-y-3" onSubmit={save}>
      <fieldset className="space-y-2" disabled={controlsBlocked}>
        <legend className="text-sm font-medium text-port-text">Execution mode</legend>
        <label className="flex items-start gap-2 text-sm text-port-text">
          <input type="radio" name={`${id}-mode`} checked={values.mode === 'direct'} disabled={blocked} onChange={() => change({ mode: 'direct', dryRun: true })} />
          <span>Direct recommendations <span className="block text-xs text-port-text-muted">Run individually enabled loops and start all verified rank-A recommendations.</span></span>
        </label>
        <label className="flex items-start gap-2 text-sm text-port-text">
          <input type="radio" name={`${id}-mode`} checked={values.mode === 'evaluate'} disabled={blocked} onChange={() => change({ mode: 'evaluate', dryRun: true })} />
          <span>Agent evaluation <span className="block text-xs text-port-text-muted">One scheduled Chief of Staff task for this app considers every discovered loop and option, including alternatives, or skips an insight.</span></span>
        </label>
        {values.mode === 'evaluate' && <>
          <div className="space-y-1">
            <label htmlFor={`${id}-policy`} className="block text-sm font-medium text-port-text">Evaluation policy</label>
            <select id={`${id}-policy`} aria-describedby={`${id}-policy-description`} value={values.policy}
              onChange={event => change({ policy: event.target.value })} disabled={blocked}
              className="w-full max-w-sm rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text disabled:opacity-60">
              {Object.entries(EVALUATION_POLICIES).map(([policy, option]) => <option key={policy} value={policy}>{option.label}</option>)}
            </select>
            <p id={`${id}-policy-description`} className="text-xs text-port-text-muted">{EVALUATION_POLICIES[values.policy]?.description}</p>
            <p className="text-xs text-port-text-muted">Engineering risk is not permission to bypass security screening. A policy change requires a new evaluation; it does not enable live Starts.</p>
          </div>
          <label className="flex items-center gap-2 text-sm text-port-text">
            <input type="checkbox" checked={values.dryRun} disabled={blocked && !(saved.mode === 'evaluate' && !saved.dryRun)} onChange={event => change({ dryRun: event.target.checked })} /> Evaluation dry run only
          </label>
        </>}
      </fieldset>
      {values.mode === 'evaluate' && <div className="space-y-2">
        <p className="text-xs text-port-text-muted">Verify the official browser URL for every discovered workspace. Dry runs record decisions without clicking Start. Native-active or unverified loops remain held.</p>
        {!complete && !revokingLive && <p className="text-xs text-port-warning">Complete, current workspace discovery is required before saving evaluation mode. Refresh discovered loops and resolve any discovery errors.</p>}
        {currentWorkspaces.map(workspace => <div key={workspace.workspaceId} className="flex flex-wrap items-center gap-2 rounded border border-port-border p-2">
          <div className="flex-1 min-w-0">
            <p className="text-sm text-port-text break-words">{workspace.label}</p>
            <p className="text-xs text-port-text-muted break-words">{bindingFor(workspace) ? `Verified path: ${bindingFor(workspace).workspaceSlug}/${bindingFor(workspace).browserRepoSlug}` : 'Browser URL not verified'}</p>
          </div>
          <button type="button" className="port-btn port-btn-secondary" disabled={blocked || !complete || !state.browser.connected} onClick={() => find(workspace)}>{finding === workspace.workspaceId ? 'Finding…' : bindingFor(workspace) ? 'Verify again' : 'Verify workspace URL'}</button>
        </div>)}
        {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
        {!state.browser.connected && !revokingLive && <p className="text-xs text-port-warning">Connect the managed browser and sign in to Stitch to verify workspace URLs.</p>}
      </div>}
      {revokingLive && <p className="text-xs text-port-text-muted">Switching to a dry run preserves the existing policy and verified bindings and revokes further live Starts, even when Stitch is unavailable.</p>}
      {needsConfirmation && <label className="flex items-start gap-2 text-sm text-port-warning">
        <input type="checkbox" checked={confirmed} disabled={blocked} onChange={event => setConfirmed(event.target.checked)} />
        <span>{resumesDirect ? 'I understand previously enabled direct loop schedules can resume, including live Starts.' : 'I authorize live agent evaluation to start selected Stitch recommendations when its scheduled task runs.'}</span>
      </label>}
      {changedElsewhere && <p role="alert" className="text-sm text-port-warning">The saved mode changed. Reset edits before saving again.</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="port-btn port-btn-primary" disabled={!canSave}>{saving ? <InlineStatus iconSize={14}>Saving…</InlineStatus> : 'Save app mode'}</button>
        {(dirty || changedElsewhere) && <button type="button" className="port-btn port-btn-secondary" disabled={busy || finding !== null} onClick={() => { setDraft(null); setConfirmed(false); setError(null); onClearFeedback?.(); }}>Reset mode edits</button>}
      </div>
      {feedback && (
        <p role={feedback.tone === 'error' ? 'alert' : 'status'} className={`text-xs ${feedback.tone === 'error' ? 'text-port-error' : 'text-port-success'}`}>
          {feedback.message}
        </p>
      )}
    </form>
    {saved.mode === 'evaluate' && <div className="space-y-1 border-t border-port-border pt-3">
      <p className="flex flex-wrap items-center gap-2 text-sm text-port-text"><Pill tone={saved.dryRun ? 'accent' : 'warning'}>{saved.dryRun ? 'Evaluation dry run' : 'Evaluation live mode'}</Pill><Pill>{EVALUATION_POLICIES[saved.policy]?.label ?? 'Unverified policy'}</Pill></p>
      <p className="text-xs text-port-text-muted">Configure cadence and provider in this app's <Link to={`/apps/${encodeURIComponent(app.id)}/automation`} className="text-port-accent hover:underline">Automation</Link> tab under Stitch recommendation evaluation. Saving the mode does not enable its schedule.</p>
    </div>}
    <StitchEvaluationReport config={config} appId={app.id} />
  </section>;
}
