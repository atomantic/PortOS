import { Clock, Target, GitBranch } from '../icons';
import FeatureAgentActions from './FeatureAgentActions';
import { STATUS_COLORS, STATUS_BG, PRIORITY_COLORS, describeFeatureAgentSchedule, AUTONOMY_LABELS, timeAgo } from './constants';

export default function OverviewTab({ agent, onStart, onPause, onResume, onStop, onTrigger, isPending }) {
  const statusColor = STATUS_COLORS[agent.status] || 'text-port-text-muted';
  const statusBg = STATUS_BG[agent.status] || 'bg-port-border/50';

  return (
    <div className="space-y-6">
      {/* Status + Actions */}
      <div className="bg-port-card border border-port-border rounded-xl p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
          <div className="flex flex-wrap items-center gap-3">
            <span className={`inline-flex items-center gap-1 text-sm px-3 py-1 rounded-full font-medium ${statusColor} ${statusBg}`}>
              {agent.status}
            </span>
            <span className={`text-sm ${PRIORITY_COLORS[agent.priority]}`}>{agent.priority} priority</span>
            <span className="text-sm text-port-text-muted">{AUTONOMY_LABELS[agent.autonomyLevel] || agent.autonomyLevel}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <FeatureAgentActions agent={agent} size="md" onStart={onStart} onPause={onPause} onResume={onResume} onStop={onStop} onTrigger={onTrigger} isPending={isPending} />
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div>
            <div className="text-xs text-port-text-muted mb-1">Total Runs</div>
            <div className="text-lg font-bold text-port-text">{agent.runCount || 0}</div>
          </div>
          <div>
            <div className="text-xs text-port-text-muted mb-1">Last Run</div>
            <div className="text-sm text-port-text">{timeAgo(agent.lastRunAt)}</div>
          </div>
          <div>
            <div className="text-xs text-port-text-muted mb-1">Schedule</div>
            <div className="text-sm text-port-text">{describeFeatureAgentSchedule(agent.schedule)}</div>
          </div>
          <div>
            <div className="text-xs text-port-text-muted mb-1">Created</div>
            <div className="text-sm text-port-text">{timeAgo(agent.createdAt)}</div>
          </div>
        </div>
      </div>

      {/* Persona */}
      {agent.persona && (
        <div className="bg-port-card border border-port-border rounded-xl p-5">
          <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider mb-3">Persona</h2>
          <p className="text-sm text-port-text whitespace-pre-wrap">{agent.persona}</p>
        </div>
      )}

      {/* Goals */}
      <div className="bg-port-card border border-port-border rounded-xl p-5">
        <div className="flex items-center gap-2 mb-3">
          <Target size={16} className="text-port-accent" />
          <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Goals</h2>
        </div>
        {agent.goals?.length > 0 ? (
          <ul className="space-y-2">
            {agent.goals.map((goal, i) => (
              <li key={i} className="flex items-start gap-2 text-sm text-port-text">
                <span className="text-port-accent mt-0.5">-</span>
                <span>{goal}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-port-text-subtle">No goals defined</p>
        )}
      </div>

      {/* Git */}
      <div className="bg-port-card border border-port-border rounded-xl p-5">
        <div className="flex items-center gap-2 mb-3">
          <GitBranch size={16} className="text-port-accent" />
          <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Git</h2>
        </div>
        <p className="text-sm text-port-text-muted">
          Each new run gets its own branch and uses the app’s Workflow settings.
        </p>
      </div>

      {/* Recent Runs */}
      {agent.recentRuns?.length > 0 && (
        <div className="bg-port-card border border-port-border rounded-xl p-5">
          <div className="flex items-center gap-2 mb-3">
            <Clock size={16} className="text-port-accent" />
            <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Recent Runs</h2>
          </div>
          <div className="space-y-2">
            {agent.recentRuns.map((run, i) => (
              <div key={i} className="flex items-center gap-3 text-sm py-1.5 border-b border-port-border last:border-0">
                <span className={`text-xs px-2 py-0.5 rounded ${
                  run.status === 'completed' ? 'bg-port-success/10 text-port-success' :
                  'bg-port-error/10 text-port-error'
                }`}>
                  {run.status}
                </span>
                <span className="text-port-text-muted flex-1 truncate">{run.summary || 'No summary'}</span>
                <span className="text-port-text-subtle shrink-0">{timeAgo(run.completedAt)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
