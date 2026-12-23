import { Link } from '../../lib/router/index.js';
import { Clock, Loader2 } from '../icons';
import { formatCount } from '../../lib/formatters';

/** A run that ended while its cleanup still holds the task's retry. */
export default function DeliveryStatus({ agent }) {
  const { metadata, deliveryActivity: activity } = agent;
  const reason = metadata?.cleanupOutcome?.reason || metadata?.completionCleanup?.reason;
  const stages = Object.values(metadata?.completionCleanup?.stages || {});

  return <div className="mb-2 space-y-1 text-sm text-port-text-muted [overflow-wrap:anywhere]" aria-label="Delivery activity">
    <p role="status" className="flex items-center gap-2 text-port-warning">
      {activity ? <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none shrink-0" />
        : <Clock size={14} aria-hidden="true" className="shrink-0" />}
      {activity ? activity.label : 'Execution ended; cleanup must finish before the task runs again'}
    </p>
    {reason && <p>Last check: {reason.replaceAll('-', ' ')}.</p>}
    {agent.result?.taskOutcome?.reason && <details>
      <summary className="cursor-pointer">Agent handoff: what remains</summary>
      <p className="whitespace-pre-wrap">{agent.result.taskOutcome.reason}</p>
    </details>}
    {stages.length > 0 && <p>Completion steps confirmed: {formatCount(stages.filter(stage => stage.status === 'done').length)} of {formatCount(stages.length)}</p>}
    <Link className="inline-block text-port-accent underline" to={`/cos/agents/${encodeURIComponent(agent.id)}`}>View agent report and execution log</Link>
  </div>;
}
