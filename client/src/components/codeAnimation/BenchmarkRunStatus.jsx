import { ExternalLink } from '../icons';
import { Link } from '../../lib/router/index.js';
import { timeAgo } from '../../lib/formatters';
import RunStatusChip from '../htmlPages/RunStatusChip';

const runModel = (run) => [run.route?.providerName, run.modelId].filter(Boolean).join(' · ');

function runDetail(run) {
  if (run.status === 'queued') return `queued ${timeAgo(run.createdAt, 'just now')}`;
  if (run.status === 'generating') return `started ${timeAgo(run.startedAt, 'just now')}`;
  if (run.status === 'failed') return run.error || 'Failed';
  return `finished ${timeAgo(run.finishedAt, 'just now')}`;
}

/** The benchmark runs the panel tracks. Finished films appear in the Code Animation gallery. */
export default function BenchmarkRunStatus({ runs }) {
  if (!runs.length) return null;
  return (
    <div className="space-y-1.5" aria-live="polite">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-gray-300">Benchmark runs</h3>
        <Link to="/code-animation/gallery" className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline">
          Open gallery <ExternalLink size={12} aria-hidden="true" />
        </Link>
      </div>
      <ul className="space-y-1">
        {runs.map((run) => (
          <li key={run.id} className="flex flex-wrap items-center gap-2 rounded border border-port-border bg-port-bg px-2 py-1.5 text-xs">
            <RunStatusChip run={run} />
            <span className="min-w-0 truncate text-gray-200">{runModel(run)}</span>
            <span className={`ml-auto ${run.status === 'failed' ? 'text-port-error' : 'text-gray-500'}`}>{runDetail(run)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
