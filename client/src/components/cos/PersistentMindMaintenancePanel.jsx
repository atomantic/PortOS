import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Eraser, ShieldCheck } from 'lucide-react';
import { cleanupPersistentMind } from '../../services/apiAgents.js';
import Banner from '../ui/Banner';

export default function PersistentMindMaintenancePanel({
  selfCleanupEnabled = false,
  onOpenTools,
  onCleaned,
}) {
  const idPrefix = useId();
  const [confirmation, setConfirmation] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);

  const cleanup = async () => {
    if (pending || confirmation !== 'CLEAR') return;
    setPending(true);
    setError(null);
    setResult(null);
    await cleanupPersistentMind({
      scopes: ['context'],
      confirmation: 'CLEAR',
    }, { silent: true })
      .then(async (next) => {
        setResult(next);
        setConfirmation('');
        await onCleaned?.(next);
      })
      .catch((nextError) => setError(nextError?.message || 'Could not clean the persistent mind'))
      .finally(() => setPending(false));
  };

  return (
    <div className="space-y-4">
      <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby="mind-cleanup-heading">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="mind-cleanup-heading" className="flex items-center gap-2 text-sm font-semibold text-port-text">
              <Eraser size={17} aria-hidden="true" /> Rebuild derived context
            </h3>
            <p className="mt-1 max-w-3xl text-xs text-port-text-muted">This stops the mind and clears cached rollups and failure state. A later wake can rebuild context from the retained history.</p>
          </div>
          <span className="rounded-full border border-port-border px-2.5 py-1 text-xs text-port-text-muted">Machine-local only</span>
        </div>

        <div className="mt-4 rounded border border-port-success/40 bg-port-success/5 p-3 text-xs text-port-text">
          <p className="flex items-center gap-2 font-medium"><ShieldCheck size={16} aria-hidden="true" /> Core identity and important memories survive cleanup</p>
          <p className="mt-1 text-port-text-muted">Only the mind can prune its memories and clear its history.</p>
          <Link to="/cos/mind?panel=memories" className="mt-2 inline-block font-medium text-port-accent hover:underline">Review memory protection</Link>
        </div>

        <div className="mt-4 rounded border border-port-warning/40 bg-port-warning/10 p-3">
          <label htmlFor={`${idPrefix}-confirmation`} className="text-xs font-medium text-port-text">Type CLEAR to clear cached context</label>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <input id={`${idPrefix}-confirmation`} value={confirmation} disabled={pending} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" className="min-w-0 flex-1 rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text disabled:opacity-50" />
            <button type="button" onClick={cleanup} disabled={pending || confirmation !== 'CLEAR'} className="inline-flex min-h-10 items-center justify-center gap-2 rounded bg-port-warning px-4 text-sm font-medium text-black disabled:cursor-not-allowed disabled:opacity-50">
              <Eraser size={16} className={pending ? 'animate-pulse' : ''} aria-hidden="true" /> {pending ? 'Cleaning…' : 'Clear cached context'}
            </button>
          </div>
        </div>
      </section>

      {error && (
        <Banner tone="error" title="Cleanup failed">
          {error}. Some cleanup steps may already have completed; reload to inspect the current state before retrying.
        </Banner>
      )}
      {result && (
        <Banner tone="success" title="Mindspace cleaned">
          Cleared {result.rollupsCleared || 0} context rollups. Persistent Mind is stopped.
        </Banner>
      )}

      <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby="mind-self-cleanup-heading">
        <h3 id="mind-self-cleanup-heading" className="flex items-center gap-2 text-sm font-semibold text-port-text"><ShieldCheck size={16} aria-hidden="true" /> Self-maintenance authority</h3>
        <p className="mt-1 text-xs text-port-text-muted">
          {selfCleanupEnabled
            ? 'During a turn, the mind can change protection on its non-core memories, archive standard memories, and clear earlier conversation history.'
            : 'Self-cleanup is off by default. Grant it in Tools if the mind should be able to discard stale state on its own.'}
        </p>
        {!selfCleanupEnabled && onOpenTools && <button type="button" onClick={onOpenTools} className="mt-3 rounded border border-port-border px-3 py-1.5 text-xs font-medium text-port-accent hover:border-port-accent">Open Tools permissions</button>}
      </section>
    </div>
  );
}
