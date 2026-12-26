// Shared identity, state and control layout for managed servers and individual Splash instances.
const STATE_META = {
  installing: { label: 'Installing', cls: 'bg-port-accent/20 text-port-accent', dot: 'bg-port-accent animate-pulse' },
  updating: { label: 'Updating', cls: 'bg-port-accent/20 text-port-accent', dot: 'bg-port-accent animate-pulse' },
  starting: { label: 'Starting', cls: 'bg-port-accent/20 text-port-accent', dot: 'bg-port-accent animate-pulse' },
  stopping: { label: 'Stopping', cls: 'bg-port-accent/20 text-port-accent', dot: 'bg-port-accent animate-pulse' },
  uninstalling: { label: 'Uninstalling', cls: 'bg-port-accent/20 text-port-accent', dot: 'bg-port-accent animate-pulse' },
  repairing: { label: 'Repairing', cls: 'bg-port-accent/20 text-port-accent', dot: 'bg-port-accent animate-pulse' },
  error: { label: 'Needs attention', cls: 'bg-port-error/20 text-port-error', dot: 'bg-port-error' },
  'port-in-use': { label: 'Port in use', cls: 'bg-port-warning/20 text-port-warning', dot: 'bg-port-warning' },
  unknown: { label: 'Status unavailable', cls: 'bg-port-border/50 text-port-text-muted', dot: 'bg-port-text-muted' },
  running: { label: 'Running', cls: 'bg-port-success/20 text-port-success', dot: 'bg-port-success animate-pulse' },
  external: { label: 'Running (external)', cls: 'bg-port-accent/10 text-port-accent', dot: 'bg-port-accent' },
  'not-ready': { label: 'Not ready', cls: 'bg-port-warning/20 text-port-warning', dot: 'bg-port-warning' },
  unrecognized: { label: 'Endpoint not verified', cls: 'bg-port-warning/20 text-port-warning', dot: 'bg-port-warning' },
  stopped: { label: 'Stopped', cls: 'bg-port-warning/20 text-port-warning', dot: 'bg-port-warning' },
  missing: { label: 'Not installed', cls: 'bg-port-border/50 text-port-text-muted', dot: 'bg-port-text-muted' },
  disabled: { label: 'Disabled', cls: 'bg-port-border/50 text-port-text-muted', dot: 'bg-port-text-muted' },
  unsupported: { label: 'Unavailable on this platform', cls: 'bg-port-border/50 text-port-text-muted', dot: 'bg-port-text-muted' },
  unavailable: { label: 'Unavailable', cls: 'bg-port-border/50 text-port-text-muted', dot: 'bg-port-text-muted' },
};

export function RuntimeState({ state, pid }) {
  const meta = STATE_META[state] ?? STATE_META.unknown;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium ${meta.cls}`}>
      <span className={`size-1.5 shrink-0 rounded-full ${meta.dot}`} />
      {meta.label}{pid ? ` (PID ${pid})` : ''}
    </span>
  );
}

export default function RuntimeInstance({ label, title, kind, state, endpoint, summary, children, actions }) {
  return (
    <section role="group" aria-label={label} className="min-w-0 space-y-3 rounded-xl border border-port-border bg-port-card p-4 @min-[38rem]:p-5 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {kind && <span className="text-xs font-medium uppercase tracking-wider text-port-text-muted">{kind}</span>}
            <RuntimeState state={state} />
          </div>
          <h3 className="text-base font-semibold text-port-text">{title}</h3>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-port-text-muted">
            {endpoint && <code className="break-all">{endpoint}</code>}
            {summary}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      </div>
      {children}
    </section>
  );
}
