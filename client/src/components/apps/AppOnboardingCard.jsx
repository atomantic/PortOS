import { useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted.js';
import { Wrench, Loader2 } from '../icons';
import {
  previewAppOnboarding, configureAppOnboarding, verifyAppOnboarding, disableAppOnboarding, prepareAppOnboardingPr,
} from '../../services/apiApps.js';

export default function AppOnboardingCard({ app, onRefresh, onStandardize, isOperating, completed }) {
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [reviewed, setReviewed] = useState(false);
  const [queued, setQueued] = useState(null);
  const active = useMounted();
  const wasStandardizing = useRef(false);

  const perform = async (action, request, apply) => {
    setBusy(action);
    setError(null);
    try {
      const result = await request();
      if (active.current) apply(result);
    } catch (err) {
      if (active.current) setError(err.message || 'Onboarding action failed.');
    } finally {
      if (active.current) setBusy(null);
    }
  };
  const preview = () => {
    setReviewed(false);
    return perform('preview', () => previewAppOnboarding(app.id, { silent: true }), setPlan);
  };
  // The socket flow runs independently of this card. Reinspect only when this
  // card asked for missing-config generation and the operation has completed.
  useEffect(() => {
    if (wasStandardizing.current && completed && !isOperating) {
      wasStandardizing.current = false;
      setPlan(null);
      setReviewed(false);
    }
  }, [completed, isOperating]);

  const reveal = () => {
    setOpen(!open);
    if (!open && !plan) void preview();
  };
  const configure = () => perform('configure', () => configureAppOnboarding(app.id, plan.token, { silent: true }), result => {
    setPlan(result);
    setReviewed(false);
    onRefresh();
  });
  const verify = () => perform('verify', () => verifyAppOnboarding(app.id, { silent: true }), result => {
    setPlan(result);
    onRefresh();
  });
  const disable = () => perform('disable', () => disableAppOnboarding(app.id, { silent: true }), () => {
    setPlan(null);
    setReviewed(false);
    onRefresh();
  });
  const prepare = destination => perform('pr', () => prepareAppOnboardingPr(app.id, destination, { silent: true }), () => {
    setQueued(destination);
  });
  const locked = Boolean(busy || isOperating);
  const saved = app.privateLaunchEnabled || Boolean(app.privateLaunchPolicy) || plan?.status === 'configured';
  const separateHost = plan?.host && plan.host !== window.location.hostname;
  const authoritativeLink = plan?.reachable === true && separateHost && app.privateLaunchHost === plan.host
    && plan.url === `http://${app.privateLaunchHost}:${app.uiPort || app.devUiPort}/` && app.overallStatus === 'online';
  return (
    <section className="border border-port-border rounded-lg p-3 space-y-3">
      <div className="flex flex-wrap gap-2 items-center justify-between">
        <div>
          <h2 className="text-sm font-medium text-port-text">PortOS standard onboarding</h2>
          <p className="text-xs text-port-text-muted">Standard startup, verified private access, and portable repository changes.</p>
        </div>
        <button type="button" onClick={reveal} aria-expanded={open} className="port-btn port-btn-tint text-xs">
          <Wrench size={14} /> {open ? 'Close onboarding' : 'Open onboarding'}
        </button>
      </div>
      {open && (
        <div className="space-y-3 text-sm">
          <p className="text-port-text-muted">Runtime status: <strong>{app.overallStatus || 'Unknown'}</strong>. A running process is not proof the browser endpoint works.</p>
          {error && <p role="alert" className="text-port-danger">{error}</p>}
          {!plan && !busy && <button type="button" onClick={preview} disabled={locked} className="port-btn port-btn-secondary">Inspect startup and private launch</button>}
          {busy === 'preview' && <div role="status" className="flex gap-2 items-center"><Loader2 size={14} className="animate-spin" /> Inspecting configuration</div>}
          {plan && (
            <>
              <p role="status">{plan.reachable === true && !authoritativeLink ? 'A previous verification succeeded, but current app status has no verified launch link. Verify again or wait for the status refresh.' : plan.message}</p>
              {plan.status === 'needs-pm2' && (
                <button type="button" disabled={locked} onClick={() => {
                  wasStandardizing.current = true;
                  onStandardize({ onlyIfMissing: true });
                }} className="port-btn port-btn-primary">Create missing PM2 configuration</button>
              )}
              {plan.status === 'ready' && separateHost && (
                <div className="space-y-2">
                  <p>Proposed private endpoint: <code className="break-all">{plan.url}</code></p>
                  <p className="text-port-text-muted">The inspection checks compatible startup syntax, not the safety of arbitrary application code. This makes the app accessible to permitted tailnet peers. The IP is separate from PortOS’s browser hostname because cookies are not isolated by port. Do not sign into PortOS using that IP. Watch and automatic restart are disabled for the private runtime so changes require a fresh PortOS start.</p>
                  <label className="flex items-start gap-2">
                    <input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} disabled={locked} />
                    <span>I reviewed the app’s network and file-serving behavior and want to enable private access.</span>
                  </label>
                  <button type="button" disabled={locked || !reviewed} onClick={configure} className="port-btn port-btn-primary">Save private launch setting</button>
                </div>
              )}
              {plan.status === 'configured' && separateHost && (
                <div className="space-y-2">
                  <p className="text-port-text-muted">Restart or start the app from its normal controls, then verify the exact private listener.</p>
                  <button type="button" disabled={locked} onClick={verify} className="port-btn port-btn-primary">Verify private launch</button>
                  {authoritativeLink && <a href={plan.url} target="_blank" rel="noopener noreferrer" className="port-btn port-btn-secondary">Open verified private endpoint</a>}
                </div>
              )}
              <button type="button" disabled={locked} onClick={preview} className="port-btn port-btn-secondary">Refresh inspection</button>
              {plan.status !== 'needs-pm2' && !saved && <button type="button" disabled={locked} onClick={() => onStandardize({})} className="port-btn port-btn-secondary">Advanced: standardize existing PM2</button>}
            </>
          )}
          {saved && (
            <div className="border-t border-port-border pt-2 space-y-2">
              <p className="text-port-text-muted">Disable private launch stops the configured PM2 process; start it again to use its original configuration.</p>
              <button type="button" disabled={locked} onClick={disable} className="port-btn port-btn-secondary">Stop and disable private launch</button>
            </div>
          )}
          <div className="border-t border-port-border pt-2 space-y-2">
            <p className="font-medium text-port-text">Prepare portable pull request</p>
            <p className="text-port-text-muted">Queue a Chief of Staff task in an isolated worktree. It will leave a PR open for review, with no machine-specific addresses, paths, or local credentials.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={locked || app.isGitRepo === false} onClick={() => prepare('origin')} className="port-btn port-btn-secondary">Prepare PR to {app.contributionMode === 'upstream' ? 'fork' : 'repository'}</button>
              {app.contributionMode === 'upstream' && (
                <button type="button" disabled={locked || app.isGitRepo === false} onClick={() => prepare('upstream')} className="port-btn port-btn-secondary">Prepare PR to upstream</button>
              )}
            </div>
            {queued && <p role="status" className="text-port-text-muted">Queued portable onboarding for {queued === 'upstream' ? 'the canonical upstream' : 'the configured repository'}. Follow the task in Chief of Staff.</p>}
          </div>
        </div>
      )}
    </section>
  );
}
