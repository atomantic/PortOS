import { useMemo, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Cpu } from '../../icons';
import { GreebleRelayBank } from '../../greebles';
import ListLoadError from '../../ui/ListLoadError';
import useAgentRunControls from '../useAgentRunControls';
import { useAgentsLiveOutputPresence } from '../cosLiveStore';
import AgentCard from '../tabs/AgentCard';
import RelaunchAgentModal from '../tabs/RelaunchAgentModal';
import DashboardPanel, { PanelEmpty } from './DashboardPanel';

// Each card carries live output, so a full slot table would make this the
// page's longest column; the Agents tab lists every run.
const CARDS_SHOWN = 4;

function AgentRelayBank({ running, slotCapacity, slots, liveOutputs }) {
  const runningIds = useMemo(() => running.map(agent => agent.id), [running]);
  const presenceMask = useAgentsLiveOutputPresence(runningIds, liveOutputs);
  const agentRelaySlots = useMemo(() => (
    Array.from({ length: Math.min(12, slotCapacity) }, (_, idx) => {
      const occupant = running[idx];
      if (!occupant) return { label: `S${idx + 1}`, state: 'idle' };
      const hasLiveOutput = presenceMask[idx] === '1';
      return { label: `A${idx + 1}`, state: 'active', tone: hasLiveOutput ? 'success' : 'accent', pulse: true };
    })
  ), [slotCapacity, running, presenceMask]);

  return (
    <div className="mb-2 overflow-hidden rounded-md">
      <GreebleRelayBank
        slots={agentRelaySlots}
        tone={running.length > 0 ? 'accent' : 'muted'}
        animate={running.length > 0}
        height={30}
        tooltip={`Agent concurrency slots — ${running.length}${slots} running`}
        decorative
      />
    </div>
  );
}

/**
 * The agents working right now, as the Agents tab renders them — the same card,
 * live output and Pause / Kill / Relaunch controls. Paused and finished runs
 * stay on the Agents tab.
 */
export default function AgentsPanel({ agents, agentsLoaded, agentsError, onRetryAgents, liveOutputs, pendingPermissionByAgent, providers, providersLoaded, apps, durations, maxAgents, onRefresh }) {
  const [relaunchingAgent, setRelaunchingAgent] = useState(null);
  const running = useMemo(() => agents.filter(agent => agent.status === 'running'), [agents]);
  const slots = Number.isFinite(maxAgents) ? ` / ${maxAgents}` : '';
  const slotCapacity = Number.isFinite(maxAgents) && maxAgents > 0 ? Math.max(maxAgents, running.length) : Math.max(4, running.length);

  const { kill: handleKill, pause: handlePause } = useAgentRunControls(onRefresh, { pauseReason: 'Paused from the Chief of Staff dashboard' });

  return (
    <DashboardPanel
      id="agents"
      title="Agents"
      icon={Cpu}
      meta={agentsLoaded ? `${running.length}${slots} running` : undefined}
      state={running.length > 0 ? 'active' : 'idle'}
      to="/cos/agents"
      toLabel="All agents"
      bodyClassName="p-2"
    >
      {agentsLoaded && !agentsError && (
        <AgentRelayBank
          running={running}
          slotCapacity={slotCapacity}
          slots={slots}
          liveOutputs={liveOutputs}
        />
      )}
      {agentsError && <ListLoadError what="active agents" error={{ message: agentsError }} onRetry={onRetryAgents} className="mb-2" />}
      {!agentsLoaded && !agentsError && <PanelEmpty>Loading agents…</PanelEmpty>}
      {agentsLoaded && !agentsError && running.length === 0 && (
        <PanelEmpty>No agents running. Queued work starts when a slot frees and Chief of Staff is running.</PanelEmpty>
      )}
      {running.length > 0 && (
        <div className="flex flex-col gap-2">
          {running.slice(0, CARDS_SHOWN).map(agent => (
            <AgentCard
              key={agent.id}
              agent={agent}
              pendingPermission={pendingPermissionByAgent?.[agent.id] || null}
              providers={providers}
              onPause={handlePause}
              onKill={handleKill}
              onRelaunch={setRelaunchingAgent}
              liveOutput={liveOutputs?.[agent.id]}
              durations={durations}
            />
          ))}
          {running.length > CARDS_SHOWN && (
            <Link to="/cos/agents" className="inline-flex min-h-9 items-center px-1 text-xs text-port-accent hover:underline pointer-coarse:min-h-11">
              +{running.length - CARDS_SHOWN} more running in Agents
            </Link>
          )}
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
