import { useEffect, useState } from 'react';
import { getCosLearningDurations } from '../../../services/apiAgents.js';
import AgentsPanel from '../dashboard/AgentsPanel';
import AppsPanel from '../dashboard/AppsPanel';
import CallPanel from '../dashboard/CallPanel';
import DecisionsPanel from '../dashboard/DecisionsPanel';
import MindPanel from '../dashboard/MindPanel';
import QueuePanel from '../dashboard/QueuePanel';
import '../dashboard/cosDashboard.css';

/**
 * The Chief of Staff landing view: the call, what needs the operator, the
 * agents at work, what is queued next, what the mind is thinking and how the
 * managed apps are doing, on one screen. Every panel reads the page's shared
 * CoS snapshot (`useCosPageData`) except the mind and the PM2 snapshot, which
 * have their own push feeds; each links to the tab that owns the full view.
 */
export default function DashboardTab({ cos }) {
  const {
    status, insights, insightsFailed, tasks, tasksError, agents, agentsLoaded, agentsError, liveOutputs,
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

  return (
    <div className="cos-dashboard">
      <div className="cos-dashboard__grid">
        <CallPanel />
        <DecisionsPanel insights={insights} insightsFailed={insightsFailed} onRetryInsights={fetchQueue} onTaskUnblocked={handleTaskUnblocked} onRefresh={fetchData} />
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
        <MindPanel />
        <AppsPanel apps={apps} appsStatus={appsStatus} onReadApps={readApps} />
      </div>
    </div>
  );
}
