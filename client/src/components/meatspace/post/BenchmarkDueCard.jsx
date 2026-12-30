import { Target } from '../../icons';
import { Link } from '../../../lib/router/index.js';
import { buildPostLauncherLink } from '../../../lib/returnPath.js';

export default function BenchmarkDueCard({ from = null, returnTo = null }) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-port-border bg-port-card px-4 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-port-text">
          Foundation Benchmark due
        </p>
        <p className="text-xs text-port-text-muted">
          Optional two-drill fixed battery to track progress over time.
        </p>
      </div>
      <Link
        to={buildPostLauncherLink({ start: 'benchmark', from, returnTo })}
        className="port-btn port-btn-secondary shrink-0 flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 text-sm"
      >
        <Target size={15} aria-hidden="true" />
        Start Foundation Benchmark
      </Link>
    </div>
  );
}
