import { useTimeTick } from '../../../hooks/useTimeTick.js';
import { formatDurationMs } from '../../../lib/formatters.js';
import { isBlenderJobActive } from '../../../lib/musicVideoBlender.js';

/** How long a job has been running, ticking once a second, or how long it took. */
export default function JobElapsed({ job }) {
  const active = isBlenderJobActive(job) && job.status !== 'queued';
  const now = useTimeTick(1000, { enabled: active });
  const started = Date.parse(job.startedAt || '');
  if (!Number.isFinite(started) || job.status === 'queued') return null;
  const end = active ? now : Date.parse(job.finishedAt || '');
  if (!Number.isFinite(end)) return null;
  return <span>{formatDurationMs(Math.max(0, end - started))}</span>;
}
