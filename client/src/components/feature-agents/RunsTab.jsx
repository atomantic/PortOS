import { useCallback, useState } from 'react';
import { Play, ChevronDown, ChevronRight } from '../icons';
import { getFeatureAgentRuns } from '../../services/apiAgents.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import ListLoadError from '../ui/ListLoadError';
import BrailleSpinner from '../BrailleSpinner';
import { Link } from '../../lib/router/index.js';
import { agentPath } from '../cos/crossLinks.js';
import { timeAgo } from './constants';

// A finished run lands in this agent's history; other agents' completions are not ours to re-read.
const RUN_EVENTS = ['cos:feature-agent:run-complete'];

export default function RunsTab({ agent }) {
  // Scope the resource and expanded rows to this agent, including the first render after a switch.
  return <AgentRuns key={agent.id} agentId={agent.id} />;
}

function AgentRuns({ agentId }) {
  const fetchRuns = useCallback(async () => {
    const runs = await getFeatureAgentRuns(agentId, 50, { silent: true });
    if (!Array.isArray(runs)) throw new Error('Invalid runs response');
    return runs;
  }, [agentId]);
  const matchesAgent = useCallback(payload => payload?.id === agentId, [agentId]);
  // A failed re-read keeps the last good list; only a failed first read is an error state.
  const { data, loading, error, refetch } = useSocketResource(fetchRuns, {
    namespace: 'cos', events: RUN_EVENTS, resourceKey: agentId, matchesEvent: matchesAgent,
  });
  const runs = data ?? [];
  const [expanded, setExpanded] = useState({});

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center h-32">
        <BrailleSpinner text="Loading runs" />
      </div>
    );
  }

  if (!data && error) return <ListLoadError what="runs" onRetry={refetch} />;

  if (runs.length === 0) {
    return (
      <div className="text-center py-16">
        <Play size={48} className="mx-auto text-port-text-subtle mb-4" />
        <h2 className="text-lg font-medium text-port-text-muted mb-2">No Runs Yet</h2>
        <p className="text-sm text-port-text-subtle">Activate the agent or trigger a manual run to see history here.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {runs.map((run, i) => {
        // Newest-first history grows at the top, so expansion follows the run, not its position.
        const rowKey = run.id || i;
        return (
        <div key={rowKey} className="bg-port-card border border-port-border rounded-lg">
          <button
            type="button"
            aria-expanded={Boolean(expanded[rowKey])}
            onClick={() => setExpanded(prev => ({ ...prev, [rowKey]: !prev[rowKey] }))}
            className="w-full flex items-center gap-3 p-3 text-left hover:bg-port-border/30 rounded-lg transition-colors"
          >
            {expanded[rowKey] ? <ChevronDown aria-hidden="true" size={14} className="text-port-text-muted shrink-0" /> : <ChevronRight aria-hidden="true" size={14} className="text-port-text-muted shrink-0" />}
            <span className={`text-xs px-2 py-0.5 rounded shrink-0 ${
              run.status === 'completed' ? 'bg-port-success/10 text-port-success' :
              run.status === 'error' ? 'bg-port-error/10 text-port-error' :
              'bg-port-border/50 text-port-text-muted'
            }`}>
              {run.status || 'unknown'}
            </span>
            <span className="text-sm text-port-text flex-1 truncate">{run.summary || 'No summary'}</span>
            <span className="text-xs text-port-text-subtle shrink-0">{timeAgo(run.completedAt)}</span>
          </button>

          {expanded[rowKey] && (
            <div className="px-4 pb-3 space-y-2 border-t border-port-border mt-1 pt-2">
              {run.branchName && <p className="text-xs font-mono text-port-text-muted break-all">{run.branchName}</p>}
              {run.outcome && <p className="text-xs text-port-text-muted">Outcome: {run.outcome}</p>}
              {run.agentId && (
                <Link to={agentPath(run.agentId)} className="text-xs text-port-accent underline">View agent transcript</Link>
              )}
            </div>
          )}
        </div>
        );
      })}
    </div>
  );
}
