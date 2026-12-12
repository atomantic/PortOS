export default function WidgetUnavailable({ onRetry, message = 'Unavailable' }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
      <span role="status">{message}</span>
      <span aria-hidden="true">·</span>
      <button
        type="button"
        onClick={onRetry}
        className="rounded border border-port-border px-2 py-1 text-port-accent hover:bg-port-border focus-visible:outline-port-accent pointer-coarse:min-h-11"
      >
        Retry
      </button>
    </div>
  );
}
