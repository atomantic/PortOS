export const daemonStatusLabel = (running, paused = false) => (!running ? 'Stopped' : paused ? 'Paused' : 'Running');

export default function StatusIndicator({ running, paused = false }) {
  const label = daemonStatusLabel(running, paused);
  const tone = !running
    ? 'bg-port-card text-port-text border border-port-text-muted/60 font-medium'
    : paused
      ? 'bg-port-warning/20 text-port-warning border border-port-warning/40'
      : 'bg-port-success/20 text-port-success border border-port-success/40';
  const dot = !running
    ? 'bg-port-text-muted'
    : paused
      ? 'bg-port-warning'
      : 'bg-port-success animate-pulse';
  return (
    <div className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-sm ${tone}`}>
      <span className={`w-2 h-2 rounded-full ${dot}`} />
      {label}
    </div>
  );
}
