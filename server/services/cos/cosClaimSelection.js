/** Pre-claim picker evidence. Recording a candidate grants no branch authority. */
import { resolve } from 'node:path';
import { expandHome } from '../../lib/fileUtils.js';
import { hasClaimFlowContract } from '../../lib/claimFlowTaskTypes.js';

const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && resolve(a) === resolve(b);

/** Validate persisted selection against the server's current task, app and instance. */
export function claimSelectionIssues(agent, task, { repoPath, tracker, target, instanceId }) {
  const selection = agent.metadata?.claimSelection;
  if (selection?.version !== 1 || selection.agentId !== agent.id || selection.taskId !== task.id
    || selection.startedAt !== agent.startedAt || !Number.isFinite(Date.parse(agent.startedAt))
    || !instanceId || instanceId === 'unknown' || selection.instanceId !== instanceId
    || agent.metadata?.instanceId !== instanceId || !samePath(selection.repoPath, repoPath)
    || !samePath(agent.metadata?.workspacePath, repoPath)
    || selection.tracker !== tracker || selection.repository !== `${target.webHost}/${target.fullName}`
    || !Number.isFinite(Date.parse(selection.recordedAt)) || !Array.isArray(selection.issues)
    || !selection.issues.length || selection.issues.length > 50
    || !selection.issues.every(number => Number.isSafeInteger(number) && number > 0)) return null;
  return [...new Set(selection.issues)];
}

const refuse = reason => ({ recorded: false, reason });

const isVerifiedPicker = (agent, agentId) => Boolean(
  agent && agent.id === agentId && agent.status === 'running'
  && agent.metadata?.configClaimFlow === true && agent.metadata?.claimPicksOwnBranch === true
  && agent.metadata?.isWorktree === false
);

// Existing claims must be delivered independently; selection cannot replace them.
const hasExistingClaim = agent => ['claimBranches', 'claimReleasedBranches'].some(key =>
  agent.metadata[key] != null && (!Array.isArray(agent.metadata[key]) || agent.metadata[key].length)
);

const isVerifiedTaskBinding = (task, taskId) => Boolean(
  task?.id === taskId && hasClaimFlowContract(task) && !task.metadata?.claimTarget
);

export async function recordClaimSelection({ agentId, issueNumber }) {
  const { withStateLock, loadState, saveState } = await import('./cosState.js');
  const snapshot = await loadState();
  const agent = snapshot?.agents?.[agentId];
  if (!isVerifiedPicker(agent, agentId)) return refuse('picker-run-unverified');
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return refuse('issue-number-invalid');
  if (hasExistingClaim(agent)) return refuse('picker-already-claimed');

  const { taskId, startedAt } = agent;
  const { workspacePath, sourceWorkspace } = agent.metadata;

  const [{ getTaskById }, { getAppDataForTask }, { resolveAppForgeTarget }, { getInstanceId }] = await Promise.all([
    import('./cosTaskStore.js'),
    import('../agent/agentAppWorkspace.js'),
    import('../managedAppWorkTracker.js'),
    import('../instanceIdentity.js'),
  ]);
  const task = await getTaskById(taskId);
  if (!isVerifiedTaskBinding(task, taskId)) return refuse('task-binding-unverified');
  const taskApp = task.metadata?.app;
  const app = await getAppDataForTask(task);
  const source = sourceWorkspace || workspacePath;
  if (!app?.repoPath || !samePath(expandHome(app.repoPath), source)
    || !samePath(workspacePath, source)) return refuse('repository-binding-unverified');
  const { tracker, target } = await resolveAppForgeTarget(app, { purpose: 'issue' });
  if (!['github', 'gitlab'].includes(tracker) || target?.forge !== tracker
    || !target.webHost || !target.fullName?.includes('/')) return refuse('tracker-unsupported');
  const instanceId = await getInstanceId();
  if (!instanceId || instanceId === 'unknown' || agent.metadata.instanceId !== instanceId
    || !Number.isFinite(Date.parse(startedAt))) return refuse('instance-binding-unverified');

  const context = { repoPath: source, tracker, target, instanceId };
  const result = await withStateLock(async () => {
    const state = await loadState();
    const liveAgent = state?.agents?.[agentId];
    if (!isVerifiedPicker(liveAgent, agentId)) return refuse('picker-run-unverified');
    if (hasExistingClaim(liveAgent)) return refuse('picker-already-claimed');
    if (liveAgent.taskId !== taskId) return refuse('task-binding-unverified');
    const liveTask = await getTaskById(liveAgent.taskId);
    if (!isVerifiedTaskBinding(liveTask, liveAgent.taskId)) return refuse('task-binding-unverified');
    if (liveTask.metadata?.app !== taskApp
      || liveAgent.metadata.workspacePath !== workspacePath
      || liveAgent.metadata.sourceWorkspace !== sourceWorkspace) {
      return refuse('repository-binding-unverified');
    }
    if (liveAgent.metadata.instanceId !== instanceId || liveAgent.startedAt !== startedAt) {
      return refuse('instance-binding-unverified');
    }
    const prior = liveAgent.metadata.claimSelection == null ? [] : claimSelectionIssues(liveAgent, liveTask, context);
    if (!prior) return refuse('selection-binding-unverified');
    const issues = [...new Set([...prior, issueNumber])];
    if (issues.length > 50) return refuse('selection-limit');
    const selection = {
      version: 1,
      agentId,
      taskId: liveTask.id,
      startedAt: liveAgent.startedAt,
      instanceId,
      repoPath: source,
      tracker,
      repository: `${target.webHost}/${target.fullName}`,
      issues,
      recordedAt: new Date().toISOString(),
    };
    const updated = { ...liveAgent, metadata: { ...liveAgent.metadata, claimSelection: selection } };
    await saveState({ ...state, agents: { ...state.agents, [agentId]: updated } });
    return { recorded: true, issues, updated };
  }, 'recordClaimSelection');

  if (!result.recorded) return result;
  const { cosEvents } = await import('./cosEvents.js');
  cosEvents.emit('agent:updated', result.updated);
  return { recorded: true, issues: result.issues };
}
