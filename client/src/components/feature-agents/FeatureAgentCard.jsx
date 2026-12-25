import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Trash2 } from '../icons';
import { STATUS_COLORS, STATUS_BG, PRIORITY_COLORS, describeFeatureAgentSchedule, timeAgo } from './constants';
import FeatureAgentActions from './FeatureAgentActions';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';

export default function FeatureAgentCard({ agent, onStart, onPause, onResume, onStop, onTrigger, isPending, onDelete }) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const statusColor = STATUS_COLORS[agent.status] || 'text-port-text-muted';
  const statusBg = STATUS_BG[agent.status] || 'bg-port-border/50';
  const priorityColor = PRIORITY_COLORS[agent.priority] || 'text-port-text-muted';

  return (
    <div className="bg-port-card border border-port-border rounded-xl p-5 hover:border-port-accent/30 transition-colors">
      <div className="flex items-start justify-between mb-3">
        <Link to={`/feature-agents/${agent.id}/overview`} className="flex-1 min-w-0">
          <h2 className="text-port-text font-medium truncate hover:text-port-accent transition-colors">
            {agent.name}
          </h2>
          <p className="text-sm text-port-text-muted mt-1 line-clamp-2">{agent.description}</p>
        </Link>
        <div className="flex items-center gap-2 ml-3 shrink-0">
          <span className={`inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full ${statusColor} ${statusBg}`}>
            {agent.status}
          </span>
          <span className={`text-xs ${priorityColor}`}>{agent.priority}</span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-port-text-muted mb-3">
        <span>Runs: {agent.runCount || 0}</span>
        <span>Last: {timeAgo(agent.lastRunAt)}</span>
        <span>{describeFeatureAgentSchedule(agent.schedule)}</span>
      </div>

      {agent.goals?.length > 0 && (
        <div className="flex flex-wrap gap-1 mb-3">
          {agent.goals.slice(0, 3).map((goal, i) => (
            <span key={i} className="text-[10px] bg-port-border/50 text-port-text-muted rounded px-1.5 py-0.5 truncate max-w-[200px]">
              {goal}
            </span>
          ))}
          {agent.goals.length > 3 && (
            <span className="text-[10px] text-port-text-subtle">+{agent.goals.length - 3} more</span>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1 pt-2 border-t border-port-border">
        <FeatureAgentActions agent={agent} size="sm" onStart={onStart} onPause={onPause} onResume={onResume} onStop={onStop} onTrigger={onTrigger} isPending={isPending} />
        <div className="flex-1" />
        {confirmingDelete ? (
          <ConfirmButtonPair
            prompt="Delete?"
            confirmText="Delete"
            cancelText="Cancel"
            onConfirm={() => { onDelete(agent.id); setConfirmingDelete(false); }}
            onCancel={() => setConfirmingDelete(false)}
            largeTouchTargets
          />
        ) : (
          <button onClick={() => setConfirmingDelete(true)} aria-label="Delete" className="flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 px-2 py-1 text-xs text-port-error hover:bg-port-error/10 rounded transition-colors">
            <Trash2 size={12} />
          </button>
        )}
      </div>
    </div>
  );
}
