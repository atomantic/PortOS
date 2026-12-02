/**
 * Shared five-event CoS task lifecycle subscription.
 *
 * Re-subscribes on socket reconnect and forwards normalized task updates to the current callback.
 * Use when: A CoS task surface with its own task-status reducer.
 */

import { useEffect, useRef } from 'react';
import { subscribeSocketEvent } from './useSocketEvent';
import { useSocketSubscription } from './useSocketSubscription';

/**
 * Subscribes a surface to the shared CoS task lifecycle and forwards each task
 * update to its current reducer without resubscribing on ordinary rerenders.
 */
export function useCosTaskUpdates(onTaskUpdate) {
  const onTaskUpdateRef = useRef(onTaskUpdate);
  onTaskUpdateRef.current = onTaskUpdate;

  useSocketSubscription('cos');

  useEffect(() => {
    const emitTaskUpdate = task => {
      if (task) onTaskUpdateRef.current?.(task);
    };
    const handleTaskChanged = event => {
      const task = event?.task;
      // Process-local preflight liveness is a partial patch, not a task
      // lifecycle transition. Consumers here derive action state from status.
      if (typeof task?.preflightActive === 'boolean' && !Object.hasOwn(task, 'status')) return;
      emitTaskUpdate(task);
    };
    const handleAgentSpawned = agent => {
      if (agent?.taskId) emitTaskUpdate({ id: agent.taskId, status: 'in_progress' });
    };
    const handleAgentCompleted = agent => {
      // A failed agent can be requeued or blocked by its completion path, so
      // only the success signal is safe as an early terminal hint. The task
      // lifecycle event remains authoritative for all outcomes.
      if (agent?.taskId && agent.result?.success === true) {
        emitTaskUpdate({ id: agent.taskId, status: 'completed' });
      }
    };

    const stopTasksChanged = subscribeSocketEvent('cos:tasks:changed', handleTaskChanged);
    const stopAgentSpawned = subscribeSocketEvent('cos:agent:spawned', handleAgentSpawned);
    const stopAgentCompleted = subscribeSocketEvent('cos:agent:completed', handleAgentCompleted);

    return () => {
      stopTasksChanged();
      stopAgentSpawned();
      stopAgentCompleted();
    };
  }, []);
}
