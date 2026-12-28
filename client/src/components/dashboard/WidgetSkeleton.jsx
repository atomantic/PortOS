import { Loader2 } from '../icons';

// Placeholder rendered while a lazy-loaded dashboard widget is in flight.
// Fills the grid cell so the dashboard layout doesn't reflow during fetch.
export default function WidgetSkeleton({ label, status }) {
  const statusText = status ?? (label ? `Loading ${label}…` : 'Loading…');
  return (
    <div
      role="status"
      aria-label={status ?? (label ? `Loading ${label}` : 'Loading widget')}
      className="h-full w-full rounded-xl border border-port-border bg-port-card px-4 py-3 flex flex-col items-center justify-center gap-2 text-center"
    >
      {label && <span className="text-sm font-medium text-port-text">{label}</span>}
      <span className="inline-flex items-center gap-1.5 text-xs text-port-text-muted">
        <Loader2 size={14} className="animate-spin text-port-accent shrink-0" aria-hidden="true" />
        <span>{statusText}</span>
      </span>
    </div>
  );
}
