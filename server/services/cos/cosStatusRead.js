/** Read CoS status for the dashboard and daemon API without loading the orchestrator. */
import { runningAgentsByTaskId, unclaimedTaskIds } from '../../lib/cos/cosSpawnWindow.js';
import { getActiveProvider } from '../provider/providers.js';
import { loadAgentIndex } from './cosAgentIndex.js';
import { isDaemonRunning, loadState } from './cosState.js';
import { getPendingTaskIds as readPendingTaskIds } from './cosTaskStore.js';

export async function getStatus() {
  const state = await loadState();
  const provider = await getActiveProvider();
  const idx = await loadAgentIndex();

  // Count active agents from state
  const activeAgents = Object.values(state.agents).filter(a => a.status === 'running').length;
  const pausedAgents = Object.values(state.agents).filter(a => a.status === 'paused').length;

  // Derive tasksCompleted from union of index (disk) + state completed agents,
  // since state.stats.tasksCompleted can drift after state resets
  const stateCompletedIds = Object.keys(state.agents).filter(id => state.agents[id].status === 'completed');
  const stateOnlyCompleted = stateCompletedIds.filter(id => !idx.has(id)).length;
  const tasksCompleted = Math.max(state.stats.tasksCompleted, idx.size + stateOnlyCompleted);

  return {
    running: isDaemonRunning(),
    paused: state.paused || false,
    pausedAt: state.pausedAt,
    pauseReason: state.pauseReason,
    config: state.config,
    stats: { ...state.stats, tasksCompleted },
    activeAgents,
    pendingTasks: unclaimedTaskIds(await readPendingTaskIds(), runningAgentsByTaskId(Object.values(state.agents))).length,
    pausedAgents,
    provider: provider ? { id: provider.id, name: provider.name } : null
  };
}
