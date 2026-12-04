import { useEffect, useState } from 'react';
import { getCosLearningDurations } from '../../../services/apiAgents.js';
import CosStatsCards from '../CosStatsCards';
import { CosStatusPlaceholder } from '../CosAgentPanel';
import StateLabel from '../StateLabel';
import StatusIndicator from '../StatusIndicator';
import AgentsPanel from '../dashboard/AgentsPanel';
import AppsPanel from '../dashboard/AppsPanel';
import DecisionsPanel from '../dashboard/DecisionsPanel';
import MindPanel from '../dashboard/MindPanel';
import QueuePanel from '../dashboard/QueuePanel';
import TodayPanel from '../dashboard/TodayPanel';
import '../dashboard/cosDashboard.css';

/**
 * The Chief of Staff landing view: CoS status and controls, what needs the
 * operator, the agents at work, what is queued next, what the mind is thinking,
 * how the managed apps are doing and what got done today. The call sits in the page's rail
 * (`CallRail`). Every panel reads the page's shared CoS snapshot
 * (`useCosPageData`) except the mind, the PM2 snapshot and today's activity,
 * which have their own feeds; each links to the tab that owns the full view.
 *
 * Panels keep their natural height and stack in columns that flow
 * independently, so a long decision list never stretches or scrolls a
 * neighbour; the page scrolls instead. The DOM order is the reading and
 * focus order at every width: what needs the operator first.
 */
export default function DashboardTab({ cos }) {
  const {
    status, statusReadFailed, agentState, insights, insightsFailed, tasks, tasksError, agents, agentsLoaded, agentsError, liveOutputs,
    providers, providersLoaded, apps, appsStatus, readApps,
    fetchData, fetchQueue, handleTaskUnblocked, handleTaskDeleted,
  } = cos;

  // Duration estimates drive the agent progress bars and the queue's ETA chips.
  const [durations, setDurations] = useState(null);
  useEffect(() => {
    let active = true;
    getCosLearningDurations({ silent: true }).then(result => { if (active) setDurations(result); }).catch(() => {});
    return () => { active = false; };
  }, []);

  // An unread status is not a stopped daemon: tiles and Start/Stop wait for a
  // real read, as they do in the avatar panel, with a retry if it failed.
  const statusKnown = typeof status?.running === 'boolean';

  return (
    <div className="cos-dashboard">
      <section aria-label="Chief of Staff status" className="cos-dashboard__status">
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {statusKnown ? (
            <>
              <StatusIndicator running={status.running} paused={status.paused} />
              <StateLabel state={agentState} compact />
            </>
          ) : <CosStatusPlaceholder failed={statusReadFailed} onRetry={fetchData} />}
        </div>
        {statusKnown && (
          <div className="cos-dashboard__stats">
            <CosStatsCards cos={cos} variant="dashboard" />
          </div>
        )}
      </section>
      <div className="cos-dashboard__grid">
        <div className="cos-dashboard__col" data-col="needs">
          <DecisionsPanel insights={insights} insightsFailed={insightsFailed} onRetryInsights={fetchQueue} onTaskUnblocked={handleTaskUnblocked} onRefresh={fetchData} />
          <AppsPanel apps={apps} appsStatus={appsStatus} onReadApps={readApps} />
        </div>
        <div className="cos-dashboard__col" data-col="work">
          <AgentsPanel
            agents={agents}
            agentsLoaded={agentsLoaded}
            agentsError={agentsError}
            onRetryAgents={fetchQueue}
            liveOutputs={liveOutputs}
            providers={providers}
            providersLoaded={providersLoaded}
            apps={apps}
            durations={durations}
            maxAgents={status?.config?.maxConcurrentAgents}
            onRefresh={fetchData}
          />
          <MindPanel />
        </div>
        <div className="cos-dashboard__col" data-col="queue">
          <QueuePanel
            tasks={tasks}
            tasksError={tasksError}
            onRetryTasks={fetchQueue}
            agents={agents}
            onRefresh={fetchData}
            onTaskUnblocked={handleTaskUnblocked}
            onTaskDeleted={handleTaskDeleted}
            providers={providers}
            providersLoaded={providersLoaded}
            apps={apps}
            durations={durations}
          />
          <TodayPanel />
        </div>
      </div>
    </div>
  );
}
