import { Bell, BellOff } from '../../icons';

export function watchStatus(watch) {
  if (!watch) return null;
  if (!watch.settings.enabled || watch.settings.paused) return 'Paused';
  if (watch.lastStatus === 'stale') return 'Stale';
  return watch.baselineSeededAt ? 'Watching' : 'Waiting for baseline';
}

export default function SourceWatchButton({ source, watch, onOpen }) {
  const status = watchStatus(watch);
  const Icon = status === 'Paused' ? BellOff : Bell;
  const label = status ? `Watch for changes (${status})` : 'Watch for changes';
  return (
    <button
      type="button"
      onClick={() => onOpen(source.id)}
      aria-label={`${label} for ${source.title || source.url}`}
      title={label}
      className={`inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded border border-port-border hover:border-port-accent hover:text-port-accent ${status === 'Stale' ? 'text-port-warning' : watch ? 'text-port-accent' : 'text-gray-400'}`}
    >
      <Icon size={14} />
    </button>
  );
}
