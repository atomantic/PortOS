import { useState, useCallback, useEffect } from 'react';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { CosLiveStoreProvider, createCosLiveStore } from '../cos/cosLiveStore';
import AgentCard from '../cos/tabs/AgentCard';

const MAX_OUTPUT_LINES = 200;

export default function PeerAgentsSection({ peerId, peerName }) {
  const [agents, setAgents] = useState([]);
  const [liveStore] = useState(() => createCosLiveStore({ maxOutputLines: MAX_OUTPUT_LINES }));

  useEffect(() => () => liveStore.destroy(), [liveStore]);

  // Handle agents list update
  const handleAgentsUpdated = useCallback((data) => {
    if (data.peerId !== peerId) return;
    setAgents(data.agents || []);
  }, [peerId]);

  // Handle agent spawned
  const handleAgentSpawned = useCallback((data) => {
    if (data.peerId !== peerId) return;
    setAgents(prev => {
      if (prev.some(a => a.id === data.agent.id)) return prev;
      return [...prev, data.agent];
    });
  }, [peerId]);

  // Handle agent updated
  const handleAgentUpdated = useCallback((data) => {
    if (data.peerId !== peerId) return;
    setAgents(prev => prev.map(a => a.id === data.agent.id ? { ...a, ...data.agent } : a));
  }, [peerId]);

  // Handle agent output (streaming)
  const handleAgentOutput = useCallback((data) => {
    if (data.peerId !== peerId) return;
    liveStore.queueAgentOutput(data.agentId, data.line, data.timestamp);
  }, [peerId, liveStore]);

  // Handle agent completed
  const handleAgentCompleted = useCallback((data) => {
    if (data.peerId !== peerId) return;
    setAgents(prev => prev.filter(a => a.id !== data.agent.id));
    liveStore.evictAgentOutput(data.agent.id);
  }, [peerId, liveStore]);

  // These are relay snapshots and job frames. The Instances page owns the
  // room subscription, and the local peer relay owns the authoritative list.
  useSocketEvent('instances:peer:agents:updated', handleAgentsUpdated);
  useSocketEvent('instances:peer:agent:spawned', handleAgentSpawned);
  useSocketEvent('instances:peer:agent:updated', handleAgentUpdated);
  useSocketEvent('instances:peer:agent:output', handleAgentOutput);
  useSocketEvent('instances:peer:agent:completed', handleAgentCompleted);

  if (agents.length === 0) return null;

  return (
    <CosLiveStoreProvider store={liveStore}>
      <div className="mt-3 border-t border-port-border pt-3">
        <div className="text-xs text-gray-500 mb-2">Active Agents ({agents.length})</div>
        <div className="space-y-2">
          {agents.map(agent => (
            <AgentCard
              key={agent.id}
              agent={agent}
              completed={false}
              remote
              peerName={peerName}
            />
          ))}
        </div>
      </div>
    </CosLiveStoreProvider>
  );
}
