import ProgressBar from '../../ui/ProgressBar.jsx';
/**
 * A scene card's render status: "Queued" until the media-job queue reports the
 * job started, then "Running" with a bar once it reports progress (fraction
 * 0..1, from `*-gen:progress` socket events — never polled). Renders nothing
 * while no render is in flight for the scene. `retry` (from the lane) replaces
 * the bar while a busy provider's lane waits to resend. `onCancel` adds a small
 * Cancel beside the status (a render with a queue job), so a busy provider's
 * resend loop can be stopped from the shot. `onRunNext` (a job still waiting
 * in the queue) adds "Run next", which moves it to the front of its lane.
 */
export default function SceneRenderProgress({ kind, generating, progress, retry = null, onCancel = null, canceling = false, onRunNext = null, movingNext = false }) {
  if (!generating) return null;
  const cancel = onCancel && (
    <button type="button" onClick={onCancel} disabled={canceling} aria-label={`Cancel ${kind.toLowerCase()} render`}
      className="min-h-[44px] rounded border border-port-border px-2 text-[11px] text-port-text hover:bg-port-border disabled:opacity-40 pointer-fine:sm:min-h-[24px]">
      {canceling ? 'Canceling…' : 'Cancel'}
    </button>
  );
  const runNext = onRunNext && !progress && (
    <button type="button" onClick={onRunNext} disabled={movingNext} aria-label={`Run ${kind.toLowerCase()} render next`}
      className="min-h-[44px] rounded border border-port-border px-2 text-[11px] text-port-text hover:bg-port-border disabled:opacity-40 pointer-fine:sm:min-h-[24px]">
      {movingNext ? 'Moving…' : 'Run next'}
    </button>
  );
  if (retry) {
    const seconds = Math.max(0, Math.ceil((retry.inMs || 0) / 1000));
    const wait = seconds >= 60 ? `${Math.ceil(seconds / 60)} min` : `${seconds} s`;
    return (
      <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-port-warning" data-testid="scene-render-progress"
        title="The provider is busy. PortOS resends the render on its own.">
        {kind} busy · retry {retry.attempt}/{retry.of} in {wait}
        {cancel}
      </span>
    );
  }
  const running = !!progress;
  const fraction = typeof progress?.progress === 'number' ? progress.progress : null;
  const pct = fraction == null ? null : Math.round(fraction * 100);
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-port-text-muted" data-testid="scene-render-progress">
      <span>{kind} {running ? 'running' : 'queued'}{pct != null ? ` ${pct}%` : ''}</span>
      {pct != null && (
        <ProgressBar
          percent={pct}
          label={`${kind} render progress`}
          valueText={`${pct}%`}
          track="border"
          className="min-w-12 max-w-12"
        />
      )}
      {runNext}
      {cancel}
    </span>
  );
}
