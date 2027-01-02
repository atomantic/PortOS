import { useCallback } from 'react';
import { Link } from '../../../lib/router/index.js';
import { getMemoryRuns } from '../../../services/apiMemory.js';
import { formatDateTime } from '../../../lib/formatters';
import useListResource from '../../../hooks/useListResource';
import ListLoadError from '../../ui/ListLoadError';

/**
 * "Used by recent runs" — agent runs whose prompt included this memory, from a
 * bounded scan of recent run records (GET /api/memory/:id/runs, #10495).
 */
export default function MemoryRunsUsedBy({ memoryId }) {
  const fetchRuns = useCallback(
    () => getMemoryRuns(memoryId, { silent: true }).then(res => res?.runs || []),
    [memoryId],
  );
  const { items: runs, state, error, retry } = useListResource(fetchRuns);

  if (state === 'error') return <ListLoadError what="recent runs that used this memory" error={error} onRetry={retry} />;
  if (runs.length === 0) return null;
  return (
    <div>
      <span className="block text-sm text-gray-400 mb-2">Used by recent runs</span>
      <ul className="space-y-1 text-xs text-gray-400">
        {runs.map(run => (
          <li key={run.runId} className="flex flex-wrap items-center gap-2">
            {run.agentId
              ? <Link to={`/cos/agents/${encodeURIComponent(run.agentId)}`} className="font-mono text-port-accent hover:text-port-accent/80">{run.agentId.slice(0, 8)}</Link>
              : <span className="font-mono">{run.runId.slice(0, 8)}</span>}
            {run.startTime && <span>{formatDateTime(run.startTime)}</span>}
            {run.outcome === 'waiting' ? <span>waiting for GitHub</span>
              : run.success === false && <span className="text-port-error">failed</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
