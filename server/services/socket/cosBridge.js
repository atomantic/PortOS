/**
 * Chief of Staff, dashboard invalidation, settings policy, and Mind visibility
 * Socket.IO bridges.
 */
import { currentWriteOrigin } from '../../lib/writeOrigin.js';
import { isFederatableCosAgent } from '../../lib/cos/cosFederationPolicy.js';
import { toAgentListItem } from '../../lib/cos/cosAgentListProjection.js';
import { runEventLogEvents } from '../agent/agentRunEventLog.js';
import { getAgentRecord } from '../cos/cosAgentRecord.js';
import { cosEvents } from '../cos/cosEvents.js';
import { dashboardEvents } from '../dashboardEvents.js';
import { settingsEvents } from './settingsEvents.js';
import { emitToOperators } from '../socketIo.js';

export const PEER_COS_EVENTS = new Set([
  'cos:agent:spawned',
  'cos:agent:updated',
  'cos:agent:output',
  'cos:agent:completed',
]);

const PEER_VISIBILITY_CACHE_MAX = 2000;

function projectCompactTaskChange(data) {
  const completedChanged = data?.task?.status === 'completed'
    || data?.previousStatus === 'completed'
    || ['deleted', 'peer-merged'].includes(data?.action);
  // Activity changes carry only a task ID and an ephemeral boolean. Forward
  // this bounded patch to compact subscribers so an in-flight preflight can
  // change sections immediately, without exposing task content.
  const activity = data?.activityOnly === 'preflight'
    && typeof data.task?.id === 'string'
    && typeof data.task?.preflightActive === 'boolean'
    ? { task: { id: data.task.id, preflightActive: data.task.preflightActive } }
    : {};
  return { invalidated: true, ...(completedChanged ? { completedChanged: true } : {}), ...activity };
}

export function setupCosBridge(subscribers) {
  // agentId -> Promise<boolean> (may a peer see this run?). Output events carry only an ID, so
  // the verdict is learned from the lifecycle record and cached. An unreadable record fails closed.
  const peerVisibility = new Map();
  const rememberPeerVisibility = (agent) => {
    if (typeof agent?.id !== 'string') return;
    if (peerVisibility.size >= PEER_VISIBILITY_CACHE_MAX) peerVisibility.delete(peerVisibility.keys().next().value);
    peerVisibility.set(agent.id, Promise.resolve(isFederatableCosAgent(agent)));
  };
  const relayAgentOutputToPeers = (event, data) => {
    if (!subscribers.size('peerCos')) return;
    const agentId = data?.agentId;
    if (!peerVisibility.has(agentId)) {
      peerVisibility.set(agentId, getAgentRecord(agentId).then(
        (agent) => agent != null && isFederatableCosAgent(agent),
        () => false,
      ));
    }
    // Chain on the stored promise so lines keep their order while the first lookup is pending.
    peerVisibility.get(agentId).then((visible) => {
      if (visible) subscribers.broadcast('peerCos', event, data);
    });
  };

  const broadcastToCos = (event, data) => {
    if (event === 'cos:agent:output') relayAgentOutputToPeers(event, data);
    else if (PEER_COS_EVENTS.has(event) && isFederatableCosAgent(data)) subscribers.broadcast('peerCos', event, data);
    if (event !== 'cos:tasks:changed') {
      subscribers.broadcast('cos', event, data);
      return;
    }
    const compactPayload = projectCompactTaskChange(data);
    subscribers.broadcastEach('cos', (socket) => {
      socket.emit(event, socket.cosTaskLists === 'invalidate' ? compactPayload : data);
    });
  };

  // Environment changes need no Mind turn. Coalesce bursts into one bounded,
  // payload-free invalidation and send it only to existing CoS subscribers.
  let mindVisibilityTimer = null;
  const invalidateMindVisibility = () => {
    if (!subscribers.size('cos') || mindVisibilityTimer) return;
    mindVisibilityTimer = setTimeout(() => {
      mindVisibilityTimer = null;
      broadcastToCos('cos:mind:visibility', { invalidated: true });
    }, 250);
    mindVisibilityTimer.unref?.();
  };

  runEventLogEvents.on('mind:event', (event) => broadcastToCos('cos:mind:event', event));

  // Queued wake-signal changes (e.g. a newly saved X post): one coalesced,
  // payload-free invalidation for open Mind views.
  let mindSignalsTimer = null;
  const invalidateMindSignals = () => {
    if (!subscribers.size('cos') || mindSignalsTimer) return;
    mindSignalsTimer = setTimeout(() => {
      mindSignalsTimer = null;
      broadcastToCos('cos:mind:signals', { invalidated: true });
    }, 250);
    mindSignalsTimer.unref?.();
  };
  import('../persistent/persistentMindWakeSignals.js')
    .then(({ onPersistentMindWakeSignalsChanged }) => onPersistentMindWakeSignalsChanged(invalidateMindSignals))
    .catch((error) => console.log(`⚠️ Mind wake-signal updates unavailable: ${error?.message || error}`));

  // Dashboard invalidations deliberately omit decisions, prompts and settings.
  for (const event of ['goals:changed', 'backup:changed', 'data:overview:changed']) {
    dashboardEvents.on(event, () => emitToOperators(event, {}));
  }
  for (const event of ['cos:schedule:changed', 'cos:decisions:changed', 'cos:day:changed', 'cos:insights:changed', 'cos:automation-optimizer:changed']) {
    dashboardEvents.on(event, () => broadcastToCos(event, {}));
  }

  let memoryModels;
  let audioTrackLimit;
  settingsEvents.on('settings:updated', (settings) => {
    if (settings?.videoAudioTrackLimit !== audioTrackLimit) {
      audioTrackLimit = settings?.videoAudioTrackLimit;
      emitToOperators('video:audio-track-limit', {});
    }
    const nextMemoryModels = JSON.stringify([
      settings?.memoryClassifier?.providerId, settings?.memoryClassifier?.model,
      settings?.embeddings?.provider, settings?.embeddings?.model,
    ]);
    if (nextMemoryModels !== memoryModels) {
      memoryModels = nextMemoryModels;
      emitToOperators('memory:models:changed', {});
    }
    emitToOperators('backup:changed', {});
    emitToOperators('jev:policy', {});
  });
  // A failed restore also invalidates policy: clients must show the strict
  // read failure instead of continuing to offer stale safety settings.
  settingsEvents.on('settings:invalidated', () => {
    memoryModels = undefined;
    emitToOperators('memory:models:changed', {});
    emitToOperators('jev:policy', {});
  });

  for (const [source, target] of [
    ['scheduler:scheduled', 'cos:scheduler:changed'],
    ['scheduler:ran', 'cos:scheduler:changed'],
    ['scheduler:cancelled', 'cos:scheduler:changed'],
    ['agents:changed', 'cos:agents:changed'],
    ['storage:changed', 'cos:storage:changed'],
    ['learning:changed', 'cos:learning:changed'],
  ]) {
    cosEvents.on(source, (data) => {
      broadcastToCos(target, target === 'cos:scheduler:changed' && typeof data?.id === 'string' ? { id: data.id } : {});
      if (target === 'cos:scheduler:changed' && data?.id === 'backup-daily') {
        emitToOperators('backup:changed', {});
      }
    });
  }

  // Status, log, task, maintenance, agent, memory, health, feature-agent & schedule passthroughs
  for (const event of [
    'goals:changed', 'status', 'config:changed', 'status:paused', 'status:resumed',
    'log', 'tasks:changed', 'maintenance:updated',
    'agent:output', 'agent:feedback', 'reviewer-verdict:recorded',
    'memory:created', 'memory:updated', 'memory:deleted', 'memory:extracted', 'memory:approval-needed',
    'health:check', 'space-recovery:changed', 'feature-agent:status', 'feature-agent:run-complete',
    'schedule:on-demand-empty', 'schedule:on-demand-handled',
  ]) {
    cosEvents.on(event, (data) => broadcastToCos(`cos:${event}`, data));
  }

  for (const reason of ['created', 'updated', 'deleted', 'toggled', 'ran']) {
    cosEvents.on(`jobs:${reason}`, ({ id: jobId, origin: runOrigin }) => {
      const origin = reason === 'ran' ? runOrigin : currentWriteOrigin();
      broadcastToCos('cos:jobs:changed', { jobId, reason, ...(origin ? { origin } : {}) });
    });
  }

  cosEvents.on('briefing:saved', (data) => broadcastToCos('cos:briefing:changed', { date: data?.date }));

  cosEvents.on('jobs:incidents-changed', (data) => broadcastToCos('cos:jobs:incidents-changed', { jobId: data?.jobId }));

  // Agent events carry a whole agent RECORD, and every consumer — the CoS
  // agents list, the task-update hook, the peer relay — treats it as a list
  // row. Project HERE rather than at emit time so server-side `cosEvents`
  // listeners still receive the full record without shipping pasted prompts.
  for (const event of ['agent:spawned', 'agent:updated', 'agent:completed']) {
    cosEvents.on(event, (data) => {
      rememberPeerVisibility(data);
      broadcastToCos(`cos:${event}`, toAgentListItem(data));
    });
  }

  cosEvents.on('persistent-mind:status', (data) => broadcastToCos('cos:mind:status', data));

  // Approval/rejection also changes the active collection. Use the existing
  // identity invalidation rather than forwarding the full approved record.
  for (const event of ['memory:approved', 'memory:rejected']) {
    cosEvents.on(event, ({ id }) => broadcastToCos('cos:memory:updated', { id }));
  }

  for (const event of [
    'config:changed', 'status', 'status:paused', 'status:resumed',
    'agent:spawned', 'agent:updated', 'agent:completed', 'health:check', 'health:critical',
  ]) {
    cosEvents.on(event, invalidateMindVisibility);
  }

  return { broadcastToCos, invalidateMindVisibility };
}
