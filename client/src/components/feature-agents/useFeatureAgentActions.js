import { useState } from 'react';
import useSingleFlight from '../../hooks/useSingleFlight';
import toast from '../ui/Toast';
import {
  startFeatureAgent,
  pauseFeatureAgent,
  resumeFeatureAgent,
  stopFeatureAgent,
  triggerFeatureAgent,
} from '../../services/apiAgents.js';

export const LONG_TOASTS = {
  start: 'Feature agent activated',
  pause: 'Feature agent paused',
  resume: 'Feature agent resumed',
  stop: 'Feature agent stopped',
};

export const SHORT_TOASTS = {
  start: 'Activated',
  pause: 'Paused',
  resume: 'Resumed',
  stop: 'Stopped',
};

const FAILURES = {
  start: 'Couldn’t activate feature agent',
  pause: 'Couldn’t pause feature agent',
  resume: 'Couldn’t resume feature agent',
  stop: 'Couldn’t stop feature agent',
  trigger: 'Couldn’t start feature agent run',
};

// Resolved at call time so a partial module mock only fails the action it lacks.
const LIFECYCLE = {
  start: (...a) => startFeatureAgent(...a),
  pause: (...a) => pauseFeatureAgent(...a),
  resume: (...a) => resumeFeatureAgent(...a),
  stop: (...a) => stopFeatureAgent(...a),
};

const actionKey = (action, id) => JSON.stringify([action, id]);

/**
 * Start/pause/resume/stop/trigger handlers shared by the list and detail pages.
 * `applyAgent(id, patch)` merges the server's returned agent into the page's own state;
 * `toasts` is the page's success wording (LONG_TOASTS or SHORT_TOASTS).
 */
export default function useFeatureAgentActions(applyAgent, toasts = LONG_TOASTS) {
  const [pending, setPending] = useState(() => new Set());
  const run = useSingleFlight(async (action, id) => {
    const key = actionKey(action, id);
    setPending(previous => new Set(previous).add(key));
    try {
      if (action === 'trigger') {
        const result = await triggerFeatureAgent(id, { silent: true });
        if (result?.triggered === false) {
          toast.error(result.reason || 'Run could not be started');
          return;
        }
        if (result?.agent) applyAgent(id, result.agent);
        toast.success('Run started');
      } else {
        const agent = await LIFECYCLE[action](id, { silent: true });
        applyAgent(id, agent);
        toast.success(toasts[action]);
      }
    } catch (err) {
      toast.error(err?.message || FAILURES[action]);
    } finally {
      setPending(previous => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  }, actionKey);

  return {
    onStart: id => run('start', id),
    onPause: id => run('pause', id),
    onResume: id => run('resume', id),
    onStop: id => run('stop', id),
    onTrigger: id => run('trigger', id),
    isPending: (action, id) => pending.has(actionKey(action, id)),
  };
}
