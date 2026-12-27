/**
 * Pause and force-kill for a running CoS agent, with the toasts every agent list shows.
 *
 * Shared by the Agents tab and the dashboard's Running agents panel so both stop an agent the same way; `onDone` refreshes the caller's view after a confirmed change.
 */
import toast from '../ui/Toast';
import { killCosAgent, pauseCosAgent } from '../../services/apiAgents.js';

export default function useAgentRunControls(onDone, { pauseReason = 'Paused from Chief of Staff agent list' } = {}) {
  const kill = async (agentId) => {
    const result = await killCosAgent(agentId, { silent: true }).catch(err => { toast.error(err.message); return null; });
    if (!result) return;
    toast.success('Agent force killed');
    onDone?.();
  };

  const pause = async (agentId) => {
    const result = await pauseCosAgent(agentId, pauseReason, { silent: true }).catch(err => { toast.error(err.message); return null; });
    if (!result) return;
    toast.success('Agent paused');
    onDone?.();
  };

  return { kill, pause };
}
