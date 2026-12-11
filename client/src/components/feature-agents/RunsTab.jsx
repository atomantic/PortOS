import { useCallback, useState } from 'react';
import { Play, ChevronDown, ChevronRight } from '../icons';
import { getFeatureAgentRuns } from '../../services/apiAgents.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import ListLoadError from '../ui/ListLoadError';
import BrailleSpinner from '../BrailleSpinner';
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
        <Play size={48} className="mx-auto text-gray-600 mb-4" />
        <h3 className="text-lg font-medium text-gray-400 mb-2">No Runs Yet</h3>
        <p className="text-sm text-gray-600">Activate the agent or trigger a manual run to see history here.</p>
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
            onClick={() => setExpanded(prev => ({ ...prev, [rowKey]: !prev[rowKey] }))}
            className="w-full flex items-center gap-3 p-3 text-left hover:bg-port-border/30 rounded-lg transition-colors"
          >
            {expanded[rowKey] ? <ChevronDown size={14} className="text-gray-500 shrink-0" /> : <ChevronRight size={14} className="text-gray-500 shrink-0" />}
            <span className={`text-xs px-2 py-0.5 rounded shrink-0 ${
              run.status === 'completed' ? 'bg-port-success/10 text-port-success' :
              run.status === 'error' ? 'bg-port-error/10 text-port-error' :
              'bg-gray-500/10 text-gray-400'
            }`}>
              {run.status || 'unknown'}
            </span>
            <span className="text-sm text-gray-300 flex-1 truncate">{run.summary || 'No summary'}</span>
            <span className="text-xs text-gray-600 shrink-0">{timeAgo(run.completedAt)}</span>
          </button>

          {expanded[rowKey] && (
            <div className="px-4 pb-3 space-y-2 border-t border-port-border mt-1 pt-2">
              {run.branchName && <p className="text-xs font-mono text-gray-400 break-all">{run.branchName}</p>}
              {run.filesChanged?.length > 0 && (
                <div>
                  <span className="text-xs text-gray-500">Files changed:</span>
                  <div className="mt-1 space-y-0.5">
                    {run.filesChanged.map((f, j) => (
                      <div key={j} className="text-xs font-mono text-gray-400">{f}</div>
                    ))}
                  </div>
                </div>
              )}
              {run.learnings && (
                <div>
                  <span className="text-xs text-gray-500">Learnings:</span>
                  <p className="text-xs text-gray-400 mt-1">{run.learnings}</p>
                </div>
              )}
            </div>
          )}
        </div>
        );
      })}
    </div>
  );
}
