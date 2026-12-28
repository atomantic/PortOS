// Inline "not saved" status with Retry for a Film slot whose last save failed (finishing, blocking).

export default function FilmSaveError({ label, error, onRetry }) {
  if (!error) return null;
  return (
    <p role="alert" className="text-[11px] text-port-error">
      {label} not saved: {error}
      <button type="button" onClick={onRetry} className="ml-2 min-h-[44px] px-3 rounded border border-port-border text-white hover:bg-port-border/50 focus:outline-hidden focus:ring-2 focus:ring-port-accent">
        Retry
      </button>
    </p>
  );
}
