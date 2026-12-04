import { useState } from 'react';
import { Cpu } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import useAgentRunControls from '../useAgentRunControls';
import AgentCard from '../tabs/AgentCard';
import RelaunchAgentModal from '../tabs/RelaunchAgentModal';
import DashboardPanel, { PanelEmpty } from './DashboardPanel';

/**
 * The agents working right now, as the Agents tab renders them — the same card,
 * live output and Pause / Kill / Relaunch controls. Paused and finished runs
 * stay on the Agents tab.
 */
export default function AgentsPanel({ agents, agentsLoaded, agentsError, onRetryAgents, liveOutputs, providers, providersLoaded, apps, durations, maxAgents, onRefresh }) {
  const [relaunchingAgent, setRelaunchingAgent] = useState(null);
  const running = agents.filter(agent => agent.status === 'running');
  const slots = Number.isFinite(maxAgents) ? ` / ${maxAgents}` : '';

  const { kill: handleKill, pause: handlePause } = useAgentRunControls(onRefresh, { pauseReason: 'Paused from the CoS dashboard' });

  return (
    <DashboardPanel
      id="agents"
      code="A3"
      title="Running agents"
      icon={Cpu}
      meta={agentsLoaded ? `${running.length}${slots} slots` : undefined}
      state={running.length > 0 ? 'active' : 'idle'}
      to="/cos/agents"
      toLabel="All agents"
      bodyClassName="p-2"
    >
      {agentsError && <ListLoadError what="active agents" error={{ message: agentsError }} onRetry={onRetryAgents} className="mb-2" />}
      {!agentsLoaded && !agentsError && <PanelEmpty>Loading agents…</PanelEmpty>}
      {agentsLoaded && !agentsError && running.length === 0 && (
        <PanelEmpty>No agents running. Queued work starts when a slot frees and CoS is running.</PanelEmpty>
      )}
      {running.length > 0 && (
        <div className="flex flex-col gap-2">
          {running.map(agent => (
            <AgentCard
              key={agent.id}
              agent={agent}
              providers={providers}
              onPause={handlePause}
              onKill={handleKill}
              onRelaunch={setRelaunchingAgent}
              liveOutput={liveOutputs[agent.id]}
              durations={durations}
            />
          ))}
        </div>
      )}
      {relaunchingAgent && (
        <RelaunchAgentModal
          agent={relaunchingAgent}
          providers={providers}
          providersLoaded={providersLoaded}
          apps={apps}
          onDone={onRefresh}
          onClose={() => setRelaunchingAgent(null)}
        />
      )}
    </DashboardPanel>
  );
}
