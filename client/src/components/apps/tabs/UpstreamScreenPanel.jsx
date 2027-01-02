// Shows the safety check of an upstream repository and lets the operator allow what it found.

import { useEffect, useRef, useState } from 'react';
import { ShieldCheck } from '../../icons';
import Banner from '../../ui/Banner';
import { allowUpstreamFindings, checkUpstreamScreen, getUpstreamScreen } from '../../../services/apiApps.js';
import { formatDateTime } from '../../../lib/formatters.js';
import UpstreamFindingList from './UpstreamFindingList';

const summary = (result) => {
  if (!result) return 'PortOS checks this repository before each agent run.';
  const checked = `Checked ${formatDateTime(result.checkedAt)}`;
  if (result.held) return `${checked}. Agents wait until you allow what was found.`;
  return result.findings.length ? `${checked}. Nothing is stopping agents.` : `${checked}. Nothing found.`;
};

export default function UpstreamScreenPanel({ appId }) {
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  // Only the newest request for this app may write the panel.
  const requestRef = useRef(0);

  useEffect(() => {
    const request = ++requestRef.current;
    setResult(null);
    setError('');
    setBusy(null);
    // The stored result is optional context; a failed read leaves the "checks before each run" line.
    getUpstreamScreen(appId).then(({ result: latest }) => {
      if (requestRef.current === request) setResult(latest);
    }, () => {});
    return () => { requestRef.current += 1; };
  }, [appId]);

  const run = async (kind, action) => {
    const request = ++requestRef.current;
    setBusy(kind);
    setError('');
    try {
      const { result: next } = await action();
      if (requestRef.current === request) setResult(next);
    } catch (err) {
      if (requestRef.current === request) setError(err?.message || 'The repository check failed.');
    }
    if (requestRef.current === request) setBusy(null);
  };

  const held = (result?.findings || []).filter(({ severity, allowed }) => severity === 'hold' && !allowed);

  return (
    <section aria-labelledby={`upstream-screen-${appId}`} className="mb-4 space-y-3 rounded-lg border border-port-border bg-port-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 id={`upstream-screen-${appId}`} className="flex items-center gap-2 text-sm font-medium text-port-text">
            <ShieldCheck size={16} aria-hidden="true" /> Repository safety check
          </h3>
          <p role="status" className="text-xs text-port-text-muted">{summary(result)}</p>
        </div>
        <button
          type="button"
          className="port-btn port-btn-secondary min-h-[40px]"
          disabled={Boolean(busy)}
          onClick={() => run('check', () => checkUpstreamScreen(appId))}
        >
          {busy === 'check' ? 'Checking…' : 'Check repository'}
        </button>
      </div>
      {error && <Banner tone="error" size="sm">{error}</Banner>}
      {result?.findings.length > 0 && <UpstreamFindingList findings={result.findings} />}
      {held.length > 0 && (
        <button
          type="button"
          className="port-btn port-btn-primary min-h-[40px]"
          disabled={Boolean(busy)}
          onClick={() => run('allow', () => allowUpstreamFindings(appId, held.map(({ key }) => key)))}
        >
          {busy === 'allow' ? 'Saving…' : 'Allow these and let agents run'}
        </button>
      )}
    </section>
  );
}
