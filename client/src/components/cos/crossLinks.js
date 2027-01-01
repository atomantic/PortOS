// Route builders for the CoS cross-links between an agent, its run, the run's
// event ledger and its task. Every target already has a deep link; these keep
// the spelling (and the `sys-` task source rule from AgentsTab) in one place.
export const agentPath = (agentId) => `/cos/agents/${encodeURIComponent(agentId)}`;
export const runPath = (runId) => `/cos/runs?${new URLSearchParams({ run: runId })}`;
export const runEventsPath = (runId) => `/cos/runs/events?${new URLSearchParams({ run: runId })}`;
export const taskPath = (taskId) => {
  const params = new URLSearchParams({ task: taskId });
  if (String(taskId).startsWith('sys-')) params.set('source', 'internal');
  return `/cos/tasks?${params}`;
};
// A task queued from an app page is not on the Agents page until an agent
// spawns, so a just-queued link names the task, or the task list without an id.
export const queuedTaskPath = (taskId) => (taskId ? taskPath(taskId) : '/cos/tasks');
