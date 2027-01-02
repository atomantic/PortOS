import { subscribeSocketEvent, subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import { useEffect, useState } from 'react';
import { useSocket } from '../../hooks/useSocket';
import { coalesce } from '../../lib/coalesce';
import { isAgentHandoff, isAwaitingGithubCi } from '../../lib/agentOutcome';
import { mergeAgentRecords } from '../../lib/mergeCosAgentRecords';
import { summarizeHealthIssues } from './constants';

export default function useCosSocketSync({
  avatar, liveStore, appsReadRef, needsRef, agentReadRef, applyAgents, applyStatus, applyHealth, setTasks,
  fetchData, fetchQueue, refreshLearningSummary, readAgentsSlice, readPermissionRequests, readApps, readProviders,
}) {
  const { agentStateRef, setActiveAgentMeta, setAgentState, setStatusMessage, setSpeakingFor, settleAgentState } = avatar;
  const [completedRevision, setCompletedRevision] = useState(0);
  const [taskHistoryRevision, setTaskHistoryRevision] = useState(0);
  const socket = useSocket();
  useEffect(() => {
    if (!socket) return;

    // The page subscription reacquires the room before the recovery reads.
    const reconnect = () => {
      appsReadRef.current = null;
      fetchData();
      setCompletedRevision(value => value + 1);
      setTaskHistoryRevision(value => value + 1);
    };
    const stopReconcile = subscribeSocketReconcile(reconnect, { source: socket });

    const handleCosStatus = (data) => {
      applyStatus(prev => ({ ...prev, running: data.running }));
      fetchQueue();
      if (!data.running) {
        setAgentState('sleeping');
        setStatusMessage("Stopped - daemon not running");
        setActiveAgentMeta(null);
      } else {
        // Started from elsewhere: leave Sleeping without waiting for a refresh.
        settleAgentState();
      }
    };
    const stopCosStatus = subscribeSocketEvent('cos:status', handleCosStatus, socket);

    // The store's own per-mutation event, which fires the instant a task is added
    // or its status flips. It carries one task rather than the list, and also
    // fires for writes with nothing to
    // show here (every running task's federation lease heartbeat), so it drives
    // one coalesced queue refresh rather than a fetch per event. This is what
    // collapses the pending→in_progress lag: 'cos:agent:spawned' fires BEFORE
    // spawnAgentForTask flips the task off 'pending', so the fetch it triggers
    // always reads the task as still-queued.
    const refreshQueue = coalesce(fetchQueue, 400);
    const handleInsightsChanged = () => { if (needsRef.current.tasks) refreshQueue(); };
    const stopInsightsChanged = subscribeSocketEvent('cos:insights:changed', handleInsightsChanged, socket);
    // The space scan finishes after the health check that started it.
    const stopSpaceRecovery = subscribeSocketEvent('cos:space-recovery:changed', handleInsightsChanged, socket);
    // The learning summary changes when learning data is persisted (the server's
    // `cos:learning:changed`: outcomes, resets, backfills) and when an agent
    // finishes. A tab switch must not be what refreshes the tile.
    const refreshLearning = coalesce(refreshLearningSummary, 400);
    const stopLearningChanged = subscribeSocketEvent('cos:learning:changed', refreshLearning, socket);
    // Deletion and cleanup change the agent list without a lifecycle event, and a
    // slice kept across tab switches no longer gets a fresh read to hide that.
    const refreshAgents = coalesce(() => { if (needsRef.current.agents) readAgentsSlice(); }, 400);
    const stopAgentsChanged = subscribeSocketEvent('cos:agents:changed', refreshAgents, socket);
    const refreshPermissions = coalesce(() => { if (needsRef.current.agents) readPermissionRequests(); }, 100);
    const stopPermissionsChanged = subscribeSocketEvent('cos:permission-requests:changed', refreshPermissions, socket);
    const handleTaskMutation = data => {
      if (data?.completedChanged || data?.task?.status === 'completed' || data?.previousStatus === 'completed' || ['deleted', 'peer-merged'].includes(data?.action)) {
        setTaskHistoryRevision(value => value + 1);
      }
      if (data?.task?.id) {
        setTasks(prev => {
          const updated = { ...prev };
          for (const key of ['user', 'cos']) {
            if (updated[key]?.tasks) {
              updated[key] = {
                ...updated[key],
                tasks: updated[key].tasks.map(t => t.id === data.task.id ? { ...t, ...data.task } : t),
              };
            }
          }
          return updated;
        });
      }
      refreshQueue();
      refreshPermissions();
    };
    const stopTasksChanged = subscribeSocketEvent('cos:tasks:changed', handleTaskMutation, socket);

    const handleAgentSpawned = (data) => {
      if (needsRef.current.agents && data?.id) {
        agentReadRef.current?.updates.set(data.id, data);
        applyAgents(prev => [...prev.filter(agent => agent.id !== data.id), data]);
      }
      setAgentState('coding');
      // Show actual task description if available
      const taskDesc = data?.metadata?.taskDescription;
      const shortDesc = taskDesc ? taskDesc.substring(0, 60) + (taskDesc.length > 60 ? '...' : '') : 'Working on task...';
      setStatusMessage(`Running: ${shortDesc}`);
      setSpeakingFor();
      // Track active agent metadata for dynamic avatar resolution
      if (data?.metadata) setActiveAgentMeta(data.metadata);
      // Initialize empty output buffer for new agent
      const id = data?.id || data?.agentId;
      if (needsRef.current.agents && id) {
        liveStore.initAgentOutput(id);
      }
      fetchQueue();
    };
    const stopAgentSpawned = subscribeSocketEvent('cos:agent:spawned', handleAgentSpawned, socket);

    const handleAgentUpdated = (updatedAgent) => {
      if (!needsRef.current.agents) return;
      const updates = agentReadRef.current?.updates;
      updates?.set(updatedAgent.id, mergeAgentRecords(updates.get(updatedAgent.id), updatedAgent));
      // Update the specific agent in the agents list without fetching all data
      applyAgents(prev => prev.map(agent =>
        agent.id === updatedAgent.id ? mergeAgentRecords(agent, updatedAgent) : agent
      ).filter(agent => agent.status !== 'completed' || agent.deliveryPending));
      if (updatedAgent.status === 'completed') {
        setCompletedRevision(value => value + 1);
      }
    };
    const stopAgentUpdated = subscribeSocketEvent('cos:agent:updated', handleAgentUpdated, socket);

    const handleAgentOutput = (data) => {
      if (!needsRef.current.agents || !data?.agentId || !data?.line) return;
      liveStore.queueAgentOutput(data.agentId, data.line);
    };
    const stopAgentOutput = subscribeSocketEvent('cos:agent:output', handleAgentOutput, socket);

    const handleAgentCompleted = (data) => {
      const id = data?.id || data?.agentId;
      if (needsRef.current.agents && id) {
        agentReadRef.current?.updates.set(id, { ...data, id, status: 'completed' });
        applyAgents(prev => prev.filter(agent => agent.id !== id));
      }
      setCompletedRevision(value => value + 1);
      refreshLearning();
      setAgentState('reviewing');
      // A run retired by Resume/Relaunch, or one waiting for GitHub CI, never reached a
      // verdict, so announcing "Task failed" for it tells the user something broke.
      setStatusMessage(
        isAgentHandoff(data) ? "Handed the task to a new run"
          : isAwaitingGithubCi(data) ? "Waiting for GitHub"
            : data?.result?.success ? "Task completed successfully"
              : "Task failed - checking errors..."
      );
      setSpeakingFor();
      // Clear active agent metadata so avatar reverts to default
      setActiveAgentMeta(null);
      // Evict queued lines as well so a later flush cannot recreate this buffer.
      if (id) {
        liveStore.evictAgentOutput(id);
      }
      fetchQueue();
      refreshPermissions();
    };
    const stopAgentCompleted = subscribeSocketEvent('cos:agent:completed', handleAgentCompleted, socket);

    const handleHealthCheck = (data) => {
      applyHealth({ lastCheck: data.metrics?.timestamp, issues: data.issues });
      // The health snapshot is already in this event; no HTTP health read is needed.
      if (data.issues?.length > 0) {
        setAgentState('investigating');
        setStatusMessage(summarizeHealthIssues(data.issues));
        setSpeakingFor();
      } else if (agentStateRef.current === 'investigating') {
        // The issue that parked the avatar is gone.
        settleAgentState();
      }
    };
    const stopHealthCheck = subscribeSocketEvent('cos:health:check', handleHealthCheck, socket);

    // Listen for detailed log events
    const handleCosLog = (data) => {
      liveStore.appendEventLog(data);
      // Update status message with latest log
      if (data.message) {
        setStatusMessage(data.message);
        if (data.level === 'success' || data.level === 'error') {
          setSpeakingFor(1500);
        }
      }
    };
    const stopCosLog = subscribeSocketEvent('cos:log', handleCosLog, socket);

    // Stable reference data has its own invalidation path, independent of the queue.
    const handleAppsChanged = coalesce(() => {
      appsReadRef.current = null;
      if (needsRef.current.apps) readApps();
    }, 400);
    const handleProvidersChanged = coalesce(() => {
      if (needsRef.current.providers) readProviders();
    }, 400);
    const handleConfigChanged = () => fetchData();
    const stopProvidersChanged = subscribeSocketEvent('providers:changed', handleProvidersChanged, socket);
    const stopConfigChanged = subscribeSocketEvent('cos:config:changed', handleConfigChanged, socket);
    const stopStatusPaused = subscribeSocketEvent('cos:status:paused', handleConfigChanged, socket);
    const stopStatusResumed = subscribeSocketEvent('cos:status:resumed', handleConfigChanged, socket);
    const stopAppsChanged = subscribeSocketEvent('apps:changed', handleAppsChanged, socket);

    return () => {
      stopReconcile();
      stopProvidersChanged();
      stopConfigChanged();
      stopStatusPaused();
      stopStatusResumed();
      handleAppsChanged.cancel();
      handleProvidersChanged.cancel();
      stopCosStatus();
      stopTasksChanged();
      stopInsightsChanged();
      stopSpaceRecovery();
      stopAgentSpawned();
      stopAgentUpdated();
      stopAgentOutput();
      liveStore.cancelPendingOutputs();
      stopAgentCompleted();
      stopHealthCheck();
      stopCosLog();
      stopLearningChanged();
      stopAgentsChanged();
      refreshAgents.cancel();
      stopPermissionsChanged();
      refreshPermissions.cancel();
      stopAppsChanged();
      refreshQueue.cancel();
      refreshLearning.cancel();
    };
  }, [socket, liveStore, fetchData, fetchQueue, refreshLearningSummary, readAgentsSlice, readPermissionRequests, readApps, readProviders,
    appsReadRef, needsRef, agentReadRef, agentStateRef, applyAgents, applyStatus, applyHealth,
    setTasks, setActiveAgentMeta, setAgentState, setStatusMessage, setSpeakingFor, settleAgentState]);

  return { completedRevision, taskHistoryRevision };
}
