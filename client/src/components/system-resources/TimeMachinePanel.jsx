import { useState } from 'react';
import { Archive, Copy, ExternalLink, RefreshCw } from '../icons';
import Banner from '../ui/Banner';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import TimeMachineBackupWarning from './TimeMachineBackupWarning';
import { addTimeMachineExclusions, checkTimeMachineExclusions } from '../../services/apiSystem';
import { copyToClipboard } from '../../lib/clipboard';

const buttonClass = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-port-border px-3 py-2 text-sm text-port-text hover:bg-port-border/40 disabled:opacity-50';
const labels = { included: 'Included in backup', excluded: 'Excluded', unknown: 'Could not verify' };

export default function TimeMachinePanel() {
  const [result, setResult] = useState(null);
  const [selected, setSelected] = useState([]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(null);
  const [feedback, setFeedback] = useState(null);

  async function check() {
    if (busy) return;
    setBusy('check');
    setConfirming(false);
    setSelected([]);
    setFeedback(null);
    try {
      setResult(await checkTimeMachineExclusions({ silent: true }));
    } catch (error) {
      setResult(null);
      setFeedback({ tone: 'error', message: error.message || 'Could not check Time Machine.' });
    } finally {
      setBusy(null);
    }
  }

  async function add() {
    if (busy || !confirming || !selected.length) return;
    setBusy('add');
    setFeedback(null);
    try {
      const next = await addTimeMachineExclusions(selected, { silent: true });
      setResult(next);
      const verified = next.folders.filter(folder => selected.includes(folder.id) && folder.status === 'excluded').length;
      const remaining = selected.length - verified;
      setFeedback(remaining > 0
        ? { tone: 'warning', message: `${verified} of ${selected.length} verified. Recheck or use Time Machine → Options on the Mac running PortOS to add the rest.` }
        : { tone: 'success', message: 'The selected folders are now excluded.' });
    } catch (error) {
      setFeedback({ tone: 'error', message: error.message || 'Could not add exclusions. Recheck before retrying.' });
    } finally {
      setSelected([]);
      setConfirming(false);
      setBusy(null);
    }
  }

  return (
    <section className="rounded-2xl border border-port-border bg-port-card p-5" aria-labelledby="time-machine-heading">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between">
        <div>
          <h3 id="time-machine-heading" className="flex items-center gap-2 font-semibold text-port-text">
            <Archive size={16} className="text-port-accent" aria-hidden="true" /> Time Machine exclusions
          </h3>
          <p className="mt-1 text-sm text-port-text-muted">Check which rebuildable folders Time Machine backs up. PortOS won’t exclude whole harness homes, sessions, settings, or worktrees.</p>
        </div>
        <button type="button" className={`${buttonClass} shrink-0`} onClick={check} disabled={Boolean(busy)}>
          <RefreshCw size={14} aria-hidden="true" />{busy === 'check' ? 'Checking…' : 'Check Time Machine'}
        </button>
      </div>
      {feedback && <Banner className="mt-3" tone={feedback.tone}>{feedback.message}</Banner>}
      {result && !result.supported && <p className="mt-3 text-sm text-port-text-muted">Time Machine is only available on macOS.</p>}
      {result?.supported && (
        <div className="mt-3 space-y-3">
          <TimeMachineBackupWarning result={result} onResult={setResult} />
          {result.folders.length === 0 && <p className="text-sm text-port-text-muted">No supported cache folders were found.</p>}
          <ul className="divide-y divide-port-border">
            {result.folders.map(folder => (
              <li key={folder.id} className="flex min-w-0 items-start gap-3 py-2 text-sm">
                <label className="flex min-w-0 flex-1 items-start gap-2">
                  <input className="mt-1" type="checkbox" checked={selected.includes(folder.id)}
                    disabled={folder.status !== 'included' || confirming || Boolean(busy)}
                    onChange={event => setSelected(current => event.target.checked ? [...current, folder.id] : current.filter(id => id !== folder.id))}
                    aria-label={`Select ${folder.label}: ${folder.path}`} />
                  <span className="min-w-0">
                    <span className="block text-port-text">{folder.label} · {labels[folder.status]}</span>
                    <code className="block break-all text-xs text-port-text-muted">{folder.path}</code>
                  </span>
                </label>
                <button type="button" className={`${buttonClass} pointer-coarse:min-h-11 pointer-coarse:min-w-11`} aria-label={`Copy ${folder.path}`}
                  onClick={() => copyToClipboard(folder.path, 'Path copied')}>
                  <Copy size={14} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          {confirming
            ? <InlineConfirmRow tone="warning" question={`Exclude ${selected.length} selected folder(s) from future Time Machine backups?`}
                confirmText={busy === 'add' ? 'Adding…' : 'Add exclusions'} onConfirm={add} onCancel={() => setConfirming(false)}
                confirmDisabled={Boolean(busy)} cancelDisabled={Boolean(busy)} />
            : <button className={buttonClass} type="button" disabled={selected.length === 0 || Boolean(busy)}
                onClick={() => setConfirming(true)}>Review selected exclusions</button>}
          <p className="text-xs text-port-text-muted">Quick exclusions follow the folder. Check again if an app deletes and recreates its cache. For manual changes, open Time Machine settings on the Mac running PortOS.</p>
          <a className="inline-flex items-center gap-1 text-sm text-port-accent hover:underline" href={result.settingsUrl}>
            <ExternalLink size={14} aria-hidden="true" /> Open Time Machine settings
          </a>
        </div>
      )}
    </section>
  );
}
