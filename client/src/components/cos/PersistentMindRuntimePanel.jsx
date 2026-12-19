import ProgressBar from '../ui/ProgressBar.jsx';
import { Brain, Cpu, Gauge } from '../icons';
import { formatBytes, formatCount } from '../../lib/formatters.js';

const RESIDENCY_STATES = {
  loaded: 'Loaded in memory',
  'not-loaded': 'Not loaded',
  'provider-managed': 'Provider-managed',
  unconfigured: 'Not configured',
};

// "Running now" alone answered the wrong question during a turn: a cold local
// model that has not finished loading looks exactly like one mid-inference, and
// that ambiguity is what made a slow start indistinguishable from a hang.
const residencyLabel = (runtime) => {
  const status = runtime?.inference?.residency?.status;
  const state = RESIDENCY_STATES[status] || 'Status unknown';
  if (!runtime?.inference?.active) return state;
  return status === 'provider-managed' || status === 'unconfigured'
    ? 'Running now'
    : `Running now · ${state.toLowerCase()}`;
};

export default function PersistentMindRuntimePanel({ runtime, error, loading, onOpenContext }) {
  const context = runtime?.context;
  const memory = runtime?.system?.memory;
  const processMemory = runtime?.system?.process;
  const residency = runtime?.inference?.residency;
  const usagePercent = Number.isFinite(memory?.usagePercent) ? memory.usagePercent : null;
  const ContextSurface = onOpenContext ? 'button' : 'div';

  return (
    <section aria-label="Persistent mind runtime" className="grid gap-3 md:grid-cols-3">
      <ContextSurface {...(onOpenContext ? { type: 'button', onClick: onOpenContext } : {})} className={`rounded border border-port-border bg-port-card p-3 text-left ${onOpenContext ? 'hover:bg-port-border/20' : ''}`}>
        <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-port-accent"><Brain size={15} aria-hidden="true" /> Effective context</span>
        <span className="mt-2 block text-lg font-semibold text-port-text">~{formatCount(context?.approximateTokens)} tokens</span>
        <span className="mt-1 block text-xs text-port-text-muted">
          {formatCount(context?.chars)} / {formatCount(context?.maxChars)} characters · {formatCount(context?.memoryCount)} curated memories · summary {context?.summaryState || 'unknown'}
        </span>
      </ContextSurface>

      <div className="rounded border border-port-border bg-port-card p-3">
        <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-port-accent"><Gauge size={15} aria-hidden="true" /> System memory</span>
        <span className="mt-2 block text-lg font-semibold text-port-text">{memory ? `${formatBytes(memory.used)} / ${formatBytes(memory.total)}` : '—'}</span>
        {usagePercent !== null && (
          <ProgressBar
            percent={usagePercent}
            label="System memory use"
            role="meter"
            valueText={`${usagePercent}% used`}
            track="border"
            className="mt-2"
          />
        )}
        <span className="mt-1 block text-xs text-port-text-muted">{usagePercent === null ? 'Usage unavailable' : `${usagePercent}% used`} · PortOS RSS {processMemory ? formatBytes(processMemory.rss) : '—'} · heap {processMemory ? formatBytes(processMemory.heapUsed) : '—'}</span>
      </div>

      <div className="rounded border border-port-border bg-port-card p-3">
        <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-port-accent"><Cpu size={15} aria-hidden="true" /> Model activity</span>
        <span className="mt-2 block text-lg font-semibold text-port-text">{residencyLabel(runtime)}</span>
        <span className="mt-1 block break-words text-xs text-port-text-muted">
          {runtime?.inference?.providerId || 'No provider'} · {runtime?.inference?.model || 'No model'}
          {residency?.backend ? ` · ${residency.backend}` : ''}
          {residency?.memoryBytes ? ` · ${formatBytes(residency.memoryBytes)}` : ''}
        </span>
        {runtime?.system?.cpu && <span className="mt-1 block text-xs text-port-text-muted">Host load {runtime.system.cpu.loadAvg1m.toFixed(2)} across {runtime.system.cpu.cores} cores</span>}
      </div>

      {(loading || error) && (
        <p role="status" className={`md:col-span-3 text-xs ${error ? 'text-port-warning' : 'text-port-text-muted'}`}>
          {error ? `Live telemetry delayed: ${error}. Showing the last successful snapshot when available.` : 'Refreshing live telemetry…'}
        </p>
      )}
    </section>
  );
}
